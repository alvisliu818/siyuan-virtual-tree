// Sync Engine 增强层（0.6.275）：Glob 同步策略、冲突策略、客户端端到端加密、
// 自定义请求头、速率/并发/内存控制、智能合并基线内容存储。
// 统一复用现有 lan-sync 三方引擎与四个云后端，不新增模块目录。
import {
    base64ToBytes,
    bytesToBase64,
    type RemoteFs,
    type SyncContentHooks,
} from "./lan-sync";
import {mergeTextThreeWay} from "../diff/text-diff";

export type SyncGlobStrategy = "both" | "mirror-remote" | "mirror-local" | "none";
export type SyncConflictStrategy = "keep-both" | "smart-merge" | "local-wins" | "remote-wins" | "newer-wins" | "skip";

export interface SyncEngineExtras {
    /** Glob 规则，每行 `pattern = strategy`，按顺序首条命中生效 */
    syncRules?: string;
    /** 两侧同时修改时的冲突策略 */
    conflictStrategy?: SyncConflictStrategy;
    /** 自定义请求头，每行 `Name: Value` */
    customHeaders?: string;
    /** 客户端端到端加密（远端只保存密文与加密文件名） */
    encryptionEnabled?: boolean;
    encryptionPassword?: string;
    /** 启动后延迟同步 */
    syncOnStartup?: boolean;
    startupDelaySec?: number;
    /** 窗口获得焦点时同步 */
    syncOnFocus?: boolean;
    focusMinIntervalSec?: number;
    /** 本机文件变化后同步（桌面端 fs.watch + 防抖） */
    syncOnSave?: boolean;
    saveDebounceSec?: number;
    /** 速率与内存调优 */
    maxConcurrency?: number;
    minIntervalMs?: number;
    maxMemoryMb?: number;
}

export function normalizeSyncExtras(task: SyncEngineExtras | undefined | null): Required<Pick<SyncEngineExtras,
    "encryptionEnabled" | "syncOnStartup" | "syncOnFocus" | "syncOnSave" | "maxConcurrency" | "minIntervalMs" | "maxMemoryMb" | "startupDelaySec" | "focusMinIntervalSec" | "saveDebounceSec">> {
    const num = (v: unknown, fallback: number, min: number, max: number): number => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.floor(n)));
    };
    return {
        encryptionEnabled: !!task?.encryptionEnabled,
        syncOnStartup: !!task?.syncOnStartup,
        syncOnFocus: !!task?.syncOnFocus,
        syncOnSave: !!task?.syncOnSave,
        startupDelaySec: num(task?.startupDelaySec, 5, 0, 3600),
        focusMinIntervalSec: num(task?.focusMinIntervalSec, 60, 0, 86400),
        saveDebounceSec: num(task?.saveDebounceSec, 3, 1, 3600),
        maxConcurrency: num(task?.maxConcurrency, 3, 1, 16),
        minIntervalMs: num(task?.minIntervalMs, 0, 0, 60_000),
        maxMemoryMb: num(task?.maxMemoryMb, 0, 0, 4096),
    };
}

export function conflictStrategyOf(task: SyncEngineExtras): SyncConflictStrategy {
    const v = task.conflictStrategy;
    return v === "smart-merge" || v === "local-wins" || v === "remote-wins" || v === "newer-wins" || v === "skip"
        ? v : "keep-both";
}

// ===== Glob 规则 =====

export interface SyncGlobRule {
    pattern: string;
    strategy: SyncGlobStrategy;
}

const GLOB_STRATEGY_VALUES: SyncGlobStrategy[] = ["both", "mirror-remote", "mirror-local", "none"];

export function isSyncGlobStrategy(value: string): value is SyncGlobStrategy {
    return (GLOB_STRATEGY_VALUES as string[]).includes(value);
}

export function parseSyncRules(text: string | undefined): SyncGlobRule[] {
    const rules: SyncGlobRule[] = [];
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^(.+?)\s*(?:=|=>)\s*([a-z-]+)$/i.exec(line);
        if (!m) throw new Error(`Glob 规则第 ${i + 1} 行格式应为：pattern = both|mirror-remote|mirror-local|none`);
        const pattern = m[1].trim().replace(/\\/g, "/");
        const strategy = m[2].trim().toLowerCase();
        if (!isSyncGlobStrategy(strategy)) {
            throw new Error(`Glob 规则第 ${i + 1} 行策略无效：${m[2]}（可用 both / mirror-remote / mirror-local / none）`);
        }
        if (!normalizeGlobPattern(pattern)) {
            throw new Error(`Glob 规则第 ${i + 1} 行表达式无效：${pattern}`);
        }
        rules.push({pattern, strategy});
    }
    return rules;
}

