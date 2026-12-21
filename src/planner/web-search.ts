// AI 问答联网搜索（参考 Momentum webSearch）：无需 API Key，
// 依次尝试 DuckDuckGo HTML / Lite / POST，最后回退 Wikipedia OpenSearch。
// 网络请求复用全局 httpRequest（桌面端直连 Node https，浏览器端回退思源内核代理）。
import {httpRequest} from "../api/http";
import {
    loadProxyTlsMaterial,
    normalizeProxyBypass as normalizeExplicitProxyBypass,
    normalizeProxyUrl as normalizeExplicitProxyUrl,
    normalizeProxyTlsOptions,
    shouldBypassProxy,
    type HttpProxyOptions,
    type ProxyTlsMaterial,
} from "../api/http-proxy";
import {getNativeRequire} from "../utils/native-require";
import {loadLocalStateJson, saveLocalStateJson} from "../utils/local-state";

export interface WebSearchResult {
    title: string;
    url: string;
    snippet: string;
}

export interface WebSearchResponse {
    ok: boolean;
    results: WebSearchResult[];
    error?: string;
    /** 命中的后端名称（诊断用） */
    source?: string;
}

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const FILLER_RE = /^(请问|请帮我|帮我|能不能|可以帮|问一下|我想知道|告诉我|查一下|搜一下|搜索一下|search|google|look up|please|can you|could you)[\s,，:：]*/i;
const STOPWORDS = new Set([
    "的", "了", "和", "是", "在", "有", "我", "你", "他", "她", "它", "们", "这", "那", "吗", "呢", "吧", "啊",
    "怎么", "如何", "什么", "为什么", "哪些", "哪个", "请问", "一下", "可以", "帮我", "告诉", "知道",
    "the", "a", "an", "is", "are", "was", "were", "do", "does", "did", "of", "to", "in", "on", "for",
    "and", "or", "but", "if", "what", "how", "why", "when", "where", "who", "which", "this", "that",
    "it", "its", "can", "could", "should", "would", "you", "your", "my", "me", "please", "about",
]);

