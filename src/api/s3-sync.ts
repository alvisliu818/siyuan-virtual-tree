// S3 / S3 兼容对象存储同步（sync-engine 的 S3 后端）
//
// 复用 LAN/OneDrive/WebDAV 的三方引擎：本地文件系统 + S3 RemoteFs + 基线比对。
// 只用 S3 标准子集：ListObjectsV2 / GetObject / PutObject / HeadObject / DeleteObject。
// 认证用 AWS Signature V4（access key + secret，可带 session token），
// 因此 AWS S3、MinIO、Cloudflare R2（S3 端点）、阿里云 OSS/腾讯 COS 的 S3 兼容模式均可用。
import type {Plugin} from "siyuan";
import {
    base64ToBytes,
    bytesToBase64,
    formatLanSyncReport,
    LanSyncProgress,
    LanSyncReport,
    pickSyncFs,
    RemoteFs,
    runThreeWaySync,
} from "./lan-sync";
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";
import {httpRequest} from "./http";
import {
    buildSyncPathStrategy,
    conflictStrategyOf,
    createSyncEngineContentHooks,
    customHeadersOf,
    prepareSyncRemote,
    type SyncEngineExtras,
} from "./sync-engine-extras";
import {configureSyncEngineTriggers, stopSyncEngineTriggers} from "./sync-engine-triggers";

type PluginWithConfig = Plugin & {config: any};

export interface S3SyncTask extends SyncEngineExtras {
    id: string;
    name: string;
    localRoot: string;
    endpoint: string;
    region: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    pathStyle?: boolean;
    direction: "both" | "push" | "pull";
    includeRules: string;
    excludeRules: string;
    autoMinutes?: number;
    lastSyncTs?: number;
}

const CONFIG_KEY = "s3SyncTasks";
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function parseS3SyncTasks(raw: string | undefined): S3SyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string"
            && typeof t.localRoot === "string"
            && typeof t.endpoint === "string"
            && typeof t.bucket === "string") as S3SyncTask[];
    } catch {
        return [];
    }
}

export function serializeS3SyncTasks(tasks: S3SyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveS3SyncTasks(plugin: PluginWithConfig, tasks: S3SyncTask[]): Promise<void> {
    plugin.config[CONFIG_KEY] = serializeS3SyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
}

// ===== SigV4 需要的哈希/HMAC（桌面端走 Node crypto，浏览器环境回退 WebCrypto）=====
let nodeCrypto: any = null;

function cryptoModule(): any {
    if (nodeCrypto !== null) return nodeCrypto;
    try {
        nodeCrypto = getNativeRequire()?.("crypto") || false;
    } catch {
        nodeCrypto = false;
    }
    return nodeCrypto || null;
}

function utf8(data: string): Uint8Array {
    return new TextEncoder().encode(data);
}

// TS 5.7 的 BufferSource 要求 ArrayBuffer 底，不能直接传 Uint8Array<ArrayBufferLike>
function bufferSource(bytes: Uint8Array): ArrayBuffer {
    const out = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(out).set(bytes);
    return out;
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
    const bytes = typeof data === "string" ? utf8(data) : data;
    const c = cryptoModule();
    if (c) return c.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
    const digest = await crypto.subtle.digest("SHA-256", bufferSource(bytes));
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
    const keyBytes = typeof key === "string" ? utf8(key) : key;
    const c = cryptoModule();
    if (c) return new Uint8Array(c.createHmac("sha256", Buffer.from(keyBytes)).update(data).digest());
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        bufferSource(keyBytes),
        {name: "HMAC", hash: "SHA-256"},
        false,
        ["sign"],
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, bufferSource(utf8(data))));
}

