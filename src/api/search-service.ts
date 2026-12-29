// 本地搜索服务客户端:全局搜索面板的两个「服务」范围。
//
// 1. Everything(voidtools)—— 全盘文件名搜索
//    HTTP JSON 接口:GET http://<host>:<port>/?search=<关键词>&json=1&count=N&offset=M
//                    &path_column=1&size_column=1&date_modified_column=1
//    需在 Everything「工具→选项→HTTP 服务器」里启用(默认关闭,端口默认 80)。
//    返回 {totalResults, results:[{type:"file"|"folder", name, path, size, date_modified}]};
//    path 是所在目录(反斜杠),date_modified 是 FILETIME(1601 起 100ns)。
//
// 2. AnyTXT Searcher —— 全盘全文搜索
//    JSON-RPC 2.0:POST http://<host>:<port>/(桌面端 ATGUI 运行即有,本机实测端口 9920;
//    官方文档藏在 AnyTXT「菜单→帮助→API」,论坛只流传请求样例)
//      method: ATRpcServer.Searcher.V1.GetResult
//      params: {input:{pattern, filterDir:"*", filterExt:"*", lastModifyBegin:0,
//                      lastModifyEnd:2147483647, limit, offset, order:0}}
//      → result.data.output = {count, field:["fid","lastModify","size","file"], files:[[...],...]}
//      method: ATRpcServer.Searcher.V1.GetFragment  params:{input:{fid, pattern}}
//      → result.data.output.text(命中片段;AnyTXT 只给片段不给行号)
//    注意:AnyTXT 刚启动还在建索引时搜索恒返回 count=0,属正常现象。
//
// 传输层与 baidu-pan 同一套:桌面端 Node http 直连(本地服务无 CORS 顾虑);
// 浏览器端回退思源内核代理(/api/network/proxy 新版 / /api/fetch/proxy 旧版)。
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";

// 归一化后的一个命中
export interface ServiceHit {
    path: string;        // 完整路径(正斜杠)
    name: string;        // 文件名
    isDir: boolean;
    size?: number;       // 字节
    modifiedMs?: number; // 修改时间(ms)
    fid?: string;        // AnyTXT 文件 id(取片段用;Everything 无)
}

interface RawResp {
    status: number;
    bytes: ArrayBuffer;
    headers?: Record<string, string>;
}

/** 通用本地 HTTP 响应体默认上限：防止异常/恶意服务端无界返回把渲染进程内存拖垮。 */
export const LOCAL_HTTP_DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface LocalHttpOptions {
    maxResponseBytes?: number;
    /** 调用方取消信号（与 timeoutMs 超时任一触发即中止请求，供局域网互传取消上传使用） */
    signal?: AbortSignal;
}

// 供其他模块复用(局域网同步客户端等):桌面端 Node 直连,浏览器/移动端走内核代理
export type {RawResp};
export {localHttp};

function localHttpResponseLimit(opts?: LocalHttpOptions): number {
    const raw = Number(opts?.maxResponseBytes);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : LOCAL_HTTP_DEFAULT_MAX_RESPONSE_BYTES;
}

function declaredContentLength(value: any): number {
    const first = Array.isArray(value) ? value[0] : value;
    const raw = String(first ?? "").trim();
    if (!raw) return -1;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : -1;
}

/** 错误信息里展示的请求地址：去掉 userinfo、查询串与片段，避免把 PIN/令牌等敏感参数带进日志或提示。 */
export function sanitizeLocalHttpUrlForError(raw: string): string {
    let s = String(raw ?? "").trim();
    s = s.replace(/#.*$/, "").replace(/\?.*$/, "");
    s = s.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i, "$1");
    return s.length > 240 ? `${s.slice(0, 237)}...` : s;
}

function localHttpResponseLimitError(maxBytes: number): Error & {lanHttpFinal?: boolean} {
    const err: Error & {lanHttpFinal?: boolean} = new Error(`响应体过大（上限 ${Math.max(0, Math.round(maxBytes / 1024))} KiB）`);
    // 已经拿到代理响应后再超限/截断，不要回退旧代理重发请求
    err.lanHttpFinal = true;
    return err;
}

