// HTTP(S) 代理配置与 CONNECT 隧道（桌面端）。
// 对齐 llm-hub 的全局代理设置：Proxy URL + 逗号分隔的排除主机列表，
// 通过 HTTP CONNECT 隧道请求目标；支持代理 URL 内嵌 Basic 认证。
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";

export interface HttpProxyOptions {
    proxyUrl?: string;
    proxyBypass?: string;
}

export function parseProxyUrl(raw: unknown): URL | null {
    let s = String(raw ?? "").trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
    try {
        const u = new URL(s);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        if (!u.hostname) return null;
        return u;
    } catch {
        return null;
    }
}

/** 规范化代理 URL：缺省协议补 http://，去掉尾部路径；非法时返回空串。 */
export function normalizeProxyUrl(raw: unknown): string {
    const u = parseProxyUrl(raw);
    if (!u) return "";
    const auth = u.username || u.password
        ? `${u.username}${u.password ? `:${u.password}` : ""}@`
        : "";
    return `${u.protocol}//${auth}${u.host}`;
}

/** 规范化排除列表：逗号/换行分隔，去重并小写化，统一用 ", " 连接。 */
export function normalizeProxyBypass(raw: unknown): string {
    const text = typeof raw === "string" ? raw : "";
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of text.split(/[,;\n，；]+/)) {
        const item = part.trim().toLowerCase();
        if (!item || seen.has(item)) continue;
        seen.add(item);
        out.push(item);
    }
    return out.join(", ");
}

/** 主机是否命中排除列表：支持精确匹配、.example.com 与 *.example.com 后缀匹配。 */
export function shouldBypassProxy(hostname: string, bypassList?: string): boolean {
    const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return false;
    const entries = String(bypassList || "").split(/[,;\n，；]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    for (const entry of entries) {
        if (entry === host) return true;
        const suffix = entry.startsWith("*.") ? entry.slice(1) : entry.startsWith(".") ? entry : "";
        if (suffix && (host === suffix.slice(1) || host.endsWith(suffix))) return true;
    }
    return false;
}

function proxyAbortError(): Error {
    const err = new Error("请求已取消");
    err.name = "AbortError";
    return err;
}

function proxyTimeoutError(label: string, timeoutMs: number): Error {
    const err = new Error(`请求超时(${Math.round(timeoutMs / 1000)}s ${label})`);
    (err as any).code = "ETIMEDOUT";
    return err;
}

function proxyAuthHeader(proxy: URL): string {
    if (!proxy.username && !proxy.password) return "";
    const user = decodeURIComponent(proxy.username || "");
    const pass = decodeURIComponent(proxy.password || "");
    return "Basic " + Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
}

function connectTunnel(
    proxy: URL,
    targetHost: string,
    targetPort: number,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<any> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(proxyAbortError());
            return;
        }
        const req = getNativeRequire();
        if (!req) {
            reject(new Error("当前环境不支持 Node 代理连接"));
            return;
        }
        const isHttpsProxy = proxy.protocol === "https:";
        let mod: any;
        try {
            mod = req(isHttpsProxy ? "https" : "http");
        } catch (e) {
            reject(new Error(`无法加载 Node http(s) 模块: ${e}`));
            return;
        }
        const headers: Record<string, string> = {
            Host: `${targetHost}:${targetPort}`,
        };
        const auth = proxyAuthHeader(proxy);
        if (auth) headers["Proxy-Authorization"] = auth;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let connectReq: any = null;
        const cleanup = (): void => {
            if (timer) clearTimeout(timer);
            timer = null;
            signal?.removeEventListener("abort", onAbort);
        };
        const fail = (err: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };
        const onAbort = (): void => {
            try {
                connectReq?.destroy();
            } catch {
                // ignore
            }
            fail(proxyAbortError());
        };
        try {
            connectReq = mod.request({
                host: proxy.hostname.replace(/^\[|\]$/g, ""),
                port: Number(proxy.port) || (isHttpsProxy ? 443 : 80),
                method: "CONNECT",
                path: `${targetHost}:${targetPort}`,
                headers,
                timeout: timeoutMs,
            }, (res: any, socket: any) => {
                cleanup();
                if (settled) {
                    try {
                        socket?.destroy();
                    } catch {
                        // ignore
                    }
                    return;
                }
                const status = Number(res?.statusCode || 0);
                if (status < 200 || status >= 300) {
                    try {
                        socket?.destroy();
                    } catch {
                        // ignore
                    }
                    settled = true;
                    reject(new Error(`代理 CONNECT 失败: HTTP ${status}${res?.statusMessage ? ` ${res.statusMessage}` : ""}`));
                    return;
                }
                settled = true;
                resolve(socket);
            });
        } catch (e) {
            fail(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        connectReq.on("connect", (res: any, socket: any) => {
            cleanup();
            if (settled) {
                try {
                    socket?.destroy();
                } catch {
                    // ignore
                }
                return;
            }
            const status = Number(res?.statusCode || 0);
            if (status < 200 || status >= 300) {
                try {
                    socket?.destroy();
                } catch {
                    // ignore
                }
                settled = true;
                reject(new Error(`代理 CONNECT 失败: HTTP ${status}${res?.statusMessage ? ` ${res.statusMessage}` : ""}`));
                return;
            }
            settled = true;
            resolve(socket);
        });
        connectReq.on("timeout", () => {
            try {
                connectReq.destroy();
            } catch {
                // ignore
            }
            fail(proxyTimeoutError("代理连接", timeoutMs));
        });
        connectReq.on("error", (e: any) => fail(e instanceof Error ? e : new Error(String(e))));
        if (signal) signal.addEventListener("abort", onAbort, {once: true});
        timer = setTimeout(() => {
            try {
                connectReq.destroy();
            } catch {
                // ignore
            }
            fail(proxyTimeoutError("代理连接", timeoutMs));
        }, timeoutMs);
        connectReq.end();
    });
}

