// 远程 HTTP 传输层(网盘 / Git 仓库等云端后端共用)。
// 桌面端直接用 Node https:可自定义任意请求头(Cookie / User-Agent / Authorization)、
// 支持二进制请求体、自动跟随 30x 跳转,无响应大小限制;
// 浏览器端(无 Node 集成)回退思源内核代理,响应上限 32MB、不支持二进制请求体。
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";
import {openProxyTunnel, type HttpProxyOptions} from "./http-proxy";

export interface HttpResponse {
    status: number;
    bytes: ArrayBuffer;
    contentType: string;
    /** 响应头(键统一小写;429 退避读 Retry-After 用) */
    headers: Record<string, string>;
}

// 响应头归一化:Node 的 IncomingHttpHeaders 值是 string | string[],
// 浏览器 Headers 走 forEach。键统一小写,调用方只按小写取。
function headerRecord(src: any): Record<string, string> {
    const out: Record<string, string> = {};
    if (!src) return out;
    if (typeof src.forEach === "function" && typeof src.get === "function") {
        (src as Headers).forEach((value, key) => {
            out[String(key).toLowerCase()] = String(value);
        });
        return out;
    }
    for (const key of Object.keys(src)) {
        const value = src[key];
        out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    }
    return out;
}

// 0.6.828：参考 LocalSend d73532df / Syncthing 5febc056a 的入站边界语义，
// 超限请求不提前销毁连接以保证 413 正常回包，但响应必须带 Connection: close 并在 flush 后关闭，
// 避免服务端继续排空对端无限流式上传、长期占用连接名额；同时清空已缓存请求分块，释放敏感数据。
const LAN_HTTP_FORCE_CLOSE_KEY = "__lansyncForceCloseAfterResponse";

export function markLanHttpForceClose(req: any): void {
    try {
        if (req) (req as any)[LAN_HTTP_FORCE_CLOSE_KEY] = true;
    } catch { /* 忽略 */ }
    try {
        const sock = req?.socket;
        if (sock) (sock as any)[LAN_HTTP_FORCE_CLOSE_KEY] = true;
    } catch { /* 忽略 */ }
}

/** 读取并清除一次性的连接关闭标记（兼容 res.req / res.socket / req.socket 三种承载位置）。 */
export function consumeLanHttpForceClose(res: any): boolean {
    try {
        const req = res?.req;
        let found = false;
        const candidates = [res, req, res?.socket, req?.socket];
        for (const obj of candidates) {
            if (obj && (obj as any)[LAN_HTTP_FORCE_CLOSE_KEY] === true) {
                found = true;
                (obj as any)[LAN_HTTP_FORCE_CLOSE_KEY] = false;
            }
        }
        return found;
    } catch {
        return false;
    }
}

/** 清空已缓存的请求体分块并清零内容，避免异常/超限请求把数据继续留在内存中。 */
export function clearLanHttpBuffers(chunks: any[]): void {
    if (!Array.isArray(chunks)) return;
    for (const chunk of chunks) {
        try {
            if (chunk && typeof chunk.fill === "function") chunk.fill(0);
        } catch { /* 忽略 */ }
    }
    chunks.length = 0;
}

export interface HttpRequestOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array | null;
    /** 非桌面端跳过直连、强制走内核代理。凭据在 Cookie/UA 头里的请求(如百度网盘)
     *  必须开启:浏览器禁设这两个头,直连即使"成功"也是无凭据响应。 */
    forceProxy?: boolean;
    /** 响应头超时(毫秒);浏览器端默认 45s。Node 端使用 socket 60s 超时。 */
    timeoutMs?: number;
    /** 取消信号:暂停同步/页面退出时中止正在等待的请求。 */
    signal?: AbortSignal;
    /** 显式 HTTP(S) 代理 URL（桌面端生效，如 http://127.0.0.1:7890）；留空则直连。 */
    proxyUrl?: string;
    /** 逗号分隔的排除主机（如 api.openai.com, localhost），命中后直连。 */
    proxyBypass?: string;
    /** 代理 TLS 自定义 CA 证书文件路径（PEM，桌面端） */
    proxyCaPath?: string;
    /** 代理 TLS 客户端证书/私钥文件路径（PEM，需成对配置） */
    proxyClientCertPath?: string;
    proxyClientKeyPath?: string;
}

