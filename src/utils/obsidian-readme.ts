// 读取并渲染 Obsidian 社区插件仓库根目录的 README。
//
// README 直接来自 GitHub raw，不依赖额外 API（避免 GitHub API 60 次/小时的限额）。
// 渲染使用思源自带 Lute，之后做一次 DOM 清洗：去掉脚本/表单/事件属性，把仓库相对
// 链接和图片改成绝对地址；README 里的外链统一交给 openExternalUrl 打开。
import {ensureSiyuanLute} from "./lute-guard";

const README_FILES = ["README.md", "readme.md", "Readme.md", "README.markdown", "README"];
const README_TTL_MS = 30 * 60 * 1000;
const README_FAIL_TTL_MS = 5 * 60 * 1000;
const MAX_README_CHARS = 400_000;

interface ReadmeCacheEntry {
    markdown: string;
    url: string;
    fetchedAt: number;
}

const readmeCache = new Map<string, ReadmeCacheEntry>();
const readmeFailures = new Map<string, number>();

export interface ObsidianReadme {
    markdown: string;
    /** raw.githubusercontent.com 的源地址 */
    url: string;
    truncated: boolean;
}

function rawUrl(repo: string, file: string): string {
    return `https://raw.githubusercontent.com/${repo}/HEAD/${file}`;
}

async function fetchText(url: string, timeoutMs = 20_000): Promise<string | null> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {cache: "no-store", signal: ctl.signal});
        if (!res.ok) return null;
        return await res.text();
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** 读取仓库根目录 README；没有 README 时返回 null。 */
export async function fetchObsidianReadme(repo: string, force = false): Promise<ObsidianReadme | null> {
    const key = String(repo || "").trim().replace(/^\/+|\/+$/g, "");
    if (!key) return null;
    const hit = readmeCache.get(key);
    if (!force && hit && Date.now() - hit.fetchedAt < README_TTL_MS) {
        return {markdown: hit.markdown, url: hit.url, truncated: hit.markdown.length >= MAX_README_CHARS};
    }
    const failedAt = readmeFailures.get(key) || 0;
    if (!force && failedAt && Date.now() - failedAt < README_FAIL_TTL_MS) return null;

    for (const file of README_FILES) {
        const url = rawUrl(key, file);
        const text = await fetchText(url);
        if (!text || !text.trim()) continue;
        const truncated = text.length > MAX_README_CHARS;
        const markdown = truncated ? text.slice(0, MAX_README_CHARS) : text;
        if (readmeCache.size >= 20) {
            const oldest = readmeCache.keys().next().value;
            if (oldest) readmeCache.delete(oldest);
        }
        readmeCache.set(key, {markdown, url, fetchedAt: Date.now()});
        readmeFailures.delete(key);
        return {markdown, url, truncated};
    }
    readmeFailures.set(key, Date.now());
    return null;
}

let luteInstance: any;
let luteTried = false;

async function getLute(): Promise<any> {
    if (luteTried) return luteInstance;
    try {
        const ok = await ensureSiyuanLute();
        const L = (window as any).Lute;
        luteInstance = ok && L?.New ? L.New() : (L?.New ? L.New() : null);
    } catch {
        luteInstance = null;
    }
    luteTried = true;
    return luteInstance;
}

function toRawImage(url: string): string {
    const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^/]+)\/(.+)$/i.exec(url);
    return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}` : url;
}

function absoluteUrl(repo: string, value: string, image: boolean): string {
    const raw = String(value || "").trim();
    if (!raw) return "";
    if (raw.startsWith("#")) return raw;
    if (/^(?:https?:)?\/\//i.test(raw)) {
        const absolute = raw.startsWith("//") ? `https:${raw}` : raw;
        return image ? toRawImage(absolute) : absolute;
    }
    if (/^mailto:/i.test(raw)) return raw;
    if (/^data:image\//i.test(raw) && image) return raw;
    const path = raw.replace(/^\.?\//, "");
    return image
        ? `https://raw.githubusercontent.com/${repo}/HEAD/${path}`
        : `https://github.com/${repo}/blob/HEAD/${path}`;
}

function sanitizeReadme(html: string, repo: string): string {
    const root = document.createElement("div");
    root.innerHTML = html;
    root.querySelectorAll("script,style,iframe,object,embed,form,input,button,textarea,select,link,meta,base").forEach((el) => el.remove());
    root.querySelectorAll("*").forEach((el) => {
        for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on") || name === "srcdoc" || name === "style" || name === "id") {
                el.removeAttribute(attr.name);
                continue;
            }
            if (name === "src") {
                const next = absoluteUrl(repo, attr.value, true);
                if (next) el.setAttribute("src", next);
                else el.removeAttribute("src");
            } else if (name === "href") {
                const next = absoluteUrl(repo, attr.value, false);
                if (/^javascript:/i.test(next)) el.removeAttribute("href");
                else if (next) el.setAttribute("href", next);
            } else if (name === "srcset" || name === "poster") {
                el.removeAttribute(attr.name);
            }
        }
        if (el.tagName === "A") {
            const href = el.getAttribute("href") || "";
            if (/^https?:/i.test(href)) {
                el.setAttribute("target", "_blank");
                el.setAttribute("rel", "noopener noreferrer");
            }
        }
        if (el.tagName === "IMG") {
            el.setAttribute("loading", "lazy");
            el.setAttribute("decoding", "async");
        }
    });
    return root.innerHTML;
}

/** 把 README markdown 渲染成安全 HTML；Lute 不可用时退回等宽纯文本。 */
export async function renderObsidianReadme(readme: ObsidianReadme, repo: string): Promise<string> {
    const lute = await getLute();
    let html = "";
    if (lute && typeof lute.Md2HTML === "function") {
        try {
            html = String(lute.Md2HTML(readme.markdown) || "");
        } catch {
            html = "";
        }
    }
    if (!html) {
        return `<pre class="syfe-occ__readmefallback">${escapeHtml(readme.markdown)}</pre>`;
    }
    const safe = sanitizeReadme(html, repo);
    return `${safe}${readme.truncated ? `<div class="syfe-occ__readmetruncated">README 过长，只展示前 ${MAX_README_CHARS.toLocaleString()} 个字符。</div>` : ""}`;
}

function escapeHtml(text: string): string {
    return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