function stripMarkdown(s: string): string {
    return String(s || "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/[#>*_~]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function uniqueWords(text: string, limit = 10): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const words = stripMarkdown(text).toLowerCase()
        .split(/[\s,，.;；:：!！?？/\\|+"'“”‘’()（）【】\[\]<>《》]+/)
        .map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
        .filter(w => w.length >= 2 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
    for (const w of words) {
        if (seen.has(w)) continue;
        seen.add(w);
        out.push(w);
        if (out.length >= limit) break;
    }
    return out;
}

/** 提取问题里的实词（中文/英文混排简单按标点空白切分，过滤停用词）。 */
export function extractKeywords(text: string, limit = 12): string[] {
    return uniqueWords(text, limit);
}

/** 把自然语言问题压成适合搜索引擎的查询串；纯寒暄/空内容返回空串。 */
export function buildSearchQuery(
    message: string,
    noteContext?: string,
    history?: string,
    maxLen = 160,
): string {
    const raw = String(message || "").trim();
    if (!raw) return "";
    const firstLine = stripMarkdown(raw).split(/[\n。！？!?]/)[0].trim();
    if (!firstLine) return "";
    const cleaned = firstLine.replace(FILLER_RE, "").replace(/[?？。.!！]+$/g, "").trim();
    if (!cleaned) return "";
    const kws = uniqueWords(cleaned, 8);
    if (!kws.length) {
        // 单个词或极短中文短语：直接搜原词
        if (cleaned.length >= 2 && cleaned.length <= 40) return cleaned.slice(0, maxLen);
        return "";
    }
    // 中文问题含足够实词时保留去客套后的自然句式；否则用关键词拼查询
    const hasCJK = /[\u3400-\u9fff]/.test(cleaned);
    let q = hasCJK && cleaned.length <= 60
        ? cleaned
        : (kws.length >= 2 ? kws.join(" ") : cleaned);
    if (q.length < 4) {
        const extra = uniqueWords([noteContext || "", history || ""].join(" "), 4);
        if (extra.length) q = [...extra, q].join(" ");
    }
    return q.slice(0, maxLen).trim();
}

function decodeHtml(s: string): string {
    return String(s || "")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&#x27;/gi, "'")
        .replace(/&#x2F;/gi, "/")
        .replace(/&nbsp;/g, " ")
        .replace(/&#(\d+);/g, (_m, d) => {
            const n = parseInt(d, 10);
            return Number.isFinite(n) ? String.fromCodePoint(n) : _m;
        })
        .replace(/\s+/g, " ")
        .trim();
}

function resolveUrl(href: string): string {
    try {
        const u = decodeHtml(href);
        const uddg = u.match(/[?&]uddg=([^&]+)/);
        if (uddg?.[1]) return decodeURIComponent(uddg[1]);
        if (u.startsWith("//")) return `https:${u}`;
        return u;
    } catch {
        return href;
    }
}

/** 解析 DuckDuckGo HTML 版结果页。 */
export function parseDdgHtml(html: string, max = 5): WebSearchResult[] {
    const results: WebSearchResult[] = [];
    const seen = new Set<string>();
    const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const altRe = /<a[^>]+href="([^"]+)"[^>]+class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
    const collect = (re: RegExp) => {
        const hits: Array<{url: string; title: string; index: number; end: number}> = [];
        for (const m of html.matchAll(re)) {
            const url = resolveUrl(m[1] || "");
            const title = decodeHtml(m[2] || "");
            if (!url || !title || /duckduckgo\.com/i.test(url)) continue;
            hits.push({url, title, index: m.index ?? 0, end: (m.index ?? 0) + m[0].length});
        }
        return hits;
    };
    let hits = collect(linkRe);
    if (!hits.length) hits = collect(altRe);
    const snippetRe = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i;
    for (let i = 0; i < hits.length; i++) {
        const hit = hits[i];
        if (seen.has(hit.url)) continue;
        seen.add(hit.url);
        const nextIndex = i + 1 < hits.length ? hits[i + 1].index : html.length;
        const region = html.slice(hit.end, nextIndex);
        const snipMatch = region.match(snippetRe);
        results.push({title: hit.title, url: hit.url, snippet: snipMatch ? decodeHtml(snipMatch[1] || "") : ""});
        if (results.length >= max) break;
    }
    return results;
}

/** 解析 DuckDuckGo Lite 结果页。 */
export function parseDdgLite(html: string, max = 5): WebSearchResult[] {
    const results: WebSearchResult[] = [];
    const seen = new Set<string>();
    const linkRe = /<a[^>]+href="([^"]+)"[^>]*class="[^"]*result-link[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
    const altRe = /<a[^>]+class="[^"]*result-link[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const hits: Array<{url: string; title: string; end: number}> = [];
    const collect = (re: RegExp) => {
        for (const m of html.matchAll(re)) {
            const url = resolveUrl(m[1] || "");
            const title = decodeHtml(m[2] || "");
            if (!url || !title || /duckduckgo\.com/i.test(url)) continue;
            if (seen.has(`h:${url}`)) continue;
            seen.add(`h:${url}`);
            hits.push({url, title, end: (m.index ?? 0) + m[0].length});
        }
    };
    collect(linkRe);
    if (!hits.length) collect(altRe);
    const snippetRe = /class="[^"]*result-snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/i;
    for (const hit of hits) {
        if (seen.has(hit.url)) continue;
        seen.add(hit.url);
        const region = html.slice(hit.end, hit.end + 800);
        const snip = region.match(snippetRe);
        results.push({title: hit.title, url: hit.url, snippet: snip ? decodeHtml(snip[1] || "") : ""});
        if (results.length >= max) break;
    }
    return results;
}

function errText(e: unknown): string {
    return e instanceof Error ? e.message : String(e || "unknown");
}

// ==== 桌面端网络请求：显式模型代理 > 系统 / 思源 / 环境变量 HTTP 代理 ====
// 对齐 llm-hub externalWebSearch：模型管理里配置的显式代理（含排除列表与 Basic 认证）
// 优先用于内置搜索 / Tavily / Brave；未配置时沿用系统、思源、环境变量代理探测。
// 国内网络直连 DuckDuckGo / Wikipedia 常被阻断，而思源设置或系统代理通常已可用；
// 这里用 Node 原生 http/tls 通过 HTTP CONNECT 隧道请求，失败再退回通用 httpRequest。

let cachedNodeProxy: string | null = null;
let cachedNodeProxyAt = 0;

