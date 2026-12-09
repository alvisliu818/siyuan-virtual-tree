// 移动端/浏览器端的 OneDrive 断点续传。
//
// 移动端没有 Node fs,不能像桌面端那样把响应流写进系统临时文件。这里改成:
//   - 用内核 /api/file/putFile 把已下载的字节按 4MB 分片写进工作空间 /temp 下;
//   - 每个分片是一个完整文件(内核 putFile 是原子替换),进程退出时已写完的分片都保留;
//   - 下一轮从分片总字节数发 Range,继续写新分片;
//   - 完整后按顺序 getFile 读回并拼成 ArrayBuffer,再清掉临时分片。
//
// 只依赖浏览器 fetch + 内核文件 API,因此 Android/iOS 移动端可用;
// 桌面端仍优先走 http-download.ts 的原生流式路径(单文件、无需分片)。
export const OD_BROWSER_CACHE_UNAVAILABLE = "OD_BROWSER_CACHE_UNAVAILABLE";
/** 下载尚未完成,但断点分片仍在;同步引擎应保留基线并让下一轮继续,而不是当成已完成。 */
export const OD_BROWSER_DOWNLOAD_INCOMPLETE = "OD_BROWSER_DOWNLOAD_INCOMPLETE";

const CACHE_ROOT = "/temp/syfe-od-download";
const CHUNK_BYTES = 4 * 1024 * 1024;

interface CacheMeta {
    total?: number;
    validator?: string;
    updatedAt?: number;
}

interface ChunkFile {
    index: number;
    name: string;
    size: number;
}

interface BrowserResumeOptions {
    cloud: string;
    cacheScope?: string;
    contentUrl: string;
    getToken: () => Promise<string>;
    refreshToken: () => Promise<void>;
    makeError: (status: number, bodyText: string) => Error;
    /** 同步暂停/取消信号:中止等待中的 fetch/流读取,已落盘分片保留 */
    signal?: AbortSignal;
}

const HEAD_TIMEOUT_MS = 45_000;
const READ_IDLE_TIMEOUT_MS = 45_000;

function unavailable(message: string): Error {
    const err = new Error(message);
    (err as any).code = OD_BROWSER_CACHE_UNAVAILABLE;
    return err;
}

function incomplete(message: string): Error {
    const err = new Error(message);
    (err as any).code = OD_BROWSER_DOWNLOAD_INCOMPLETE;
    return err;
}

function kernelAuthHeaders(): Record<string, string> {
    const w = window as any;
    const token = w?.siyuan?.config?.system?.conf?.api?.token;
    return token ? {Authorization: `Token ${token}`} : {};
}

async function kernelPostJSON<T = any>(url: string, data: any): Promise<T> {
    const resp = await fetch(url, {
        method: "POST",
        headers: {"Content-Type": "application/json", ...kernelAuthHeaders()},
        body: JSON.stringify(data),
    });
    if (!resp.ok) throw new Error(`内核接口失败: ${url} (${resp.status})`);
    const json = await resp.json();
    if (!json || json.code !== 0) throw new Error(String(json?.msg || `内核接口失败: ${url}`));
    return json.data as T;
}

async function kernelPutFile(path: string, data: Uint8Array, isDir = false): Promise<void> {
    const fd = new FormData();
    fd.append("path", path);
    fd.append("modTime", Date.now().toString());
    if (isDir) {
        fd.append("isDir", "true");
        fd.append("file", new Blob([], {type: "application/octet-stream"}), "file");
    } else {
        fd.append("file", new Blob([data as any], {type: "application/octet-stream"}), "file");
    }
    const resp = await fetch("/api/file/putFile", {
        method: "POST",
        headers: kernelAuthHeaders(),
        body: fd,
    });
    if (!resp.ok) throw new Error(`写入临时分片失败: ${path} (${resp.status})`);
    const json = await resp.json();
    if (!json || json.code !== 0) throw new Error(String(json?.msg || `写入临时分片失败: ${path}`));
}

async function kernelGetFile(path: string): Promise<ArrayBuffer> {
    const resp = await fetch("/api/file/getFile", {
        method: "POST",
        headers: {"Content-Type": "application/json", ...kernelAuthHeaders()},
        body: JSON.stringify({path}),
    });
    if (!resp.ok) throw new Error(`读取临时分片失败: ${path} (${resp.status})`);
    return await resp.arrayBuffer();
}