// 内核鉴权头(与 api/file.ts 一致;本地桌面端无需 token,此处防御性补充)
export function kernelAuthHeaders(): Record<string, string> {
    const w = window as any;
    const token = w?.siyuan?.config?.system?.conf?.api?.token;
    return token ? {Authorization: `Token ${token}`} : {};
}

// RawURL base64(内核代理参数编码)
export function b64url(s: string): string {
    const bytes = new TextEncoder().encode(s);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// 跨域跳转不再转发凭据(OneDrive /content 会 302 到预签名 CDN:
// 带 Authorization 访问 CDN 会 401,去掉后 200;Cookie 同理)
function redirectHeaders(headers: Record<string, string>, from: URL, to: URL): Record<string, string> {
    if (from.origin === to.origin) return headers;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        if (/^(authorization|cookie|proxy-authorization)$/i.test(k)) continue;
        out[k] = v;
    }
    return out;
}

// 浏览器端超时:移动网络切网/断网时 fetch 可能既不返回也不抛错,
// 必须主动 abort,否则同步会一直停在“同步中”。
const BROWSER_HEAD_TIMEOUT = 45_000;
const BROWSER_BODY_IDLE_TIMEOUT = 45_000;

function abortError(message = "请求已取消"): Error {
    const err = new Error(message);
    err.name = "AbortError";
    return err;
}

function timeoutError(label: string, timeoutMs: number): Error {
    const err = new Error(`请求超时(${Math.round(timeoutMs / 1000)}s ${label})`);
    (err as any).code = "ETIMEDOUT";
    return err;
}

interface AbortGate {
    signal: AbortSignal;
    timedOut: () => boolean;
    /** 响应头已到,停止头部计时;body 读取另用空闲超时 */
    clearHeaderTimer: () => void;
    dispose: () => void;
}

function makeAbortGate(timeoutMs: number, external?: AbortSignal): AbortGate {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const onAbort = (): void => {
        if (!controller.signal.aborted) controller.abort();
    };
    if (external) {
        if (external.aborted) onAbort();
        else external.addEventListener("abort", onAbort, {once: true});
    }
    if (timeoutMs > 0 && !controller.signal.aborted) {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
    }
    return {
        signal: controller.signal,
        timedOut: () => timedOut,
        clearHeaderTimer: () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        },
        dispose: () => {
            if (timer) clearTimeout(timer);
            timer = null;
            external?.removeEventListener("abort", onAbort);
        },
    };
}

// 每次 read 单独计时:只要还有数据到达就不算超时,避免大文件被总时长误杀。
function readStreamWithIdleTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    idleMs: number,
    signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    return new Promise((resolve, reject) => {
        let finished = false;
        const finish = (fn: (v: any) => void, value: any): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal.removeEventListener("abort", onAbort);
            fn(value);
        };
        const onAbort = (): void => {
            try {
                void reader.cancel();
            } catch {
                // ignore
            }
            finish(reject, abortError());
        };
        const timer = setTimeout(() => {
            try {
                void reader.cancel();
            } catch {
                // ignore
            }
            finish(reject, timeoutError("无数据", idleMs));
        }, idleMs);
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, {once: true});
        reader.read().then(v => finish(resolve, v), e => finish(reject, e));
    });
}

async function readBodyWithIdleTimeout(resp: Response, idleMs: number, signal: AbortSignal): Promise<ArrayBuffer> {
    if (!resp.body) return await resp.arrayBuffer();
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const {done, value} = await readStreamWithIdleTimeout(reader, idleMs, signal);
            if (done) break;
            if (!value || value.length === 0) continue;
            chunks.push(value);
            total += value.length;
        }
    } catch (e) {
        try {
            await reader.cancel();
        } catch {
            // ignore
        }
        throw e;
    } finally {
        // 参考 LocalSend 2323dd94：完成或失败后释放 reader 锁，避免流长期被占用。
        try {
            reader.releaseLock();
        } catch {
            // ignore
        }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out.buffer;
}