export function validateGlobPattern(pattern: string): boolean {
    return !!normalizeGlobPattern(pattern);
}

function normalizeGlobPattern(pattern: string): string | undefined {
    const raw = pattern.trim().replace(/\\/g, "/");
    if (!raw || raw === "/") return undefined;
    const anchored = raw.startsWith("/");
    const directoryOnly = raw.endsWith("/");
    const body = raw.replace(/^\/+|\/+$/g, "");
    if (!body) return undefined;
    const parts = body.split("/").filter(Boolean);
    if (!parts.length) return undefined;
    for (const part of parts) {
        try {
            compileGlobSource(part);
        } catch {
            return undefined;
        }
    }
    return `${anchored ? "/" : ""}${parts.join("/")}${directoryOnly ? "/" : ""}`;
}

function expandBraces(pattern: string): string[] {
    const open = pattern.indexOf("{");
    if (open < 0) return [pattern];
    let depth = 0;
    let end = -1;
    let start = open + 1;
    const alternatives: string[] = [];
    for (let i = open; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        } else if (ch === "," && depth === 1) {
            alternatives.push(pattern.slice(start, i));
            start = i + 1;
        }
    }
    if (end < 0 || !alternatives.length) return [pattern];
    alternatives.push(pattern.slice(start, end));
    const head = pattern.slice(0, open);
    const tail = pattern.slice(end + 1);
    return alternatives.flatMap((alt) => expandBraces(head + alt + tail));
}

function escapeRegExpChar(ch: string): string {
    return /[\\()[\]{}|^$.*+?]/.test(ch) ? `\\${ch}` : ch;
}

function compileGlobSource(pattern: string): string {
    let source = "";
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === "*") {
            source += ".*";
            continue;
        }
        if (ch === "?") {
            source += ".";
            continue;
        }
        if (ch !== "[") {
            source += escapeRegExpChar(ch);
            continue;
        }
        const end = pattern.indexOf("]", i + 1);
        if (end < 0 || end === i + 1) throw new Error("invalid char class");
        const cls = pattern.slice(i + 1, end);
        const negated = cls.startsWith("!") || cls.startsWith("^");
        if (negated && cls.length === 1) throw new Error("empty negated class");
        source += `[${negated ? "^" : ""}${negated ? cls.slice(1) : cls}]`;
        i = end;
    }
    return source;
}


function matchSegments(pattern: Array<RegExp | "**">, segments: string[], pi = 0, si = 0): boolean {
    if (pi === pattern.length) return si === segments.length;
    const seg = pattern[pi];
    if (seg === "**") {
        if (pi === pattern.length - 1) return si < segments.length;
        if (matchSegments(pattern, segments, pi + 1, si)) return true;
        return si < segments.length && matchSegments(pattern, segments, pi, si + 1);
    }
    return si < segments.length && seg.test(segments[si]) && matchSegments(pattern, segments, pi + 1, si + 1);
}

function ruleMatchesPath(rule: SyncGlobRule, rel: string): boolean {
    const expr = normalizeGlobPattern(rule.pattern);
    if (!expr) return false;
    const anchored = expr.startsWith("/") || expr.replace(/^\/+|\/+$/g, "").includes("/");
    const directoryOnly = expr.endsWith("/");
    const body = expr.replace(/^\/+|\/+$/g, "");
    const branches = expandBraces(body).map((entry) => entry.split("/").filter(Boolean));
    const parts = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    if (!parts.length) return false;
    const compiledBranches = branches.map((branch) => branch.map((seg) =>
        seg === "**" ? "**" as const : new RegExp(`^${compileGlobSource(seg)}$`, "u")));
    const testExact = (segs: string[], dir: boolean): boolean => {
        if (!anchored) {
            for (const branch of compiledBranches) {
                if (branch.length !== 1) continue;
                const seg = branch[0];
                const hit = seg === "**" ? segs.length > 0 : segs.some((part) => (seg as RegExp).test(part));
                if (hit && (!directoryOnly || dir)) return true;
            }
            return false;
        }
        return compiledBranches.some((branch) => matchSegments(branch, segs) && (!directoryOnly || dir));
    };
    // 当前路径（文件或目录）
    if (testExact(parts, false)) return true;
    // 目录规则匹配目录本身（传入的 rel 可能只是前缀目录）
    if (directoryOnly && testExact(parts, true)) return true;
    // 规则命中祖先目录时也作用于目录内所有文件
    for (let end = 1; end < parts.length; end++) {
        if (testExact(parts.slice(0, end), true)) return true;
    }
    return false;
}