function normalizeProxyUrl(raw: string): string | null {
    let s = String(raw || "").trim();
    if (!s) return null;
    if (s.includes("=")) {
        // Windows 分流格式：http=127.0.0.1:7897;https=127.0.0.1:7897
        const map: Record<string, string> = {};
        for (const part of s.split(";")) {
            const i = part.indexOf("=");
            if (i > 0) map[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
        }
        s = map["https"] || map["http"] || "";
    }
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
    try {
        const u = new URL(s);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        if (!u.hostname || !u.port) return null;
        return `${u.protocol}//${u.host}`;
    } catch {
        return null;
    }
}

function resolveNodeProxy(req: (m: string) => any): string | null {
    const now = Date.now();
    if (cachedNodeProxy && now - cachedNodeProxyAt < 60_000) return cachedNodeProxy;
    cachedNodeProxy = null;
    cachedNodeProxyAt = now;
    try {
        const proc = req("process");
        const env = proc?.env || {};
        const envProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
        if (envProxy) {
            cachedNodeProxy = normalizeProxyUrl(envProxy);
            if (cachedNodeProxy) return cachedNodeProxy;
        }
    } catch {
        // ignore
    }
    try {
        const p = (window as any)?.siyuan?.config?.system?.networkProxy;
        if (p?.scheme && p.scheme !== "system" && p.host && p.port) {
            const url = normalizeProxyUrl(`${p.scheme}://${p.host}:${p.port}`);
            if (url) {
                cachedNodeProxy = url;
                return url;
            }
        }
    } catch {
        // ignore
    }
    try {
        // Windows 系统代理（HKCU Internet Settings）。
        // 渲染进程 PATH 可能不含 System32，必须用绝对路径调用 reg.exe。
        const proc = req("process");
        const pathMod = req("path");
        const winDir = proc?.env?.SystemRoot || proc?.env?.windir || "C:\\Windows";
        const regExe = proc?.platform === "win32" && pathMod
            ? pathMod.join(winDir, "System32", "reg.exe")
            : "reg.exe";
        const cp = req("child_process");
        const out = String(cp.execFileSync(
            regExe,
            ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
            {encoding: "utf8", timeout: 2000, windowsHide: true},
        ) || "");
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(out);
        const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
        if (enabled && m) {
            cachedNodeProxy = normalizeProxyUrl(m[1].trim());
            if (cachedNodeProxy) cachedNodeProxyAt = Date.now();
        }
    } catch {
        // 非 Windows 或读取失败：忽略
    }
    return cachedNodeProxy;
}

function parseRawHttpResponse(buf: any): {status: number; headers: Record<string, string>; body: any} {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) return {status: 0, headers: {}, body: buf};
    const head = buf.slice(0, sep).toString("latin1").split("\r\n");
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head[0] || "");
    const headers: Record<string, string> = {};
    for (let i = 1; i < head.length; i++) {
        const idx = head[i].indexOf(":");
        if (idx > 0) headers[head[i].slice(0, idx).trim().toLowerCase()] = head[i].slice(idx + 1).trim();
    }
    let body = buf.slice(sep + 4);
    if (/chunked/i.test(headers["transfer-encoding"] || "")) {
        const parts: any[] = [];
        let pos = 0;
        while (pos < body.length) {
            const e = body.indexOf("\r\n", pos);
            if (e < 0) break;
            const len = parseInt(body.slice(pos, e).toString("ascii").split(";")[0], 16);
            if (!Number.isFinite(len) || len <= 0) break;
            const start = e + 2;
            parts.push(body.slice(start, start + len));
            pos = start + len + 2;
        }
        body = Buffer.concat(parts);
    }
    return {status: m ? parseInt(m[1], 10) : 0, headers, body};
}

function timedOutError(message: string): Error {
    const e = new Error(message);
    e.name = "TimeoutError";
    return e;
}

function rawSocketRequest(socket: any, u: URL, method: string, headers: Record<string, string>, body: string | null, timeoutMs: number): Promise<{status: number; headers: Record<string, string>; body: any}> {
    return new Promise((resolve, reject) => {
        const chunks: any[] = [];
        let done = false;
        const finish = (err?: any) => {
            if (done) return;
            done = true;
            try { socket.destroy(); } catch { /* ignore */ }
            if (err) reject(err);
            else resolve(parseRawHttpResponse(Buffer.concat(chunks)));
        };
        socket.setTimeout(timeoutMs, () => finish(timedOutError("请求超时")));
        socket.on("data", (c: any) => chunks.push(c));
        socket.on("end", () => finish());
        socket.on("close", () => { if (!done) finish(); });
        socket.on("error", (e: any) => finish(e));
        const hdrs: Record<string, string> = {...headers, Host: u.host, "Accept-Encoding": "identity", Connection: "close"};
        const lines = [`${method} ${u.pathname + u.search} HTTP/1.1`];
        for (const [k, v] of Object.entries(hdrs)) lines.push(`${k}: ${v}`);
        const payload = body ? Buffer.from(body, "utf8") : null;
        if (payload) lines.push(`Content-Length: ${payload.length}`);
        socket.write(lines.join("\r\n") + "\r\n\r\n");
        if (payload) socket.write(payload);
    });
}