async function kernelReadDir(path: string): Promise<Array<{name: string; size: number; isDir: boolean}>> {
    const data = await kernelPostJSON<any>("/api/file/readDir", {path});
    const entries = Array.isArray(data) ? data : (data && Array.isArray(data.entries) ? data.entries : []);
    return entries.map((e: any) => ({
        name: String(e?.name || ""),
        size: Number(e?.size) || 0,
        isDir: !!e?.isDir,
    }));
}

async function kernelRemoveFile(path: string): Promise<void> {
    try {
        await kernelPostJSON("/api/file/removeFile", {path});
    } catch {
        // 临时文件清理失败不影响主流程
    }
}

async function ensureKernelDir(path: string): Promise<void> {
    try {
        await kernelReadDir(path);
        return;
    } catch {
        // 不存在才创建
    }
    try {
        await kernelPutFile(path, new Uint8Array(0), true);
    } catch (e) {
        // 并发下可能刚被别人创建,再确认一次
        try {
            await kernelReadDir(path);
            return;
        } catch {
            throw unavailable(`无法创建 OneDrive 断点目录 ${path}: ${(e as Error)?.message || e}`);
        }
    }
}

function fnv1a(text: string): string {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
}

async function cacheKey(cloud: string, scope?: string): Promise<string> {
    const seed = `${scope || ""}|${cloud}`;
    try {
        const subtle = (globalThis as any).crypto?.subtle;
        if (subtle) {
            const digest = await subtle.digest("SHA-256", new TextEncoder().encode(seed));
            return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
        }
    } catch {
        // 回退 FNV
    }
    return `${fnv1a(seed)}-${seed.length.toString(16)}`;
}

function cachePaths(dir: string): {partDir: string; metaPath: string} {
    return {partDir: dir, metaPath: dir + "/meta.json"};
}

async function readMeta(metaPath: string): Promise<CacheMeta | null> {
    try {
        const buf = await kernelGetFile(metaPath);
        const data = JSON.parse(new TextDecoder().decode(buf));
        if (!data || typeof data !== "object") return null;
        const total = Number(data.total);
        return {
            total: Number.isFinite(total) && total >= 0 ? total : undefined,
            validator: typeof data.validator === "string" && data.validator ? data.validator : undefined,
            updatedAt: Number(data.updatedAt) || 0,
        };
    } catch {
        return null;
    }
}

async function writeMeta(metaPath: string, meta: CacheMeta): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(meta));
    await kernelPutFile(metaPath, bytes);
}

async function listChunks(dir: string): Promise<{chunks: ChunkFile[]; valid: boolean}> {
    let entries: Array<{name: string; size: number; isDir: boolean}>;
    try {
        entries = await kernelReadDir(dir);
    } catch {
        return {chunks: [], valid: true};
    }
    const chunks: ChunkFile[] = [];
    for (const entry of entries) {
        if (entry.isDir) continue;
        const m = /^(\d+)\.bin$/.exec(entry.name);
        if (!m) continue;
        chunks.push({index: Number(m[1]), name: entry.name, size: entry.size});
    }
    chunks.sort((a, b) => a.index - b.index);
    for (let i = 0; i < chunks.length; i++) {
        if (chunks[i].index !== i) return {chunks, valid: false};
        // 崩溃/强退后 readDir 可能暂时读到 0 字节或未刷新的分片大小。
        // 只要不是最后一个分片,就必须完整 4MB;否则按无效缓存重下,避免把缺口拼进文件。
        if (chunks[i].size <= 0) return {chunks, valid: false};
        if (i < chunks.length - 1 && chunks[i].size !== CHUNK_BYTES) return {chunks, valid: false};
    }
    return {chunks, valid: true};
}

async function clearCache(dir: string, metaPath: string, chunks: ChunkFile[]): Promise<void> {
    for (const chunk of chunks) await kernelRemoveFile(`${dir}/${chunk.name}`);
    await kernelRemoveFile(metaPath);
}

async function assembleChunks(dir: string, metaPath: string, chunks: ChunkFile[], expected?: number): Promise<ArrayBuffer> {
    const total = chunks.reduce((sum, c) => sum + c.size, 0);
    if (expected !== undefined && total !== expected) {
        throw incomplete(`OneDrive 下载未完成(已保存 ${total} / ${expected} 字节),下次同步将从断点继续`);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        const buf = await kernelGetFile(`${dir}/${chunk.name}`);
        if (buf.byteLength !== chunk.size) {
            throw new Error(`OneDrive 临时分片大小不一致: ${chunk.name}`);
        }
        out.set(new Uint8Array(buf), offset);
        offset += buf.byteLength;
    }
    await clearCache(dir, metaPath, chunks);
    return out.buffer as ArrayBuffer;
}