export interface CompiledSyncRules {
    rules: SyncGlobRule[];
    strategyOf(rel: string): SyncGlobStrategy;
}

export function compileSyncRules(text: string | undefined): CompiledSyncRules {
    const rules = parseSyncRules(text);
    const cache = new Map<string, SyncGlobStrategy>();
    return {
        rules,
        strategyOf(rel: string): SyncGlobStrategy {
            const key = rel.replace(/\\/g, "/");
            const cached = cache.get(key);
            if (cached) return cached;
            let strategy: SyncGlobStrategy = "both";
            for (const rule of rules) {
                if (ruleMatchesPath(rule, key)) {
                    strategy = rule.strategy;
                    break;
                }
            }
            cache.set(key, strategy);
            return strategy;
        },
    };
}

export function buildSyncPathStrategy(task: SyncEngineExtras): ((rel: string) => SyncGlobStrategy) | undefined {
    if (!String(task.syncRules || "").trim()) return undefined;
    const compiled = compileSyncRules(task.syncRules);
    return (rel) => compiled.strategyOf(rel);
}

// ===== 自定义请求头 =====

const RESERVED_HEADERS = new Set(["host", "content-length", "authorization", "connection", "transfer-encoding"]);

export function parseCustomHeaders(text: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    const lines = String(text || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*[:=]\s*(.*)$/.exec(line);
        if (!m) throw new Error(`自定义请求头第 ${i + 1} 行格式应为：Name: Value`);
        const name = m[1];
        const value = m[2].trim();
        if (RESERVED_HEADERS.has(name.toLowerCase())) {
            throw new Error(`自定义请求头不能覆盖保留头：${name}`);
        }
        out[name] = value;
    }
    return out;
}

export function customHeadersOf(task: SyncEngineExtras): Record<string, string> {
    return parseCustomHeaders(task.customHeaders);
}

// ===== 客户端端到端加密 =====

const E2EE_DIR = "_syfe_e2ee_";
const E2EE_MAGIC = new TextEncoder().encode("SYFEENC1");
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", {fatal: true});

function bytesToBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(value: string): Uint8Array {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.byteLength;
    }
    return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    const out = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(out).set(bytes);
    return out;
}

const keyCache = new Map<string, Promise<CryptoKey>>();

function deriveAesKey(password: string, purpose: string): Promise<CryptoKey> {
    const cacheKey = `${purpose}\u0000${password}`;
    const hit = keyCache.get(cacheKey);
    if (hit) return hit;
    const promise = (async () => {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
        const base = await subtle.importKey("raw", toArrayBuffer(textEncoder.encode(password)), "PBKDF2", false, ["deriveKey"]);
        return await subtle.deriveKey(
            {name: "PBKDF2", salt: toArrayBuffer(textEncoder.encode(`syfe-sync-engine-v1:${purpose}`)), iterations: 100_000, hash: "SHA-256"},
            base,
            {name: "AES-GCM", length: 256},
            false,
            ["encrypt", "decrypt"],
        );
    })();
    keyCache.set(cacheKey, promise);
    promise.catch(() => keyCache.delete(cacheKey));
    return promise;
}

async function hmacBytes(password: string, purpose: string, data: Uint8Array): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
    const rawKey = await subtle.digest("SHA-256", toArrayBuffer(textEncoder.encode(`syfe-sync-engine-hmac-v1:${purpose}:${password}`)));
    const key = await subtle.importKey("raw", rawKey, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
    return new Uint8Array(await subtle.sign("HMAC", key, toArrayBuffer(data)));
}

const pathTokenCache = new Map<string, Promise<string>>();
const pathRelCache = new Map<string, Promise<string>>();