// RFC 3986：S3 签名不允许把空格写成 +，也不能留 !'()*
function enc(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodePath(path: string): string {
    return path.split("/").map(enc).join("/");
}

interface S3Base {
    protocol: string;
    host: string;
    basePath: string;
    bucket: string;
    prefix: string;
    region: string;
    pathStyle: boolean;
}

function s3Base(task: S3SyncTask): S3Base {
    let url: URL;
    try {
        url = new URL(task.endpoint.trim());
    } catch {
        throw new Error("S3 端点不是合法 URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("S3 端点必须以 http:// 或 https:// 开头");
    }
    if (!task.bucket.trim()) throw new Error("请填写 S3 Bucket");
    let prefix = (task.prefix || "").replace(/^\/+/, "");
    if (prefix && !prefix.endsWith("/")) prefix += "/";
    const basePath = url.pathname.replace(/\/+$/, "");
    const pathStyle = task.pathStyle !== false;
    return {
        protocol: url.protocol,
        host: url.host,
        basePath,
        bucket: task.bucket.trim(),
        prefix,
        region: (task.region || "us-east-1").trim() || "us-east-1",
        pathStyle,
    };
}

function s3Host(base: S3Base): string {
    return base.pathStyle ? base.host : `${base.bucket}.${base.host}`;
}

function s3RawPath(base: S3Base, key: string): string {
    const parts = [base.basePath];
    if (base.pathStyle) parts.push("/" + base.bucket);
    if (key) parts.push("/" + key);
    return parts.join("").replace(/\/+/g, "/") || "/";
}

interface S3Target {
    url: string;
    host: string;
    canonicalUri: string;
    canonicalQuery: string;
}

function s3Target(base: S3Base, key: string, query: Array<[string, string]>): S3Target {
    const host = s3Host(base);
    const rawPath = s3RawPath(base, key);
    const canonicalUri = encodePath(rawPath) || "/";
    const q = query
        .map(([k, v]) => [enc(k), enc(v)] as [string, string])
        .sort((a, b) => a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]));
    const canonicalQuery = q.map(([k, v]) => `${k}=${v}`).join("&");
    return {
        url: `${base.protocol}//${host}${canonicalUri}${canonicalQuery ? "?" + canonicalQuery : ""}`,
        host,
        canonicalUri,
        canonicalQuery,
    };
}