function webSearchProxyAuthHeader(proxy: URL): string {
    if (!proxy.username && !proxy.password) return "";
    const user = decodeURIComponent(proxy.username || "");
    const pass = decodeURIComponent(proxy.password || "");
    return "Basic " + Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
}

function destroyRequestOnAbort(req: any, signal?: AbortSignal): void {
    if (!signal) return;
    if (signal.aborted) {
        try { req.destroy(); } catch { /* ignore */ }
        return;
    }
    signal.addEventListener("abort", () => {
        try { req.destroy(); } catch { /* ignore */ }
    }, {once: true});
}

async function requestViaHttpProxy(
    req: (m: string) => any,
    proxyUrl: string,
    targetUrl: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    timeoutMs: number,
    signal?: AbortSignal,
    tlsOptions?: Pick<HttpProxyOptions, "proxyCaPath" | "proxyClientCertPath" | "proxyClientKeyPath">,
): Promise<{status: number; body: any; headers: Record<string, string>}> {
    const http = req("http");
    const https = req("https");
    const tls = req("tls");
    const u = new URL(targetUrl);
    const p = new URL(proxyUrl);
    const isHttpsProxy = p.protocol === "https:";
    const proxyPort = Number(p.port) || (isHttpsProxy ? 443 : 80);
    const proxyMod = isHttpsProxy ? https : http;
    const auth = webSearchProxyAuthHeader(p);
    const tlsNormalized = normalizeProxyTlsOptions(tlsOptions);
    const hasTls = !!(tlsNormalized.proxyCaPath || tlsNormalized.proxyClientCertPath || tlsNormalized.proxyClientKeyPath);
    const tlsMaterial: ProxyTlsMaterial | undefined = hasTls ? loadProxyTlsMaterial(tlsNormalized, req) : undefined;

    if (u.protocol === "http:") {
        const r = await new Promise<{status: number; headers: Record<string, string>; body: any}>((resolve, reject) => {
            const reqHeaders: Record<string, string> = {
                ...headers,
                Host: u.host,
                "Accept-Encoding": "identity",
                "Proxy-Connection": "close",
                Connection: "close",
            };
            if (auth) reqHeaders["Proxy-Authorization"] = auth;
            const proxyReqOptions: Record<string, any> = {
                host: p.hostname,
                port: proxyPort,
                method,
                path: targetUrl,
                headers: reqHeaders,
                timeout: timeoutMs,
            };
            if (isHttpsProxy && tlsMaterial) Object.assign(proxyReqOptions, tlsMaterial);
            const cr = proxyMod.request(proxyReqOptions, (res: any) => {
                const chunks: any[] = [];
                res.on("data", (c: any) => chunks.push(c));
                res.on("end", () => resolve({status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks)}));
                res.on("error", reject);
            });
            destroyRequestOnAbort(cr, signal);
            cr.on("timeout", () => cr.destroy(timedOutError("请求超时")));
            cr.on("error", reject);
            if (body) cr.write(Buffer.from(body, "utf8"));
            cr.end();
        });
        return r;
    }

    const targetHost = u.hostname.replace(/^\[|\]$/g, "");
    const targetPort = Number(u.port) || 443;
    const tunnel = await new Promise<any>((resolve, reject) => {
        const connectHeaders: Record<string, string> = {Host: `${targetHost}:${targetPort}`};
        if (auth) connectHeaders["Proxy-Authorization"] = auth;
        const connectReqOptions: Record<string, any> = {
            host: p.hostname,
            port: proxyPort,
            method: "CONNECT",
            path: `${targetHost}:${targetPort}`,
            headers: connectHeaders,
            timeout: timeoutMs,
        };
        if (isHttpsProxy && tlsMaterial) Object.assign(connectReqOptions, tlsMaterial);
        const cr = proxyMod.request(connectReqOptions);
        destroyRequestOnAbort(cr, signal);
        cr.on("connect", (res: any, socket: any) => {
            if (res.statusCode !== 200) {
                try { socket.destroy(); } catch { /* ignore */ }
                reject(new Error(`代理 CONNECT HTTP ${res.statusCode}`));
                return;
            }
            resolve(socket);
        });
        cr.on("timeout", () => cr.destroy(timedOutError("代理连接超时")));
        cr.on("error", reject);
        cr.end();
    });
    const tlsConnectOptions: Record<string, any> = {socket: tunnel, servername: targetHost, ALPNProtocols: ["http/1.1"]};
    if (tlsMaterial) Object.assign(tlsConnectOptions, tlsMaterial);
    const tlsSock = tls.connect(tlsConnectOptions);
    await new Promise<void>((resolve, reject) => {
        tlsSock.once("secureConnect", () => resolve());
        tlsSock.once("error", reject);
        tlsSock.setTimeout(timeoutMs, () => tlsSock.destroy(timedOutError("TLS 握手超时")));
    });
    return await rawSocketRequest(tlsSock, u, method, headers, body, timeoutMs);
}