function wrapTls(socket: any, hostname: string, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            try {
                socket.destroy();
            } catch {
                // ignore
            }
            reject(proxyAbortError());
            return;
        }
        const req = getNativeRequire();
        if (!req) {
            try {
                socket.destroy();
            } catch {
                // ignore
            }
            reject(new Error("当前环境不支持 Node TLS"));
            return;
        }
        let tls: any;
        let net: any;
        try {
            tls = req("tls");
            net = req("net");
        } catch (e) {
            try {
                socket.destroy();
            } catch {
                // ignore
            }
            reject(new Error(`无法加载 Node tls 模块: ${e}`));
            return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let tlsSocket: any = null;
        const cleanup = (): void => {
            if (timer) clearTimeout(timer);
            timer = null;
            signal?.removeEventListener("abort", onAbort);
        };
        const fail = (err: Error): void => {
            if (settled) return;
            settled = true;
            cleanup();
            try {
                tlsSocket?.destroy();
            } catch {
                // ignore
            }
            try {
                socket.destroy();
            } catch {
                // ignore
            }
            reject(err);
        };
        const onAbort = (): void => fail(proxyAbortError());
        try {
            const options: Record<string, unknown> = {
                socket,
                ALPNProtocols: ["http/1.1"],
            };
            if (!net.isIP(hostname)) options.servername = hostname;
            tlsSocket = tls.connect(options, () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(tlsSocket);
            });
        } catch (e) {
            fail(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        tlsSocket.once("error", (e: any) => fail(e instanceof Error ? e : new Error(String(e))));
        tlsSocket.once("timeout", () => fail(proxyTimeoutError("TLS 握手", timeoutMs)));
        if (signal) signal.addEventListener("abort", onAbort, {once: true});
        timer = setTimeout(() => fail(proxyTimeoutError("TLS 握手", timeoutMs)), timeoutMs);
        try {
            tlsSocket.setTimeout(timeoutMs);
        } catch {
            // ignore
        }
    });
}

export interface ProxyTunnel {
    socket: any;
    target: URL;
    proxy: URL;
}

/**
 * 为目标 URL 建立代理 CONNECT 隧道（HTTPS 目标自动完成 TLS 包装）。
 * 未配置代理、代理 URL 非法、命中排除列表或非桌面端时返回 null（由调用方直连）。
 */
export async function openProxyTunnel(
    targetUrl: string,
    proxyUrl?: string,
    proxyBypass?: string,
    opts: {timeoutMs?: number; signal?: AbortSignal} = {},
): Promise<ProxyTunnel | null> {
    if (!isNodeModulesAvailable()) return null;
    const proxy = parseProxyUrl(proxyUrl);
    if (!proxy) return null;
    let target: URL;
    try {
        target = new URL(targetUrl);
    } catch {
        return null;
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") return null;
    if (shouldBypassProxy(target.hostname, proxyBypass)) return null;
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 30_000;
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    const rawSocket = await connectTunnel(proxy, host, port, timeoutMs, opts.signal);
    if (target.protocol === "https:") {
        try {
            const tlsSocket = await wrapTls(rawSocket, host, timeoutMs, opts.signal);
            return {socket: tlsSocket, target, proxy};
        } catch (e) {
            try {
                rawSocket.destroy();
            } catch {
                // ignore
            }
            throw e;
        }
    }
    return {socket: rawSocket, target, proxy};
}