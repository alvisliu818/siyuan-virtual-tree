// Excalidraw 嵌入预览的共享基础设施。
//
// 预览不直接在主窗口打包 Excalidraw：它的字体/语言包/CSS 体积很大，而且会
// 污染思源主题。这里复用一个隐藏的 `excalidraw/index.html?render=1` iframe，
// 由它调用官方 exportToSvg，把 SVG 回传给调用方；CM6 / Vditor 只负责把
// data URL 塞进 <img>。一个窗口只加载一次 Excalidraw 资源，多篇笔记、多个
// 嵌入共用同一个渲染器。
import {readTextFile} from "../api/file";
import {dirname, joinPath} from "./path";
import {resolveWikilink} from "./wikilink";

export interface ExcalidrawEmbedSpec {
    /** `![[...]]` 里的目标（不含 # 锚点） */
    target: string;
    /** 别名（Obsidian 的 |别名；也兼容 |300|left 这种组合） */
    alias: string;
    width?: number;
    height?: number;
    /** 对齐/换行类名：left / right / center / right-wrap ... */
    align?: string;
}

interface PreviewFrame {
    el: HTMLIFrameElement;
    ready: Promise<void>;
    pending: Map<string, {resolve: (svg: string) => void; reject: (e: Error) => void; timer: number}>;
    seq: number;
}

let frame: PreviewFrame | null = null;
const cache = new Map<string, string>();
const MAX_CACHE = 40;

function pluginName(): string {
    return String((window as any).syfePlugin?.name || "siyuan-virtual-tree");
}

function originBase(): string {
    return window.location.origin && window.location.origin !== "null"
        ? window.location.origin
        : "http://127.0.0.1:6806";
}

function frameUrl(): string {
    return `${originBase()}/plugins/${encodeURIComponent(pluginName())}/excalidraw/index.html?render=1`;
}

function hashText(text: string): string {
    // FNV-1a 32 位：只用于缓存键，碰撞时最多多渲染一次，不影响正确性
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${text.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

function cacheGet(key: string): string | undefined {
    const value = cache.get(key);
    if (value !== undefined) {
        // LRU：命中后移到末尾
        cache.delete(key);
        cache.set(key, value);
    }
    return value;
}

function cacheSet(key: string, value: string): void {
    cache.set(key, value);
    while (cache.size > MAX_CACHE) {
        const first = cache.keys().next().value;
        if (first === undefined) break;
        cache.delete(first);
    }
}

function ensureFrame(): PreviewFrame {
    if (frame) return frame;
    const el = document.createElement("iframe");
    el.className = "syfe-excalidraw-preview-frame";
    el.title = "Excalidraw 预览渲染器";
    el.setAttribute("aria-hidden", "true");
    el.tabIndex = -1;
    // 必须保持真实布局尺寸：exportToSvg 需要字体就绪，部分版本还会读取容器尺寸。
    // 放到屏幕外而不是 display:none，避免 iframe 内部把尺寸算成 0。
    el.style.cssText = [
        "position:fixed",
        "left:-20000px",
        "top:0",
        "width:1200px",
        "height:800px",
        "border:0",
        "opacity:0",
        "pointer-events:none",
        "z-index:-1",
    ].join(";");
    document.body.appendChild(el);

    const pending = new Map<string, {resolve: (svg: string) => void; reject: (e: Error) => void; timer: number}>();
    let resolveReady: () => void = () => undefined;
    let rejectReady: (e: Error) => void = () => undefined;
    const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    const current: PreviewFrame = {el, ready, pending, seq: 0};
    frame = current;
    let readyTimer = 0;

    const failAll = (message: string) => {
        rejectReady(new Error(message));
        for (const item of pending.values()) {
            window.clearTimeout(item.timer);
            item.reject(new Error(message));
        }
        pending.clear();
    };

    const onMessage = (event: MessageEvent) => {
        if (event.source !== el.contentWindow) return;
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "render-ready") {
            el.dataset.ready = "1";
            if (readyTimer) window.clearTimeout(readyTimer);
            resolveReady();
            return;
        }
        if (msg.type === "preview-data" || msg.type === "preview-error") {
            const item = pending.get(String(msg.requestId || ""));
            if (!item) return;
            pending.delete(String(msg.requestId || ""));
            window.clearTimeout(item.timer);
            if (msg.type === "preview-error") item.reject(new Error(String(msg.message || "预览渲染失败")));
            else item.resolve(String(msg.data || ""));
        }
    };
    window.addEventListener("message", onMessage);

    readyTimer = window.setTimeout(() => {
        if (!el.dataset.ready) failAll("Excalidraw 预览渲染器加载超时（请重新构建部署 excalidraw 资源）");
    }, 12000);
    el.addEventListener("load", () => {
        if (el.dataset.ready) window.clearTimeout(readyTimer);
    });
    el.addEventListener("error", () => failAll("Excalidraw 预览渲染器加载失败"));
    el.src = frameUrl();

    // 清理逻辑挂在 iframe 上，页面关闭时释放监听（单例，正常不会走到）
    (el as any).__syfeCleanup = () => {
        window.clearTimeout(readyTimer);
        window.removeEventListener("message", onMessage);
        el.remove();
        if (frame === current) frame = null;
    };
    return current;
}

async function getSvg(content: string, path: string, theme: "light" | "dark"): Promise<string> {
    const key = `${theme}:${path}:${hashText(content)}`;
    const hit = cacheGet(key);
    if (hit) return hit;

    const current = ensureFrame();
    await current.ready;
    current.el.dataset.ready = "1";
    const requestId = `ex-preview-${++current.seq}`;
    const svg = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => {
            current.pending.delete(requestId);
            reject(new Error("Excalidraw 预览渲染超时"));
        }, 20000);
        current.pending.set(requestId, {resolve, reject, timer});
        current.el.contentWindow?.postMessage({
            type: "preview-render",
            requestId,
            content,
            path,
            theme,
        }, "*");
    });
    cacheSet(key, svg);
    return svg;
}