export interface WebSearchProxyConfig {
    proxyUrl: string;
    proxyBypass?: string;
    proxyCaPath?: string;
    proxyClientCertPath?: string;
    proxyClientKeyPath?: string;
}

export type WebSearchProxyResolver = () => Promise<WebSearchProxyConfig | null> | WebSearchProxyConfig | null;

let configuredProxyResolver: WebSearchProxyResolver | null = null;
let proxyOverrideForTest: WebSearchProxyConfig | null | undefined;

/** 插件启动时注入：读取模型管理中的全局 HTTP(S) 代理（URL + 排除主机 + 自定义 TLS 证书）。 */
export function configureWebSearchProxyResolver(resolver: WebSearchProxyResolver | null): void {
    configuredProxyResolver = resolver;
}

/** 测试用：固定/清空联网搜索使用的显式代理；传空 proxyUrl 恢复未配置。 */
export function setWebSearchProxyOverrideForTest(proxyUrl: string, proxyBypass = "", tls?: Pick<HttpProxyOptions, "proxyCaPath" | "proxyClientCertPath" | "proxyClientKeyPath">): void {
    const normalized = normalizeExplicitProxyUrl(proxyUrl);
    const tlsNormalized = normalizeProxyTlsOptions(tls || {});
    proxyOverrideForTest = normalized
        ? {
            proxyUrl: normalized,
            proxyBypass: normalizeExplicitProxyBypass(proxyBypass),
            proxyCaPath: tlsNormalized.proxyCaPath,
            proxyClientCertPath: tlsNormalized.proxyClientCertPath,
            proxyClientKeyPath: tlsNormalized.proxyClientKeyPath,
        }
        : null;
}

/** 解析当前生效的显式联网搜索代理；未配置/非法返回 null（回退系统/环境/思源代理探测）。 */
export async function resolveWebSearchProxy(): Promise<WebSearchProxyConfig | null> {
    if (proxyOverrideForTest !== undefined) return proxyOverrideForTest;
    if (!configuredProxyResolver) return null;
    try {
        const raw = await configuredProxyResolver();
        const proxyUrl = normalizeExplicitProxyUrl(raw?.proxyUrl || "");
        if (!proxyUrl) return null;
        const tls = normalizeProxyTlsOptions(raw || {});
        return {
            proxyUrl,
            proxyBypass: normalizeExplicitProxyBypass(raw?.proxyBypass || ""),
            proxyCaPath: tls.proxyCaPath,
            proxyClientCertPath: tls.proxyClientCertPath,
            proxyClientKeyPath: tls.proxyClientKeyPath,
        };
    } catch {
        return null;
    }
}

async function requestText(url: string, opts: {method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; signal?: AbortSignal} = {}): Promise<{status: number; text: string}> {
    const method = opts.method || "GET";
    const headers = opts.headers || {};
    const body = opts.body ?? null;
    const timeoutMs = opts.timeoutMs ?? 9000;
    const req = getNativeRequire();
    if (req) {
        const explicit = await resolveWebSearchProxy();
        if (explicit) {
            let bypass = false;
            try { bypass = shouldBypassProxy(new URL(url).hostname, explicit.proxyBypass); } catch { /* ignore */ }
            if (!bypass) {
                const r = await requestViaHttpProxy(req, explicit.proxyUrl, url, method, headers, body, timeoutMs, opts.signal, explicit);
                return {status: r.status, text: r.body.toString("utf8")};
            }
        } else {
            const proxy = resolveNodeProxy(req);
            if (proxy) {
                try {
                    const r = await requestViaHttpProxy(req, proxy, url, method, headers, body, timeoutMs, opts.signal);
                    return {status: r.status, text: r.body.toString("utf8")};
                } catch {
                    // 系统代理不可用/失败时回退直连（显式模型代理失败不回退，避免绕过用户配置）
                }
            }
        }
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const onAbort = () => ctrl.abort();
    if (opts.signal?.aborted) ctrl.abort();
    else opts.signal?.addEventListener("abort", onAbort, {once: true});
    try {
        const resp = await httpRequest(url, {method, headers, body, timeoutMs, signal: ctrl.signal});
        return {status: resp.status, text: new TextDecoder("utf-8").decode(resp.bytes)};
    } catch (e) {
        if (ctrl.signal.aborted) throw timedOutError("请求超时");
        throw e;
    } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
    }
}