function localHttpIncompleteError(expected: number, actual: number): Error & {lanHttpFinal?: boolean} {
    const err: Error & {lanHttpFinal?: boolean} = new Error(`响应不完整：期望 ${expected} 字节，实际 ${actual} 字节`);
    err.lanHttpFinal = true;
    return err;
}

function localHttpTruncatedError(): Error & {lanHttpFinal?: boolean} {
    const err: Error & {lanHttpFinal?: boolean} = new Error("响应被截断或连接中断");
    err.lanHttpFinal = true;
    return err;
}

/** 浏览器 fetch 响应流式收集并限制字节数（不支持 ReadableStream 时退回 arrayBuffer 后校验）。 */
async function readFetchBodyBounded(resp: any, maxBytes: number): Promise<ArrayBuffer> {
    const declared = declaredContentLength(resp?.headers?.get?.("content-length"));
    // 思源内核会对代理响应做 gzip 压缩（保留 content-encoding: gzip 与压缩后的 content-length），
    // 浏览器 fetch 读取到的是解压后的正文：此时 content-length 是压缩长度，不能拿来校验正文长度。
    const encoding = String(resp?.headers?.get?.("content-encoding") || "").trim().toLowerCase();
    const lengthCheckable = !encoding || encoding === "identity";
    if (declared > maxBytes) {
        try { resp?.body?.cancel?.(); } catch { /* 忽略 */ }
        throw localHttpResponseLimitError(maxBytes);
    }
    const body = resp?.body;
    if (body && typeof body.getReader === "function") {
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            while (true) {
                const part = await reader.read();
                if (part?.done) break;
                const value: any = part?.value;
                if (!value) continue;
                const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
                total += bytes.byteLength;
                if (total > maxBytes) {
                    try { await reader.cancel(); } catch { /* 忽略 */ }
                    throw localHttpResponseLimitError(maxBytes);
                }
                chunks.push(bytes.slice());
            }
        } catch (e) {
            try { await reader.cancel(); } catch { /* 忽略 */ }
            throw e;
        } finally {
            try { reader.releaseLock?.(); } catch { /* 忽略 */ }
        }
        if (lengthCheckable && declared >= 0 && total !== declared) throw localHttpIncompleteError(declared, total);
        const out = new Uint8Array(total);
        let at = 0;
        for (const c of chunks) {
            out.set(c, at);
            at += c.byteLength;
        }
        return out.buffer;
    }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > maxBytes) throw localHttpResponseLimitError(maxBytes);
    if (lengthCheckable && declared >= 0 && buf.byteLength !== declared) throw localHttpIncompleteError(declared, buf.byteLength);
    return buf;
}

// ==== 传输层 ====

function kernelAuthHeaders(): Record<string, string> {
    const w = window as any;
    const token = w?.siyuan?.config?.system?.conf?.api?.token;
    return token ? {Authorization: `Token ${token}`} : {};
}