function headerNumber(value: string | null): number | undefined {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseContentRange(value: string | null): {start: number; total?: number} | null {
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(value || ""));
    if (!m) return null;
    const start = Number(m[1]);
    const total = m[3] === "*" ? undefined : Number(m[3]);
    if (!Number.isFinite(start) || start < 0) return null;
    if (total !== undefined && (!Number.isFinite(total) || total < 0)) return null;
    return {start, total};
}

async function cancelBody(resp: Response): Promise<void> {
    try {
        await resp.body?.cancel();
    } catch {
        // ignore
    }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(abortError());
        };
        signal?.addEventListener("abort", onAbort, {once: true});
    });
}

function abortError(): Error {
    const err = new Error("请求已取消");
    err.name = "AbortError";
    return err;
}

function timeoutError(label: string): Error {
    const err = new Error(`请求超时(${Math.round(HEAD_TIMEOUT_MS / 1000)}s ${label})`);
    (err as any).code = "ETIMEDOUT";
    return err;
}

/** 只给“等响应头”计时;拿到 body 后由读取循环按每次 read 的空闲时间计时 */
async function fetchWithHeaderTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = (): void => {
        if (!controller.signal.aborted) controller.abort();
    };
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, {once: true});
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, HEAD_TIMEOUT_MS);
    try {
        const resp = await fetch(url, {...init, signal: controller.signal});
        clearTimeout(timer);
        // 响应头已到,body 的取消由 readWithIdleTimeout 自己的 signal 监听负责,
        // 这里摘掉监听,避免每个文件都留一个长期存活的 abort listener。
        signal?.removeEventListener("abort", onAbort);
        return resp;
    } catch (e) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) throw abortError();
        if (timedOut) throw timeoutError("无响应");
        throw e;
    }
}

function readWithIdleTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
    return new Promise((resolve, reject) => {
        let finished = false;
        const finish = (fn: (v: any) => void, value: any): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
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
            finish(reject, timeoutError("无数据"));
        }, READ_IDLE_TIMEOUT_MS);
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener("abort", onAbort, {once: true});
        reader.read().then(v => finish(resolve, v), e => finish(reject, e));
    });
}

async function writeChunk(dir: string, index: number, bytes: Uint8Array): Promise<void> {
    if (!bytes.length) return;
    await kernelPutFile(`${dir}/${index}.bin`, bytes);
}

function isRetryable(status: number): boolean {
    return status === 429 || status === 503 || status === 504;
}

/**
 * 移动端 OneDrive 下载:分片落盘 + Range 续传。
 * 失败时保留已写完的分片,下一次同任务/同路径的下载从分片总字节数继续。
 */