/** 复用搜索的代理/直连通道发任意文本 HTTP 请求（ntfy 推送等外网请求共用） */
export async function requestTextSmart(
    url: string,
    opts: {method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; signal?: AbortSignal} = {},
): Promise<{status: number; text: string}> {
    return requestText(url, opts);
}

function htmlHeaders(): Record<string, string> {
    return {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    };
}

/** Wikipedia 全文搜索（无 Key 兜底，优先中文再英文；比 OpenSearch 宽松，能命中“费曼学习法”这类查询）。 */
export async function searchWikipedia(query: string, max = 5, lang: "zh" | "en" = "zh"): Promise<WebSearchResult[]> {
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${max}&srprop=snippet&format=json`;
    const resp = await requestText(url, {headers: {"User-Agent": UA, Accept: "application/json"}, timeoutMs: 9000});
    if (resp.status !== 200) throw new Error(`Wikipedia HTTP ${resp.status}`);
    const data = JSON.parse(resp.text) as any;
    const list: any[] = Array.isArray(data?.query?.search) ? data.query.search : [];
    const out: WebSearchResult[] = [];
    for (const item of list) {
        if (out.length >= max) break;
        const title = String(item?.title || "").trim();
        if (!title) continue;
        out.push({
            title,
            url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
            snippet: decodeHtml(String(item?.snippet || "")),
        });
    }
    return out;
}

/**
 * 联网搜索：依次尝试 DuckDuckGo HTML / Lite / POST，最后回退 Wikipedia。
 * 全部免 Key；失败时返回 ok:false 与合并后的错误说明。
 */
export async function searchWeb(query: string, max = 5): Promise<WebSearchResponse> {
    const q = String(query || "").trim();
    if (!q) return {ok: false, results: [], error: "空查询"};
    const errors: string[] = [];

    const getBackends: Array<{name: string; url: string; parse: (html: string, max: number) => WebSearchResult[]}> = [
        {name: "duckduckgo-html", url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, parse: parseDdgHtml},
        {name: "duckduckgo-lite", url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(q)}`, parse: parseDdgLite},
    ];
    for (const backend of getBackends) {
        try {
            const r = await requestText(backend.url, {headers: htmlHeaders()});
            if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
            const results = backend.parse(r.text, max);
            if (results.length) return {ok: true, results, source: backend.name};
            errors.push(`${backend.name}: 无结果`);
        } catch (e) {
            errors.push(`${backend.name}: ${errText(e)}`);
        }
    }
    try {
        const r = await requestText("https://html.duckduckgo.com/html/", {
            method: "POST",
            headers: {...htmlHeaders(), "Content-Type": "application/x-www-form-urlencoded"},
            body: `q=${encodeURIComponent(q)}`,
        });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const results = parseDdgHtml(r.text, max);
        if (results.length) return {ok: true, results, source: "duckduckgo-post"};
        errors.push("duckduckgo-post: 无结果");
    } catch (e) {
        errors.push(`duckduckgo-post: ${errText(e)}`);
    }

    for (const lang of ["zh", "en"] as const) {
        try {
            const wiki = await searchWikipedia(q, max, lang);
            if (wiki.length) return {ok: true, results: wiki, source: `wikipedia-${lang}`};
            errors.push(`wikipedia-${lang}: 无结果`);
        } catch (e) {
            errors.push(`wikipedia-${lang}: ${errText(e)}`);
        }
    }
    return {ok: false, results: [], error: errors.join(" | ") || "无结果"};
}

// ── 外部联网搜索提供商（参考 llm-hub externalWebSearch / webSearchMode）：内置 / Tavily / Brave ──
// 配置保存在本机库外运行态 ai-web-search.json；mode 显式区分 native/external，auto 兼容旧配置按 provider 推断。