async function s3Request(
    task: S3SyncTask,
    method: string,
    key: string,
    query: Array<[string, string]>,
    body: Uint8Array | null,
    extraHeaders: Record<string, string> = {},
): Promise<{status: number; bytes: ArrayBuffer; headers: Record<string, string>}> {
    const base = s3Base(task);
    const target = s3Target(base, key, query);
    const payload = body || new Uint8Array(0);
    const payloadHash = await sha256Hex(payload);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const date = amzDate.slice(0, 8);
    const session = task.sessionToken?.trim();
    const custom: Record<string, string> = {};
    for (const [k, v] of Object.entries({...customHeadersOf(task), ...extraHeaders})) {
        const lower = k.toLowerCase();
        if (lower === "host" || lower === "authorization" || lower === "content-length") continue;
        custom[lower] = v;
    }
    const headerMap: Record<string, string> = {
        ...custom,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
    };
    if (session) headerMap["x-amz-security-token"] = session;

    const signedNames = ["host", ...Object.keys(headerMap)].sort();
    const canonicalHeaders = signedNames.map((name) => {
        const value = name === "host" ? target.host : headerMap[name];
        return `${name}:${String(value).trim().replace(/\s+/g, " ")}\n`;
    }).join("");
    const signedHeaders = signedNames.join(";");
    const canonicalRequest = [
        method,
        target.canonicalUri,
        target.canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const scope = `${date}/${base.region}/s3/aws4_request`;
    const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${await sha256Hex(canonicalRequest)}`;
    let signingKey = await hmacSha256("AWS4" + task.secretAccessKey, date);
    signingKey = await hmacSha256(signingKey, base.region);
    signingKey = await hmacSha256(signingKey, "s3");
    signingKey = await hmacSha256(signingKey, "aws4_request");
    const signature = Array.from(await hmacSha256(signingKey, stringToSign))
        .map((b) => b.toString(16).padStart(2, "0")).join("");

    const headers: Record<string, string> = {
        ...headerMap,
        Authorization: `AWS4-HMAC-SHA256 Credential=${task.accessKeyId}/${scope}, ` +
            `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (body) headers["Content-Type"] = "application/octet-stream";
    const res = await httpRequest(target.url, {method, headers, body});
    return res;
}

function textOf(parent: Element | Document, name: string): string {
    const nodes = parent.getElementsByTagNameNS("*", name);
    return nodes.length ? (nodes[0]!.textContent || "").trim() : "";
}

function etagOf(value: string | undefined): string | undefined {
    const v = String(value || "").trim().replace(/^"|"$/g, "");
    return v ? `etag:${v}` : undefined;
}

function s3RemoteFs(task: S3SyncTask): RemoteFs {
    const base = s3Base(task);
    const keyOf = (rel: string): string => base.prefix + rel;

    return {
        async list() {
            const out: Record<string, {size: number; mtimeMs: number; hash?: string}> = {};
            let token = "";
            for (let page = 0; page < 1000; page++) {
                const query: Array<[string, string]> = [
                    ["list-type", "2"],
                    ["max-keys", "1000"],
                ];
                if (base.prefix) query.push(["prefix", base.prefix]);
                if (token) query.push(["continuation-token", token]);
                const res = await s3Request(task, "GET", "", query, null);
                if (res.status === 403) throw new Error("S3 认证失败（HTTP 403），请检查 Access Key / Secret / 区域");
                if (res.status >= 400) throw new Error(`S3 列举对象失败（HTTP ${res.status}）`);
                const xml = new TextDecoder().decode(new Uint8Array(res.bytes));
                const doc = new DOMParser().parseFromString(xml, "application/xml");
                if (doc.getElementsByTagName("parsererror").length) {
                    throw new Error("S3 ListObjectsV2 返回的不是合法 XML");
                }
                for (const node of Array.from(doc.getElementsByTagNameNS("*", "Contents"))) {
                    const key = textOf(node, "Key");
                    if (!key || key.endsWith("/") || !key.startsWith(base.prefix)) continue;
                    const rel = key.slice(base.prefix.length);
                    if (!rel) continue;
                    const size = Number(textOf(node, "Size"));
                    const mtimeMs = Date.parse(textOf(node, "LastModified"));
                    const hash = etagOf(textOf(node, "ETag"));
                    out[rel] = {
                        size: Number.isFinite(size) ? size : 0,
                        mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
                        ...(hash ? {hash} : {}),
                    };
                }
                const truncated = textOf(doc, "IsTruncated").toLowerCase() === "true";
                token = textOf(doc, "NextContinuationToken");
                if (!truncated || !token) break;
            }
            return out;
        },
        async read(rel) {
            const res = await s3Request(task, "GET", keyOf(rel), [], null);
            if (res.status === 403) throw new Error("S3 认证失败（HTTP 403），请检查 Access Key / Secret");
            if (res.status >= 400) throw new Error(`S3 读取失败 ${rel}（HTTP ${res.status}）`);
            const last = Date.parse(res.headers["last-modified"] || "");
            const metaMtime = Number(res.headers["x-amz-meta-mtime"]);
            const hash = etagOf(res.headers.etag);
            return {
                dataBase64: bytesToBase64(new Uint8Array(res.bytes)),
                size: res.bytes.byteLength,
                mtimeMs: Number.isFinite(metaMtime) && metaMtime > 0 ? metaMtime : (Number.isFinite(last) ? last : Date.now()),
                ...(hash ? {hash} : {}),
            };
        },
        async write(rel, dataBase64, mtimeMs) {
            const bytes = base64ToBytes(dataBase64);
            const mtimeHeader: Record<string, string> = Number.isFinite(mtimeMs) && mtimeMs > 0
                ? {"x-amz-meta-mtime": String(Math.floor(mtimeMs))}
                : {};
            const res = await s3Request(task, "PUT", keyOf(rel), [], bytes, mtimeHeader);
            if (res.status === 403) throw new Error("S3 认证失败（HTTP 403），请检查 Access Key / Secret");
            if (res.status >= 400) throw new Error(`S3 写入失败 ${rel}（HTTP ${res.status}）`);
            // PUT 通常不返回 Last-Modified；HEAD 一次拿到服务端真实时间和 ETag，
            // 避免基线记录本地时间后下一轮被误判成"远端又变了"。
            try {
                const head = await s3Request(task, "HEAD", keyOf(rel), [], null);
                const last = Date.parse(head.headers["last-modified"] || "");
                const hash = etagOf(head.headers.etag) || etagOf(res.headers.etag);
                return {
                    size: Number(head.headers["content-length"]) || bytes.byteLength,
                    mtimeMs: Number.isFinite(last) ? last : Date.now(),
                    ...(hash ? {hash} : {}),
                };
            } catch {
                return {
                    size: bytes.byteLength,
                    mtimeMs: Date.now(),
                    ...(etagOf(res.headers.etag) ? {hash: etagOf(res.headers.etag)} : {}),
                };
            }
        },
        async remove(rel) {
            const res = await s3Request(task, "DELETE", keyOf(rel), [], null);
            if (res.status >= 400 && res.status !== 404) {
                throw new Error(`S3 删除失败 ${rel}（HTTP ${res.status}）`);
            }
        },
    };
}

const runningTasks = new Set<string>();

export async function runS3SyncTask(
    plugin: PluginWithConfig,
    task: S3SyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    if (runningTasks.has(task.id)) throw new Error(`任务「${task.name || task.id}」正在同步，请稍候`);
    runningTasks.add(task.id);
    try {
        const {fs, root} = pickSyncFs(task);
        return await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot: root,
            localFs: fs,
            remote: prepareSyncRemote(task, s3RemoteFs(task)),
            direction: task.direction,
            rules: task,
            preview,
            onProgress,
            maxFileBytes: MAX_FILE_BYTES,
            conflictStrategy: conflictStrategyOf(task),
            pathStrategy: buildSyncPathStrategy(task),
            contentHooks: createSyncEngineContentHooks(task),
        });
    } finally {
        runningTasks.delete(task.id);
    }
}