export async function odBrowserDownloadResumable(opts: BrowserResumeOptions): Promise<ArrayBuffer> {
    const {cloud, cacheScope, contentUrl, getToken, refreshToken, makeError, signal} = opts;
    const key = await cacheKey(cloud, cacheScope);
    const dir = `${CACHE_ROOT}/${key}`;
    await ensureKernelDir(CACHE_ROOT);
    await ensureKernelDir(dir);
    const {metaPath} = cachePaths(dir);

    let meta = await readMeta(metaPath);
    let listed = await listChunks(dir);
    let chunks = listed.chunks;
    if (!listed.valid) {
        // 分片序号有缺口,无法按顺序拼接;丢掉旧缓存重下
        await clearCache(dir, metaPath, chunks);
        chunks = [];
        meta = null;
    }
    let offset = chunks.reduce((sum, c) => sum + c.size, 0);

    if (meta?.total !== undefined) {
        if (offset > meta.total) {
            await clearCache(dir, metaPath, chunks);
            chunks = [];
            meta = null;
            offset = 0;
        } else if (offset === meta.total) {
            return await assembleChunks(dir, metaPath, chunks, meta.total);
        }
    }
    if (offset > 0 && (!meta || meta.total === undefined)) {
        await clearCache(dir, metaPath, chunks);
        chunks = [];
        meta = null;
        offset = 0;
    }

    let chunkIndex = chunks.length;
    if (offset > 0) {
        console.log(`[siyuan-file-editor] OneDrive 移动端断点续传:已有 ${offset} 字节，将从该位置继续:`, cloud);
    }

    for (let attempt = 0; attempt < 6; attempt++) {
        if (signal?.aborted) throw abortError();
        const token = await getToken();
        const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
        };
        if (offset > 0) {
            headers.Range = `bytes=${offset}-`;
            // 用首次响应的 ETag/Last-Modified 做 If-Range:云端文件变了会返回 200,
            // 下面的逻辑才会废弃旧分片;没变则稳定返回 206 续传。
            if (meta?.validator) headers["If-Range"] = meta.validator;
        }
        let resp: Response;
        try {
            resp = await fetchWithHeaderTimeout(contentUrl, {
                method: "GET",
                headers,
                redirect: "follow",
                cache: "no-store",
            }, signal);
        } catch (e) {
            if (signal?.aborted) throw abortError();
            // 已有分片时,直连失败多半是网络中断/切网,绝不能清缓存:
            // 保留断点,下一次同任务/同路径从 offset 继续。
            if (offset > 0 || chunks.length > 0) {
                console.warn(`[siyuan-file-editor] OneDrive 移动端下载网络中断,保留断点 ${offset} 字节:`, (e as Error)?.message || e);
                if (attempt < 2) {
                    await sleep(1000 * Math.pow(2, attempt), signal);
                    continue;
                }
                throw incomplete(`OneDrive 下载网络中断(已保存 ${offset} 字节),下次同步将从断点继续`);
            }
            // 还没有任何可续传字节:可能是 WebView 不支持直连(CORS),清空后
            // 交给调用方走内核代理整包下载。
            await clearCache(dir, metaPath, chunks);
            throw unavailable(`OneDrive 直连下载失败: ${(e as Error)?.message || e}`);
        }

        if (resp.status === 401) {
            await cancelBody(resp);
            await refreshToken();
            continue;
        }
        if (resp.status === 416) {
            await cancelBody(resp);
            await clearCache(dir, metaPath, chunks);
            chunks = [];
            meta = null;
            offset = 0;
            chunkIndex = 0;
            continue;
        }
        if (isRetryable(resp.status)) {
            const retryAfter = headerNumber(resp.headers.get("retry-after"));
            const delay = retryAfter !== undefined && retryAfter > 0
                ? Math.min(retryAfter * 1000, 30_000)
                : Math.min(1000 * Math.pow(2, attempt), 16_000);
            await cancelBody(resp);
            console.warn(`[siyuan-file-editor] OneDrive 移动端下载 ${resp.status} 限流,${Math.round(delay / 1000)}s 后重试(${attempt + 1}/6)`);
            await sleep(delay + Math.floor(Math.random() * 250), signal);
            continue;
        }
        if (resp.status >= 400) {
            let body = "";
            try {
                body = await resp.text();
            } catch {
                // ignore
            }
            throw makeError(resp.status, body);
        }
        if (!resp.body) {
            await cancelBody(resp);
            throw unavailable("当前 WebView 不支持流式下载,无法续传");
        }

        // 续传时服务端返回 200 = 云端文件已变化/不支持 Range,旧分片必须全部作废
        if (offset > 0 && resp.status === 200) {
            console.warn("[siyuan-file-editor] OneDrive 移动端云端文件已变化或不支持 Range,从头下载:", cloud);
            await clearCache(dir, metaPath, chunks);
            chunks = [];
            meta = null;
            offset = 0;
            chunkIndex = 0;
        }
        if (resp.status === 206) {
            const cr = parseContentRange(resp.headers.get("content-range"));
            if (cr && cr.start !== offset) {
                await cancelBody(resp);
                await clearCache(dir, metaPath, chunks);
                chunks = [];
                meta = null;
                offset = 0;
                chunkIndex = 0;
                continue;
            }
        }

        const contentLength = headerNumber(resp.headers.get("content-length"));
        const cr = parseContentRange(resp.headers.get("content-range"));
        const total = resp.status === 206
            ? (cr?.total !== undefined ? cr.total : meta?.total)
            : contentLength;
        if (offset > 0 && total !== undefined && meta?.total !== undefined && total !== meta.total) {
            await cancelBody(resp);
            await clearCache(dir, metaPath, chunks);
            chunks = [];
            meta = null;
            offset = 0;
            chunkIndex = 0;
            continue;
        }
        if (!meta || meta.total === undefined || offset === 0) {
            meta = {
                total: total !== undefined ? total : undefined,
                validator: resp.headers.get("etag") || resp.headers.get("last-modified") || undefined,
                updatedAt: Date.now(),
            };
            try {
                await writeMeta(metaPath, meta);
            } catch (e) {
                await cancelBody(resp);
                throw unavailable(`OneDrive 断点元数据写入失败: ${(e as Error)?.message || e}`);
            }
        }

        const reader = resp.body.getReader();
        let pending = new Uint8Array(CHUNK_BYTES);
        let used = 0;
        // 上次网络中断可能留下一个不足 4MB 的尾分片。续传必须先把它的
        // 剩余空间填满,否则它会变成“中间的小分片”,拼接时被判为缺口。
        if (offset > 0 && chunks.length > 0) {
            const last = chunks[chunks.length - 1];
            if (last.size > 0 && last.size < CHUNK_BYTES) {
                try {
                    const buf = await kernelGetFile(`${dir}/${last.name}`);
                    if (buf.byteLength !== last.size) throw new Error("尾分片大小不一致");
                    pending.set(new Uint8Array(buf), 0);
                    used = last.size;
                    chunks.pop();
                    chunkIndex = last.index;
                    offset -= last.size;
                } catch (e) {
                    await cancelBody(resp);
                    await clearCache(dir, metaPath, chunks);
                    chunks = [];
                    meta = null;
                    offset = 0;
                    chunkIndex = 0;
                    console.warn("[siyuan-file-editor] OneDrive 断点尾分片不可用,从头下载:", (e as Error)?.message || e);
                    continue;
                }
            }
        }
        // 云端返回的 body 不应该超过已声明的总大小;超出部分直接丢弃,
        // 避免 CDN/代理异常或重复响应把缓存写成超过 total 的坏分片。
        let remaining = meta.total !== undefined ? Math.max(0, meta.total - offset - used) : Infinity;
        try {
            while (true) {
                const {done, value} = await readWithIdleTimeout(reader, signal);
                if (done) break;
                if (!value || !value.length) continue;
                let src = value;
                while (src.length > 0) {
                    if (remaining <= 0) break;
                    const room = CHUNK_BYTES - used;
                    const take = Math.min(room, src.length, remaining);
                    pending.set(src.subarray(0, take), used);
                    used += take;
                    remaining -= take;
                    src = src.subarray(take);
                    if (used === CHUNK_BYTES) {
                        await writeChunk(dir, chunkIndex, pending);
                        chunks.push({index: chunkIndex, name: `${chunkIndex}.bin`, size: used});
                        chunkIndex++;
                        offset += used;
                        pending = new Uint8Array(CHUNK_BYTES);
                        used = 0;
                    }
                }
                if (remaining <= 0) {
                    try {
                        await reader.cancel();
                    } catch {
                        // 已读够 total,取消剩余流失败不影响已落盘分片
                    }
                    break;
                }
            }
            if (used > 0) {
                await writeChunk(dir, chunkIndex, pending.subarray(0, used));
                chunks.push({index: chunkIndex, name: `${chunkIndex}.bin`, size: used});
                chunkIndex++;
                offset += used;
            }
        } catch (e) {
            // 网络中断:把已经读到的尾部也落盘,下一轮可以从精确字节继续,
            // 不要丢掉整个文件已经下载的部分。
            if (used > 0) {
                try {
                    await writeChunk(dir, chunkIndex, pending.subarray(0, used));
                    chunks.push({index: chunkIndex, name: `${chunkIndex}.bin`, size: used});
                    chunkIndex++;
                    offset += used;
                    used = 0;
                } catch {
                    // 尾部落盘失败时保留之前已写完的整分片
                }
            }
            if (signal?.aborted) throw abortError();
            throw incomplete(`OneDrive 下载中断(已保存 ${offset} 字节),下次同步将从断点继续`);
        }

        if (meta.total !== undefined && offset !== meta.total) {
            throw incomplete(`OneDrive 下载未完成(已保存 ${offset} / ${meta.total} 字节),下次同步将从断点继续`);
        }
        if (meta.total === undefined) {
            meta = {...meta, total: offset, updatedAt: Date.now()};
            await writeMeta(metaPath, meta);
        }
        return await assembleChunks(dir, metaPath, chunks, meta.total);
    }
    throw incomplete("OneDrive 移动端下载重试次数过多,已保留断点,请稍后再试");
}
