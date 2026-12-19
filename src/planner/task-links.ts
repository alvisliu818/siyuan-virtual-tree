// 任务关联邮件与网页（按功能并入现有任务，不新增模块目录）
//  - 数据清洗/校验：TaskMailLink / TaskWebLink 持久化在 planner.json 的 Task 上
//  - 剪贴板识别与网页标题抓取
//  - 点击关联项：邮件走虚拟邮箱/本地文件/邮件客户端，网页走内置浏览器或网页对话框
import {showMessage} from "siyuan";
import {Task, TaskMailLink, TaskWebLink} from "./types";
import {httpRequest} from "../api/http";
import {isImapPath} from "../utils/imap-path";
import {isOutlookPath} from "../utils/outlook-path";
import {openWebBrowserDialog} from "../components/web-browser-dialog";
import {openExternalUrl} from "../utils/link-mount";
import {escapeHTML} from "./ui-common";

const MAX_LINKS = 30;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;

export function newTaskLinkId(prefix: "ml" | "wl"): string {
    return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function str(v: any, max = 2000): string {
    return typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function cleanMultiline(v: any, max = 600): string {
    return typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim().slice(0, max) : "";
}

function normalizeDateKey(raw: string): string | undefined {
    const s = String(raw || "").trim();
    if (!s) return undefined;
    const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/.exec(s);
    if (!m) {
        const d = new Date(s);
        if (Number.isNaN(d.getTime())) return undefined;
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y < 1970 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
    return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 把用户输入的网址规范成 http/https URL；允许省略协议（自动补 https://），拒绝 javascript:/file: 等 */
export function normalizeWebUrl(raw: string): string | null {
    let s = String(raw || "").trim();
    if (!s) return null;
    s = s.replace(/^<|>$/g, "").trim();
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
    try {
        const u = new URL(s);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        if (!u.hostname) return null;
        return u.toString();
    } catch {
        return null;
    }
}

export function webHostOf(url: string): string {
    try {
        return new URL(normalizeWebUrl(url) || url).hostname.replace(/^www\./i, "");
    } catch {
        return "";
    }
}

/** 从邮箱虚拟路径/本地邮件文件名里粗略推导一个可读主题（仅用于留空时兜底） */
export function mailSubjectFromLocation(location: string): string {
    let s = String(location || "").trim();
    if (!s) return "";
    if (/^mailto:/i.test(s)) {
        const q = s.indexOf("?");
        if (q >= 0) {
            try {
                const p = new URLSearchParams(s.slice(q + 1));
                const subj = p.get("subject");
                if (subj) return subj.trim().slice(0, 200);
            } catch { /* ignore */ }
        }
        return "";
    }
    try { s = decodeURIComponent(s); } catch { /* keep */ }
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[?#].*$/, "").replace(/[\\/]+$/, "");
    const seg = s.split(/[\\/]/).pop() || "";
    return seg.replace(/\.(md|eml|msg)$/i, "").replace(/^\d{8}-\d{4}-/, "").trim().slice(0, 200);
}

export function extractEmailAddress(text: string): string {
    const m = EMAIL_RE.exec(String(text || ""));
    return m ? m[0] : "";
}

export function sanitizeTaskMailLinks(raw: any): TaskMailLink[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: TaskMailLink[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        let id = str(item.id, 80) || newTaskLinkId("ml");
        if (seen.has(id)) id = newTaskLinkId("ml");
        const from = str(item.from, 240) || undefined;
        const location = str(item.location, 2000) || undefined;
        const subject = str(item.subject, 240) || mailSubjectFromLocation(location || "") || from || "未命名邮件";
        const note = cleanMultiline(item.note, 600) || undefined;
        if (!from && !location && !str(item.subject, 240) && !note) continue;
        const date = normalizeDateKey(String(item.date || ""));
        seen.add(id);
        out.push({
            id,
            subject,
            ...(from ? {from} : {}),
            ...(location ? {location} : {}),
            ...(date ? {date} : {}),
            ...(note ? {note} : {}),
            addedAt: Number.isFinite(Number(item.addedAt)) && Number(item.addedAt) > 0 ? Number(item.addedAt) : Date.now(),
        });
        if (out.length >= MAX_LINKS) break;
    }
    return out.length ? out : undefined;
}

export function sanitizeTaskWebLinks(raw: any): TaskWebLink[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: TaskWebLink[] = [];
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const url = normalizeWebUrl(String(item.url || item.href || ""));
        if (!url) continue;
        if (seenUrls.has(url)) continue;
        let id = str(item.id, 80) || newTaskLinkId("wl");
        if (seenIds.has(id)) id = newTaskLinkId("wl");
        const title = str(item.title, 240) || webHostOf(url) || "未命名网页";
        const note = cleanMultiline(item.note, 600) || undefined;
        seenIds.add(id);
        seenUrls.add(url);
        out.push({
            id,
            title,
            url,
            ...(note ? {note} : {}),
            addedAt: Number.isFinite(Number(item.addedAt)) && Number(item.addedAt) > 0 ? Number(item.addedAt) : Date.now(),
        });
        if (out.length >= MAX_LINKS) break;
    }
    return out.length ? out : undefined;
}

// ==== 剪贴板 ====

export async function readClipboardText(): Promise<string> {
    // 桌面端优先 Electron 主进程剪贴板：同步、稳定，不受页面聚焦/权限影响
    try {
        const electron = (window as any).require?.("electron");
        const text = electron?.clipboard?.readText?.();
        if (typeof text === "string" && text.trim()) return text;
    } catch { /* 没有 Electron 就退回 Web 剪贴板 API */ }
    try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
            const text = await navigator.clipboard.readText();
            if (text) return text;
        }
    } catch { /* 无权限时返回空 */ }
    return "";
}

// ==== 网页标题/描述抓取 ====

function decodeHtmlEntities(s: string): string {
    const named: Record<string, string> = {
        amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©", reg: "®",
        hellip: "…", mdash: "—", ndash: "–", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’",
    };
    return String(s || "")
        .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
            try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ""; }
        })
        .replace(/&#(\d+);/g, (_m, d) => {
            try { return String.fromCodePoint(Number(d)); } catch { return ""; }
        })
        .replace(/&([a-z][a-z0-9]+);/gi, (m, k) => named[String(k).toLowerCase()] ?? m);
}