function b64url(s: string): string {
    const bytes = new TextEncoder().encode(s);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Node http 请求(桌面端):本地服务都是 http,不需要 https/重定向
function nodeRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    timeoutMs: number,
    opts?: LocalHttpOptions,
): Promise<RawResp> {
    return new Promise((resolve, reject) => {
        const req = getNativeRequire();
        let mod: any;
        try {
            mod = req!("http");
        } catch (e) {
            reject(new Error(`无法加载 Node http 模块: ${e}`));
            return;
        }
        let u: URL;
        try {
            u = new URL(url);
        } catch {
            reject(new Error(`URL 无效: ${sanitizeLocalHttpUrlForError(url)}`));
            return;
        }
        const maxBytes = localHttpResponseLimit(opts);
        let settledReq = false;
        let responseRef: any = null;
        const finishReq = (): void => {
            if (settledReq) return;
            settledReq = true;
            opts?.signal?.removeEventListener("abort", onReqAbort);
        };
        const onReqAbort = (): void => {
            try { responseRef?.destroy(); } catch { /* 忽略 */ }
            try { r?.destroy(); } catch { /* 忽略 */ }
            finishReq();
            reject(Object.assign(new Error("请求已取消"), {name: "AbortError"}));
        };
        const r = mod.request(u, {method, headers, timeout: timeoutMs}, (res: any) => {
            responseRef = res;
            const declared = declaredContentLength(res?.headers?.["content-length"]);
            if (declared > maxBytes) {
                finishReq();
                try { res.destroy(); } catch { /* 忽略 */ }
                reject(localHttpResponseLimitError(maxBytes));
                return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            let settled = false;
            let ended = false;
            const fail = (e: Error): void => {
                if (settled) return;
                settled = true;
                finishReq();
                try { res.destroy(); } catch { /* 忽略 */ }
                reject(e);
            };
            res.on("data", (c: Buffer) => {
                if (settled) return;
                const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
                total += chunk.length;
                if (total > maxBytes) {
                    fail(localHttpResponseLimitError(maxBytes));
                    return;
                }
                chunks.push(chunk);
            });
            res.on("end", () => {
                if (settled) return;
                settled = true;
                ended = true;
                finishReq();
                if (declared >= 0 && total !== declared) {
                    reject(localHttpIncompleteError(declared, total));
                    return;
                }
                const buf = Buffer.concat(chunks, total);
                const out = new Uint8Array(buf.length);
                out.set(buf);
                const outHeaders: Record<string, string> = {};
                const rawHeaders = res.headers || {};
                for (const k of Object.keys(rawHeaders)) {
                    const v = rawHeaders[k];
                    outHeaders[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
                }
                resolve({status: res.statusCode || 0, bytes: out.buffer, headers: outHeaders});
            });
            res.on("aborted", () => fail(localHttpTruncatedError()));
            res.on("error", (e: Error) => fail(e instanceof Error ? e : new Error(String(e))));
            res.on("close", () => {
                if (!settled && !ended) fail(localHttpTruncatedError());
            });
        });
        r.on("timeout", () => r.destroy(new Error("请求超时")));
        r.on("error", (e: Error) => {
            finishReq();
            reject(e);
        });
        if (opts?.signal) {
            if (opts.signal.aborted) {
                onReqAbort();
                return;
            }
            opts.signal.addEventListener("abort", onReqAbort, {once: true});
        }
        if (body !== null) {
            const payload = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
            r.setHeader("Content-Length", payload.length);
            r.write(payload);
        }
        r.end();
    });
}

// 内核代理端点探测结果(浏览器端;"" = 未探测)
// 内核代理端点探测结果(浏览器端;"" = 未探测)
let proxyMode: "" | "new" | "old" = "";

// 内核 /api/network/proxy 的 h 参数是 Go map[string][]string:**值必须是数组**,
// 传字符串值会 400(parse [h] failed: cannot unmarshal string into ... []string)
function kernelProxyHeaders(headers: Record<string, string>): string {
    const arrs: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(headers)) arrs[k] = [v];
    return b64url(JSON.stringify(arrs));
}

// 新版内核代理会把上游状态码原样透传（包括上游 404）；只有旧内核缺少 /api/network/proxy 时
// 才会返回不带 siyuan-proxy-* 响应头的 404，此时才回退旧版 /api/fetch/proxy。
// 不能把上游 404 当成新端点不存在，否则会把 proxyMode 永久锁到旧端点，后续请求全部异常。
function isKernelNetworkProxyResponse(resp: Response): boolean {
    if (resp.status !== 404) return true;
    try {
        let proxied = false;
        resp.headers.forEach((_value, key) => {
            if (String(key).toLowerCase().startsWith("siyuan-proxy-")) proxied = true;
        });
        return proxied;
    } catch {
        return false;
    }
}

interface LocalHttpAbortHandle {
    signal: AbortSignal;
    timedOut: () => boolean;
    cancelled: () => boolean;
    cleanup: () => void;
}

function createLocalHttpAbort(timeoutMs: number, external?: AbortSignal): LocalHttpAbortHandle {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cleaned = false;
    let didTimeout = false;
    let didCancel = false;
    const abortWith = (reason: any): void => {
        if (ctrl.signal.aborted) return;
        try { ctrl.abort(reason); } catch {
            try { ctrl.abort(); } catch { /* 忽略 */ }
        }
    };
    const onExternal = (): void => {
        didCancel = true;
        abortWith((external as any)?.reason);
    };
    const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        try { external?.removeEventListener("abort", onExternal); } catch { /* 忽略 */ }
    };
    if (external?.aborted) {
        onExternal();
    } else {
        try { external?.addEventListener("abort", onExternal, {once: true}); } catch { /* 忽略 */ }
        timer = setTimeout(() => {
            timer = null;
            didTimeout = true;
            let reason: any;
            try {
                reason = new DOMException("The operation was aborted due to timeout", "TimeoutError");
            } catch {
                reason = Object.assign(new Error("请求超时"), {name: "TimeoutError"});
            }
            abortWith(reason);
        }, Math.max(1, timeoutMs));
    }
    return {
        signal: ctrl.signal,
        timedOut: () => didTimeout,
        cancelled: () => didCancel,
        cleanup,
    };
}