// Node https/http 请求(桌面端):任意头、二进制 body,自动跟随 30x 跳转
// 复用 keep-alive 连接:OneDrive 每个文件要走 1-3 个请求,每次都重新 TLS 握手
// 会平白多出 0.5-1s/请求;共享 Agent 后连接可跨文件复用。
const keepAliveAgents: Record<string, any> = {};
function getKeepAliveAgent(mod: any, key: string): any {
    let agent = keepAliveAgents[key];
    if (!agent && typeof mod?.Agent === "function") {
        agent = new mod.Agent({keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16});
        keepAliveAgents[key] = agent;
    }
    return agent;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
    const lower = name.toLowerCase();
    return Object.keys(headers).some(k => k.toLowerCase() === lower);
}

// 桌面端 Node 请求（非流式/流式共用）：支持显式代理 CONNECT 隧道、自动跟随 30x 跳转。
// 直连复用 keep-alive 连接；代理隧道每次新建 socket（由自定义 Agent 注入）。
async function sendNodeRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    redirects: number,
    signal: AbortSignal | undefined,
    proxy: HttpProxyOptions | undefined,
    onChunk?: (chunk: Uint8Array) => void,
): Promise<HttpResponse> {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境不支持 Node http(s) 请求");
    if (signal?.aborted) throw abortError();
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        throw new Error(`URL 无效: ${url}`);
    }
    let tunnel: Awaited<ReturnType<typeof openProxyTunnel>> = null;
    try {
        tunnel = await openProxyTunnel(url, proxy?.proxyUrl, proxy?.proxyBypass, {
            timeoutMs: 60_000,
            signal,
            proxyCaPath: proxy?.proxyCaPath,
            proxyClientCertPath: proxy?.proxyClientCertPath,
            proxyClientKeyPath: proxy?.proxyClientKeyPath,
        });
    } catch (e) {
        if (signal?.aborted) throw abortError();
        throw e;
    }
    if (signal?.aborted) {
        try {
            tunnel?.socket.destroy();
        } catch {
            // ignore
        }
        throw abortError();
    }
    return await new Promise<HttpResponse>((resolve, reject) => {
        let r: any;
        const onResponse = (res: any): void => {
            const status = res.statusCode || 0;
            const loc = res.headers?.location;
            if (status >= 300 && status < 400 && loc && redirects < 5) {
                res.resume(); // 丢弃跳转响应体
                let nextUrl: URL;
                try {
                    nextUrl = new URL(loc, u);
                } catch (e) {
                    reject(e);
                    return;
                }
                sendNodeRequest(
                    nextUrl.toString(),
                    method,
                    redirectHeaders(headers, u, nextUrl),
                    body,
                    redirects + 1,
                    signal,
                    proxy,
                    onChunk,
                ).then(resolve, reject);
                return;
            }
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => {
                chunks.push(c);
                if (onChunk) {
                    try {
                        onChunk(new Uint8Array(c));
                    } catch {
                        // 消费回调异常不影响响应收尾
                    }
                }
            });
            res.on("end", () => {
                const buf = Buffer.concat(chunks);
                const out = new Uint8Array(buf.length);
                out.set(buf);
                resolve({status, bytes: out.buffer, contentType: String(res.headers?.["content-type"] || ""), headers: headerRecord(res.headers)});
            });
            res.on("error", reject);
        };
        try {
            if (tunnel) {
                // HTTPS 目标已在 openProxyTunnel 内完成 TLS 包装，这里统一用 http 模块
                // 在隧道 socket 上发送 HTTP 请求（与 llm-hub proxyFetch 一致）。
                const httpMod = req("http");
                const agent = new httpMod.Agent({keepAlive: false});
                agent.createConnection = () => tunnel!.socket;
                const reqHeaders = hasHeader(headers, "host") ? headers : {...headers, Host: u.host};
                r = httpMod.request({
                    method,
                    path: u.pathname + u.search,
                    headers: reqHeaders,
                    timeout: 60000,
                    agent,
                    setHost: false,
                }, onResponse);
            } else {
                let mod: any;
                try {
                    mod = req(url.startsWith("http://") ? "http" : "https");
                } catch (e) {
                    reject(new Error(`无法加载 Node http(s) 模块: ${e}`));
                    return;
                }
                r = mod.request(u, {
                    method,
                    headers,
                    timeout: 60000,
                    agent: getKeepAliveAgent(mod, url.startsWith("http://") ? "http" : "https"),
                }, onResponse);
            }
        } catch (e) {
            try {
                tunnel?.socket.destroy();
            } catch {
                // ignore
            }
            reject(e);
            return;
        }
        const onAbort = (): void => {
            try {
                r.destroy(abortError());
            } catch {
                // ignore
            }
            try {
                tunnel?.socket.destroy();
            } catch {
                // ignore
            }
        };
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, {once: true});
        }
        r.on("close", () => signal?.removeEventListener("abort", onAbort));
        r.on("timeout", () => r.destroy(new Error("请求超时(60s)")));
        r.on("error", reject);
        if (body !== null) {
            const payload = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
            r.setHeader("Content-Length", payload.length);
            r.write(payload);
        }
        r.end();
    });
}

function nodeRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    redirects = 0,
    signal?: AbortSignal,
    proxy?: HttpProxyOptions,
): Promise<HttpResponse> {
    return sendNodeRequest(url, method, headers, body, redirects, signal, proxy);
}

// 内核代理端点探测结果(浏览器端;"" = 未探测)
let proxyMode: "" | "new" | "old" = "";

// 浏览器端:经思源内核代理请求(新版透传方法与请求体,旧版 JSON 包裹)。
// body 支持 Uint8Array:内核 httpProxy 把进站 body 原样流式转发给上游
// (kernel/api/network.go httpProxy:http.NewRequestWithContext(..., c.Request.Body)
// + ContentLength/Content-Type 透传)—— 网盘上传分片(二进制 multipart)因此可行。
async function proxyRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    opts: HttpRequestOptions = {},
): Promise<HttpResponse> {
    if (proxyMode !== "old") {
        // 新版内核(v3.8+):/api/network/proxy?u=<b64url>&h=<b64url(headers)>&t=<timeout>
        // 方法与请求体由本请求透传;响应为原始字节流(上限 32MB)
        const headTimeout = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 95_000;
        const gate = makeAbortGate(headTimeout, opts.signal);
        try {
            // 内核要求 h 是 map[string][]string(Go http.Header 的形状),
            // 传扁平的 string 值会被拒:parse [h] failed: cannot unmarshal string into []string
            const multi: Record<string, string[]> = {};
            for (const [k, v] of Object.entries(headers)) multi[k] = [v];
            const h = b64url(JSON.stringify(multi));
            const resp = await fetch(`/api/network/proxy?u=${b64url(url)}&h=${encodeURIComponent(h)}&t=90s`, {
                method,
                headers: {
                    ...kernelAuthHeaders(),
                    ...(body !== null ? {"Content-Type": headers["Content-Type"] || "application/x-www-form-urlencoded"} : {}),
                },
                body: body !== null ? (body as unknown as BodyInit) : undefined,
                signal: gate.signal,
            });
            gate.clearHeaderTimer();
            if (resp.status !== 404) {
                proxyMode = "new";
                // 代理把自身 Content-Type 固定成 application/octet-stream(防嗅探),
                // 上游真实类型在 Siyuan-Proxy-Content-Type 里
                return {
                    status: resp.status,
                    bytes: await readBodyWithIdleTimeout(resp, BROWSER_BODY_IDLE_TIMEOUT, gate.signal),
                    contentType: resp.headers.get("siyuan-proxy-content-type") || resp.headers.get("content-type") || "",
                    headers: headerRecord(resp.headers),
                };
            }
        } catch (e) {
            if (opts.signal?.aborted) throw abortError();
            if (gate.timedOut()) throw timeoutError("无响应", headTimeout);
            if ((e as any)?.code === "ETIMEDOUT") throw e;
            // 其他失败继续尝试旧端点
        } finally {
            gate.dispose();
        }
        if (proxyMode === "") proxyMode = "old";
    }
    // 旧版内核:/api/fetch/proxy(JSON 包裹,payload 仅支持字符串)
    if (body instanceof Uint8Array) {
        throw new Error("当前思源内核版本不支持经代理上传(需 3.8+ 或使用桌面端)");
    }
    const gate = makeAbortGate(95_000, opts.signal);
    try {
        const resp = await fetch("/api/fetch/proxy", {
            method: "POST",
            headers: {"Content-Type": "application/json", ...kernelAuthHeaders()},
            body: JSON.stringify({
                url,
                method,
                headers,
                timeout: 90000,
                ...(body !== null ? {contentType: headers["Content-Type"] || "application/x-www-form-urlencoded", payload: body} : {}),
            }),
            signal: gate.signal,
        });
        gate.clearHeaderTimer();
        if (resp.status === 404) {
            throw new Error("思源内核代理不可用,请升级思源或使用桌面端");
        }
        proxyMode = "old";
        return {status: resp.status, bytes: await readBodyWithIdleTimeout(resp, BROWSER_BODY_IDLE_TIMEOUT, gate.signal), contentType: resp.headers.get("content-type") || "", headers: headerRecord(resp.headers)};
    } catch (e) {
        if (opts.signal?.aborted) throw abortError();
        if (gate.timedOut()) throw timeoutError("无响应", 95_000);
        throw e;
    } finally {
        gate.dispose();
    }
}

