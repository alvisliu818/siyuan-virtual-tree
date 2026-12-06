// OnlyOffice 本地服务用到的 Node HTTP 工具。
// 走原生 http/https 而不是浏览器 fetch：OnlyOffice 的下载地址常常没有 CORS 头，
// 回调保存必须由主进程侧的 Node 请求完成。
import {getNativeRequire} from "../../utils/native-require";

export interface NodeHttpResult {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
}

function nodeModules(): {http: any; https: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("OnlyOffice 需要桌面端 Node 环境（移动端不支持）");
    return {http: req("http"), https: req("https")};
}

/** 下载一个 URL；自动跟随最多 3 次重定向。 */
export function requestBuffer(target: string, opts?: {
    method?: "GET" | "HEAD" | "POST";
    headers?: Record<string, string>;
    body?: Buffer | string;
    timeoutMs?: number;
}): Promise<NodeHttpResult> {
    const method = opts?.method || "GET";
    const timeoutMs = opts?.timeoutMs ?? 30000;
    return new Promise((resolve, reject) => {
        const {http, https} = nodeModules();
        let settled = false;
        const finish = (fn: () => void) => {
            if (settled) return;
            settled = true;
            fn();
        };
        const go = (current: string, redirects: number) => {
            let parsed: URL;
            try {
                parsed = new URL(current);
            } catch {
                finish(() => reject(new Error(`无效 URL: ${current}`)));
                return;
            }
            const mod = parsed.protocol === "https:" ? https : http;
            const req = mod.request({
                protocol: parsed.protocol,
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
                path: `${parsed.pathname}${parsed.search}`,
                method,
                headers: opts?.headers,
                timeout: timeoutMs,
            }, (res: any) => {
                const status = Number(res.statusCode) || 0;
                const loc = res.headers?.location;
                if (status >= 300 && status < 400 && loc && redirects < 3) {
                    res.resume();
                    go(new URL(String(loc), current).toString(), redirects + 1);
                    return;
                }
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => finish(() => resolve({status, headers: res.headers || {}, body: Buffer.concat(chunks)})));
                res.on("error", (e: Error) => finish(() => reject(e)));
            });
            req.on("timeout", () => {
                req.destroy(new Error(`请求超时: ${current}`));
            });
            req.on("error", (e: Error) => finish(() => reject(e)));
            if (opts?.body !== undefined && method !== "GET" && method !== "HEAD") {
                req.write(opts.body);
            }
            req.end();
        };
        go(target, 0);
    });
}

export async function requestText(target: string, opts?: {
    method?: "GET" | "HEAD";
    headers?: Record<string, string>;
    timeoutMs?: number;
}): Promise<{status: number; text: string}> {
    const r = await requestBuffer(target, opts);
    return {status: r.status, text: r.body.toString("utf8")};
}