function svgToDataUrl(svg: string): string {
    const bytes = new TextEncoder().encode(svg);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/** 渲染任意 `.excalidraw` / `.excalidraw.md` 内容为可直接放进 <img> 的 data URL。 */
export async function renderExcalidrawEmbed(content: string, path: string, theme: "light" | "dark"): Promise<string> {
    const svg = await getSvg(content, path, theme);
    return svgToDataUrl(svg);
}

export function currentPreviewTheme(): "light" | "dark" {
    return document.documentElement.getAttribute("data-theme") === "dark"
        || document.body.classList.contains("theme-dark") ? "dark" : "light";
}

/** 解析 `![[drawing.excalidraw|300x200|left]]` 这种嵌入行；不是 Excalidraw 目标返回 null。 */
export function parseExcalidrawEmbed(line: string): ExcalidrawEmbedSpec | null {
    // Vditor / 浏览器偶尔会在段落首尾塞零宽字符，直接 trim 不掉
    const normalized = String(line || "").replace(/[\u200b\u200c\u200d\ufeff]/g, "");
    const m = /^\s*!\[\[([^\]]+)\]\]\s*$/.exec(normalized);
    if (!m) return null;
    const parts = m[1].split("|").map(part => part.trim());
    const target = (parts.shift() || "").split("#")[0].trim();
    if (!/\.excalidraw(\.md|\.json)?$/i.test(target)) return null;
    const spec: ExcalidrawEmbedSpec = {target, alias: ""};
    for (const part of parts) {
        if (!part) continue;
        const size = /^(\d+)(?:\s*x\s*(\d+))?$/i.exec(part);
        if (size) {
            spec.width = Number(size[1]) || undefined;
            if (size[2]) spec.height = Number(size[2]) || undefined;
            continue;
        }
        if (/^(left|right|center|inline|right-wrap|left-wrap)$/i.test(part)) {
            spec.align = part.toLowerCase();
            continue;
        }
        if (!spec.alias) spec.alias = part;
    }
    return spec;
}

/** 把 wikilink 目标解析成实际文件路径；先走全库索引，再在当前目录下补扩展名。 */
export async function resolveExcalidrawEmbedPath(target: string, fromPath: string): Promise<string | null> {
    const core = target.split("#")[0].trim();
    if (!core) return null;
    const guess = core.startsWith("/") ? core : joinPath(dirname(fromPath), core);
    // 带扩展名 / 带路径分隔符的 Excalidraw 目标先按当前笔记相对路径解析。
    // 不要先走全库索引：一个裸文件名会被 resolveWikilink 当成短链去扫全库，
    // 大库里可能几百毫秒到数秒，嵌入预览会一直停在“正在渲染…”。
    if (/[\\/]/.test(core) || /\.excalidraw(\.md|\.json)?$/i.test(core) || core.startsWith(".")) {
        return guess;
    }
    const candidates: string[] = [];
    try {
        const resolved = await resolveWikilink(core, dirname(fromPath));
        if (resolved?.path) candidates.push(resolved.path);
    } catch {
        // 索引不可用时继续走相对路径
    }
    candidates.push(guess);
    for (const raw of candidates) {
        const path = String(raw || "").replace(/\\/g, "/");
        if (!path) continue;
        if (/\.excalidraw(\.md|\.json)?$/i.test(path)) return path;
        // 裸文件名：交给 readExcalidrawEmbed 依次补 .excalidraw.md / .excalidraw
        return path;
    }
    return null;
}

/** 解析失败时的兜底：把 `drawing` 补成 `drawing.excalidraw.md` 再读。 */
export async function readExcalidrawEmbed(
    spec: ExcalidrawEmbedSpec,
    fromPath: string,
): Promise<{path: string; content: string} | null> {
    const base = await resolveExcalidrawEmbedPath(spec.target, fromPath);
    if (!base) return null;
    const candidates = [base];
    if (/\.excalidraw\.md$/i.test(base)) {
        // resolveWikilink 可能给 `drawing.excalidraw` 补了 .md；实际文件是 .excalidraw
        candidates.push(base.replace(/\.md$/i, ""));
    } else if (/\.excalidraw$/i.test(base)) {
        candidates.push(`${base}.md`);
    } else if (/\.excalidraw(\.md|\.json)?$/i.test(base)) {
        // 已有明确扩展名
    } else {
        candidates.push(`${base}.excalidraw.md`, `${base}.excalidraw`);
    }
    for (const path of candidates) {
        try {
            const content = await readTextFile(path);
            if (content && !/^\s*\{\s*"code"\s*:/.test(content)) return {path, content};
        } catch {
            // 继续试下一个候选
        }
    }
    return null;
}