async function encryptPathToken(rel: string, password: string): Promise<string> {
    const cacheKey = `${password}\u0000${rel}`;
    const hit = pathTokenCache.get(cacheKey);
    if (hit) return hit;
    const promise = (async () => {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
        const key = await deriveAesKey(password, "path");
        const mac = await hmacBytes(password, "path-iv", textEncoder.encode(rel));
        const iv = mac.slice(0, 12);
        const encrypted = new Uint8Array(await subtle.encrypt({name: "AES-GCM", iv: toArrayBuffer(iv)}, key, toArrayBuffer(textEncoder.encode(rel))));
        return bytesToBase64Url(concatBytes(iv, encrypted));
    })();
    pathTokenCache.set(cacheKey, promise);
    promise.catch(() => pathTokenCache.delete(cacheKey));
    return promise;
}

async function decryptPathToken(token: string, password: string): Promise<string> {
    const cacheKey = `${password}\u0000${token}`;
    const hit = pathRelCache.get(cacheKey);
    if (hit) return hit;
    const promise = (async () => {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
        const raw = base64UrlToBytes(token);
        if (raw.byteLength < 12 + 16) throw new Error("bad token");
        const key = await deriveAesKey(password, "path");
        const plain = await subtle.decrypt({name: "AES-GCM", iv: toArrayBuffer(raw.slice(0, 12))}, key, toArrayBuffer(raw.slice(12)));
        return textDecoder.decode(plain);
    })();
    pathRelCache.set(cacheKey, promise);
    promise.catch(() => pathRelCache.delete(cacheKey));
    return promise;
}

async function encryptBytes(plain: Uint8Array, password: string): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
    const key = await deriveAesKey(password, "content");
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await subtle.encrypt({name: "AES-GCM", iv: toArrayBuffer(iv)}, key, toArrayBuffer(plain)));
    return concatBytes(E2EE_MAGIC, iv, cipher);
}

async function decryptBytes(cipherBytes: Uint8Array, password: string): Promise<Uint8Array> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error("当前环境不支持 WebCrypto，无法启用同步加密");
    if (cipherBytes.byteLength < E2EE_MAGIC.byteLength + 12 + 16) throw new Error("bad cipher");
    for (let i = 0; i < E2EE_MAGIC.byteLength; i++) {
        if (cipherBytes[i] !== E2EE_MAGIC[i]) throw new Error("bad magic");
    }
    const iv = cipherBytes.slice(E2EE_MAGIC.byteLength, E2EE_MAGIC.byteLength + 12);
    const payload = cipherBytes.slice(E2EE_MAGIC.byteLength + 12);
    const key = await deriveAesKey(password, "content");
    try {
        const plain = await subtle.decrypt({name: "AES-GCM", iv: toArrayBuffer(iv)}, key, toArrayBuffer(payload));
        return new Uint8Array(plain);
    } catch {
        throw new Error("同步加密口令不正确或远端加密文件已损坏");
    }
}

function parseEncryptedName(fullRel: string): {token: string; size: number; mtimeMs: number} | null {
    if (!fullRel.startsWith(`${E2EE_DIR}/`)) return null;
    const base = fullRel.slice(E2EE_DIR.length + 1);
    const m = /^([A-Za-z0-9_-]+)\.s([0-9a-z]+)\.t([0-9a-z]+)$/.exec(base);
    if (!m) return null;
    const size = parseInt(m[2], 36);
    const mtimeMs = parseInt(m[3], 36);
    if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
    return {token: m[1], size, mtimeMs};
}