function cleanMetaText(s: string, max: number): string {
    return decodeHtmlEntities(String(s || "").replace(/<[^>]*>/g, " "))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}

function parseTagAttrs(tag: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    const re = /([a-zA-Z_:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tag))) {
        attrs[m[1].toLowerCase()] = decodeHtmlEntities(m[2] ?? m[3] ?? m[4] ?? "");
    }
    return attrs;
}

/** 解析 HTML 的标题与摘要（og:title / twitter:title / <title>；og:description / description） */
export function parseHtmlMeta(html: string, fallbackUrl = ""): {title: string; description: string} {
    const src = String(html || "");
    const metas: Record<string, string> = {};
    const headPart = src.split(/<\/head>/i)[0] || src;
    const metaRe = /<meta\b[^>]*>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = metaRe.exec(headPart)) && Object.keys(metas).length < 80) {
        const attrs = parseTagAttrs(mm[0]);
        const key = String(attrs.property || attrs.name || attrs.itemprop || "").trim().toLowerCase();
        const content = String(attrs.content || "").trim();
        if (key && content && !(key in metas)) metas[key] = content;
    }
    const tm = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(headPart);
    const title = cleanMetaText(metas["og:title"] || metas["twitter:title"] || (tm ? tm[1] : "") || "", 180);
    const description = cleanMetaText(metas["og:description"] || metas["description"] || metas["twitter:description"] || "", 320);
    return {title: title || webHostOf(fallbackUrl) || "未命名网页", description};
}