type LocalHttpRequestBody = string | Uint8Array | Blob | null;

// 浏览器端:经思源内核代理请求(新版透传方法与请求体,旧版 JSON 包裹)
async function proxyRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LocalHttpRequestBody,
    timeoutMs = 15000,
    opts?: LocalHttpOptions,
): Promise<RawResp> {
    // 浏览器/移动端直连对端地址时,探测请求必须有客户端硬超时:内核代理默认 300s,
    // 扫描网段时遇到不可达 IP 会把整批并发探测拖到分钟级,自动切网迟迟不生效。
    const abortMs = Math.max(1, Math.floor(Number(timeoutMs) || 15000));
    const maxBytes = localHttpResponseLimit(opts);
    // 自己组合超时与外部取消信号，并在请求结束(成功/失败/回退)后移除监听、清掉定时器，
    // 避免依赖 AbortSignal.any/timeout 的兼容分支把闭包和计时器一直留到超时。
    const abort = createLocalHttpAbort(abortMs, opts?.signal);
    try {
        if (proxyMode !== "old") {
            try {
                const h = kernelProxyHeaders(headers);
                const resp = await fetch(`/api/network/proxy?u=${b64url(url)}&h=${encodeURIComponent(h)}&t=${Math.max(1, Math.ceil(abortMs / 1000))}s`, {
                    method,
                    headers: {
                        ...kernelAuthHeaders(),
                        ...(body !== null ? {"Content-Type": headers["Content-Type"] || "application/json"} : {}),
                    },
                    body: body !== null ? body as any : undefined,
                    signal: abort.signal,
                });
                if (isKernelNetworkProxyResponse(resp)) {
                    proxyMode = "new";
                    const outHeaders: Record<string, string> = {};
                    resp.headers.forEach((value, key) => { outHeaders[String(key).toLowerCase()] = String(value); });
                    let bytes: ArrayBuffer;
                    try {
                        bytes = await readFetchBodyBounded(resp, maxBytes);
                    } catch (e) {
                        // 已经拿到新版代理响应，正文读取失败时不能再回退旧端点重放请求(上传可能重复)。
                        try { (e as any).lanHttpFinal = true; } catch { /* 忽略 */ }
                        throw e;
                    }
                    return {status: resp.status, bytes, headers: outHeaders};
                }
                // 新版代理不存在(内核 404)时也释放响应流，避免 404 正文占住连接。
                try { await (resp as any).body?.cancel?.(); } catch { /* 忽略 */ }
            } catch (e) {
                // 超时/主动取消/已拿到响应后的正文错误:不要再去重试旧端点把等待或重放翻倍
                const name = String((e as any)?.name || "");
                if (abort.cancelled() || abort.timedOut() || name === "AbortError" || name === "TimeoutError" || (e as any)?.lanHttpFinal) throw e;
                // 请求失败继续尝试旧端点
            }
        }
        if (body !== null && typeof body !== "string") {
            throw new Error("当前思源内核仅支持旧版网络代理，无法上传二进制文件；请升级思源或使用思源桌面端");
        }
        const resp = await fetch("/api/fetch/proxy", {
            method: "POST",
            headers: {"Content-Type": "application/json", ...kernelAuthHeaders()},
            body: JSON.stringify({
                url,
                method,
                headers,
                timeout: abortMs,
                ...(body !== null ? {contentType: headers["Content-Type"] || "application/json", payload: body} : {}),
            }),
            signal: abort.signal,
        });
        if (resp.status === 404) {
            try { await (resp as any).body?.cancel?.(); } catch { /* 忽略 */ }
            throw new Error("思源内核代理不可用,请使用思源桌面端");
        }
        proxyMode = "old";
        return {status: resp.status, bytes: await readFetchBodyBounded(resp, maxBytes)};
    } finally {
        abort.cleanup();
    }
}