// 浏览器/移动端直连:令牌留在**真实请求头**里。
// 内核代理只能把上游请求头塞进 URL 的 h 查询参数(kernel/api/network.go 的
// parseForwardProxyParams 只额外转发 Content-Type),base64 不是加密 ——
// 那等于把令牌写进 URL,会进浏览器历史、内核与中间代理的访问日志。
// GitHub API 允许跨域(实测带 Authorization 的直连返回 401 而非 CORS 错误),
// 所以优先直连,网络/CORS 失败才回退代理。
async function directRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    opts: HttpRequestOptions = {},
): Promise<HttpResponse> {
    const headTimeout = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : BROWSER_HEAD_TIMEOUT;
    const gate = makeAbortGate(headTimeout, opts.signal);
    try {
        const resp = await fetch(url, {
            method,
            headers,
            body: body === null ? undefined : (typeof body === "string" ? body : new Uint8Array(body)),
            signal: gate.signal,
        });
        gate.clearHeaderTimer();
        const bytes = await readBodyWithIdleTimeout(resp, BROWSER_BODY_IDLE_TIMEOUT, gate.signal);
        return {status: resp.status, bytes, contentType: resp.headers.get("content-type") || "", headers: headerRecord(resp.headers)};
    } catch (e) {
        if (gate.timedOut()) throw timeoutError("无响应", headTimeout);
        if (opts.signal?.aborted) throw abortError();
        throw e;
    } finally {
        gate.dispose();
    }
}

// 流式请求的 Node 实现：每收到一块响应数据就回调 onChunk，同时累积完整响应。
// 与 nodeRequest 共享同一套代理/重定向/取消/超时语义，供 AI 对话 SSE 使用。
function nodeStreamRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    onChunk: ((chunk: Uint8Array) => void) | undefined,
    redirects = 0,
    signal?: AbortSignal,
    proxy?: HttpProxyOptions,
): Promise<HttpResponse> {
    return sendNodeRequest(url, method, headers, body, redirects, signal, proxy, onChunk);
}

