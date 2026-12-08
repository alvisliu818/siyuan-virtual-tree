// 桌面端流式下载(带断点续传的基础能力)。
//
// 与 http.ts 的 httpRequest 区别:httpRequest 会把整个响应体收进内存再返回,
// 进程中途退出时已完成字节全部丢失。这里直接把响应体写进临时文件:
//   - 支持 30x 跳转(OneDrive /content 会 302 到 CDN,Range/If-Range 会保留);
//   - 只在 200/206 时落盘,401/416/4xx 只回读错误体,不污染临时文件;
//   - 206 追加写,200 从头覆盖;调用方根据响应头决定是否保留这段临时文件。
//
// 仅桌面端可用(Node https);移动端没有原生 fs,继续走 httpRequest 整包下载。
import {getNativeRequire} from "../utils/native-require";

export interface NodeDownloadResult {
    status: number;
    /** 响应头(键小写) */
    headers: Record<string, string>;
    /** 非 200/206 时的错误响应体(截断到 64KB),用于解析 Graph 错误 */
    bodyText: string;
    /** 本次实际写入文件的字节数 */
    bytesWritten: number;
}

interface NodeDownloadOptions {
    headers: Record<string, string>;
    filePath: string;
    /** 期望以追加方式写(只有 206 才会真正追加;200 一律覆盖) */
    append?: boolean;
    /** 无数据超时(两次数据块之间的最长间隔),默认 60s */
    idleTimeoutMs?: number;
    /** 收到最终响应头、开始接收 body 前调用;用于先把总大小/ETag 写进断点元数据 */
    onResponse?: (status: number, headers: Record<string, string>) => void | Promise<void>;
}

function headerRecord(src: any): Record<string, string> {
    const out: Record<string, string> = {};
    if (!src) return out;
    for (const key of Object.keys(src)) {
        const value = src[key];
        out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
    }
    return out;
}

// 跨域跳转不转发凭据(与 http.ts 的 redirectHeaders 同一规则):
// OneDrive /content 会跳转到预签名 CDN,带 Authorization 访问 CDN 会 401。
function redirectHeaders(headers: Record<string, string>, from: URL, to: URL): Record<string, string> {
    if (from.origin === to.origin) return headers;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        if (/^(authorization|cookie|proxy-authorization)$/i.test(k)) continue;
        out[k] = v;
    }
    return out;
}

function nodeDownload(url: string, opts: NodeDownloadOptions, redirects = 0): Promise<NodeDownloadResult> {
    return new Promise((resolve, reject) => {
        const req = getNativeRequire();
        if (!req) {
            reject(new Error("当前环境不支持桌面端流式下载"));
            return;
        }
        let fs: any;
        try {
            fs = req("fs");
        } catch (e) {
            reject(new Error(`无法加载 fs 模块: ${e}`));
            return;
        }
        let u: URL;
        try {
            u = new URL(url);
        } catch {
            reject(new Error(`URL 无效: ${url}`));
            return;
        }
        let mod: any;
        try {
            mod = req(u.protocol === "http:" ? "http" : "https");
        } catch (e) {
            reject(new Error(`无法加载 ${u.protocol} 模块: ${e}`));
            return;
        }
        const headers: Record<string, string> = {
            "Accept-Encoding": "identity",
            ...opts.headers,
        };
        const r = mod.request(u, {method: "GET", headers}, async (res: any) => {
            const status = Number(res.statusCode) || 0;
            const hdrs = headerRecord(res.headers);
            const loc = res.headers?.location;
            if (status >= 300 && status < 400 && loc && redirects < 5) {
                res.resume();
                let nextUrl: URL;
                try {
                    nextUrl = new URL(loc, u);
                } catch (e) {
                    reject(new Error(`下载跳转地址无效: ${loc}`));
                    return;
                }
                nodeDownload(nextUrl.toString(), {
                    ...opts,
                    headers: redirectHeaders(headers, u, nextUrl),
                }, redirects + 1).then(resolve, reject);
                return;
            }
            if (status !== 200 && status !== 206) {
                // 错误响应不落盘:保留已有 .part,便于下一轮继续
                const chunks: Buffer[] = [];
                let bodySize = 0;
                res.on("data", (c: Buffer) => {
                    bodySize += c.length;
                    if (bodySize <= 64 * 1024) chunks.push(c);
                });
                res.on("end", () => {
                    const body = Buffer.concat(chunks).toString("utf8");
                    resolve({status, headers: hdrs, bodyText: body, bytesWritten: 0});
                });
                res.on("error", reject);
                return;
            }
            // 206 才允许追加;200 表示远端文件已变化(或服务端不支持 Range),
            // 必须从头覆盖,否则会留下"旧前半段 + 新后半段"的混合文件。
            try {
                await opts.onResponse?.(status, hdrs);
            } catch (e) {
                res.resume();
                reject(e);
                return;
            }
            const append = status === 206 && !!opts.append;
            let ws: any;
            try {
                ws = fs.createWriteStream(opts.filePath, {flags: append ? "a" : "w"});
            } catch (e) {
                reject(e);
                return;
            }
            let bytesWritten = 0;
            let settled = false;
            const fail = (e: Error): void => {
                if (settled) return;
                settled = true;
                try {
                    ws.destroy();
                } catch {
                    // ignore
                }
                reject(e);
            };
            res.on("data", (c: Buffer) => {
                bytesWritten += c.length;
            });
            res.on("error", fail);
            res.on("aborted", () => fail(new Error("下载连接被中断")));
            ws.on("error", fail);
            ws.on("finish", () => {
                if (settled) return;
                settled = true;
                resolve({status, headers: hdrs, bodyText: "", bytesWritten});
            });
            res.pipe(ws);
        });
        r.setTimeout(opts.idleTimeoutMs || 60_000, () => {
            r.destroy(new Error("下载超时(60s 无数据)"));
        });
        r.on("error", reject);
        r.end();
    });
}

/** 桌面端流式下载到文件;返回状态与响应头,由调用方决定续传/清理 */
export async function nodeDownloadToFile(url: string, opts: NodeDownloadOptions): Promise<NodeDownloadResult> {
    return await nodeDownload(url, opts);
}
