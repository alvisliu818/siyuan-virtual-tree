import { fetchSyncPost, showMessage, openTab, openWindow } from "siyuan";
import {openAnnPopupTab, openAnnPopupWindow} from "../tabs/annotation-popup-tab";
import type { BrowserSettings, IWebviewTag } from "../types";
import { AnnotationStore, type AnnotationPageInfo } from "../storage/annotationStore";
import annotationScriptSource from "../assets/annotationScript.js";

/** 安全执行页内脚本:webview 尚未 attach 或已从 DOM 移除时,executeJavaScript 会同步抛错
 *  (不是返回 rejected Promise),导致 setTimeout 里的 .catch() 接不住。统一走本函数吞掉这类失效目标错误。 */
function safeWebviewExec(webview: IWebviewTag | null | undefined, script: string): Promise<any> {
    if (!webview) return Promise.resolve(undefined);
    try {
        const target = webview as any;
        if (target.isConnected === false) return Promise.resolve(undefined);
        return Promise.resolve(target.executeJavaScript(script)).catch(() => undefined);
    } catch {
        return Promise.resolve(undefined);
    }
}

/** 可作为标注目标页面的 URL：普通网页 + 插件内浏览器打开的本地 file:// HTML/文档 */
export function isAnnotatablePageUrl(url: string): boolean {
    const raw = String(url || "").trim();
    if (!raw) return false;
    try {
        const proto = new URL(raw).protocol;
        return proto === "http:" || proto === "https:" || proto === "file:";
    } catch {
        return /^(https?|file):\/\//i.test(raw);
    }
}

/** 本地文件页面在标注文档目录里归到「本地文件」分组；其它按域名分组 */
function annotationDomainForUrl(url: string): string {
    try {
        const u = new URL(url);
        if (u.protocol === "file:") return "本地文件";
        return u.hostname || "";
    } catch {
        return "";
    }
}

/**
 * 网页标注：选中文字 → 悬浮小气泡点「标注」→ 在思源生成/追加标注块。
 *
 * 文档存储结构：标注存放路径（设置）→ 网站域名 → 完整网页的标注文档。
 * 每条标注 = 文档末尾追加一个引述块（选中文字）+ 一个空段（批注内容，用户书写）；
 * 不选中内容直接标注 = 只追加一个带时间戳的段（页面级标注）。
 * 锚点信息（quote/前后文/URL）写在引述块的 custom-syann 自定义属性里，
 * 重新打开页面时按 SQL 取回并恢复高亮位置；鼠标悬浮高亮显示绑定的思源块内容。
 */
export interface AnnCreatePayload {
    quote?: string;
    prefix?: string;
    suffix?: string;
    color?: string;
}

export type AnnPointShape = "circle" | "square" | "diamond" | "triangle" | "star";

/** 位置标注（相对页面文档坐标的点标记）编辑数据 */
export interface AnnPointPayload {
    name?: string;
    note?: string;
    color?: string;
    shape?: AnnPointShape;
    emoji?: string;
    /** 标记大小（像素直径，16–56） */
    size?: number;
    /** 标记不透明度（0.1–1，默认 1） */
    opacity?: number;
    /** 是否在页内显示标注名称（默认 true） */
    showName?: boolean;
    tags?: string[];
}

export const ANN_COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;
export const ANN_POINT_SHAPES: AnnPointShape[] = ["circle", "square", "diamond", "triangle", "star"];
export const ANN_POINT_SIZE_MIN = 16;
export const ANN_POINT_SIZE_MAX = 56;
export const ANN_POINT_SIZE_DEFAULT = 24;
export const ANN_POINT_OPACITY_MIN = 0.1;
export const ANN_POINT_OPACITY_MAX = 1;
export const ANN_POINT_OPACITY_DEFAULT = 1;

export function normalizePointSize(size: unknown): number {
    const n = Math.round(Number(size));
    if (!Number.isFinite(n)) return ANN_POINT_SIZE_DEFAULT;
    return Math.min(ANN_POINT_SIZE_MAX, Math.max(ANN_POINT_SIZE_MIN, n));
}

export function normalizePointOpacity(opacity: unknown): number {
    let n = Number(opacity);
    if (!Number.isFinite(n)) return ANN_POINT_OPACITY_DEFAULT;
    if (n > 1) n = n / 100;
    n = Math.round(n * 100) / 100;
    return Math.min(ANN_POINT_OPACITY_MAX, Math.max(ANN_POINT_OPACITY_MIN, n));
}

export function normalizeAnnColor(color: unknown): string {
    const c = String(color || "");
    return (ANN_COLORS as readonly string[]).includes(c) ? c : "yellow";
}

export function normalizePointShape(shape: unknown): AnnPointShape {
    const s = String(shape || "") as AnnPointShape;
    return ANN_POINT_SHAPES.includes(s) ? s : "circle";
}

export function sanitizeAnnName(name: unknown): string {
    return String(name || "").replace(/\s+/g, " ").trim().slice(0, 60);
}

export function sanitizeAnnEmoji(emoji: unknown): string {
    return String(emoji || "").replace(/\s+/g, "").slice(0, 16);
}

export function sanitizeAnnTags(tags: unknown): string[] {
    if (!Array.isArray(tags)) return [];
    const out: string[] = [];
    for (const raw of tags) {
        const t = String(raw || "").replace(/\s+/g, " ").trim().slice(0, 30);
        if (t && !out.includes(t)) out.push(t);
    }
    return out.slice(0, 20);
}

/** 传给页内脚本的标注项 */
interface AnnItem {
    id: string;
    quote: string;
    prefix: string;
    suffix: string;
    /** 绑定的思源块文本（引述块自身/其后批注段） */
    note: string;
    created: number;
    /** 批注内容块 id（引述块后的空段；用户编辑落点）。旧版标注可能缺失 */
    noteId?: string;
    /** 锚点块 id（引述块/段落本身） */
    anchorBlockId?: string;
    /** 高亮颜色（yellow/green/blue/pink/purple） */
    color?: string;
    /** 标签 */
    tags?: string[];
    /** 已取消高亮（持久化在锚点 custom-syann 的 hl=false；重开页面不再包裹） */
    hlOff?: boolean;
    /** 已取消页内批注小字（持久化在锚点 custom-syann 的 inline=false） */
    inlineOff?: boolean;
    /** 标注类型：缺省 = 文字标注；rect = 框选截图标注；point = 页面位置标注 */
    kind?: "text" | "rect" | "point";
    /** 框选区域（页面文档坐标） */
    rect?: { x: number; y: number; w: number; h: number };
    /** 框选截图的 asset 路径（如 /assets/annot/xxx.png） */
    shot?: string;
    /** 位置标注：页面文档坐标（滚动偏移已计入） */
    pos?: { x: number; y: number };
    /** 位置标注形状 */
    shape?: AnnPointShape;
    /** 位置标注 Emoji（非空时优先以 Emoji 展示） */
    emoji?: string;
    /** 位置标注名称 */
    name?: string;
    /** 位置标记大小（像素直径，16–56） */
    size?: number;
    /** 位置标记不透明度（0.1–1，默认 1；仅作用于图标，名称保持可读） */
    opacity?: number;
    /** 是否在页内显示位置标注名称（默认 true） */
    showName?: boolean;
}

function stampOf(ts: number): string {
    const d = new Date(ts);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
}