/** 把底层 RemoteFs 包装成端到端加密远端：远端路径与内容均为密文，列表解密回逻辑路径/大小/时间。 */
export function createEncryptedRemoteFs(remote: RemoteFs, password: string): RemoteFs {
    if (!password) throw new Error("已开启同步加密，请填写加密口令");
    const nameByRel = new Map<string, string>();
    const metaByRel = new Map<string, {size: number; mtimeMs: number}>();
    let listed = false;

    const list = async (): Promise<Record<string, {size: number; mtimeMs: number}>> => {
        const all = await remote.list();
        nameByRel.clear();
        metaByRel.clear();
        const out: Record<string, {size: number; mtimeMs: number}> = {};
        let failed = 0;
        for (const fullRel of Object.keys(all)) {
            const parsed = parseEncryptedName(fullRel);
            if (!parsed) continue;
            let rel: string;
            try {
                rel = await decryptPathToken(parsed.token, password);
            } catch {
                failed++;
                continue;
            }
            nameByRel.set(rel, fullRel);
            metaByRel.set(rel, {size: parsed.size, mtimeMs: parsed.mtimeMs});
            out[rel] = {size: parsed.size, mtimeMs: parsed.mtimeMs};
        }
        if (failed > 0) {
            throw new Error("无法解密远端加密文件名：同步加密口令不正确，或远端加密文件已损坏");
        }
        listed = true;
        return out;
    };

    const ensureListed = async (): Promise<void> => {
        if (!listed) await list();
    };

    return {
        async list() {
            return await list();
        },
        async read(rel) {
            await ensureListed();
            const actual = nameByRel.get(rel);
            if (!actual) throw new Error(`加密远端未找到文件 ${rel}`);
            const raw = await remote.read(actual);
            let plain: Uint8Array;
            try {
                plain = await decryptBytes(base64ToBytes(raw.dataBase64), password);
            } catch (e) {
                const msg = (e as Error)?.message || String(e);
                if (msg.includes("口令不正确")) throw e;
                throw new Error(`无法解密远端文件 ${rel}：同步加密口令不正确或文件已损坏`);
            }
            const meta = metaByRel.get(rel);
            return {
                dataBase64: bytesToBase64(plain),
                size: plain.byteLength,
                mtimeMs: meta?.mtimeMs || raw.mtimeMs,
            };
        },
        async write(rel, dataBase64, mtimeMs) {
            await ensureListed();
            const plain = base64ToBytes(dataBase64);
            const encrypted = await encryptBytes(plain, password);
            const token = await encryptPathToken(rel, password);
            const logicalMtime = Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.floor(mtimeMs) : Date.now();
            const actual = `${E2EE_DIR}/${token}.s${plain.byteLength.toString(36)}.t${logicalMtime.toString(36)}`;
            const old = nameByRel.get(rel);
            await remote.write(actual, bytesToBase64(encrypted), logicalMtime);
            if (old && old !== actual) {
                try { await remote.remove(old); } catch { /* 旧密文清理失败不影响本轮同步 */ }
            }
            nameByRel.set(rel, actual);
            metaByRel.set(rel, {size: plain.byteLength, mtimeMs: logicalMtime});
            return {size: plain.byteLength, mtimeMs: logicalMtime};
        },
        async remove(rel) {
            await ensureListed();
            const actual = nameByRel.get(rel);
            if (!actual) return;
            await remote.remove(actual);
            nameByRel.delete(rel);
            metaByRel.delete(rel);
        },
    };
}

// ===== 速率/并发/内存控制 =====

function isRateLimitError(e: unknown): boolean {
    const any = e as any;
    if (any?.status === 429) return true;
    const msg = String(any?.message || e || "");
    return /HTTP\s*429\b|\b429\b|Too Many Requests|rate limit/i.test(msg);
}

export function createRateLimitedRemoteFs(remote: RemoteFs, extras: SyncEngineExtras): RemoteFs {
    const cfg = normalizeSyncExtras(extras);
    const maxConc = cfg.maxConcurrency;
    const minInterval = cfg.minIntervalMs;
    const maxMemoryBytes = cfg.maxMemoryMb > 0 ? cfg.maxMemoryMb * 1024 * 1024 : 0;
    let active = 0;
    let activeMemory = 0;
    let lastStart = 0;
    let penalty = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    interface QItem {
        fn: () => Promise<any>;
        bytes: number;
        resolve: (v: any) => void;
        reject: (e: any) => void;
    }
    const queue: QItem[] = [];

    const pump = (): void => {
        if (!queue.length) return;
        const wait = Math.max(0, lastStart + minInterval + penalty - Date.now());
        if (wait > 0) {
            if (!timer) {
                timer = setTimeout(() => {
                    timer = null;
                    pump();
                }, wait);
            }
            return;
        }
        while (queue.length > 0 && active < maxConc) {
            const head = queue[0];
            const reserve = maxMemoryBytes > 0 ? Math.min(head.bytes, maxMemoryBytes) : head.bytes;
            if (maxMemoryBytes > 0 && active > 0 && activeMemory + reserve > maxMemoryBytes) break;
            queue.shift();
            active++;
            activeMemory += reserve;
            lastStart = Date.now();
            Promise.resolve()
                .then(() => head.fn())
                .then((value) => {
                    penalty = Math.floor(penalty * 0.75);
                    head.resolve(value);
                }, (error) => {
                    if (isRateLimitError(error)) penalty = Math.min(Math.max(penalty * 2, 10), 2000);
                    head.reject(error);
                })
                .finally(() => {
                    active--;
                    activeMemory = Math.max(0, activeMemory - reserve);
                    pump();
                });
        }
    };

    const schedule = <T>(fn: () => Promise<T>, bytes: number): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
            queue.push({fn, bytes, resolve, reject});
            pump();
        });
    };

    return {
        list: () => schedule(() => remote.list(), 1024 * 1024),
        read: (rel) => schedule(() => remote.read(rel), 16 * 1024 * 1024),
        write: (rel, dataBase64, mtimeMs) => schedule(() => remote.write(rel, dataBase64, mtimeMs), Math.ceil(dataBase64.length * 0.75)),
        remove: (rel) => schedule(() => remote.remove(rel), 0),
    };
}