/** 测试用：直接走浏览器/内核代理请求分支，并可恢复代理模式缓存。 */
export async function localHttpProxyForTest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LocalHttpRequestBody,
    timeoutMs = 15000,
    opts?: LocalHttpOptions,
): Promise<RawResp> {
    return await proxyRequest(url, method, headers, body, timeoutMs, opts);
}

/** 测试用：清除内核代理新旧端点探测缓存。 */
export function resetLocalHttpProxyModeForTest(): void {
    proxyMode = "";
}

async function localHttp(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LocalHttpRequestBody,
    timeoutMs = 15000,
    opts?: LocalHttpOptions,
): Promise<RawResp> {
    if (isNodeModulesAvailable()) {
        const nodeBody = typeof Blob !== "undefined" && body instanceof Blob
            ? new Uint8Array(await body.arrayBuffer())
            : body as string | Uint8Array | null;
        return await nodeRequest(url, method, headers, nodeBody, timeoutMs, opts);
    }
    return await proxyRequest(url, method, headers, body, timeoutMs, opts);
}

// 连接类错误(拒绝/超时/DNS)翻译成人话:多半是服务没开或地址不对
function friendlyError(url: string, service: string, hint: string, e: unknown): Error {
    const msg = String((e as Error)?.message || e);
    if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|fetch failed|Failed to fetch|网络|超时|timed? ?out/i.test(msg)) {
        return new Error(`无法连接 ${service}(${url})——请确认服务已启用。${hint}`);
    }
    return e instanceof Error ? e : new Error(msg);
}

// 地址规整:去空白与结尾斜杠;无协议时补 http://(用户常只填 127.0.0.1:9920)
export function normalizeServiceUrl(raw: string): string {
    let s = (raw || "").trim().replace(/\/+$/, "");
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) s = "http://" + s;
    return s;
}

function decodeBody(bytes: ArrayBuffer): string {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
}

// FILETIME(1601-01-01 起 100ns)→ ms
function filetimeToMs(v: unknown): number | undefined {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n / 10000 - 11644473600000;
}

// 秒/毫秒时间戳容错归一(Everything 给 FILETIME,AnyTXT 给秒)
function unixToMs(v: unknown): number | undefined {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return n > 1e12 ? n : n * 1000;
}

// ==== Everything ====

export async function searchEverything(
    keyword: string,
    opts: {url: string; limit: number; offset?: number},
): Promise<ServiceHit[]> {
    const base = normalizeServiceUrl(opts.url);
    if (!base) throw new Error("未配置 Everything 服务地址(设置 → 文件树)");
    const params = new URLSearchParams({
        search: keyword,
        json: "1",
        count: String(opts.limit),
        offset: String(opts.offset || 0),
        path_column: "1",
        size_column: "1",
        date_modified_column: "1",
    });
    let resp: RawResp;
    try {
        resp = await localHttp(`${base}/?${params.toString()}`, "GET", {Accept: "application/json"}, null);
    } catch (e) {
        throw friendlyError(base, "Everything 服务", "需在 Everything「工具→选项→HTTP 服务器」中启用", e);
    }
    if (resp.status !== 200) {
        throw new Error(`Everything 服务返回 HTTP ${resp.status}(需在 Everything「工具→选项→HTTP 服务器」中启用)`);
    }
    let data: any;
    try {
        data = JSON.parse(decodeBody(resp.bytes));
    } catch {
        throw new Error("Everything 服务响应不是有效 JSON(该端口可能不是 Everything HTTP 服务)");
    }
    const rows = Array.isArray(data?.results) ? data.results : [];
    return rows.map((r: any) => {
        const dir = String(r?.path || "").replace(/\\/g, "/");
        const name = String(r?.name || "");
        return {
            path: dir ? `${dir}/${name}` : name,
            name,
            isDir: r?.type === "folder",
            size: Number(r?.size) || undefined,
            modifiedMs: filetimeToMs(r?.date_modified),
        };
    });
}