function htmlUnescape(s: string): string {
    return String(s)
        .replace(/&#123;/g, "{")
        .replace(/&#125;/g, "}")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
}

function escMd(t: string): string {
    return t.replace(/([\[\]])/g, "\\$&");
}

function joinPath(...parts: string[]): string {
    const joined = ("/" + parts.filter(Boolean).join("/")).replace(/\/{2,}/g, "/");
    return joined.length > 1 ? joined.replace(/\/+$/, "") : "/";
}

function pad2(n: number): string {
    return n < 10 ? "0" + n : "" + n;
}

/**
 * 标注 UI 样式：必须走 webview.insertCSS（宿主侧注入，不受页面 CSP 约束）。
 * 部分站点用 meta CSP 禁内联 <style>/style 属性，页内脚本注入的样式会整段
 * 失效——表现为弹框变成普通 div 追加到页面底部（页面流布局）。
 */
const ANN_CSS = `
.sy-ann-hl{position:relative;background:rgba(255,213,0,.4)!important;border-radius:2px;cursor:pointer;box-decoration-break:clone;-webkit-box-decoration-break:clone;}
.sy-ann-hl:hover{background:rgba(255,170,0,.6)!important;}
.sy-ann-hl-off{position:relative;background:transparent!important;color:inherit;border-radius:0;}
/* 气泡 display 带 !important 会压过页内内联 display:none 和 UA 的 [popover]:not(:popover-open){display:none}，
   所以页内 hideBubble()/layerHide() 不能靠改 display，而是直接把节点摘出文档（见 annotationScript.js）。 */
.sy-ann-bubble{position:fixed!important;z-index:2147483645!important;display:flex!important;align-items:center;gap:2px;box-sizing:border-box;max-width:calc(100vw - 16px);padding:5px 6px;background:#fff!important;color:#1f2937;border:1px solid rgba(15,23,42,.12);border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,.16),0 1px 3px rgba(15,23,42,.08);font:12px/1.4 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;white-space:nowrap;margin:0!important;right:auto!important;bottom:auto!important;}
.sy-ann-bubble *{box-sizing:border-box;}
.sy-ann-bubble button{border:0;background:transparent;color:#374151;cursor:pointer;font:inherit;line-height:1;height:26px;padding:0 8px;border-radius:6px;white-space:nowrap;transition:background .12s ease,color .12s ease;}
.sy-ann-bubble button:hover{background:#f3f4f6;}
.sy-ann-bubble .sy-ann-create{background:#2563eb;color:#fff;font-weight:600;padding:0 12px;}
.sy-ann-bubble .sy-ann-create:hover{background:#1d4ed8;}
.sy-ann-bubble .sy-ann-remove{color:#b91c1c;font-size:11px;padding:0 7px;}
.sy-ann-bubble .sy-ann-remove:hover{background:#fef2f2;color:#991b1b;}
.sy-ann-bubble [data-ann-act='close']{display:inline-flex!important;align-items:center;justify-content:center;min-width:30px!important;height:28px!important;margin-left:2px;padding:0 8px;border-radius:6px;color:#6b7280;font-size:18px;line-height:1;}
.sy-ann-bubble [data-ann-act='close']:hover{background:#fee2e2;color:#b91c1c;}
.sy-ann-pop{position:fixed!important;z-index:2147483645;max-width:340px;max-height:260px;overflow:auto;background:#fff;color:#222;border:none!important;outline:none;border-radius:10px;box-shadow:0 4px 18px rgba(0,0,0,.18);padding:10px 12px;font-size:13px;line-height:1.5;font-family:sans-serif;word-break:break-word;margin:0!important;right:auto!important;bottom:auto!important;}
.sy-ann-pop-quote{font-size:12px;color:#666;border-left:3px solid #f5c542;padding-left:8px;margin-bottom:6px;white-space:pre-wrap;}
.sy-ann-pop-note{white-space:pre-wrap;}
.sy-ann-pop-empty{color:#999;font-style:italic;}
.sy-ann-pop-meta{margin-top:6px;font-size:11px;color:#aaa;}
.sy-ann-inline{position:absolute;left:0;top:100%;display:block;font-size:11px;color:#8a6d1a;background:none;border-radius:0;padding:0;margin:1px 0 0;cursor:pointer;line-height:1.2;white-space:nowrap;z-index:5;}
.sy-ann-inline:hover{opacity:.15;}
.sy-ann-c-yellow{background:rgba(255,213,0,.4)!important;}
.sy-ann-c-green{background:rgba(120,220,120,.45)!important;}
.sy-ann-c-blue{background:rgba(120,180,255,.45)!important;}
.sy-ann-c-pink{background:rgba(255,150,200,.45)!important;}
.sy-ann-c-purple{background:rgba(190,140,255,.45)!important;}
.sy-ann-swatches{display:flex;gap:4px;align-items:center;margin:6px 0;}
.sy-ann-bubble .sy-ann-swatches{display:inline-flex;gap:4px;align-items:center;padding:0 6px 0 1px;margin:0 2px 0 0;border-right:1px solid #e5e7eb;}
.sy-ann-sw{width:14px;height:14px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 0 1px rgba(15,23,42,.12);cursor:pointer;padding:0;}
/* 气泡内的色块同时是 button，需压过 .sy-ann-bubble button 的 transparent/26px 规则 */
.sy-ann-bubble .sy-ann-sw{width:14px!important;height:14px!important;flex:0 0 14px!important;padding:0!important;border:2px solid #fff!important;border-radius:50%!important;cursor:pointer!important;transition:none!important;}
.sy-ann-sw.on{box-shadow:0 0 0 2px #2563eb!important;}
.sy-ann-sw-yellow{background:rgba(255,213,0,.9);}
.sy-ann-sw-green{background:rgba(120,220,120,.9);}
.sy-ann-sw-blue{background:rgba(120,180,255,.9);}
.sy-ann-sw-pink{background:rgba(255,150,200,.9);}
.sy-ann-sw-purple{background:rgba(190,140,255,.9);}
.sy-ann-bubble .sy-ann-sw.sy-ann-sw-yellow{background:rgba(255,213,0,.9)!important;}
.sy-ann-bubble .sy-ann-sw.sy-ann-sw-green{background:rgba(120,220,120,.9)!important;}
.sy-ann-bubble .sy-ann-sw.sy-ann-sw-blue{background:rgba(120,180,255,.9)!important;}
.sy-ann-bubble .sy-ann-sw.sy-ann-sw-pink{background:rgba(255,150,200,.9)!important;}
.sy-ann-bubble .sy-ann-sw.sy-ann-sw-purple{background:rgba(190,140,255,.9)!important;}
.sy-ann-tags{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0;}
.sy-ann-tag{font-size:11px;background:#eef;border-radius:3px;padding:1px 6px;cursor:pointer;color:#335;}
.sy-ann-taginput{font-size:12px;border:1px solid #ddd;border-radius:4px;padding:2px 6px;width:110px;}
.sy-ann-pop-actions{margin-top:8px;display:flex;gap:6px;justify-content:flex-end;}
.sy-ann-pop-actions button{border:1px solid #ddd;background:#f7f7f7;border-radius:4px;font-size:12px;padding:2px 8px;cursor:pointer;}
.sy-ann-pop-bar{display:flex;align-items:center;gap:4px;margin:-4px -4px 6px;padding:2px 4px;cursor:move;user-select:none;}
.sy-ann-pop-bar .t{flex:1;font-size:11px;color:#999;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.sy-ann-pop-bar button{border:none;background:transparent;cursor:pointer;font-size:13px;padding:1px 5px;border-radius:4px;color:#666;}
.sy-ann-pop-bar button:hover{background:#eee;}
.sy-ann-pop-bar button.on{color:#1a73e8;background:#dbeafe;}
.sy-ann-pop-resize{position:absolute;right:0;bottom:0;width:14px;height:14px;cursor:nwse-resize;}
@keyframes syAnnFlash{0%{box-shadow:0 0 0 0 rgba(255,140,0,.85);}70%{box-shadow:0 0 0 12px rgba(255,140,0,0);}100%{box-shadow:0 0 0 0 rgba(255,140,0,0);}}
.sy-ann-flash{animation:syAnnFlash 0.9s ease-out 2;}
.sy-ann-point-layer{position:absolute!important;left:0!important;top:0!important;width:0!important;height:0!important;margin:0!important;padding:0!important;border:0!important;z-index:2147483640!important;pointer-events:none!important;overflow:visible!important;}
.sy-ann-point{position:absolute!important;width:var(--sy-ann-point-size,24px)!important;height:var(--sy-ann-point-size,24px)!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;box-sizing:border-box!important;cursor:pointer!important;pointer-events:auto!important;transform:translate(-50%,-50%)!important;font:12px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif!important;z-index:2147483640!important;}
.sy-ann-point[data-draft="1"]{pointer-events:none!important;}
.sy-ann-point:hover{z-index:2147483642!important;}
.sy-ann-pc-yellow{color:#f5c542!important;}
.sy-ann-pc-green{color:#5ec86a!important;}
.sy-ann-pc-blue{color:#4d9df6!important;}
.sy-ann-pc-pink{color:#f06aa8!important;}
.sy-ann-pc-purple{color:#a76bf0!important;}
.sy-ann-point-core{display:flex;align-items:center;justify-content:center;width:100%!important;height:100%!important;filter:drop-shadow(0 2px 4px rgba(15,23,42,.35));opacity:var(--sy-ann-point-opacity,1);transition:opacity .15s ease;}
.sy-ann-point-core svg{display:block;width:100%!important;height:100%!important;overflow:visible;}
.sy-ann-point-slash{display:none;}
.sy-ann-point-emoji .sy-ann-point-core{border-radius:50%;background:rgba(255,255,255,.96);border:2px solid currentColor;box-sizing:border-box;font-size:calc(var(--sy-ann-point-size,24px) * .58)!important;line-height:1;font-family:"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;}
.sy-ann-point-emoji .sy-ann-point-core svg{display:none;}
.sy-ann-point-name{display:none;position:absolute;left:calc(var(--sy-ann-point-size,24px) + 2px);top:50%;transform:translateY(-50%);max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 7px;border-radius:6px;border:1px solid rgba(15,23,42,.1);background:rgba(255,255,255,.97);color:#1f2937;font-size:12px;font-weight:500;line-height:1.5;box-shadow:0 2px 8px rgba(15,23,42,.18);opacity:calc(.4 + var(--sy-ann-point-opacity,1) * .6);}
.sy-ann-point-named .sy-ann-point-name{display:block;}
.sy-ann-point[data-draft="1"] .sy-ann-point-name{opacity:calc(.3 + var(--sy-ann-point-opacity,1) * .6);}
.sy-ann-point:hover .sy-ann-point-name{z-index:2147483643;max-width:240px;box-shadow:0 4px 14px rgba(15,23,42,.24);}
@keyframes syAnnPointFlash{0%{transform:translate(-50%,-50%) scale(1);filter:brightness(1);}35%{transform:translate(-50%,-50%) scale(1.45);filter:brightness(1.2);}100%{transform:translate(-50%,-50%) scale(1);filter:brightness(1);}}
.sy-ann-point.sy-ann-flash{animation:syAnnPointFlash .8s ease-out 2!important;}
html.sy-ann-hl-hidden .sy-ann-point{display:none!important;}
`;

export class AnnotationController {
    /** 本会话已加载的页面标注缓存（urlKey → 标注列表），供点击弹框快速取用 */
    private pageCache = new Map<string, AnnItem[]>();
    private popupUrl: string | null = null;
    /** urlKey → webview，供元数据变更后回刷页内高亮/小字 */
    private webviews = new Map<string, IWebviewTag>();
    /** 标注 id → 浮动窗（复用，避免悬浮/点击重复弹窗） */
    private floatWins = new Map<string, any>();
    private floatChannel: BroadcastChannel | null = null;
    /** 尚未保存的位置标注草稿（右键创建 → 弹窗编辑 → 保存/取消） */
    private pointDrafts = new Map<string, {
        id: string;
        url: string;
        urlKey: string;
        title: string;
        webview: IWebviewTag;
        item: AnnItem;
        transferred?: boolean;
        saved?: boolean;
    }>();

    constructor(
        private store: AnnotationStore,
        private i18n: Record<string, string>,
        private getSettings: () => BrowserSettings,
        /** 列表浮动窗「跳转」目标页签不存在/已导航走时，整页打开 url#syann=id 的兜底 */
        private openLink?: (url: string) => void,
    ) {
        // 轻量浮动窗（独立 OS 窗）经 BroadcastChannel 回传颜色/标签/编辑/保存批注/移动请求
        try {
            this.floatChannel = new BroadcastChannel("sy-ann-float");
            this.floatChannel.onmessage = (ev: MessageEvent) => {
                const m: any = ev.data;
                if (!m) return;
                if (m.type === "meta" && m.id) void this.applyMeta({ id: m.id, color: m.color, tags: m.tags });
                else if (m.type === "edit" && m.id) void this.openEditById(String(m.id));
                else if (m.type === "goto" && m.id) this.gotoAnnotation(String(m.id), String(m.url || ""));
                else if (m.type === "createPage") this.createPageFromFloat(String(m.url || ""));
                else if (m.type === "recapture" && m.id) {
                    const f = this.findItem(String(m.id));
                    const wv = f ? this.webviews.get(f.urlKey) : null;
                    if (wv) this.beginCapture(wv, String(m.id));
                }
                else if (m.type === "reanchorSel" && m.id) {
                    const f = this.findItem(String(m.id));
                    const wv = f ? this.webviews.get(f.urlKey) : null;
                    if (wv) this.beginReanchor(wv, String(m.id));
                }
                else if (m.type === "openDoc") void this.openDoc(String(m.url || ""));
                else if (m.type === "openTab" && m.data) {
                    const did = String(m.id || "");
                    if (this.pointDrafts.has(did)) this.pointDrafts.get(did)!.transferred = true;
                    this.closeFloatById(did);
                    void openAnnPopupTab((window as any).browserPlugin, m.data);
                }
                else if (m.type === "openWindow" && m.data) {
                    const did = String(m.id || "");
                    if (this.pointDrafts.has(did)) this.pointDrafts.get(did)!.transferred = true;
                    this.closeFloatById(did);
                    void openAnnPopupWindow((window as any).browserPlugin, m.data);
                }
                else if (m.type === "pointDraft" && m.id) {
                    const draft = this.pointDrafts.get(String(m.id));
                    if (draft) {
                        const patch = m.patch || m;
                        if (patch.name !== undefined) draft.item.name = sanitizeAnnName(patch.name);
                        if (patch.note !== undefined) draft.item.note = String(patch.note || "");
                        if (patch.color !== undefined) draft.item.color = normalizeAnnColor(patch.color);
                        if (patch.shape !== undefined) draft.item.shape = normalizePointShape(patch.shape);
                        if (patch.emoji !== undefined) draft.item.emoji = sanitizeAnnEmoji(patch.emoji);
                        if (patch.size !== undefined) draft.item.size = normalizePointSize(patch.size);
                        if (patch.opacity !== undefined) draft.item.opacity = normalizePointOpacity(patch.opacity);
                        if (patch.showName !== undefined) draft.item.showName = patch.showName !== false;
                        if (patch.tags !== undefined) draft.item.tags = sanitizeAnnTags(patch.tags);
                        this.updateDraftMarker(draft);
                    }
                }
                else if (m.type === "savePoint" && m.id) void this.savePointDraft(String(m.id), m);
                else if (m.type === "updatePoint" && m.id) void this.updatePointMeta(String(m.id), m);
                else if (m.type === "cancelPoint" && m.id) {
                    const id = String(m.id);
                    this.removePointDraft(id);
                    this.closeFloatById(id);
                }
                else if (m.type === "saveNote" && m.id) void this.saveNoteFromFloat(String(m.id), String(m.note ?? ""));
                else if (m.type === "removeDisplay" && m.id) {
                    // 浮动窗「取消标注 / 取消小字」：复用页内气泡的显示层取消逻辑
                    const found = this.findItem(String(m.id));
                    const wv = found ? this.webviews.get(found.urlKey) : null;
                    const kind = m.kind === "inline" ? "inline" : "hl";
                    if (!wv) {
                        this.floatChannel?.postMessage({ type: "displayOff", id: String(m.id), kind, ok: false });
                    } else {
                        void this.setDisplayOff(wv, found!.urlKey, { kind, id: String(m.id) })
                            .then(() => this.floatChannel?.postMessage({ type: "displayOff", id: String(m.id), kind, ok: true }))
                            .catch(() => this.floatChannel?.postMessage({ type: "displayOff", id: String(m.id), kind, ok: false }));
                    }
                }
                else if (m.id && (m.type === "pin" || m.type === "hide" || m.type === "resize" || m.type === "move" || m.type === "close")) {
                    const wid = String(m.id);
                    const w = this.floatWins.get(wid);
                    // 草稿窗口被关闭（X / 取消）：同步撤掉页内草稿点
                    if (m.type === "close" && this.pointDrafts.has(wid) && !this.pointDrafts.get(wid)!.saved) {
                        this.removePointDraft(wid);
                    }
                    if (!w || w.isDestroyed()) return;
                    // 固定状态记在宿主侧：已固定的窗口一律忽略 hide 请求（弹窗侧调度失误的双保险）
                    if (m.type === "pin") { (w as any).__syPinned = !!m.value; w.setAlwaysOnTop(!!m.value); }
                    else if (m.type === "hide") { if (!(w as any).__syPinned) w.hide(); }
                    else if (m.type === "resize") w.setSize(Number(m.w) || 380, Number(m.h) || 340);
                    else if (m.type === "move") {
                        // 标题栏手动拖动（弹窗侧 pointer capture + rAF 节流）
                        const nx = Number(m.x), ny = Number(m.y);
                        if (Number.isFinite(nx) && Number.isFinite(ny)) w.setPosition(nx, ny);
                    }
                    else if (m.type === "close") w.close();
                }
            };
        } catch {}
    }

    /** 复制到页签/新窗口后关闭原浮动窗；固定状态一起清掉 */
    private closeFloatById(id: string): void {
        if (!id) return;
        const win = this.floatWins.get(id);
        if (win && !win.isDestroyed?.()) {
            try {
                win.close();
            } catch {
                // ignore
            }
        }
        this.floatWins.delete(id);
    }

    /** 跨页缓存按 id 找标注项及其 urlKey */
    private findItem(id: string): { urlKey: string; item: AnnItem } | null {
        for (const [urlKey, items] of this.pageCache) {
            const item = items.find((i) => i.id === id);
            if (item) return { urlKey, item };
        }
        return null;
    }

    /** 统一序列化 custom-syann，避免改颜色/标签/批注时丢失 rect/point 等扩展字段 */
    private annJson(urlKey: string, item: AnnItem): string {
        const base: Record<string, any> = {
            id: item.id,
            url: urlKey,
            quote: item.quote || "",
            prefix: item.prefix || "",
            suffix: item.suffix || "",
            created: item.created,
            noteId: item.noteId,
            color: normalizeAnnColor(item.color),
            tags: sanitizeAnnTags(item.tags),
            hl: item.hlOff !== true,
            inline: item.inlineOff !== true,
        };
        if (item.kind === "rect") {
            base.kind = "rect";
            if (item.rect) {
                base.rect = {
                    x: Math.round(item.rect.x), y: Math.round(item.rect.y),
                    w: Math.round(item.rect.w), h: Math.round(item.rect.h),
                };
            }
            base.shot = item.shot || "";
        } else if (item.kind === "point") {
            base.kind = "point";
            if (item.pos) base.pos = { x: Math.round(item.pos.x), y: Math.round(item.pos.y) };
            base.shape = normalizePointShape(item.shape);
            base.emoji = sanitizeAnnEmoji(item.emoji);
            base.name = sanitizeAnnName(item.name);
            base.size = normalizePointSize(item.size);
            base.opacity = normalizePointOpacity(item.opacity);
            base.showName = item.showName !== false;
        }
        return JSON.stringify(base);
    }

    /** 位置标注在标注文档锚点里的正文（不含列表前缀；更新直接写列表项子段落） */
    private pointAnchorContent(urlKey: string, item: AnnItem): string {
        const name = sanitizeAnnName(item.name) || "位置标注";
        const emoji = sanitizeAnnEmoji(item.emoji);
        const prefix = emoji ? emoji + " " : "📍 ";
        return prefix + "[" + escMd(name) + "](" + urlKey + "#syann=" + item.id + ") · " + stampOf(item.created || Date.now());
    }

    /**
     * 把文本写入块（批注块 / 锚点块共用）。
     * 列表项（i）不能直接 updateBlock("- ...")：思源会按列表语法重建并抛
     * invalid block structure（NodeList cannot contain NodeParagraph），也会吞掉
     * 嵌套子列表。这里改为定位/创建列表项自己的子段落，只更新该段落。
     */
    private async writeNoteBlock(blockId: string, text: string): Promise<void> {
        if (!blockId) return;
        const clean = String(text || "").replace(/\r/g, "").trim();
        const md = clean.replace(/\n/g, "  \n");
        const data = clean ? md : " ";
        let targetId = blockId;
        try {
            const kids: any = await fetchSyncPost("/api/block/getChildBlocks", { id: blockId });
            const pChild = (Array.isArray(kids?.data) ? kids.data : []).find((k: any) => k?.type === "p" && k?.id);
            if (pChild?.id) targetId = String(pChild.id);
            else if (Array.isArray(kids?.data) && kids.data.length) {
                // 列表项存在但没有段落子块（异常/极旧数据）：补一个段落再写
                await fetchSyncPost("/api/block/appendBlock", {
                    parentID: blockId, dataType: "markdown", data,
                });
                return;
            }
        } catch {
            // 查询失败时按原块尝试更新
        }
        const r: any = await fetchSyncPost("/api/block/updateBlock", { id: targetId, dataType: "markdown", data });
        if (r?.code !== 0) throw new Error(r?.msg || "updateBlock failed");
    }

    /** 移除位置标注草稿（页内草稿点 + 内存记录） */
    private removePointDraft(id: string): void {
        const draft = this.pointDrafts.get(id);
        if (!draft) return;
        this.pointDrafts.delete(id);
        safeWebviewExec(draft.webview,
            "window.__syAnnPointDraftRemove && window.__syAnnPointDraftRemove(" + JSON.stringify(id) + ");"
        ).catch(() => {});
    }

    /** 把草稿当前样式同步到页内草稿点（名称/颜色/形状/Emoji 实时预览） */
    private updateDraftMarker(draft: { id: string; item: AnnItem; webview: IWebviewTag }): void {
        const patch = {
            name: sanitizeAnnName(draft.item.name),
            color: normalizeAnnColor(draft.item.color),
            shape: normalizePointShape(draft.item.shape),
            emoji: sanitizeAnnEmoji(draft.item.emoji),
            size: normalizePointSize(draft.item.size),
            opacity: normalizePointOpacity(draft.item.opacity),
            showName: draft.item.showName !== false,
        };
        safeWebviewExec(draft.webview,
            "window.__syAnnPointDraftPatch && window.__syAnnPointDraftPatch(" + JSON.stringify(draft.id) + "," + JSON.stringify(patch) + ");"
        ).catch(() => {});
    }

    /** 页内小窗/浮动窗改颜色或标签 → 持久化到锚点 custom-syann 并回刷页内 */
    async applyMeta(payload: { id?: string; color?: string; tags?: string[] }): Promise<void> {
        try {
            const found = this.findItem(String(payload?.id || ""));
            if (!found) return;
            const { urlKey, item } = found;
            if (payload.color) item.color = normalizeAnnColor(payload.color);
            if (Array.isArray(payload.tags)) item.tags = sanitizeAnnTags(payload.tags);
            const page = this.store.find(urlKey);
            if (!page?.docId || !item.anchorBlockId) return;
            const json = this.annJson(urlKey, item);
            await fetchSyncPost("/api/attr/setBlockAttrs", { id: item.anchorBlockId!, attrs: { "custom-syann": json } });
            const wv = this.webviews.get(urlKey);
            if (wv) {
                safeWebviewExec(wv,"window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
            }
        } catch (e) {
            console.warn("[browser-plugin] annotation applyMeta failed:", e);
        }
    }

    /** 浮动窗「在思源编辑」：按 id 找批注块开原生 protyle 窗 */
    async openEditById(id: string): Promise<void> {
        const found = this.findItem(id);
        if (!found?.item.noteId) return;
        try {
            openWindow({ doc: { id: found.item.noteId }, width: 560, height: 480, alwaysOnTop: true });
        } catch (e) {
            console.warn("[browser-plugin] annotation openEdit failed:", e);
        }
    }

    /**
     * 悬浮弹窗「简单编辑」：批注文本就地编辑，写回思源批注块并同步页内小字。
     * 新结构批注块是嵌套列表项（必须用列表语法更新）；旧结构页面级锚点=段落本身；
     * 清空批注 = 恢复创建时的占位空块。
     */
    private async saveNoteFromFloat(id: string, note: string): Promise<void> {
        const ack = (ok: boolean, text?: string) => this.floatChannel?.postMessage({ type: "noteSaved", id, ok, note: text });
        try {
            const found = this.findItem(id);
            if (!found) { ack(false); return; }
            const { urlKey, item } = found;
            const text = String(note || "").replace(/\r/g, "").trim();
            const target = item.noteId || (!item.quote ? item.anchorBlockId || "" : "");
            if (!target) {
                showMessage(this.i18n.annotationNoDoc || "该标注缺少批注块，请在思源中编辑", 3000, "error");
                ack(false);
                return;
            }
            await this.writeNoteBlock(target, text);
            item.note = text;
            ack(true, text);
            const wv = this.webviews.get(urlKey);
            if (wv) {
                safeWebviewExec(wv,"window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
            }
        } catch (e) {
            console.warn("[browser-plugin] annotation saveNote failed:", e);
            showMessage((this.i18n.annotationFailed || "保存批注失败") + ": " + (e as any)?.message, 3000, "error");
            ack(false);
        }
    }

    /** 点击高亮 → 轻量浮动窗（独立 OS 窗：快、可多开、可拖出思源边界、可固定） */
    async openFloat(webview: IWebviewTag, url: string, payload: { id?: string; x?: number; y?: number; hover?: boolean }): Promise<void> {
        try {
            const urlKey = AnnotationStore.normalizeKey(url);
            this.webviews.set(urlKey, webview);
            let found = this.findItem(String(payload?.id || ""));
            if (!found) {
                // 缓存缺失兜底（跨页缓存被清/页签换 URL 后的旧 id）：从标注文档重拉
                const page = this.store.find(urlKey);
                if (page?.docId) {
                    const items = await this.fetchAnnotations(page.docId);
                    this.pageCache.set(urlKey, items);
                    found = this.findItem(String(payload?.id || ""));
                }
            }
            const item = found?.item;
            if (!item) return;
            const isPoint = item.kind === "point";
            // 设置开关关闭悬浮弹窗：位置标注仍需允许点击编辑/新建；文字/框选标注悬停静默跳过、点击提示
            if (!isPoint && this.getSettings().showAnnFloat === false) {
                if (!payload?.hover) showMessage(this.i18n.showAnnFloatOff || "批注悬浮弹窗已在设置中关闭", 2500, "info");
                return;
            }
            const data = {
                id: item.id, quote: item.quote, note: item.note,
                color: normalizeAnnColor(item.color), tags: sanitizeAnnTags(item.tags), url,
                kind: item.kind || "text", shot: item.shot || "",
                hlOff: item.hlOff === true, inlineOff: item.inlineOff === true,
                shape: normalizePointShape(item.shape), emoji: sanitizeAnnEmoji(item.emoji),
                name: sanitizeAnnName(item.name), size: normalizePointSize(item.size),
                opacity: normalizePointOpacity(item.opacity),
                showName: item.showName !== false,
                pos: item.pos || null, draft: false,
                hover: isPoint ? false : !!payload?.hover,
            };
            const remote = (window as any).require?.("@electron/remote");
            if (!remote?.BrowserWindow) return;
            // 光标处屏幕坐标（guest 视口坐标 + webview 偏移 + 宿主窗口屏幕位置）
            const winW = isPoint ? 420 : 380;
            const winH = isPoint ? Math.min(720, Math.max(520, (window.screen.availHeight || 1080) - 40)) : 340;
            const wr = webview.getBoundingClientRect();
            const sx = Math.max(0, Math.min(Math.round(window.screenX + wr.left + (payload?.x || 0) + 12), Math.max(0, (window.screen.availWidth || 1920) - winW - 8)));
            const sy = Math.max(0, Math.min(Math.round(window.screenY + wr.top + (payload?.y || 0) + 12), Math.max(0, (window.screen.availHeight || 1080) - winH - 8)));
            const exist = this.floatWins.get(item.id);
            if (exist && !exist.isDestroyed()) {
                // 已固定的窗口不再下发 autohide 状态（保持 pinned 语义，防止被 hover 重触发改回自动收起）
                if (!isPoint && !(exist as any).__syPinned) {
                    exist.__syAutoHide = !!payload?.hover;
                    this.floatChannel?.postMessage({ type: "autohide", id: item.id, value: !!payload?.hover });
                }
                exist.setPosition(sx, sy);
                exist.show();
                exist.focus();
                return;
            }
            const base = window.location.origin + "/plugins/" + ((window as any).browserPlugin?.name || "siyuan-virtual-tree") + "/";
            const win = new remote.BrowserWindow({
                width: winW, height: winH, x: sx, y: sy,
                frame: true, titleBarStyle: "hidden", resizable: false,
                alwaysOnTop: false, skipTaskbar: true,
                webPreferences: { nodeIntegration: true, contextIsolation: false },
            });
            win.__syAutoHide = isPoint ? false : !!payload?.hover;
            this.floatWins.set(item.id, win);
            win.on("closed", () => this.floatWins.delete(item.id));
            win.on("move", () => {
                clearTimeout(win.__syMoveT);
                win.__syMoveT = setTimeout(() => this.floatChannel?.postMessage({ type: "dragend", id: item.id }), 400);
            });
            win.loadURL(base + "annotation-popup.html#" + encodeURIComponent(JSON.stringify(data)));
        } catch (e) {
            console.warn("[browser-plugin] annotation openFloat failed:", e);
        }
    }

    /** 右键「在此处添加位置标注」：在右键点生成页内草稿点并弹出标注窗口 */
    async beginPointAnnotation(webview: IWebviewTag, url: string, title: string, clientX: number, clientY: number): Promise<void> {
        try {
            if (!isAnnotatablePageUrl(url)) return;
            if (!this.getSettings().annotationNotebook) {
                showMessage(this.i18n.annotationNotebookRequired || "请先在插件设置中选择标注保存笔记本", 4000, "error");
                return;
            }
            const urlKey = AnnotationStore.normalizeKey(url);
            this.webviews.set(urlKey, webview);
            const now = Date.now();
            const draftId = "draft-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
            const seed = {
                id: draftId, clientX: Math.round(Number(clientX) || 0), clientY: Math.round(Number(clientY) || 0),
                color: "yellow", shape: "circle", emoji: "", name: "", size: ANN_POINT_SIZE_DEFAULT,
                opacity: ANN_POINT_OPACITY_DEFAULT, showName: true,
            };
            const runDraftStart = async (): Promise<any> => {
                try {
                    return await safeWebviewExec(webview,
                        "(function(){ return window.__syAnnPointDraftStart ? window.__syAnnPointDraftStart(" + JSON.stringify(seed) + ") : null; })()"
                    );
                } catch (e) {
                    console.warn("[browser-plugin] annotation point draft start failed:", e);
                    return null;
                }
            };
            let pos: any = await runDraftStart();
            if (!pos) {
                // 兜底：页面加载早于标注脚本注入（热重载/本地 file:// 页面/恢复的旧页签）时，
                // 在点击位置标注这一刻补注入一次脚本再重试，避免只提示笼统的「标注失败」。
                console.warn("[browser-plugin] annotation point draft missing, re-injecting page script");
                await this.onPageReady(webview, url, title);
                pos = await runDraftStart();
            }
            if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y))) {
                console.warn("[browser-plugin] annotation point draft failed: script unavailable or no position returned", { url });
                showMessage(this.i18n.annotationFailed || "标注失败", 3000, "error");
                return;
            }
            const item: AnnItem = {
                id: draftId, kind: "point", quote: "", prefix: "", suffix: "", note: "",
                created: now, color: "yellow", tags: [], shape: "circle", emoji: "", name: "",
                size: ANN_POINT_SIZE_DEFAULT, opacity: ANN_POINT_OPACITY_DEFAULT, showName: true,
                pos: { x: Math.round(Number(pos.x)), y: Math.round(Number(pos.y)) },
            };
            this.pointDrafts.set(draftId, { id: draftId, url, urlKey, title, webview, item });
            const remote = (window as any).require?.("@electron/remote");
            if (!remote?.BrowserWindow) {
                this.removePointDraft(draftId);
                return;
            }
            const data = {
                id: draftId, url, kind: "point", draft: true, quote: "", note: "",
                color: "yellow", shape: "circle", emoji: "", name: "", tags: [],
                size: ANN_POINT_SIZE_DEFAULT, opacity: ANN_POINT_OPACITY_DEFAULT, showName: true,
                pos: item.pos, x: seed.clientX, y: seed.clientY,
            };
            const winW = 420;
            const winH = Math.min(720, Math.max(520, (window.screen.availHeight || 1080) - 40));
            const wr = webview.getBoundingClientRect();
            const sx = Math.max(0, Math.min(Math.round(window.screenX + wr.left + seed.clientX + 14), Math.max(0, (window.screen.availWidth || 1920) - winW - 8)));
            const sy = Math.max(0, Math.min(Math.round(window.screenY + wr.top + seed.clientY + 12), Math.max(0, (window.screen.availHeight || 1080) - winH - 8)));
            const base = window.location.origin + "/plugins/" + ((window as any).browserPlugin?.name || "siyuan-virtual-tree") + "/";
            const win = new remote.BrowserWindow({
                width: winW, height: winH, x: sx, y: sy,
                frame: true, titleBarStyle: "hidden", resizable: false,
                alwaysOnTop: false, skipTaskbar: true,
                webPreferences: { nodeIntegration: true, contextIsolation: false },
            });
            win.__syAutoHide = false;
            this.floatWins.set(draftId, win);
            win.on("closed", () => {
                this.floatWins.delete(draftId);
                const d = this.pointDrafts.get(draftId);
                if (d && !d.saved && !d.transferred) this.removePointDraft(draftId);
            });
            win.loadURL(base + "annotation-popup.html#" + encodeURIComponent(JSON.stringify(data)));
        } catch (e: any) {
            console.warn("[browser-plugin] annotation beginPoint failed:", e);
            showMessage((this.i18n.annotationFailed || "标注失败") + ": " + (e?.message || e), 3500, "error");
        }
    }

    /** 右键位置标注圆点「拖动」：页内脚本进入拖动模式（跟随指针，点击放下 / Esc 取消） */
    async beginPointDrag(webview: IWebviewTag, id: string): Promise<void> {
        const key = String(id || "");
        if (!key) return;
        try {
            const ok = await safeWebviewExec(
                webview,
                "(function(){ return window.__syAnnPointDragStart ? window.__syAnnPointDragStart(" + JSON.stringify(key) + ") : false; })()"
            );
            if (!ok) {
                showMessage(this.i18n.annotationPointDragFailed || "无法拖动该位置标注，请刷新页面后重试", 2500, "error");
            }
        } catch (e: any) {
            console.warn("[browser-plugin] annotation beginPointDrag failed:", e);
        }
    }

    /** 拖动落点后保存位置标注新坐标（写回锚点 custom-syann 并回刷页内圆点） */
    async movePointAnnotation(webview: IWebviewTag, url: string, id: string, pos?: { x: number; y: number }): Promise<void> {
        const key = String(id || "");
        const x = Number(pos?.x), y = Number(pos?.y);
        if (!key || !Number.isFinite(x) || !Number.isFinite(y)) return;
        let found = this.findItem(key);
        if (!found) {
            try {
                const urlKey = AnnotationStore.normalizeKey(url);
                this.webviews.set(urlKey, webview);
                const page = this.store.find(urlKey);
                if (page?.docId) {
                    const items = await this.fetchAnnotations(page.docId);
                    this.pageCache.set(urlKey, items);
                    found = this.findItem(key);
                }
            } catch {}
        }
        if (!found || found.item.kind !== "point") return;
        const { urlKey, item } = found;
        const prev = item.pos ? { ...item.pos } : null;
        const nextPos = { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
        item.pos = nextPos;
        try {
            if (!item.anchorBlockId) throw new Error("找不到位置标注锚点");
            const r: any = await fetchSyncPost("/api/attr/setBlockAttrs", {
                id: item.anchorBlockId, attrs: { "custom-syann": this.annJson(urlKey, item) },
            });
            if (r?.code !== 0) throw new Error(r?.msg || "setBlockAttrs failed");
            const wv = webview || this.webviews.get(urlKey);
            if (wv) {
                await safeWebviewExec(wv, "window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
            }
            showMessage(this.i18n.annotationPointMoved || "位置已更新", 1600, "info");
        } catch (e: any) {
            if (prev) item.pos = prev;
            const wv = webview || this.webviews.get(urlKey);
            if (wv) {
                safeWebviewExec(wv, "window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
            }
            console.warn("[browser-plugin] annotation movePoint failed:", e);
            showMessage((this.i18n.annotationPointMoveFailed || "保存位置失败") + ": " + (e?.message || e), 3000, "error");
        }
    }

    /** 保存位置标注草稿（标注窗口点保存） */
    private async savePointDraft(id: string, payload: AnnPointPayload): Promise<void> {
        const ack = (ok: boolean, error?: string, item?: AnnItem) =>
            this.floatChannel?.postMessage({ type: "pointSaved", id, ok, error, item });
        try {
            const draft = this.pointDrafts.get(id);
            if (!draft) throw new Error("草稿已失效");
            if (draft.saved) return;
            if (!draft.item.pos) throw new Error("标注位置缺失");
            const item = await this.createPointAnnotation(draft.webview, draft.url, draft.title, draft.item.pos, {
                ...payload,
                created: draft.item.created,
            } as any);
            draft.saved = true;
            this.pointDrafts.delete(id);
            await safeWebviewExec(draft.webview,
                "window.__syAnnPointDraftRemove && window.__syAnnPointDraftRemove(" + JSON.stringify(id) + ");"
            ).catch(() => {});
            ack(true, undefined, item);
        } catch (e: any) {
            console.warn("[browser-plugin] annotation savePoint failed:", e);
            ack(false, String(e?.message || e || "保存失败"));
        }
    }

    /** 创建位置标注并落库（草稿保存走这里） */
    private async createPointAnnotation(
        webview: IWebviewTag, url: string, title: string,
        pos: { x: number; y: number },
        payload: AnnPointPayload & { created?: number },
    ): Promise<AnnItem> {
        if (!isAnnotatablePageUrl(url)) throw new Error("仅支持网页或本地 HTML 标注");
        const s = this.getSettings();
        if (!s.annotationNotebook) throw new Error(this.i18n.annotationNotebookRequired || "请先在插件设置中选择标注保存笔记本");
        const x = Number(pos?.x), y = Number(pos?.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("标注位置无效");
        const urlKey = AnnotationStore.normalizeKey(url);
        let page = this.store.find(urlKey);
        if (!page) page = await this.ensurePageDoc(url, urlKey, title, s);
        if (!page) throw new Error("创建标注文档失败");
        await this.ensureDocMetaTop(page.docId, url);
        const now = Number(payload.created) || Date.now();
        const annId = "ann-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
        const name = sanitizeAnnName(payload.name);
        const color = normalizeAnnColor(payload.color);
        const shape = normalizePointShape(payload.shape);
        const emoji = sanitizeAnnEmoji(payload.emoji);
        const size = normalizePointSize(payload.size);
        const opacity = normalizePointOpacity(payload.opacity);
        const showName = payload.showName !== false;
        const tags = sanitizeAnnTags(payload.tags);
        const noteText = String(payload.note || "").replace(/\r/g, "").trim();
        const item: AnnItem = {
            id: annId, kind: "point", quote: "", prefix: "", suffix: "", note: noteText,
            created: now, color, tags, pos: { x: Math.round(x), y: Math.round(y) },
            shape, emoji, name, size, opacity, showName,
        };
        const anchorMd = "- " + this.pointAnchorContent(urlKey, item) + "\n    - （批注）";
        const { anchorId, noteItemId } = await this.insertAnchorBlocks(page.docId, anchorMd);
        if (!noteItemId) throw new Error("未返回批注块 id");
        await this.writeNoteBlock(noteItemId, noteText);
        item.anchorBlockId = anchorId;
        item.noteId = noteItemId;
        const r: any = await fetchSyncPost("/api/attr/setBlockAttrs", { id: anchorId, attrs: { "custom-syann": this.annJson(urlKey, item) } });
        if (r?.code !== 0) throw new Error(r?.msg || "setBlockAttrs failed");
        await this.store.upsert(urlKey, page);
        const cached = this.pageCache.get(urlKey) || [];
        cached.push(item);
        this.pageCache.set(urlKey, cached);
        safeWebviewExec(webview,"window.__syAnnApply && window.__syAnnApply(" + JSON.stringify([item]) + ");").catch(() => {});
        showMessage(this.i18n.annotationPointCreated || "已添加位置标注", 2000, "info");
        return item;
    }

    /** 标注窗口保存已有位置标注（名称/批注/颜色/形状/Emoji/标签） */
    private async updatePointMeta(id: string, payload: AnnPointPayload): Promise<void> {
        const ack = (ok: boolean, error?: string, item?: AnnItem) =>
            this.floatChannel?.postMessage({ type: "pointUpdated", id, ok, error, item });
        try {
            const found = this.findItem(id);
            if (!found || found.item.kind !== "point") throw new Error("找不到位置标注");
            const anchorId = found.item.anchorBlockId;
            if (!anchorId) throw new Error("找不到位置标注");
            const { urlKey, item } = found;
            const next: AnnItem = {
                ...item,
                name: sanitizeAnnName(payload.name),
                note: String(payload.note || "").replace(/\r/g, "").trim(),
                color: normalizeAnnColor(payload.color),
                shape: normalizePointShape(payload.shape),
                emoji: sanitizeAnnEmoji(payload.emoji),
                size: normalizePointSize(payload.size),
                opacity: normalizePointOpacity(payload.opacity),
                showName: payload.showName !== false,
                tags: sanitizeAnnTags(payload.tags),
            };
            if (next.noteId) await this.writeNoteBlock(next.noteId, next.note);
            await this.writeNoteBlock(anchorId, this.pointAnchorContent(urlKey, next));
            const r: any = await fetchSyncPost("/api/attr/setBlockAttrs", {
                id: anchorId, attrs: { "custom-syann": this.annJson(urlKey, next) },
            });
            if (r?.code !== 0) throw new Error(r?.msg || "setBlockAttrs failed");
            item.name = next.name;
            item.note = next.note;
            item.color = next.color;
            item.shape = next.shape;
            item.emoji = next.emoji;
            item.size = next.size;
            item.opacity = next.opacity;
            item.showName = next.showName;
            item.tags = next.tags;
            const wv = this.webviews.get(urlKey);
            if (wv) {
                await safeWebviewExec(wv,"window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
            }
            ack(true, undefined, item);
        } catch (e: any) {
            console.warn("[browser-plugin] annotation updatePoint failed:", e);
            ack(false, String(e?.message || e || "保存失败"));
        }
    }

    /** 鼠标离开高亮 → 通知悬浮浮动窗（未固定且鼠标不在窗内时自动收起） */
    notifyMarkLeave(id: string): void {
        this.floatChannel?.postMessage({ type: "markleave", id });
    }

    /** 地址栏 ✎ 菜单「本页标注列表」→ 轻量浮动窗列出本页全部标注（可固定、点条目跳转） */
    async openListFloat(webview: IWebviewTag, url: string): Promise<void> {
        try {
            if (!isAnnotatablePageUrl(url)) return;
            const urlKey = AnnotationStore.normalizeKey(url);
            this.webviews.set(urlKey, webview);
            let items = this.pageCache.get(urlKey);
            const page = this.store.find(urlKey);
            if (!items && page?.docId) items = await this.fetchAnnotations(page.docId);
            const listKey = "list:" + urlKey;
            const data = {
                mode: "list", url, listKey,
                items: (items || []).map((i) => ({
                    id: i.id, quote: i.quote, note: i.note,
                    color: normalizeAnnColor(i.color), tags: sanitizeAnnTags(i.tags),
                    kind: i.kind || "text", name: sanitizeAnnName(i.name),
                    shape: normalizePointShape(i.shape), emoji: sanitizeAnnEmoji(i.emoji),
                    size: normalizePointSize(i.size), opacity: normalizePointOpacity(i.opacity),
                    showName: i.showName !== false,
                    pos: i.pos || null,
                })),
            };
            const remote = (window as any).require?.("@electron/remote");
            if (!remote?.BrowserWindow) return;
            const exist = this.floatWins.get(listKey);
            if (exist && !exist.isDestroyed()) {
                exist.show();
                exist.focus();
                return;
            }
            const base = window.location.origin + "/plugins/" + ((window as any).browserPlugin?.name || "siyuan-virtual-tree") + "/";
            const win = new remote.BrowserWindow({
                width: 400, height: 440, frame: true, titleBarStyle: "hidden", resizable: false, skipTaskbar: true,
                webPreferences: { nodeIntegration: true, contextIsolation: false },
            });
            this.floatWins.set(listKey, win);
            win.on("closed", () => this.floatWins.delete(listKey));
            win.on("move", () => {
                clearTimeout(win.__syMoveT);
                win.__syMoveT = setTimeout(() => this.floatChannel?.postMessage({ type: "dragend", id: listKey }), 400);
            });
            win.loadURL(base + "annotation-popup.html#" + encodeURIComponent(JSON.stringify(data)));
        } catch (e) {
            console.warn("[browser-plugin] annotation openListFloat failed:", e);
        }
    }

    /** 设置开关变更后回刷各页内小字显隐（show 显式传新鲜值，避免缓存 settings 滞后） */
    applyInlineVisibility(show?: boolean): void {
        const v = show === undefined ? !!this.getSettings().showAnnInline : !!show;
        for (const wv of this.webviews.values()) {
            safeWebviewExec(wv,"window.__syAnnSetInlineVisible && window.__syAnnSetInlineVisible(" + JSON.stringify(v) + ");").catch(() => {});
        }
    }

    /**
     * 隐藏/显示当前页全部标注高亮（仅显示层，不改锚点属性、不删标注文档）。
     * 页面脚本用 html.sy-ann-hl-hidden 兜住动态新增的高亮；框选矩形一并隐藏。
     */
    async toggleHighlights(webview: IWebviewTag, show?: boolean): Promise<boolean> {
        const expr = show === undefined
            ? "(function(){var d=document.documentElement;return !!(d&&d.classList.toggle('sy-ann-hl-hidden'));})()"
            : "(function(){var d=document.documentElement;if(d)d.classList.toggle('sy-ann-hl-hidden',!" + JSON.stringify(!!show) + ");return !!" + JSON.stringify(!show) + ";})()";
        try {
            return !!(await safeWebviewExec(webview,expr));
        } catch (e) {
            console.warn("[browser-plugin] toggleHighlights failed:", e);
            return false;
        }
    }

    /** 设置开关变更后回刷各页内选区气泡显隐（show 显式传新鲜值） */
    applyBubbleVisibility(show?: boolean): void {
        const v = show === undefined ? this.getSettings().showAnnBubble !== false : !!show;
        for (const wv of this.webviews.values()) {
            safeWebviewExec(wv,"window.__syAnnSetBubbleVisible && window.__syAnnSetBubbleVisible(" + JSON.stringify(v) + ");").catch(() => {});
        }
    }

    /** 设置开关变更后回刷各页内选区气泡「取消高亮/小字」按钮显隐 */
    applyRemoveVisibility(show?: boolean): void {
        const v = show === undefined ? this.getSettings().showAnnRemove !== false : !!show;
        for (const wv of this.webviews.values()) {
            safeWebviewExec(wv,"window.__syAnnSetRemoveVisible && window.__syAnnSetRemoveVisible(" + JSON.stringify(v) + ");").catch(() => {});
        }
    }

    /**
     * 取消标注（页内显示层面，标注文档与块保留）：kind=hl 取消高亮 / inline 取消批注小字。
     * 状态持久化在锚点 custom-syann 的 hl/inline 字段，重开页面 fetchAnnotations 带回后不再恢复对应显示。
     * 命中优先级：页内给出的高亮 id > quote+前后文精确匹配 > 仅 quote 唯一匹配（多条同文匹配则提示用户点高亮）。
     */
    async setDisplayOff(webview: IWebviewTag, url: string, payload: { kind?: string; id?: string; quote?: string; prefix?: string; suffix?: string }): Promise<void> {
        const i18n = this.i18n;
        try {
            const urlKey = AnnotationStore.normalizeKey(url);
            let items = this.pageCache.get(urlKey);
            if (!items) {
                const page = this.store.find(urlKey);
                if (page?.docId) {
                    items = await this.fetchAnnotations(page.docId);
                    this.pageCache.set(urlKey, items);
                }
            }
            if (!items || !items.length) {
                showMessage(i18n.annotationRemoveNone || "该选区没有已保存的标注", 3000, "info");
                return;
            }
            let target: AnnItem | undefined;
            const wantId = String(payload?.id || "");
            if (wantId) target = items.find((i) => i.id === wantId);
            if (!target) {
                const quote = String(payload?.quote || "").replace(/\s+/g, " ").trim();
                const pre = String(payload?.prefix || "").replace(/\s+/g, " ").trim();
                const suf = String(payload?.suffix || "").replace(/\s+/g, " ").trim();
                const byQuote = items.filter((i) => i.quote === quote);
                if (byQuote.length === 1) target = byQuote[0];
                else if (byQuote.length > 1) {
                    target = byQuote.find((i) => (i.prefix || "") === pre && (i.suffix || "") === suf);
                    if (!target) {
                        showMessage(i18n.annotationRemoveAmbiguous || "该文字对应多条标注，请点击对应高亮后再取消", 5000, "info");
                        return;
                    }
                }
            }
            if (!target?.anchorBlockId) {
                showMessage(i18n.annotationRemoveNone || "该选区没有已保存的标注", 3000, "info");
                return;
            }
            const t = target;
            const unHl = payload?.kind !== "inline";
            const newHlOff = unHl ? true : t.hlOff === true;
            const newInlineOff = unHl ? t.inlineOff === true : true;
            // 显示层状态写回锚点属性（不删块、不动批注内容）
            t.hlOff = newHlOff;
            t.inlineOff = newInlineOff;
            const json = this.annJson(urlKey, t);
            await fetchSyncPost("/api/attr/setBlockAttrs", { id: t.anchorBlockId!, attrs: { "custom-syann": json } });
            const call = unHl
                ? "window.__syAnnSetMark && window.__syAnnSetMark(" + JSON.stringify(t.id) + ");"
                : "window.__syAnnSetInlineOff && window.__syAnnSetInlineOff(" + JSON.stringify(t.id) + ");";
            safeWebviewExec(webview,call).catch(() => {});
            showMessage(unHl
                ? (i18n.annotationRemovedHl || "已取消高亮（标注文档保留）")
                : (i18n.annotationRemovedInline || "已取消小字"), 2000, "info");
        } catch (e: any) {
            console.warn("[browser-plugin] annotation setDisplayOff failed:", e);
            showMessage((i18n.annotationRemoveFailed || "取消失败") + ": " + (e?.message || e), 4000, "error");
        }
    }

    /** 列表浮动窗点条目 → 页内滚动到对应高亮并闪烁。
     *  页签不在/已导航到别的页面/页内定位失败时，回退整页打开 url#syann=<id>（走 onPageReady 的自动定位流程），不再静默无反应 */
    private gotoAnnotation(id: string, url: string): void {
        const urlKey = AnnotationStore.normalizeKey(url);
        const wv = this.webviews.get(urlKey);
        if (wv) {
            let currentKey = "";
            try { currentKey = AnnotationStore.normalizeKey(String((wv as any).getURL?.() || "")); } catch {}
            // 页签不在前台(offsetParent null)时页内滚动用户看不见,同样走整页打开
            let visible = false;
            try { visible = (wv as any).offsetParent !== null; } catch {}
            if (currentKey === urlKey && visible) {
                try {
                    safeWebviewExec(wv,"window.__syAnnFocused=null; (window.__syAnnFocus && window.__syAnnFocus(" + JSON.stringify(id) + ")) || false")
                        .then((found: any) => {
                            if (!found && this.openLink) this.openLink(url + "#syann=" + id);
                        })
                        .catch(() => { if (this.openLink) this.openLink(url + "#syann=" + id); });
                    return;
                } catch {
                    // guest 失效（重建竞态）走兜底
                }
            }
        }
        if (this.openLink) this.openLink(url + "#syann=" + id);
    }

    /** 列表浮动窗「标注此页」→ 页面级标注 */
    private createPageFromFloat(url: string): void {
        const wv = this.webviews.get(AnnotationStore.normalizeKey(url));
        if (!wv) return;
        const title = String((wv as any).getTitle?.() || "");
        void this.create(wv, url, title, {});
    }

    /** dom-ready 注入页内脚本并恢复本页标注高亮 */
    async onPageReady(webview: IWebviewTag, url: string, title: string): Promise<void> {
        try {
            if (!isAnnotatablePageUrl(url)) return;
            let items: AnnItem[] = [];
            const urlKey = AnnotationStore.normalizeKey(url);
            const page = this.store.find(urlKey);
            if (page?.docId) {
                items = await this.fetchAnnotations(page.docId);
            }
            this.pageCache.set(urlKey, items);
            this.webviews.set(urlKey, webview);
            const script = annotationScriptSource + "\nwindow.__syAnnInit(" + JSON.stringify(items) + "," + JSON.stringify(!!this.getSettings().showAnnInline) + "," + JSON.stringify(this.getSettings().showAnnRemove !== false) + "," + JSON.stringify(this.getSettings().showAnnBubble !== false) + ");";
            // 样式必须先于脚本经 insertCSS 注入（不受页面 meta CSP 限制）；
            // 页内 ensureStyle 只作兜底
            try {
                await webview.insertCSS(ANN_CSS);
            } catch (e) {
                console.warn("[browser-plugin] annotation insertCSS failed:", e);
            }
            await safeWebviewExec(webview,script);
            // 回到页签（如从思源编辑窗切回）时刷新批注文本，内联小字/小窗保持最新
            if (!(webview as any).__syAnnNoteHook) {
                (webview as any).__syAnnNoteHook = true;
                webview.addEventListener("focus", () => void this.refreshNotes(webview));
            }
            // SPA/懒加载正文晚于 dom-ready 渲染：补画几轮（已包裹的标注不会重复包裹）。
            // 慢页面/广告重的站点正文可能 10s 后才就位,给到 16s。
            for (const delay of [2000, 5000, 10000, 16000]) {
                setTimeout(() => {
                    safeWebviewExec(webview,"window.__syAnnRender && window.__syAnnRender()").catch(() => {});
                }, delay);
            }
            // 从标注文档链接跳转而来（url 带 #syann=<id>）：滚动到对应高亮；
            // 高亮渲染时点不定（懒加载），按间隔重试，页内脚本成功后自动置闩。
            // 全部重试后仍未定位（页面内容已变化等）→ 宿主提示,不再无声无息
            const focusId = AnnotationController.extractFocusId(url);
            if (focusId) {
                for (const delay of [600, 1600, 3200, 6500, 10000, 16000, 22000]) {
                    setTimeout(() => {
                        safeWebviewExec(webview,"window.__syAnnFocus && window.__syAnnFocus(" + JSON.stringify(focusId) + ");").catch(() => {});
                    }, delay);
                }
                setTimeout(() => {
                    try {
                        safeWebviewExec(webview,"window.__syAnnFocused === " + JSON.stringify(focusId)).then((ok: any) => {
                            if (!ok) showMessage(this.i18n.annotationJumpFailed || "未能在页面上定位该标注（页面内容可能已变化）", 4000, "info");
                        }).catch(() => {});
                    } catch {}
                }, 24500);
            }
        } catch (e) {
            console.warn("[browser-plugin] annotation inject failed:", e);
        }
    }

    /** 重拉本页批注并刷新页内内联小字/缓存（编辑后切回页签时调用） */
    private async refreshNotes(webview: IWebviewTag): Promise<void> {
        try {
            const url = String((webview as any).getURL?.() || "");
            if (!isAnnotatablePageUrl(url)) return;
            const urlKey = AnnotationStore.normalizeKey(url);
            const page = this.store.find(urlKey);
            if (!page?.docId) return;
            const items = await this.fetchAnnotations(page.docId);
            this.pageCache.set(urlKey, items);
            await safeWebviewExec(webview,"window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify(items) + ");");
        } catch {}
    }

    /** 从 URL 提取标注定位片段（#syann=<标注id>） */
    static extractFocusId(url: string): string {
        const m = /#syann=([\w-]+)/.exec(url || "");
        return m ? m[1] : "";
    }

    /** 创建一条标注（quote 为空 = 页面级标注），落库到思源并回填页内高亮 */
    async create(webview: IWebviewTag, url: string, title: string, payload: AnnCreatePayload): Promise<void> {
        const i18n = this.i18n;
        try {
            if (!isAnnotatablePageUrl(url)) return;
            const s = this.getSettings();
            if (!s.annotationNotebook) {
                showMessage(i18n.annotationNotebookRequired || "请先在插件设置中选择标注保存笔记本", 4000, "error");
                return;
            }
            const urlKey = AnnotationStore.normalizeKey(url);
            const quote = String(payload?.quote || "").replace(/\s+/g, " ").trim().slice(0, 2000);
            let page = this.store.find(urlKey);
            if (!page) {
                page = await this.ensurePageDoc(url, urlKey, title, s);
            }
            if (!page) return;
            // 来源/创建时间必须在首条标注之前
            await this.ensureDocMetaTop(page.docId, url);

            const now = Date.now();
            const annId = "ann-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
            const d = new Date();
            const stamp = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
            // 标注块 = 思源里的链接：点击跳回原网页。
            // - 有选区：引述块，链接带 #syann=<id> 片段，打开网页后自动滚动到标注高亮；
            // - 无选区：页面级标注，块内容即网页链接，点击打开网页。
            const annUrl = url + "#syann=" + annId;
            // 大纲式结构，一次插入两级 markdown（避免插入后查询的竞态）：
            //   - [选中文字](链接)     ← 列表项锚点（custom-syann）
            //       - （批注）          ← 子列表项（noteId，随后清空占位）
            const anchorMd = quote
                ? "- [" + escMd(quote) + "](" + annUrl + ")\n    - （批注）"
                : "- [" + escMd(this.safeTitle(title || url)) + "](" + url + ") - " + stamp + "\n    - （批注）";
            const { anchorId, noteItemId: noteItemBlockId } = await this.insertAnchorBlocks(page.docId, anchorMd);
            // 占位清空（保留空列表项，类似 Logseq 新建 bullet）；
            // 列表项必须用列表语法更新，data:" " 会被内核忽略
            if (noteItemBlockId) {
                try { await this.writeNoteBlock(noteItemBlockId, ""); } catch {}
            }
            const color = String(payload?.color || "yellow");
            const anchorJson = JSON.stringify({
                id: annId,
                url: urlKey,
                quote,
                prefix: String(payload?.prefix || "").slice(0, 60),
                suffix: String(payload?.suffix || "").slice(0, 60),
                created: now,
                noteId: noteItemBlockId,
                color,
                tags: [],
            });
            await fetchSyncPost("/api/attr/setBlockAttrs", { id: anchorId, attrs: { "custom-syann": anchorJson } });
            await this.store.upsert(urlKey, page);
            if (quote) {
                const item: AnnItem = {
                    id: annId,
                    quote,
                    prefix: String(payload?.prefix || "").slice(0, 60),
                    suffix: String(payload?.suffix || "").slice(0, 60),
                    note: "",
                    created: now,
                    noteId: noteItemBlockId || undefined,
                    anchorBlockId: anchorId,
                    color,
                    tags: [],
                };
                // 新建标注立即进缓存：点击高亮 → openFloat 靠 pageCache 取项，
                // 不写入会导致本会话内点击刚建的标注静默无窗（须刷新页面才恢复）
                const cached = this.pageCache.get(urlKey) || [];
                cached.push(item);
                this.pageCache.set(urlKey, cached);
                safeWebviewExec(webview,"window.__syAnnApply && window.__syAnnApply(" + JSON.stringify([item]) + ");").catch(() => {});
            }
            showMessage(i18n.annotationCreated || "已标注", 2000, "info");
        } catch (e: any) {
            console.warn("[browser-plugin] annotation create failed:", e);
            showMessage((i18n.annotationFailed || "标注失败") + ": " + (e?.message || e), 4000, "error");
        }
    }

    /** 打开当前页面的标注文档 */
    async openDoc(url: string): Promise<void> {
        const page = this.store.find(AnnotationStore.normalizeKey(url));
        if (!page?.docId) {
            showMessage(this.i18n.annotationNoDoc || "当前页面还没有标注文档", 3000, "info");
            return;
        }
        try {
            await this.ensureDocMetaTop(page.docId, url);
            const plugin = (window as any).browserPlugin;
            openTab({ app: plugin?.app, doc: { id: page.docId, action: [] } } as any);
        } catch (e) {
            console.warn("[browser-plugin] open annotation doc failed:", e);
        }
    }

    /**
     * 点击页内高亮 → 思源原生独立窗口（openWindow）打开批注块。
     * 窗内为原生 protyle，直接编辑、自动保存；窗口可拖动、可多开、置顶。
     */
    async showDialog(webview: IWebviewTag, url: string, payload: { id?: string; x?: number; y?: number }): Promise<void> {
        try {
            const urlKey = AnnotationStore.normalizeKey(url);
            let items = this.pageCache.get(urlKey);
            if (!items) {
                const page = this.store.find(urlKey);
                if (!page?.docId) return;
                items = await this.fetchAnnotations(page.docId);
                this.pageCache.set(urlKey, items);
            }
            const ann = items.find((i) => i.id === String(payload?.id || ""));
            if (!ann) {
                showMessage(this.i18n.annotationNoDoc || "当前页面还没有标注文档", 3000, "info");
                return;
            }
            const page = this.store.find(urlKey);

            // 旧版标注缺批注块：懒补一个（引述标注取锚点后同级段；页面级新建空段）
            if (!ann.noteId && page?.docId) {
                if (ann.quote && ann.anchorBlockId) {
                    try {
                        const q: any = await fetchSyncPost("/api/query/sql", {
                            stmt: "SELECT id FROM blocks WHERE root_id='" + page.docId + "' AND parent_id='" + page.docId
                                + "' AND type='p' AND sort > (SELECT sort FROM blocks WHERE id='" + ann.anchorBlockId + "') LIMIT 1",
                        });
                        ann.noteId = String(q?.data?.[0]?.id || "");
                    } catch {}
                    // 旧数据 sort 顺序异常（批注段排在引述块前）时：回退到「顶层无
                    // 标注属性的空段」
                    if (!ann.noteId) {
                        try {
                            const q2: any = await fetchSyncPost("/api/query/sql", {
                                stmt: "SELECT id FROM blocks WHERE root_id='" + page.docId + "' AND parent_id='" + page.docId
                                    + "' AND type='p' AND content='' AND ial NOT LIKE '%custom-syann%' AND id != '"
                                    + ann.anchorBlockId + "' LIMIT 1",
                            });
                            ann.noteId = String(q2?.data?.[0]?.id || "");
                        } catch {}
                    }
                } else {
                    try {
                        const ins: any = await fetchSyncPost("/api/block/insertBlock", {
                            parentID: page.docId, dataType: "markdown", data: " ",
                        });
                        const n0 = Array.isArray(ins?.data) ? ins.data[0] : ins?.data;
                        ann.noteId = typeof n0 === "string" ? n0 : String(n0?.doOperations?.[0]?.id || "");
                    } catch {}
                }
                if (ann.noteId && ann.anchorBlockId) {
                    fetchSyncPost("/api/attr/setBlockAttrs", {
                        id: ann.anchorBlockId,
                        attrs: { "custom-syann": this.annJson(urlKey, ann) },
                    }).catch(() => {});
                }
            }

            if (!ann.noteId) {
                showMessage(this.i18n.annotationNoDoc || "缺少批注块", 3000, "error");
                return;
            }
            // 思源原生独立窗口打开批注块（protyle 直接编辑、自动保存）。
            // 屏幕坐标 = 宿主窗口屏幕位置 + webview 视口偏移 + 页内点击坐标。
            const width = 560;
            const height = 480;
            const wr = webview.getBoundingClientRect();
            let x = Math.round(window.screenX + wr.left + (payload?.x || 0) + 14);
            let y = Math.round(window.screenY + wr.top + (payload?.y || 0) - 24);
            x = Math.min(Math.max(x, 0), window.screen.availWidth - width);
            y = Math.min(Math.max(y, 0), window.screen.availHeight - height);
            openWindow({
                doc: { id: ann.noteId },
                width,
                height,
                position: { x, y },
                alwaysOnTop: true,
            });
        } catch (e) {
            console.warn("[browser-plugin] annotation editor window failed:", e);
        }
    }

    /** 插入锚点两级块（列表项锚点 + 嵌套批注项），从返回 DOM 解析块 id */
    private async insertAnchorBlocks(pageDocId: string, anchorMd: string): Promise<{ anchorId: string; noteItemId: string }> {
        // 必须带 previousID=末尾块：不传时内核会把新块插到文档最前（抢到
        // 「来源/创建时间」之前，且标注变成倒序）
        let previousID = "";
        const tops = await this.getDocTopBlocks(pageDocId);
        if (tops.length) previousID = String(tops[tops.length - 1]?.id || "");
        const ins: any = await fetchSyncPost("/api/block/insertBlock", {
            parentID: pageDocId,
            dataType: "markdown",
            data: anchorMd,
            ...(previousID ? { previousID } : {}),
        });
        if (ins?.code !== 0) throw new Error(ins?.msg || "insertBlock failed");
            // 从返回的 DOM（ops[0].data）里按 data-type 解析各层级块 id，确定性取 id
        const ops = (Array.isArray(ins.data) ? ins.data : [ins.data])[0]?.doOperations || [];
        const html = String(ops[0]?.data || "");
        const tagRe = /<div\b([^>]*)>/g;
        const byType: Record<string, string[]> = {};
        let mm: RegExpExecArray | null;
        while ((mm = tagRe.exec(html))) {
                const nid = /data-node-id="([^"]+)"/.exec(mm[1]);
                const dt = /data-type="([^"]+)"/.exec(mm[1]);
                if (nid && dt) {
                    (byType[dt[1]] = byType[dt[1]] || []).push(nid[1]);
                }
            }
        const listId = (byType["NodeList"] || [])[0] || "";
        const itemsInList = byType["NodeListItem"] || [];
        const anchorId = itemsInList[0] || listId;
        const noteItemBlockId = itemsInList[1] || "";
        if (!anchorId) throw new Error("未返回标注块 id");
        return { anchorId, noteItemId: noteItemBlockId };
    }

    /** 上传框选截图到思源 assets(dataURL → PNG → /api/asset/upload),返回 asset 路径 */
    private async uploadShot(dataUrl: string, domain: string): Promise<string> {
        const prefix = "data:image/png;base64,";
        if (!dataUrl.startsWith(prefix)) throw new Error("截图数据不是 PNG");
        const b64 = dataUrl.slice(prefix.length);
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const safe = String(domain || "page").replace(/[^a-zA-Z0-9_-]+/g, "-");
        const name = `annot-${safe}-${Date.now().toString(36)}.png`;
        const fd = new FormData();
        fd.append("path", "/assets/annot/");
        fd.append("file", new Blob([bytes], {type: "image/png"}), name);
        const resp = await fetch("/api/asset/upload", {method: "POST", body: fd});
        const j: any = await resp.json();
        if (j?.code !== 0) throw new Error(j?.msg || "上传截图失败");
        const map = j?.data?.succMap || {};
        const path = String(j?.data?.path || Object.values(map)[0] || "");
        if (!path) throw new Error("上传截图失败:内核未返回路径");
        return path;
    }

    /** 进入框选模式(id 为空 = 新建框选标注;有 id = 重新框选) */
    beginCapture(webview: IWebviewTag, id?: string): void {
        void safeWebviewExec(webview,"window.__syAnnCaptureStart && window.__syAnnCaptureStart(" + JSON.stringify(id || null) + ");").catch(() => {});
    }

    /** 进入文字改锚模式:浮窗「重新选中文字」→ 下一次选区在气泡里点「改锚」 */
    beginReanchor(webview: IWebviewTag, id: string): void {
        void safeWebviewExec(webview,"window.__syAnnReanchorPending = " + JSON.stringify(id) + ";").catch(() => {});
        showMessage(this.i18n.annotationReanchorHint || "请选中新的文字,气泡里点「改锚」", 4000, "info");
    }

    /** 框选完成回调:新建框选标注 / 重新框选(换图换区域,批注保持对应) */
    async onRectCaptured(webview: IWebviewTag, url: string, title: string,
                         payload: { id?: string; rect?: { x: number; y: number; w: number; h: number } }): Promise<void> {
        const i18n = this.i18n;
        try {
            if (!isAnnotatablePageUrl(url)) return;
            const rect = payload?.rect;
            if (!rect || rect.w < 10 || rect.h < 10) return;
            // 宿主侧截屏(视口坐标;遮罩已在页内移除,不会截进图里)
            const vrect = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.w), height: Math.round(rect.h) };
            const img: any = await (webview as any).capturePage(vrect);
            const dataUrl = typeof img?.toDataURL === "function" ? String(img.toDataURL()) : String(img?.dataURL || "");
            if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("截屏失败");
            let domain = annotationDomainForUrl(url);
            const shot = await this.uploadShot(dataUrl, url.startsWith("file:") ? "local" : domain);
            const urlKey = AnnotationStore.normalizeKey(url);
            const reId = String(payload?.id || "");
            if (reId) {
                await this.updateRectShot(urlKey, reId, shot, rect);
                return;
            }
            const s = this.getSettings();
            if (!s.annotationNotebook) {
                showMessage(i18n.annotationNotebookRequired || "请先在插件设置中选择标注保存笔记本", 4000, "error");
                return;
            }
            let page = this.store.find(urlKey);
            if (!page) page = await this.ensurePageDoc(url, urlKey, title, s);
            if (!page) return;
            // 来源/创建时间必须在首条标注之前
            await this.ensureDocMetaTop(page.docId, url);
            const now = Date.now();
            const annId = "ann-" + now.toString(36) + "-" + Math.random().toString(36).slice(2, 8);
            const annUrl = url + "#syann=" + annId;
            // 框选锚点 = 图片链接列表项(点击跳回网页并定位框选区)+ 嵌套批注项
            const anchorMd = "- [![框选](" + shot + ")](" + annUrl + ")\n    - （批注）";
            const { anchorId, noteItemId: noteItemBlockId } = await this.insertAnchorBlocks(page.docId, anchorMd);
            if (noteItemBlockId) {
                try { await this.writeNoteBlock(noteItemBlockId, ""); } catch {}
            }
            const anchorJson = JSON.stringify({
                id: annId, url: urlKey, kind: "rect",
                rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) },
                shot, created: now, noteId: noteItemBlockId, color: "yellow", tags: [],
            });
            await fetchSyncPost("/api/attr/setBlockAttrs", { id: anchorId, attrs: { "custom-syann": anchorJson } });
            await this.store.upsert(urlKey, page);
            const item: AnnItem = {
                id: annId, kind: "rect", quote: "", prefix: "", suffix: "", note: "",
                created: now, noteId: noteItemBlockId || undefined, anchorBlockId: anchorId,
                color: "yellow", tags: [], rect, shot,
            };
            const cached = this.pageCache.get(urlKey) || [];
            cached.push(item);
            this.pageCache.set(urlKey, cached);
            safeWebviewExec(webview,"window.__syAnnApply && window.__syAnnApply(" + JSON.stringify([item]) + ");").catch(() => {});
            showMessage(i18n.annotationRectCreated || "已框选标注", 2000, "info");
        } catch (e: any) {
            console.warn("[browser-plugin] annotation rect capture failed:", e);
            showMessage((i18n.annotationFailed || "标注失败") + ": " + (e?.message || e), 4000, "error");
        }
    }

    /** 重新框选:换图换区域;批注内容与 noteId 保持对应 */
    private async updateRectShot(urlKey: string, id: string, shot: string,
                                 rect: { x: number; y: number; w: number; h: number }): Promise<void> {
        const found = this.findItem(id);
        if (!found?.item.anchorBlockId) throw new Error("找不到原标注");
        const { item } = found;
        const oldShot = String(item.shot || "");
        // 锚点块内容换图(保留链接结构):从块的 markdown 里替换旧 asset 路径
        const q: any = await fetchSyncPost("/api/query/sql", { stmt: "SELECT markdown FROM blocks WHERE id='" + item.anchorBlockId + "'" });
        let md = String(q?.data?.[0]?.markdown || "");
        if (oldShot && md.indexOf(oldShot) >= 0) {
            md = md.split(oldShot).join(shot);
        } else {
            md = "- [![框选](" + shot + ")](" + urlKey + "#syann=" + item.id + ")";
        }
        const r: any = await fetchSyncPost("/api/block/updateBlock", { id: item.anchorBlockId!, dataType: "markdown", data: md });
        if (r?.code !== 0) throw new Error(r?.msg || "updateBlock failed");
        item.shot = shot;
        item.rect = rect;
        const json = this.annJson(urlKey, item);
        await fetchSyncPost("/api/attr/setBlockAttrs", { id: item.anchorBlockId!, attrs: { "custom-syann": json } });
        // 旧截图文件清理(每张截图文件唯一,不会被其他标注引用)
        if (oldShot) {
            fetchSyncPost("/api/file/removeFile", { path: oldShot }).catch(() => {});
        }
        const wv = this.webviews.get(urlKey);
        if (wv) {
            safeWebviewExec(wv,"window.__syAnnSetNotes && window.__syAnnSetNotes(" + JSON.stringify([item]) + ");").catch(() => {});
        }
        showMessage(this.i18n.annotationRecaptured || "已重新框选(批注保持对应)", 2000, "info");
    }

    /** 文字改锚:换锚点文字与高亮位置,批注内容保持对应 */
    async reanchorText(webview: IWebviewTag, url: string,
                       payload: { id?: string; quote?: string; prefix?: string; suffix?: string }): Promise<void> {
        const i18n = this.i18n;
        const found = this.findItem(String(payload?.id || ""));
        if (!found || found.item.kind === "rect" || found.item.kind === "point" || !found.item.anchorBlockId) {
            showMessage(i18n.annotationReanchorNone || "只有文字标注支持重新选中(框选标注请用重新框选)", 4000, "info");
            return;
        }
        const quote = String(payload?.quote || "").trim().slice(0, 2000);
        if (!quote) return;
        const { urlKey, item } = found;
        const prefix = String(payload?.prefix || "").slice(0, 60);
        const suffix = String(payload?.suffix || "").slice(0, 60);
        try {
            // 锚点块内容换链接文字(保持链接目标):从块 markdown 里重建 "- [新文字](链接)"
            const q: any = await fetchSyncPost("/api/query/sql", { stmt: "SELECT markdown FROM blocks WHERE id='" + item.anchorBlockId + "'" });
            const md = String(q?.data?.[0]?.markdown || "").trim();
            const linkAt = md.lastIndexOf("](");
            if (linkAt < 0 || !md.endsWith(")")) throw new Error("锚点块结构异常");
            const link = md.slice(linkAt + 2, md.length - 1);
            const newMd = "- [" + escMd(quote) + "](" + link + ")";
            const r: any = await fetchSyncPost("/api/block/updateBlock", { id: item.anchorBlockId!, dataType: "markdown", data: newMd });
            if (r?.code !== 0) throw new Error(r?.msg || "updateBlock failed");
            item.quote = quote;
            item.prefix = prefix;
            item.suffix = suffix;
            const json = this.annJson(urlKey, item);
            await fetchSyncPost("/api/attr/setBlockAttrs", { id: item.anchorBlockId!, attrs: { "custom-syann": json } });
            const wv = this.webviews.get(urlKey);
            if (wv) {
                safeWebviewExec(wv,"window.__syAnnReanchorDone && window.__syAnnReanchorDone(" + JSON.stringify(item) + ");").catch(() => {});
            }
            showMessage(i18n.annotationReanchored || "已重新选中文字(批注保持对应)", 2000, "info");
        } catch (e: any) {
            console.warn("[browser-plugin] annotation reanchor failed:", e);
            showMessage((i18n.annotationRemoveFailed || "取消失败") + ": " + (e?.message || e), 4000, "error");
        }
    }

    /** 标注文档首块元信息（来源 + 创建时间，列表两条，保持旧版观感） */
    private metaMarkdown(url: string, createdAt: number): string {
        const d = new Date(createdAt);
        return "- [来源](" + url + ")\n- 创建于 " + d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    }

    /** 顶层块是否文档元信息（来源 / 创建于） */
    private static isDocMetaRow(row: any): boolean {
        const t = String(row?.content || "").trim();
        const hasSourceLink = /(?:https?|file):\/\//i.test(t);
        if (row?.type === "l") {
            return t.length < 200 && /来源/.test(t) && (/创建于/.test(t) || hasSourceLink);
        }
        return (/^来源[：:\s]/.test(t) && hasSourceLink) || /^创建于\s*\d{4}-\d{2}-\d{2}/.test(t);
    }

    /**
     * 文档顶层子块（真实文档顺序）。
     * 不能用 SQL ORDER BY sort：并列 sort 值（新建块常同为 10/20）下顺序不可靠，
     * 会把元信息误判成不在首位。
     */
    private async getDocTopBlocks(docId: string): Promise<any[]> {
        try {
            const r: any = await fetchSyncPost("/api/block/getChildBlocks", { id: docId });
            return Array.isArray(r?.data) ? r.data : [];
        } catch {
            return [];
        }
    }

    /** 建文档后等元信息块真正落库：否则紧接着的首条标注 insertBlock 会插到它前面 */
    private async waitDocBlocks(docId: string, timeoutMs = 3000): Promise<void> {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            if ((await this.getDocTopBlocks(docId)).length) return;
            await new Promise((r) => setTimeout(r, 100));
        }
    }

    /** 把块移到文档最前：先移到首块之后，再把原首块移到它之后（两步交换） */
    private async moveBlockToTop(docId: string, blockId: string, firstId: string): Promise<void> {
        if (!blockId || !firstId || blockId === firstId) return;
        await fetchSyncPost("/api/block/moveBlock", { id: blockId, previousID: firstId, parentID: docId });
        await fetchSyncPost("/api/block/moveBlock", { id: firstId, previousID: blockId, parentID: docId });
    }

    /** 文档创建时间（SQL created: yyyyMMddHHmmss），失败取当前时间 */
    private async docCreatedAt(docId: string): Promise<number> {
        try {
            const dq: any = await fetchSyncPost("/api/query/sql", {
                stmt: "SELECT created FROM blocks WHERE id='" + docId + "'",
            });
            const raw = String(dq?.data?.[0]?.created || "");
            if (/^\d{14}$/.test(raw)) {
                return new Date(
                    +raw.slice(0, 4), +raw.slice(4, 6) - 1, +raw.slice(6, 8),
                    +raw.slice(8, 10), +raw.slice(10, 12), +raw.slice(12, 14),
                ).getTime();
            }
        } catch {}
        return Date.now();
    }

    /**
     * 「来源 / 创建时间」归位到标注文档最前面（首条标注之前），并去重。
     * 旧版曾因 createDocWithMd 落库与首条 insertBlock 的竞态，把首条标注插到了
     * 元信息之前；每次新建标注 / 打开标注文档前校正一次，已归位时只多一次查询。
     */
    private async ensureDocMetaTop(docId: string, url: string): Promise<void> {
        try {
            const kids = await this.getDocTopBlocks(docId);
            if (!kids.length) return; // 空文档：等首条标注落库后再校正
            const metas = kids.filter((r) => AnnotationController.isDocMetaRow(r));
            if (metas.length === 1 && String(metas[0].id) === String(kids[0].id)) return; // 已归位
            const keepId = metas.length ? String(metas[0].id) : "";
            for (const m of metas.slice(1)) {
                try { await fetchSyncPost("/api/block/deleteBlock", { id: m.id }); } catch {}
            }
            const after = await this.getDocTopBlocks(docId);
            if (!after.length) return;
            const firstId = String(after[0].id);
            let metaId = keepId;
            if (!metaId) {
                // 缺元信息：先追加，再两步交换到最前（内核没有「插到文档最前」的 API）
                const ins: any = await fetchSyncPost("/api/block/insertBlock", {
                    parentID: docId, dataType: "markdown", data: this.metaMarkdown(url, await this.docCreatedAt(docId)),
                });
                const ops = (Array.isArray(ins?.data) ? ins.data : [ins?.data])[0]?.doOperations || [];
                metaId = String(ops[0]?.id || "");
            }
            await this.moveBlockToTop(docId, metaId, firstId);
        } catch (e) {
            console.warn("[browser-plugin] annotation doc meta normalize failed:", e);
        }
    }

    /** 定位/创建页面标注文档（存放路径 → 域名 → 页面标题） */
    private async ensurePageDoc(url: string, urlKey: string, title: string, s: BrowserSettings): Promise<AnnotationPageInfo | null> {
        const domain = annotationDomainForUrl(url);
        const docTitle = this.safeTitle(title || domain || urlKey);
        const parentPath = (s.annotationParentPath || "/网页标注").trim() || "/网页标注";
        const hpath = joinPath(parentPath, domain, docTitle);
        // 先查同路径文档（createDocWithMd 对已存在路径会报错）
        let docId = "";
        try {
            const q: any = await fetchSyncPost("/api/query/sql", {
                stmt: "SELECT root_id FROM blocks WHERE box='" + s.annotationNotebook.replace(/'/g, "''")
                    + "' AND hpath='" + hpath.replace(/'/g, "''") + "' AND type='d' LIMIT 1",
            });
            docId = String(q?.data?.[0]?.root_id || "");
        } catch {}
        if (!docId) {
            // 元信息随建文档一次写入（列表两条，位于文档开头）；返回前等它落库，
            // 否则紧接着的首条标注 insertBlock 会插到「来源/创建时间」之前（历史竞态）
            const r: any = await fetchSyncPost("/api/filetree/createDocWithMd", {
                notebook: s.annotationNotebook,
                path: hpath,
                markdown: this.metaMarkdown(url, Date.now()),
                // 内核 fileTreeCreateContext 恒携带该键，缺省 false 时 create 广播不会被
                // 原生文档树消费（Files.ts 仅在 listDocTree=true 时 selectItem），文档不显示
                listDocTree: true,
            });
            if (r?.code !== 0) {
                showMessage((this.i18n.annotationFailed || "标注失败") + ": " + (r?.msg || "createDoc"), 4000, "error");
                return null;
            }
            docId = String(r.data);
            // 等元信息块真正落库再返回：否则首条标注的 insertBlock 会抢在它前面
            await this.waitDocBlocks(docId);
        }
        const info: AnnotationPageInfo = { docId, title: docTitle, domain, createdAt: Date.now() };
        await this.store.upsert(urlKey, info);
        return info;
    }

    /** 从标注文档取回全部标注锚点（custom-syann 存在锚点块的自定义属性里） */
    private async fetchAnnotations(docId: string): Promise<AnnItem[]> {
        try {
            // 全量取回文档块（新结构锚点=列表项 i，批注=其子块；旧结构=引述 b/段落 p）
            const r: any = await fetchSyncPost("/api/query/sql", {
                stmt: "SELECT id, type, content, ial, parent_id FROM blocks WHERE root_id='" + docId + "' ORDER BY sort",
            });
            const rows: any[] = r?.data || [];
            const items: AnnItem[] = [];
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const m = /custom-syann="([^"]*)"/.exec(String(row.ial || ""));
                if (!m) continue;
                let anchor: any;
                try { anchor = JSON.parse(htmlUnescape(m[1])); } catch { continue; }
                if (!anchor || typeof anchor !== "object") continue;
                let note = "";
                let noteId = String(anchor.noteId || "");
                if (row.type === "i") {
                    // 新结构：批注 = 锚点列表项下嵌套列表的列表项
                    const nestedL = rows.find((c) => c.parent_id === row.id && c.type === "l");
                    const noteRow = nestedL ? rows.find((c) => c.parent_id === nestedL.id) : null;
                    if (noteRow) {
                        note = String(noteRow.content || "");
                        if (!noteId) noteId = String(noteRow.id || "");
                    }
                } else if (row.type === "b") {
                    // 旧结构：引述块锚点 → 其后的同级空段是批注内容
                    const nxt = rows[i + 1];
                    if (nxt && nxt.parent_id === row.parent_id && nxt.type === "p" && !/custom-syann=/.test(String(nxt.ial || ""))) {
                        note = String(nxt.content || "");
                        if (!noteId) noteId = String(nxt.id || "");
                    }
                } else if (row.type === "p") {
                    // 旧结构页面级：锚点段落自身即批注（noteId 指向该段，供就地编辑/在思源编辑）
                    note = String(row.content || "");
                    if (!noteId) noteId = String(row.id || "");
                }
                if (anchor.kind === "rect") {
                    items.push({
                        id: String(anchor.id || row.id),
                        kind: "rect",
                        quote: "",
                        prefix: "",
                        suffix: "",
                        note,
                        created: Number(anchor.created) || 0,
                        noteId: noteId || undefined,
                        anchorBlockId: String(row.id || ""),
                        color: normalizeAnnColor(anchor.color),
                        tags: sanitizeAnnTags(anchor.tags),
                        hlOff: anchor.hl === false,
                        inlineOff: anchor.inline === false,
                        rect: anchor.rect && typeof anchor.rect === "object" ? anchor.rect : undefined,
                        shot: String(anchor.shot || ""),
                    });
                    continue;
                }
                if (anchor.kind === "point") {
                    const px = Number(anchor?.pos?.x), py = Number(anchor?.pos?.y);
                    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
                    items.push({
                        id: String(anchor.id || row.id),
                        kind: "point",
                        quote: "",
                        prefix: "",
                        suffix: "",
                        note,
                        created: Number(anchor.created) || 0,
                        noteId: noteId || undefined,
                        anchorBlockId: String(row.id || ""),
                        color: normalizeAnnColor(anchor.color),
                        tags: sanitizeAnnTags(anchor.tags),
                        hlOff: anchor.hl === false,
                        inlineOff: anchor.inline === false,
                        pos: { x: Math.round(px), y: Math.round(py) },
                        shape: normalizePointShape(anchor.shape),
                        emoji: sanitizeAnnEmoji(anchor.emoji),
                        name: sanitizeAnnName(anchor.name),
                        size: normalizePointSize(anchor.size),
                        opacity: normalizePointOpacity(anchor.opacity),
                        showName: anchor.showName !== false,
                    });
                    continue;
                }
                items.push({
                    id: String(anchor.id || row.id),
                    quote: String(anchor.quote || ""),
                    prefix: String(anchor.prefix || ""),
                    suffix: String(anchor.suffix || ""),
                    note,
                    created: Number(anchor.created) || 0,
                    noteId: noteId || undefined,
                    anchorBlockId: String(row.id || ""),
                    color: normalizeAnnColor(anchor.color),
                    tags: sanitizeAnnTags(anchor.tags),
                    hlOff: anchor.hl === false,
                    inlineOff: anchor.inline === false,
                });
            }
            return items;
        } catch (e) {
            console.warn("[browser-plugin] fetchAnnotations failed:", e);
            return [];
        }
    }

    /** 文档标题清洗（SiYuan 路径段不允许 / \ 等） */
    private safeTitle(t: string): string {
        let s = String(t || "").replace(/[\\/:*?"<>|#]/g, " ").replace(/\s+/g, " ").trim();
        if (!s) s = "未命名页面";
        return s.slice(0, 60);
    }
}