/** 对四个云后端统一装配：限速/内存控制 + 可选客户端加密。 */
export function prepareSyncRemote(task: SyncEngineExtras, remote: RemoteFs): RemoteFs {
    let out: RemoteFs = createRateLimitedRemoteFs(remote, task);
    if (task.encryptionEnabled) {
        if (!task.encryptionPassword) throw new Error("已开启同步加密，请填写加密口令");
        out = createEncryptedRemoteFs(out, task.encryptionPassword);
    }
    return out;
}

// ===== 智能合并基线内容存储（IndexedDB，跨会话保留上次同步文本） =====

const BASE_DB_NAME = "syfe-sync-engine-base";
const BASE_STORE = "base";
const BASE_TEXT_MAX_BYTES = 512 * 1024;
const memoryBase = new Map<string, string>();
let baseDbPromise: Promise<IDBDatabase | null> | null = null;

function openBaseDb(): Promise<IDBDatabase | null> {
    if (baseDbPromise) return baseDbPromise;
    baseDbPromise = new Promise((resolve) => {
        try {
            if (typeof indexedDB === "undefined") {
                resolve(null);
                return;
            }
            const req = indexedDB.open(BASE_DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(BASE_STORE)) db.createObjectStore(BASE_STORE);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
    return baseDbPromise;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function putBaseText(taskId: string, rel: string, text: string): Promise<void> {
    const key = `${taskId}\u0000${rel}`;
    const db = await openBaseDb();
    if (!db) {
        memoryBase.set(key, text);
        return;
    }
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(BASE_STORE, "readwrite");
        tx.objectStore(BASE_STORE).put(text, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
}

async function getBaseText(taskId: string, rel: string): Promise<string | undefined> {
    const key = `${taskId}\u0000${rel}`;
    const db = await openBaseDb();
    if (!db) return memoryBase.get(key);
    try {
        const tx = db.transaction(BASE_STORE, "readonly");
        const value = await idbRequest(tx.objectStore(BASE_STORE).get(key));
        return typeof value === "string" ? value : undefined;
    } catch {
        return memoryBase.get(key);
    }
}

function decodeBaseText(dataBase64: string, size: number): string | undefined {
    if (size > BASE_TEXT_MAX_BYTES) return undefined;
    try {
        const text = textDecoder.decode(base64ToBytes(dataBase64));
        return text.includes("\u0000") ? undefined : text;
    } catch {
        return undefined;
    }
}

/** 智能合并：先做行级三方合并；重叠冲突时保留双方区域并加冲突标记，仍两侧同文。 */
export function mergeSmartText(base: string, local: string, remote: string): {ok: boolean; text?: string} {
    const merged = mergeTextThreeWay(base, local, remote);
    if (merged.ok) return {ok: true, text: merged.text};
    return {
        ok: true,
        text: `<mark class="conflict ours">${local}</mark>\n<mark class="conflict theirs">${remote}</mark>`,
    };
}

export function createSyncEngineContentHooks(task: SyncEngineExtras & {id: string}): SyncContentHooks {
    const hooks: SyncContentHooks = {
        async onSyncedVersion(rel, dataBase64, size) {
            if (!/\.(md|markdown|txt)$/i.test(rel)) return;
            const text = decodeBaseText(dataBase64, size);
            if (text === undefined) return;
            try { await putBaseText(task.id, rel, text); } catch { /* 基线文本只服务智能合并，写失败不阻断同步 */ }
        },
    };
    if (conflictStrategyOf(task) === "smart-merge") {
        hooks.autoMergeText = {
            maxBytes: 2 * 1024 * 1024,
            loadBase: (rel) => getBaseText(task.id, rel),
            merge: mergeSmartText,
            onMerged: async (rel, text) => {
                if (new TextEncoder().encode(text).byteLength > BASE_TEXT_MAX_BYTES) return;
                try { await putBaseText(task.id, rel, text); } catch { /* ignore */ }
            },
        };
    }
    return hooks;
}