// ==== AnyTXT ====

function anytxtPayload(method: string, input: Record<string, unknown>): string {
    return JSON.stringify({id: 1, jsonrpc: "2.0", method, params: {input}});
}

async function anytxtRpc(url: string, method: string, input: Record<string, unknown>): Promise<any> {
    let resp: RawResp;
    try {
        resp = await localHttp(url + "/", "POST", {
            "Content-Type": "application/json",
            Accept: "application/json",
        }, anytxtPayload(method, input), method.includes("Fragment") ? 20000 : 30000);
    } catch (e) {
        throw friendlyError(url, "AnyTXT 服务", "需保持 AnyTXT Searcher 运行(其内建 SDK 服务)", e);
    }
    if (resp.status !== 200) {
        throw new Error(`AnyTXT 服务返回 HTTP ${resp.status}`);
    }
    let data: any;
    try {
        data = JSON.parse(decodeBody(resp.bytes));
    } catch {
        throw new Error("AnyTXT 服务响应不是有效 JSON(该端口可能不是 AnyTXT SDK 服务)");
    }
    if (data?.error) {
        throw new Error(`AnyTXT: ${data.error?.message || "invalid request"}`);
    }
    return data?.result?.data;
}

export async function searchAnyTxt(
    keyword: string,
    opts: {url: string; limit: number; offset?: number},
): Promise<ServiceHit[]> {
    const base = normalizeServiceUrl(opts.url);
    if (!base) throw new Error("未配置 AnyTXT 服务地址(设置 → 文件树)");
    const data = await anytxtRpc(base, "ATRpcServer.Searcher.V1.GetResult", {
        pattern: keyword,
        filterDir: "*",
        filterExt: "*",
        lastModifyBegin: 0,
        lastModifyEnd: 2147483647,
        limit: String(opts.limit),
        offset: opts.offset || 0,
        order: 0,
    });
    const output = data?.output || {};
    // files 是二维数组,列名在 field 里(缺省按 ["fid","lastModify","size","file"] 解)
    const fields: string[] = Array.isArray(output.field) && output.field.length > 0
        ? output.field.map(String)
        : ["fid", "lastModify", "size", "file"];
    const rows: any[] = Array.isArray(output.files) ? output.files : [];
    return rows.map((row: any) => {
        const rec: Record<string, any> = {};
        if (Array.isArray(row)) {
            fields.forEach((f, i) => { rec[f] = row[i]; });
        } else if (row && typeof row === "object") {
            // 防御:万一某个版本直接给对象
            Object.assign(rec, row);
        }
        const full = String(rec.file || "").replace(/\\/g, "/");
        return {
            path: full,
            name: full.split("/").pop() || full,
            isDir: false,
            size: Number(rec.size) || undefined,
            modifiedMs: unixToMs(rec.lastModify),
            fid: rec.fid !== undefined && rec.fid !== null ? String(rec.fid) : undefined,
        };
    });
}

// 取某文件的命中片段(AnyTXT 只给片段,不给行号;失败返回空串,由调用方降级为只列文件)
export async function fetchAnyTxtFragment(url: string, fid: string, pattern: string): Promise<string> {
    const base = normalizeServiceUrl(url);
    try {
        const data = await anytxtRpc(base, "ATRpcServer.Searcher.V1.GetFragment", {fid, pattern});
        const text = data?.output?.text;
        return typeof text === "string" ? text : "";
    } catch {
        return "";
    }
}