export async function previewS3SyncTask(
    plugin: PluginWithConfig,
    task: S3SyncTask,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    return await runS3SyncTask(plugin, task, true, onProgress);
}

// ===== 自动同步 =====
let autoTimer: ReturnType<typeof setInterval> | null = null;
const lastTry = new Map<string, number>();
const LOCK_PREFIX = "syfe-s3-autosync-lock:";
const LOCK_TTL = 15 * 60_000;

function acquireLock(taskId: string): string | null {
    const key = LOCK_PREFIX + taskId;
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                if (Number(JSON.parse(raw)?.until) > Date.now()) return null;
            } catch {
                // 坏值按过期处理
            }
        }
        localStorage.setItem(key, JSON.stringify({token, until: Date.now() + LOCK_TTL}));
        return token;
    } catch {
        return token;
    }
}

function releaseLock(taskId: string, token: string): void {
    try {
        const raw = localStorage.getItem(LOCK_PREFIX + taskId);
        if (raw && JSON.parse(raw)?.token === token) localStorage.removeItem(LOCK_PREFIX + taskId);
    } catch {
        // ignore
    }
}

export function startS3AutoSync(plugin: PluginWithConfig): void {
    stopS3AutoSync();
    setTimeout(() => void autoTick(plugin), 20_000);
    autoTimer = setInterval(() => void autoTick(plugin), 60_000);
    configureSyncEngineTriggers(plugin, {
        key: "s3",
        getTasks: (p) => parseS3SyncTasks(p.config?.[CONFIG_KEY]),
        runTask: (p, t) => runS3SyncTask(p, t, false),
    });
}

export function stopS3AutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
    stopSyncEngineTriggers("s3");
}

async function autoTick(plugin: PluginWithConfig): Promise<void> {
    if (isMobileFrontend()) return;
    const tasks = parseS3SyncTasks(plugin.config?.[CONFIG_KEY]);
    if (!tasks.length) return;
    const now = Date.now();
    for (const task of tasks) {
        const minutes = Number(task.autoMinutes) || 0;
        if (minutes <= 0 || runningTasks.has(task.id)) continue;
        const last = Math.max(Number(task.lastSyncTs) || 0, lastTry.get(task.id) || 0);
        if (now - last < minutes * 60_000) continue;
        lastTry.set(task.id, now);
        const lock = acquireLock(task.id);
        if (!lock) continue;
        try {
            const report = await runS3SyncTask(plugin, task, false);
            const fresh = parseS3SyncTasks(plugin.config?.[CONFIG_KEY]);
            const hit = fresh.find((t) => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveS3SyncTasks(plugin, fresh);
            }
            console.log("[siyuan-file-editor] S3 自动同步完成:", formatLanSyncReport(report));
        } catch (e) {
            console.error("[siyuan-file-editor] S3 自动同步失败:", task.name || task.id, e);
        } finally {
            releaseLock(task.id, lock);
        }
    }
}