export type AiWebSearchProvider = "auto" | "tavily" | "brave";
export type AiWebSearchMode = "auto" | "native" | "external";

export interface AiWebSearchConfig {
    version: 1;
    /** 显式搜索模式：auto=兼容旧配置（provider=tavily/brave 走外部，否则内置）；native=只用内置；external=只用外部提供商 */
    mode: AiWebSearchMode;
    provider: AiWebSearchProvider;
    tavilyApiKey: string;
    braveApiKey: string;
}

const AI_WEB_SEARCH_FILE = "ai-web-search.json";

export function resolveAiWebSearchMode(config: Pick<AiWebSearchConfig, "mode" | "provider">): "native" | "external" {
    if (config.mode === "native" || config.mode === "external") return config.mode;
    return config.provider === "tavily" || config.provider === "brave" ? "external" : "native";
}

/** 计算实际执行的外部提供商；native 模式或缺少可用 Key 时返回 null。 */
export function resolveAiWebSearchExternalProvider(config: AiWebSearchConfig): "tavily" | "brave" | null {
    if (resolveAiWebSearchMode(config) !== "external") return null;
    if (config.provider === "tavily") return "tavily";
    if (config.provider === "brave") return "brave";
    if (config.tavilyApiKey) return "tavily";
    if (config.braveApiKey) return "brave";
    return null;
}

export function defaultAiWebSearchConfig(): AiWebSearchConfig {
    return {version: 1, mode: "auto", provider: "auto", tavilyApiKey: "", braveApiKey: ""};
}

export function normalizeAiWebSearchConfig(raw: any): AiWebSearchConfig {
    const provider: AiWebSearchProvider = raw?.provider === "tavily" || raw?.provider === "brave" ? raw.provider : "auto";
    const mode: AiWebSearchMode = raw?.mode === "native" || raw?.mode === "external" ? raw.mode : "auto";
    return {
        version: 1,
        mode,
        provider,
        tavilyApiKey: String(raw?.tavilyApiKey || "").trim(),
        braveApiKey: String(raw?.braveApiKey || "").trim(),
    };
}

let webSearchConfigCache: AiWebSearchConfig | null = null;

export async function loadAiWebSearchConfig(): Promise<AiWebSearchConfig> {
    if (webSearchConfigCache) return webSearchConfigCache;
    try {
        const raw = await loadLocalStateJson<any>(AI_WEB_SEARCH_FILE);
        if (raw) {
            webSearchConfigCache = normalizeAiWebSearchConfig(raw);
            return webSearchConfigCache;
        }
    } catch {
        // 配置缺失/损坏时回退内置免 Key 搜索
    }
    webSearchConfigCache = defaultAiWebSearchConfig();
    return webSearchConfigCache;
}

export async function saveAiWebSearchConfig(raw: AiWebSearchConfig): Promise<AiWebSearchConfig> {
    const config = normalizeAiWebSearchConfig(raw);
    await saveLocalStateJson(AI_WEB_SEARCH_FILE, config);
    webSearchConfigCache = config;
    return config;
}

export function parseTavilyResponse(data: any, max = 5): WebSearchResult[] {
    const list: any[] = Array.isArray(data?.results) ? data.results : [];
    const out: WebSearchResult[] = [];
    for (const item of list) {
        if (out.length >= max) break;
        const url = String(item?.url || "").trim();
        const title = String(item?.title || "").trim() || url;
        if (!url) continue;
        out.push({title, url, snippet: String(item?.content || item?.snippet || "").trim().slice(0, 600)});
    }
    return out;
}

export function parseBraveResponse(data: any, max = 5): WebSearchResult[] {
    const list: any[] = Array.isArray(data?.web?.results) ? data.web.results : [];
    const out: WebSearchResult[] = [];
    for (const item of list) {
        if (out.length >= max) break;
        const url = String(item?.url || "").trim();
        const title = String(item?.title || "").trim() || url;
        if (!url) continue;
        const snippet = decodeHtml(String(item?.description || item?.snippet || "").replace(/<[^>]+>/g, " ")).trim();
        out.push({title, url, snippet: snippet.slice(0, 600)});
    }
    return out;
}