function decodeHtmlBytes(bytes: ArrayBuffer, contentType: string): string {
    const view = new Uint8Array(bytes);
    const head = new TextDecoder("utf-8", {fatal: false}).decode(view.slice(0, Math.min(view.length, 4096)));
    let charset = "";
    const cm = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || "");
    if (cm) charset = cm[1];
    if (!charset) {
        const hm = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head) || /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
        if (hm) charset = hm[1];
    }
    if (/^(gb2312|gbk|gb_2312-80)$/i.test(charset)) charset = "gb18030";
    if (charset) {
        try { return new TextDecoder(charset, {fatal: false}).decode(bytes); } catch { /* fall through utf-8 */ }
    }
    return new TextDecoder("utf-8", {fatal: false}).decode(bytes);
}

/** 抓取网页标题与摘要；经既有 httpRequest（桌面 Node / 浏览器内核代理）避免跨域，超时或失败抛错 */
export async function fetchWebPageMeta(rawUrl: string, timeoutMs = 9000): Promise<{url: string; title: string; description: string}> {
    const url = normalizeWebUrl(rawUrl);
    if (!url) throw new Error("无效的网页链接（仅支持 http/https）");
    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, Math.max(1000, timeoutMs));
    try {
        const res = await httpRequest(url, {
            method: "GET",
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.6,*/*;q=0.4",
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
                "Accept-Encoding": "identity",
            },
            timeoutMs: Math.max(1000, timeoutMs),
            signal: ac.signal,
        });
        if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
        const ct = res.contentType || "";
        if (ct && !/html|xml|text\/plain/i.test(ct)) throw new Error(`不是网页内容（${ct.split(";")[0]}）`);
        const text = decodeHtmlBytes(res.bytes, ct);
        if (/^text\/plain/i.test(ct)) {
            const firstLine = text.split(/\r?\n/).map(x => x.trim()).find(Boolean) || "";
            return {url, title: cleanMetaText(firstLine, 180) || webHostOf(url), description: cleanMetaText(text.split(/\r?\n/).slice(1).join(" "), 320)};
        }
        const meta = parseHtmlMeta(text, url);
        return {url, title: meta.title, description: meta.description};
    } finally {
        clearTimeout(timer);
    }
}

// ==== 剪贴板解析 ====

function stripUrlTail(s: string): string {
    return s.replace(/[),.;!?，。；！？）】\]>]+$/g, "");
}

/** 从任意文本里提取第一个 http/https（或省略协议的域名）网址 */
export function extractFirstWebUrl(text: string): string {
    const src = String(text || "");
    const m = /(?:https?:\/\/|www\.)[^\s<>"'）)】\]]+/i.exec(src);
    if (m) return stripUrlTail(m[0]);
    const only = src.trim();
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#][^\s]*)?$/i.test(only)) return only;
    return "";
}

/** 解析剪贴板中的网页：[标题](url)、标题 + 网址或裸网址 */
export function parseClipboardWeb(text: string): {url: string; title: string} | null {
    const src = String(text || "").trim();
    if (!src) return null;
    const md = /\[([^\]\n]{1,180})\]\((https?:\/\/[^\s)]+)\)/i.exec(src);
    if (md) {
        const url = normalizeWebUrl(md[2]);
        if (url) return {url, title: md[1].trim()};
    }
    const rawUrl = extractFirstWebUrl(src);
    if (!rawUrl) return null;
    const url = normalizeWebUrl(rawUrl);
    if (!url) return null;
    let title = "";
    const lines = src.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    for (const line of lines) {
        if (line.includes(rawUrl) || /^https?:\/\//i.test(line) || /^www\./i.test(line)) {
            const before = line.split(rawUrl)[0].replace(/[-|·—:：]+$/g, "").trim();
            if (before && !/^(url|link|链接|网址)\s*[:：]?$/i.test(before)) title = before;
            continue;
        }
        if (!title) title = line.replace(/^(标题|title)\s*[:：]\s*/i, "").trim();
        if (title) break;
    }
    if (title.length > 180) title = title.slice(0, 180);
    if (title && normalizeWebUrl(title) === url) title = "";
    return {url, title};
}

export interface ClipboardMailDraft {
    subject?: string;
    from?: string;
    location?: string;
    date?: string;
    note?: string;
}

function parseMailtoToken(token: string): ClipboardMailDraft {
    const out: ClipboardMailDraft = {};
    const m = /^mailto:([^?\s]*)(?:\?([^\s]*))?/i.exec(token.trim());
    if (!m) return out;
    const addrRaw = m[1] || "";
    let addr = addrRaw.trim();
    try { addr = decodeURIComponent(addrRaw).trim(); } catch { /* 保留原始地址 */ }
    if (addr) out.from = addr;
    if (m[2]) {
        try {
            const q = new URLSearchParams(m[2]);
            const subject = q.get("subject");
            const body = q.get("body");
            if (subject) out.subject = subject.trim();
            if (body) out.note = body.trim().slice(0, 500);
            // URLSearchParams 把 + 当空格；邮箱里常见的 + 在地址里已被 m[1] 保留
        } catch { /* ignore */ }
    }
    out.location = token.trim().slice(0, 2000);
    return out;
}

/** 解析剪贴板中的邮件：邮件头（From/Subject/Date/发件人/主题/日期）、mailto:、邮箱路径、邮箱地址或邮件正文 */
export function parseClipboardEmail(text: string): ClipboardMailDraft | null {
    const src = String(text || "").replace(/\r\n?/g, "\n").trim();
    if (!src) return null;
    const out: ClipboardMailDraft = {};
    let hasCue = false;

    const mailtoMatch = /mailto:[^\s<>"']+/i.exec(src);
    if (mailtoMatch) {
        Object.assign(out, parseMailtoToken(stripUrlTail(mailtoMatch[0])));
        hasCue = true;
    }

    const pathMatch = /(imap:\/\/[^\s<>"']+|outlook:\/\/[^\s<>"']+|siyuan:\/\/[^\s<>"']+)/i.exec(src);
    if (pathMatch && !out.location) {
        out.location = stripUrlTail(pathMatch[1]);
        hasCue = true;
    }

    const lines = src.split("\n").map(l => l.trim());
    const other: string[] = [];
    let sawHeader = false;
    for (const line of lines) {
        if (!line) continue;
        let m = /^(?:from|发件人|发信人|sender)\s*[:：]\s*(.+)$/i.exec(line);
        if (m && !out.from) { out.from = m[1].trim().slice(0, 240); sawHeader = true; continue; }
        m = /^(?:subject|主题|邮件主题)\s*[:：]\s*(.+)$/i.exec(line);
        if (m && !out.subject) { out.subject = m[1].trim().slice(0, 240); sawHeader = true; continue; }
        m = /^(?:date|sent|时间|日期|发送时间|发件时间|收件时间)\s*[:：]\s*(.+)$/i.exec(line);
        if (m && !out.date) {
            const d = normalizeDateKey(m[1]);
            if (d) out.date = d;
            sawHeader = true;
            continue;
        }
        // 常见邮箱客户端复制格式：收件人/抄送行跳过
        if (/^(?:to|收件人|抄送|cc|bcc)\s*[:：]/i.test(line)) continue;
        if (/^[>\-─—=_*]{3,}$/.test(line)) continue;
        other.push(line);
    }

    // 必须至少有一个“像邮件”的线索：邮件头 / mailto / 邮箱路径 / 邮箱地址；
    // 普通的一段文字或网页标题不能被误当成邮件。
    const hasAddr = !!extractEmailAddress(src);
    if (!hasCue && !sawHeader && !hasAddr) return null;

    if (!out.location) {
        const urlToken = extractFirstWebUrl(src);
        if (urlToken) {
            const n = normalizeWebUrl(urlToken);
            if (n) out.location = n;
        }
    }

    if (!out.from) {
        const addr = extractEmailAddress(src);
        if (addr) out.from = addr;
    }
    if (!out.location && out.from) {
        const addr = extractEmailAddress(out.from);
        if (addr) out.location = `mailto:${addr}`;
    }

    if (!out.subject) {
        const cand = other.find(l => !/^https?:\/\//i.test(l) && !EMAIL_RE.test(l) && !/^(附件|attachments?|链接|link)\s*[:：]/i.test(l));
        if (cand) out.subject = cand.replace(/^(主题|subject)\s*[:：]\s*/i, "").slice(0, 240);
    }

    const bodyLines = other.filter(l => l !== out.subject && !/^\s*<?[^@\s]+@[^@\s]+\.[^@\s]+>?\s*$/.test(l));
    const body = bodyLines.join(" ").replace(/\s+/g, " ").trim();
    if (body && (out.subject || out.from || sawHeader)) out.note = body.slice(0, 500);

    if (!out.subject && !out.from && !out.location && !out.note) return null;
    return out;
}

// ==== 打开关联项 ====

/** 打开网页：优先本插件浏览器运行时页签；未启用浏览器时用内置网页浏览器对话框；最后退回系统浏览器 */
export function openWebUrl(plugin: any, rawUrl: string): boolean {
    const url = normalizeWebUrl(rawUrl);
    if (!url) {
        showMessage("网页链接无效：仅支持 http/https 网址", 2400, "error");
        return false;
    }
    try {
        if (plugin && plugin.browserRuntimeActive === true && typeof plugin.openUrl === "function") {
            plugin.openUrl(url);
            return true;
        }
    } catch { /* fall through */ }
    try {
        if (plugin) {
            openWebBrowserDialog(plugin, url);
            return true;
        }
    } catch { /* fall through */ }
    try {
        openExternalUrl(url);
        return true;
    } catch {
        showMessage("无法打开网页，请检查系统浏览器是否可用", 2400, "error");
        return false;
    }
}

export function openTaskWebLink(plugin: any, link: Pick<TaskWebLink, "url"> | string): boolean {
    return openWebUrl(plugin, typeof link === "string" ? link : link?.url || "");
}

/** 统一处理卡片/今日/侧栏里的 data-act="open-mail|open-web" 点击，返回是否已命中 */
export function openTaskLinkAction(plugin: any, task: Task | undefined | null, act: string, linkId?: string): boolean {
    if (!task) return false;
    if (act === "open-mail") {
        const list = Array.isArray(task.mailLinks) ? task.mailLinks : [];
        const link = (linkId && list.find(x => x.id === linkId)) || list[0];
        if (!link) return false;
        openTaskMailLink(plugin, link);
        return true;
    }
    if (act === "open-web") {
        const list = Array.isArray(task.webLinks) ? task.webLinks : [];
        const link = (linkId && list.find(x => x.id === linkId)) || list[0];
        if (!link) return false;
        openTaskWebLink(plugin, link);
        return true;
    }
    return false;
}

function openMailto(location: string, subject?: string): boolean {
    let url = location.trim();
    if (!/^mailto:/i.test(url)) {
        const addr = extractEmailAddress(url) || extractEmailAddress(subject || "");
        if (!addr) return false;
        url = `mailto:${addr}`;
    }
    if (subject && !/[?&]subject=/i.test(url)) {
        url += (url.includes("?") ? "&" : "?") + "subject=" + encodeURIComponent(subject);
    }
    try {
        openExternalUrl(url);
        return true;
    } catch {
        try { window.open(url, "_blank"); return true; } catch { return false; }
    }
}

/** 打开关联邮件：imap:// / outlook:// / siyuan:// / 本地或库内路径交给插件页签；mailto/邮箱地址走邮件客户端；网页邮箱地址走浏览器 */
export function openTaskMailLink(plugin: any, link: Pick<TaskMailLink, "location" | "from" | "subject"> | undefined | null): boolean {
    if (!link) return false;
    const raw = String(link.location || "").trim();
    const from = String(link.from || "").trim();
    const subject = String(link.subject || "").trim();
    if (raw) {
        if (/^https?:\/\//i.test(raw)) return openWebUrl(plugin, raw);
        if (/^mailto:/i.test(raw)) {
            if (openMailto(raw, subject)) return true;
            showMessage("无法调用邮件客户端打开该邮件", 2400, "error");
            return false;
        }
        if (isImapPath(raw) || isOutlookPath(raw)) {
            if (plugin && typeof plugin.openFile === "function") {
                try { plugin.openFile(raw); return true; } catch (e) {
                    showMessage(`打开邮件失败：${(e as Error)?.message || e}`, 2600, "error");
                    return false;
                }
            }
        }
        if (/^siyuan:\/\//i.test(raw)) {
            try { window.open(raw, "_blank"); return true; } catch { /* ignore */ }
            try { openExternalUrl(raw); return true; } catch { /* ignore */ }
        }
        if (EMAIL_RE.test(raw) && !/[\\/]/.test(raw) && !/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
            if (openMailto(raw, subject)) return true;
        }
        // 本地文件 / 库内 Markdown / .eml
        try {
            const local = raw.replace(/^file:\/\//i, "");
            let p = local;
            try { p = decodeURIComponent(local); } catch { /* keep */ }
            if (plugin && typeof plugin.openFile === "function") {
                plugin.openFile(p);
                return true;
            }
        } catch { /* fall through */ }
    }
    const addr = extractEmailAddress(from);
    if (addr) {
        if (openMailto(addr, subject)) return true;
    }
    showMessage("这条关联邮件没有可打开的链接或邮箱地址，可补充邮件位置后再试", 2600, "info");
    return false;
}

// ==== 任务卡片展示 ====

/** 任务卡片/看板卡片上的可点击关联条目（最多 2 封邮件 + 2 个网页，其余折叠为 +N） */
export function taskLinkChipsHTML(t: Task): string {
    const mails = Array.isArray(t.mailLinks) ? t.mailLinks : [];
    const webs = Array.isArray(t.webLinks) ? t.webLinks : [];
    if (!mails.length && !webs.length) return "";
    const cap = 2;
    const chips: string[] = [];
    for (const m of mails.slice(0, cap)) {
        chips.push(`<span class="syfe-pl__linkchip is-mail" data-act="open-mail" data-link-id="${escapeHTML(m.id)}" title="打开关联邮件：${escapeHTML(m.subject)}${m.from ? " · " + escapeHTML(m.from) : ""}">✉ ${escapeHTML(m.subject)}</span>`);
    }
    for (const w of webs.slice(0, cap)) {
        chips.push(`<span class="syfe-pl__linkchip is-web" data-act="open-web" data-link-id="${escapeHTML(w.id)}" title="打开关联网页：${escapeHTML(w.url)}">🌐 ${escapeHTML(w.title)}</span>`);
    }
    const hidden = Math.max(0, mails.length - cap) + Math.max(0, webs.length - cap);
    return `<div class="syfe-pl__linkbar">${chips.join("")}${hidden ? `<span class="syfe-pl__linkmore" title="更多关联请点开任务查看">+${hidden}</span>` : ""}</div>`;
}

/** 紧凑徽标（今日/待办/侧栏行用）：显示数量，点击直接打开第一封邮件 / 第一个网页 */
export function taskLinkBadgesHTML(t: Task): string {
    const mails = Array.isArray(t.mailLinks) ? t.mailLinks : [];
    const webs = Array.isArray(t.webLinks) ? t.webLinks : [];
    const bits: string[] = [];
    if (mails.length) {
        const fm = mails[0];
        bits.push(`<span class="syfe-pl__linkbadge is-mail" data-act="open-mail" data-link-id="${escapeHTML(fm.id)}" title="${escapeHTML(`打开关联邮件：${fm.subject}（共 ${mails.length} 封）`)}">✉${mails.length}</span>`);
    }
    if (webs.length) {
        const fw = webs[0];
        bits.push(`<span class="syfe-pl__linkbadge is-web" data-act="open-web" data-link-id="${escapeHTML(fw.id)}" title="${escapeHTML(`打开关联网页：${fw.title}（共 ${webs.length} 个）`)}">🌐${webs.length}</span>`);
    }
    return bits.length ? `<span class="syfe-pl__linkbadges">${bits.join("")}</span>` : "";
}