// 浏览器/移动端 fetch 流式读取；返回前累积全部字节。
async function fetchStreamRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    onChunk: ((chunk: Uint8Array) => void) | undefined,
    signal?: AbortSignal,
): Promise<HttpResponse> {
    const resp = await fetch(url, {
        method,
        headers,
        body: body === null ? undefined : (typeof body === "string" ? body : new Uint8Array(body)),
        signal,
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    const push = (bytes: Uint8Array): void => {
        if (!bytes.length) return;
        chunks.push(bytes);
        total += bytes.length;
        if (onChunk) {
            try {
                onChunk(bytes);
            } catch {
                // ignore consumer errors
            }
        }
    };
    if (resp.body) {
        const reader = resp.body.getReader();
        try {
            while (true) {
                const {done, value} = await reader.read();
                if (done) break;
                if (value?.length) push(new Uint8Array(value));
            }
        } catch (e) {
            try {
                await reader.cancel();
            } catch {
                // ignore
            }
            throw e;
        } finally {
            // 参考 LocalSend 2323dd94：流式响应完成/取消后释放 reader 锁。
            try {
                reader.releaseLock();
            } catch {
                // ignore
            }
        }
    } else {
        push(new Uint8Array(await resp.arrayBuffer()));
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return {
        status: resp.status,
        bytes: out.buffer,
        contentType: resp.headers.get("content-type") || "",
        headers: headerRecord(resp.headers),
    };
}

/**
 * 流式 HTTP 请求：每个响应数据块到达时回调 onChunk，最后返回完整响应。
 * 桌面端走 Node http(s)；移动端优先 fetch 流式，直连失败（如 CORS）时退回
 * httpRequest 缓冲读取（此时只在响应结束后回调一次完整内容）。
 */
export async function httpStreamRequest(
    url: string,
    opts: HttpRequestOptions = {},
    onChunk?: (chunk: Uint8Array) => void,
): Promise<HttpResponse> {
    const method = opts.method || "GET";
    const headers = opts.headers || {};
    const body = opts.body === undefined ? null : opts.body;
    if (isNodeModulesAvailable()) {
        return await nodeStreamRequest(url, method, headers, body, onChunk, 0, opts.signal, {
            proxyUrl: opts.proxyUrl,
            proxyBypass: opts.proxyBypass,
            proxyCaPath: opts.proxyCaPath,
            proxyClientCertPath: opts.proxyClientCertPath,
            proxyClientKeyPath: opts.proxyClientKeyPath,
        });
    }
    let emitted = false;
    const wrapped = (chunk: Uint8Array): void => {
        emitted = true;
        onChunk?.(chunk);
    };
    if (typeof fetch === "function") {
        try {
            return await fetchStreamRequest(url, method, headers, body, wrapped, opts.signal);
        } catch (e) {
            if (opts.signal?.aborted) throw abortError();
            if (emitted) throw e;
            // 请求尚未返回任何内容：降到统一缓冲请求（含内核代理回退）
        }
    }
    const resp = await httpRequest(url, opts);
    if (onChunk && resp.bytes.byteLength) {
        try {
            onChunk(new Uint8Array(resp.bytes));
        } catch {
            // ignore
        }
    }
    return resp;
}

// 统一请求入口:桌面端走 Node https,浏览器端优先直连、失败回退内核代理。
// 调用方负责注入自己的默认头(鉴权 / UA / Accept-Encoding)。
// body 支持 Uint8Array(经内核代理流式转发,移动端上传网盘分片用)。
export async function httpRequest(url: string, opts: HttpRequestOptions = {}): Promise<HttpResponse> {
    const method = opts.method || "GET";
    const headers = opts.headers || {};
    const body = opts.body === undefined ? null : opts.body;
    if (isNodeModulesAvailable()) {
        return await nodeRequest(url, method, headers, body, 0, opts.signal, {
            proxyUrl: opts.proxyUrl,
            proxyBypass: opts.proxyBypass,
            proxyCaPath: opts.proxyCaPath,
            proxyClientCertPath: opts.proxyClientCertPath,
            proxyClientKeyPath: opts.proxyClientKeyPath,
        });
    }
    // 移动端明确离线时不要先等 45s 直连超时再回退内核代理;直接给可重试的结论。
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
        throw new Error("设备当前离线,等待网络恢复后自动重试");
    }
    if (opts.forceProxy) {
        if (proxyMode === "old" && body instanceof Uint8Array) {
            throw new Error("当前思源内核版本不支持经代理上传(需 3.8+ 或使用桌面端)");
        }
        return await proxyRequest(url, method, headers, body, opts);
    }
    try {
        return await directRequest(url, method, headers, body, opts);
    } catch (e) {
        if (opts.signal?.aborted) throw abortError();
        // 超时/离线不是 CORS 问题,回退代理只会让用户再等 95s;直接交给同步层
        // 判定为网络中断并保留断点,网络恢复后重试。
        if ((e as any)?.code === "ETIMEDOUT") throw e;
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            throw new Error("设备当前离线,等待网络恢复后自动重试");
        }
        // 直连失败(跨域被拒 / 网络不通 / 需要系统代理):回退内核代理。
        // 注意只在 fetch **抛异常**时回退 —— 401/403/404 是正常响应,
        // 再发一次等于把同一份凭据又塞进 URL 一遍
    }
    return await proxyRequest(url, method, headers, body, opts);
}

/** 测试用（0.6.827）：参考 LocalSend 2323dd94，HTTP 响应流完成/取消/失败后释放 reader 锁并取消源流。 */
export async function lanHttpStreamCleanup0827ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const makeReader = (steps: any[], opts: {cancelThrows?: boolean} = {}) => {
        let i = 0;
        const state = {reads: 0, cancels: 0, releases: 0};
        const reader = {
            read: async () => {
                state.reads++;
                if (i >= steps.length) return {done: true, value: undefined};
                const s = steps[i++];
                if (s && s.error) throw s.error;
                return {done: false, value: s};
            },
            cancel: async () => { state.cancels++; if (opts.cancelThrows) throw new Error("cancel failed"); },
            releaseLock: () => { state.releases++; },
        };
        return {reader, state};
    };
    const fakeResp = (reader: any): any => ({
        status: 200,
        ok: true,
        headers: new Headers({"content-type": "text/plain"}),
        body: {getReader: () => reader},
    });
    const savedFetch = (globalThis as any).fetch;
    try {
        {
            const {reader, state} = makeReader([new Uint8Array([1, 2]), new Uint8Array([3])]);
            const buf = await readBodyWithIdleTimeout(fakeResp(reader), 200, new AbortController().signal);
            const bytes = Array.from(new Uint8Array(buf));
            rec("read_body_complete_releases_lock",
                JSON.stringify(bytes) === "[1,2,3]" && state.releases === 1 && state.cancels === 0,
                {bytes, state});
        }
        {
            const {reader, state} = makeReader([new Uint8Array([9]), {error: new Error("stream boom")}]);
            let failed = "";
            try { await readBodyWithIdleTimeout(fakeResp(reader), 200, new AbortController().signal); }
            catch (e: any) { failed = String(e?.message || e); }
            rec("read_body_error_cancels_and_releases",
                failed.includes("stream boom") && state.cancels === 1 && state.releases === 1,
                {failed, state});
        }
        {
            const {reader, state} = makeReader([new Uint8Array([4, 5]), new Uint8Array([6])]);
            (globalThis as any).fetch = async () => fakeResp(reader);
            const chunks: number[][] = [];
            const res = await fetchStreamRequest("http://unit.test/stream", "GET", {}, null, c => chunks.push(Array.from(c)));
            rec("fetch_stream_complete_releases_lock",
                Array.from(new Uint8Array(res.bytes)).join(",") === "4,5,6" && chunks.length === 2
                && state.releases === 1 && state.cancels === 0,
                {bytes: Array.from(new Uint8Array(res.bytes)), chunks, state});
        }
        {
            const {reader, state} = makeReader([new Uint8Array([7]), {error: new Error("fetch stream boom")}], {cancelThrows: true});
            (globalThis as any).fetch = async () => fakeResp(reader);
            let failed = "";
            try { await fetchStreamRequest("http://unit.test/stream", "GET", {}, null, undefined); }
            catch (e: any) { failed = String(e?.message || e); }
            rec("fetch_stream_error_cancels_and_releases",
                failed.includes("fetch stream boom") && state.cancels === 1 && state.releases === 1,
                {failed, state});
        }
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    } finally {
        (globalThis as any).fetch = savedFetch;
    }
    return {ok: checks.length === 4 && checks.every(c => c.ok), checks};
}