function apiErrorText(text: string, status: number): string {
    const raw = String(text || "").trim();
    if (!raw) return `HTTP ${status}`;
    try {
        const parsed = JSON.parse(raw);
        const msg = parsed?.error?.message || parsed?.message || parsed?.detail || parsed?.error;
        if (typeof msg === "string" && msg.trim()) return `HTTP ${status}: ${msg.trim().slice(0, 200)}`;
    } catch {
        // 非 JSON 错误正文
    }
    return `HTTP ${status}: ${raw.slice(0, 200)}`;
}

/** Tavily Search API（POST /search）。 */
export async function searchTavily(query: string, max: number, apiKey: string): Promise<WebSearchResult[]> {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("Tavily API Key 未配置");
    const q = String(query || "").trim();
    if (!q) return [];
    const count = Math.max(1, Math.min(20, Math.floor(max) || 5));
    const resp = await requestText("https://api.tavily.com/search", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": UA,
        },
        body: JSON.stringify({
            api_key: key,
            query: q,
            max_results: count,
            search_depth: "basic",
            include_answer: false,
            include_raw_content: false,
        }),
        timeoutMs: 15000,
    });
    if (resp.status !== 200) throw new Error(apiErrorText(resp.text, resp.status));
    let data: any;
    try {
        data = JSON.parse(resp.text);
    } catch {
        throw new Error("Tavily 返回了无效 JSON");
    }
    return parseTavilyResponse(data, count);
}

/** Brave Search API（GET /res/v1/web/search，X-Subscription-Token）。 */
export async function searchBrave(query: string, max: number, apiKey: string): Promise<WebSearchResult[]> {
    const key = String(apiKey || "").trim();
    if (!key) throw new Error("Brave Search API Key 未配置");
    const q = String(query || "").trim();
    if (!q) return [];
    const count = Math.max(1, Math.min(20, Math.floor(max) || 5));
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&count=${count}`;
    const resp = await requestText(url, {
        headers: {
            Accept: "application/json",
            "Accept-Encoding": "identity",
            "X-Subscription-Token": key,
            "User-Agent": UA,
        },
        timeoutMs: 15000,
    });
    if (resp.status !== 200) throw new Error(apiErrorText(resp.text, resp.status));
    let data: any;
    try {
        data = JSON.parse(resp.text);
    } catch {
        throw new Error("Brave 返回了无效 JSON");
    }
    return parseBraveResponse(data, count);
}

/** 按已保存配置联网搜索：native 只走内置免 Key（忽略外部 Key）；external 只走 Tavily/Brave 且失败不回退；auto 兼容旧配置。 */
export async function searchWebConfigured(query: string, max = 5, configOverride?: AiWebSearchConfig): Promise<WebSearchResponse> {
    const q = String(query || "").trim();
    if (!q) return {ok: false, results: [], error: "空查询"};
    const config = normalizeAiWebSearchConfig(configOverride ?? await loadAiWebSearchConfig());
    if (resolveAiWebSearchMode(config) === "native") return searchWeb(q, max);
    const provider = resolveAiWebSearchExternalProvider(config);
    if (!provider) {
        return {ok: false, results: [], error: "外部联网搜索未配置提供商或 API Key（请填写 Tavily / Brave API Key，或将模式切回内置）"};
    }
    try {
        const results = provider === "tavily"
            ? await searchTavily(q, max, config.tavilyApiKey)
            : await searchBrave(q, max, config.braveApiKey);
        if (!results.length) return {ok: false, results: [], source: provider, error: `${provider}: 无结果`};
        return {ok: true, results, source: provider};
    } catch (e) {
        return {ok: false, results: [], source: provider, error: `${provider}: ${errText(e)}`};
    }
}

/** 把搜索结果格式化成注入系统提示的上下文块。 */
export function formatSearchContext(results: WebSearchResult[], query?: string): string {
    if (!results.length) return "";
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const qLine = query ? `\n检索词："${query}"` : "";
    const lines = results.map((r, i) =>
        `[${i + 1}] ${r.title}\n    ${r.url}${r.snippet ? `\n    ${r.snippet}` : ""}`,
    );
    return `### 实时联网搜索结果（抓取时间 ${stamp}，由宿主应用实时获取，可作为当前事实来源）${qLine}\n${lines.join("\n")}`;
}

/** 来源短标签（用于 UI 提示）。 */
export function webSearchSourceLabel(source?: string): string {
    if (!source) return "联网搜索";
    if (source === "tavily") return "Tavily";
    if (source === "brave") return "Brave Search";
    if (source.startsWith("duckduckgo")) return "DuckDuckGo";
    if (source.startsWith("wikipedia")) return `Wikipedia (${source.split("-")[1] || "zh"})`;
    return source;
}