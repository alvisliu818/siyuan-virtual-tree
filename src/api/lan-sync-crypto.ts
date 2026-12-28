// 局域网同步可选传输加密(AES-256-GCM)。
//
// 不改变 HTTP 路由与鉴权:客户端在请求头带 x-lansync-enc: 1,服务端用
// 令牌派生密钥解密请求体、加密响应体。旧客户端不带头,仍走明文,便于
// 渐进升级。文件内容仍然只存在两端磁盘,加密只覆盖链路。
import {getNativeRequire} from "../utils/native-require";

export const LAN_SYNC_ENC_HEADER = "x-lansync-enc";
const ENC_VERSION = 1;
const IV_BYTES = 12;

export interface LanEncryptedPayload {
    v: number;
    iv: string;
    tag: string;
    data: string;
}

function reqNode(): any | null {
    try {
        const req = getNativeRequire();
        return req ? req("crypto") : null;
    } catch {
        return null;
    }
}

function subtle(): any | null {
    // 0.6.710：桌面端优先 Node WebCrypto（libuv 线程池异步执行），实测渲染进程 WebCrypto 的 AES-GCM 仍会占用界面线程；
    // 移动端无 Node 时再使用浏览器 WebCrypto。
    try {
        const node = reqNode();
        if (node?.webcrypto?.subtle) return node.webcrypto.subtle;
    } catch { /* 忽略 */ }
    try {
        return (globalThis as any).crypto?.subtle || null;
    } catch {
        return null;
    }
}

export function lanEncryptionSupported(): boolean {
    return !!(reqNode() || subtle());
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

async function keyBytes(secret: string): Promise<Uint8Array> {
    const text = new TextEncoder().encode(String(secret || ""));
    const s = subtle();
    if (s) {
        const digest = await s.digest("SHA-256", text);
        return new Uint8Array(digest);
    }
    const node = reqNode();
    if (node) return new Uint8Array(node.createHash("sha256").update(text).digest());
    throw new Error("当前环境不支持加密(需要 WebCrypto 或桌面端 Node)");
}

function randomIv(): Uint8Array {
    const s = (globalThis as any).crypto;
    if (s?.getRandomValues) return new Uint8Array(s.getRandomValues(new Uint8Array(IV_BYTES)));
    const node = reqNode();
    if (node) return new Uint8Array(node.randomBytes(IV_BYTES));
    throw new Error("当前环境没有安全随机数");
}

export async function encryptLanPayload(value: any, secret: string): Promise<LanEncryptedPayload> {
    const plain = new TextEncoder().encode(JSON.stringify(value));
    const key = await keyBytes(secret);
    const iv = randomIv();
    const s = subtle();
    if (s) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["encrypt"]);
        const cipher = await s.encrypt({name: "AES-GCM", iv, tagLength: 128}, cryptoKey, plain);
        const bytes = new Uint8Array(cipher);
        const tag = bytes.slice(bytes.length - 16);
        const data = bytes.slice(0, bytes.length - 16);
        return {v: ENC_VERSION, iv: bytesToBase64(iv), tag: bytesToBase64(tag), data: bytesToBase64(data)};
    }
    const node = reqNode();
    if (!node) throw new Error("当前环境不支持加密");
    const cipher = node.createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    const enc = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
    return {
        v: ENC_VERSION,
        iv: bytesToBase64(iv),
        tag: bytesToBase64(new Uint8Array(cipher.getAuthTag())),
        data: bytesToBase64(new Uint8Array(enc)),
    };
}

export async function decryptLanPayload(payload: any, secret: string): Promise<any> {
    if (!payload || Number(payload.v) !== ENC_VERSION || !payload.iv || !payload.tag || !payload.data) {
        throw new Error("加密载荷格式无效");
    }
    const key = await keyBytes(secret);
    const iv = base64ToBytes(payload.iv);
    const tag = base64ToBytes(payload.tag);
    const data = base64ToBytes(payload.data);
    const s = subtle();
    if (s) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["decrypt"]);
        const all = new Uint8Array(data.length + tag.length);
        all.set(data, 0);
        all.set(tag, data.length);
        const plain = await s.decrypt({name: "AES-GCM", iv, tagLength: 128}, cryptoKey, all);
        return JSON.parse(new TextDecoder().decode(plain));
    }
    const node = reqNode();
    if (!node) throw new Error("当前环境不支持解密");
    const decipher = node.createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
    decipher.setAuthTag(Buffer.from(tag));
    const plain = Buffer.concat([decipher.update(Buffer.from(data)), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
}

/** 请求/响应体加密:body 为原始 JSON 字符串,返回可直接发送的字符串。 */
export async function encryptLanJsonText(text: string, secret: string): Promise<string> {
    const inner = text ? JSON.parse(text) : {};
    return JSON.stringify(await encryptLanPayload(inner, secret));
}

export async function decryptLanJsonText(text: string, secret: string): Promise<string> {
    if (!text) return text;
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        return text;
    }
    if (!parsed || Number(parsed.v) !== ENC_VERSION || !parsed.iv) return text;
    return JSON.stringify(await decryptLanPayload(parsed, secret));
}

// ===== 接收端加密镜像（参考 Syncthing FolderTypeReceiveEncrypted / EncryptionPassword）=====
// 受信任端在发送前把文件内容按 4MiB 明文块独立加密为 AES-256-GCM 密文块（每块前置 12 字节随机 nonce、
// 末尾 16 字节认证标签），文件名与目录结构也映射为不可逆 id；对端只保存 .lanenc 下的密文与加密索引，
// 没有密码无法获得文件名或内容。这里只提供纯加密/密钥派生原语，远端包装与索引格式由 lan-sync.ts 使用。

export const LAN_FOLDER_ENC_CHUNK_BYTES = 4 * 1024 * 1024;
export const LAN_FOLDER_ENC_IV_BYTES = 12;
export const LAN_FOLDER_ENC_TAG_BYTES = 16;
export const LAN_FOLDER_ENC_OVERHEAD = LAN_FOLDER_ENC_IV_BYTES + LAN_FOLDER_ENC_TAG_BYTES;
export const LAN_FOLDER_ENC_INDEX_PATH = ".lanenc/index.enc";
export const LAN_FOLDER_ENC_FILES_DIR = ".lanenc/files";
const LAN_FOLDER_ENC_KDF_ITERATIONS = 100000;

function randomBytes(n: number): Uint8Array {
    const c = (globalThis as any).crypto;
    if (c?.getRandomValues) return new Uint8Array(c.getRandomValues(new Uint8Array(n)));
    const node = reqNode();
    if (node) return new Uint8Array(node.randomBytes(n));
    throw new Error("当前环境没有安全随机数");
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
    }
    return out;
}

function bytesToHex(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
}

/** 由任务 id 与密码派生 32 字节文件夹密钥（PBKDF2-HMAC-SHA256，100000 次迭代）。 */
export async function deriveLanFolderEncKey(taskId: string, password: string): Promise<Uint8Array> {
    const pass = String(password ?? "");
    if (!pass) throw new Error("加密密码不能为空");
    const salt = new TextEncoder().encode(`syfe-lan-folder-enc-v1:${String(taskId || "")}`);
    const node = reqNode();
    // 0.6.710：桌面端优先走 crypto.pbkdf2 异步回调（libuv 线程池），避免 100000 次 PBKDF2 同步阻塞界面线程。
    if (node && typeof node.pbkdf2 === "function") {
        return await new Promise<Uint8Array>((resolve, reject) => {
            try {
                node.pbkdf2(Buffer.from(pass, "utf8"), Buffer.from(salt), LAN_FOLDER_ENC_KDF_ITERATIONS, 32, "sha256",
                    (err: any, derivedKey: any) => {
                        if (err) reject(err);
                        else resolve(new Uint8Array(derivedKey));
                    });
            } catch (e) {
                reject(e);
            }
        });
    }
    const s = subtle();
    if (s?.importKey && s?.deriveBits) {
        const baseKey = await s.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
        const bits = await s.deriveBits({name: "PBKDF2", salt, iterations: LAN_FOLDER_ENC_KDF_ITERATIONS, hash: "SHA-256"}, baseKey, 256);
        return new Uint8Array(bits);
    }
    // 极旧环境（无异步 pbkdf2 且无 WebCrypto）保留同步回退，密钥字节与异步路径完全一致。
    if (node?.pbkdf2Sync) {
        return new Uint8Array(node.pbkdf2Sync(Buffer.from(pass, "utf8"), Buffer.from(salt), LAN_FOLDER_ENC_KDF_ITERATIONS, 32, "sha256"));
    }
    throw new Error("当前环境不支持加密(需要 WebCrypto 或桌面端 Node)");
}

/** 相对路径 → 固定的密文文件 id（HMAC-SHA256(key, "file\0"+rel) 前 32 个十六进制字符），不泄漏原路径。 */
export async function lanFolderEncFileId(key: Uint8Array, rel: string): Promise<string> {
    const name = `file\u0000${String(rel || "")}`;
    const node = reqNode();
    if (node?.createHmac) {
        return node.createHmac("sha256", Buffer.from(key)).update(Buffer.from(name, "utf8")).digest("hex").slice(0, 32);
    }
    const s = subtle();
    if (s?.importKey && s?.sign) {
        const hmacKey = await s.importKey("raw", key, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
        const sig = await s.sign("HMAC", hmacKey, new TextEncoder().encode(name));
        return bytesToHex(new Uint8Array(sig)).slice(0, 32);
    }
    throw new Error("当前环境不支持加密");
}

export function lanFolderEncChunkAad(rel: string, chunkIndex: number): Uint8Array {
    return new TextEncoder().encode(`syfe-lan-folder-enc-v1\u0000${String(rel || "")}\u0000${Math.floor(chunkIndex) || 0}`);
}

export function lanFolderEncIndexAad(): Uint8Array {
    return new TextEncoder().encode("syfe-lan-folder-enc-index-v1");
}

/** 加密一段明文字节（含 nonce 前缀与 GCM 标签）；aad 绑定路径与块序号，防止密文块调换。 */
export async function encryptLanFolderBytes(plain: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    const iv = randomBytes(LAN_FOLDER_ENC_IV_BYTES);
    // 0.6.710：优先 WebCrypto 异步实现，4 MiB 块加密/大索引加密期间让出界面线程；密文布局仍为 iv || ciphertext || tag。
    const s = subtle();
    if (s?.importKey && s?.encrypt) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["encrypt"]);
        const out = new Uint8Array(await s.encrypt({name: "AES-GCM", iv, additionalData: aad, tagLength: 128}, cryptoKey, plain));
        return concatBytes([iv, out]);
    }
    const node = reqNode();
    if (node?.createCipheriv) {
        const cipher = node.createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
        cipher.setAAD(Buffer.from(aad));
        const enc = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
        const tag = cipher.getAuthTag();
        return concatBytes([iv, new Uint8Array(enc), new Uint8Array(tag)]);
    }
    throw new Error("当前环境不支持加密");
}

/** 解开 encryptLanFolderBytes 的密文；认证失败（密码错误/密文被改/块被调换）会抛错。 */
export async function decryptLanFolderBytes(enc: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    if (!(enc instanceof Uint8Array) || enc.length < LAN_FOLDER_ENC_OVERHEAD) throw new Error("加密数据块格式无效");
    const iv = enc.slice(0, LAN_FOLDER_ENC_IV_BYTES);
    const body = enc.slice(LAN_FOLDER_ENC_IV_BYTES);
    // 0.6.710：优先 WebCrypto 异步解密（与 Node 路径密文布局兼容），大索引/多块拉取期间不阻塞界面线程。
    const s = subtle();
    if (s?.importKey && s?.decrypt) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["decrypt"]);
        return new Uint8Array(await s.decrypt({name: "AES-GCM", iv, additionalData: aad, tagLength: 128}, cryptoKey, body));
    }
    const node = reqNode();
    if (node?.createDecipheriv) {
        const data = body.slice(0, body.length - LAN_FOLDER_ENC_TAG_BYTES);
        const tag = body.slice(body.length - LAN_FOLDER_ENC_TAG_BYTES);
        const decipher = node.createDecipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
        decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(Buffer.from(tag));
        const plain = Buffer.concat([decipher.update(Buffer.from(data)), decipher.final()]);
        return new Uint8Array(plain);
    }
    throw new Error("当前环境不支持解密");
}

export function lanFolderEncChunkCount(plainSize: number): number {
    const size = Math.max(0, Math.floor(Number(plainSize) || 0));
    return Math.max(1, Math.ceil(size / LAN_FOLDER_ENC_CHUNK_BYTES));
}

export function lanFolderEncChunkPlainSize(plainSize: number, chunkIndex: number): number {
    const size = Math.max(0, Math.floor(Number(plainSize) || 0));
    const start = chunkIndex * LAN_FOLDER_ENC_CHUNK_BYTES;
    return Math.max(0, Math.min(LAN_FOLDER_ENC_CHUNK_BYTES, size - start));
}

export function lanFolderEncCipherSize(plainSize: number): number {
    const size = Math.max(0, Math.floor(Number(plainSize) || 0));
    return size + LAN_FOLDER_ENC_OVERHEAD * lanFolderEncChunkCount(size);
}

export function lanFolderEncCipherChunkOffset(chunkIndex: number): number {
    return chunkIndex * (LAN_FOLDER_ENC_CHUNK_BYTES + LAN_FOLDER_ENC_OVERHEAD);
}

/** 由密文文件总长度反推明文大小；无效长度返回 -1。 */
export function lanFolderEncPlainSizeFromCipher(cipherSize: number): number {
    const total = Math.floor(Number(cipherSize) || 0);
    if (total < LAN_FOLDER_ENC_OVERHEAD) return -1;
    if (total === LAN_FOLDER_ENC_OVERHEAD) return 0;
    let chunks = 1;
    for (let i = 0; i < 4; i++) {
        const plain = total - LAN_FOLDER_ENC_OVERHEAD * chunks;
        if (plain < 0) return -1;
        const actual = Math.max(1, Math.ceil(plain / LAN_FOLDER_ENC_CHUNK_BYTES));
        if (actual === chunks) return plain;
        chunks = actual;
    }
    return -1;
}

/** 密文上传进度（字节）→ 已完整落盘的明文块字节数；半截密文块重新发送整个明文块。 */
export function lanFolderEncPlainOffsetFromCipher(plainSize: number, cipherOffset: number): number {
    const size = Math.max(0, Math.floor(Number(plainSize) || 0));
    const have = Math.max(0, Math.floor(Number(cipherOffset) || 0));
    const fullChunks = Math.floor(have / (LAN_FOLDER_ENC_CHUNK_BYTES + LAN_FOLDER_ENC_OVERHEAD));
    return Math.max(0, Math.min(size, fullChunks * LAN_FOLDER_ENC_CHUNK_BYTES));
}

/**
 * 0.6.710 测试钩子：文件夹加密密钥派生与 AES-256-GCM 异步化。
 * 覆盖：异步接口就绪、PBKDF2 向量与旧同步实现一致、PBKDF2 不阻塞事件循环（桌面 Node 回调路径）、
 * 旧版 Node 密文与新异步实现互通、AES-GCM 往返与篡改/AAD 拒绝、16 MiB 块加密不阻塞事件循环（桌面）。
 */
export async function lanSyncCryptoAsync0710ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail !== undefined ? {detail} : {})});
    };
    rec("crypto_async_api_ready",
        typeof deriveLanFolderEncKey === "function"
        && typeof encryptLanFolderBytes === "function"
        && typeof decryptLanFolderBytes === "function");
    const nodeCrypto = reqNode();
    const s = subtle();
    if (!nodeCrypto && !(s?.importKey && s?.deriveBits)) {
        const reason = "当前环境无 Node crypto 或 WebCrypto，跳过异步加密用例";
        return {skipped: true, skippedReason: reason, reason, checks, ok: checks.every(c => c.pass)};
    }
    const now = (): number => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
    const hexToBytes = (hex: string): Uint8Array => {
        const out = new Uint8Array(Math.floor(hex.length / 2));
        for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        return out;
    };
    const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    };
    const timerLead = async (run: () => Promise<any>, timerMs = 1): Promise<{elapsed: number; timerAt: number; value: any}> => {
        const t0 = now();
        let timerAt = -1;
        const timerP = new Promise<void>(resolve => {
            setTimeout(() => { timerAt = now() - t0; resolve(); }, timerMs);
        });
        const value = await run();
        const elapsed = now() - t0;
        await timerP;
        return {elapsed, timerAt, value};
    };
    try {
        // 与旧同步实现 pbkdf2Sync 的固定向量一致（task-crypto-0710 / pw-0710）。
        const key = await deriveLanFolderEncKey("task-crypto-0710", "pw-0710");
        const keyHex = bytesToHex(key);
        rec("pbkdf2_async_vector_parity",
            keyHex === "c0b4b9581317874464a77f39ef6306801f1647643e1787bc5eccd01fc72101d8" && key.length === 32,
            {keyHex});

        if (nodeCrypto) {
            let best = {elapsed: 0, timerAt: -1};
            for (let attempt = 0; attempt < 2; attempt++) {
                const m = await timerLead(() => deriveLanFolderEncKey("task-crypto-0710", "pw-0710"));
                if (m.elapsed - m.timerAt > best.elapsed - best.timerAt) best = {elapsed: m.elapsed, timerAt: m.timerAt};
                if (m.elapsed - m.timerAt >= 2) break;
            }
            rec("pbkdf2_async_nonblocking",
                best.timerAt >= 0 && best.elapsed - best.timerAt >= 1,
                {elapsed: Math.round(best.elapsed * 10) / 10, timerAt: Math.round(best.timerAt * 10) / 10});
        }

        // 旧 Node createCipheriv 生成的固定密文（iv 00..0b + 密文 + 标签）可被新实现的 WebCrypto 路径解开。
        const vecKey = Uint8Array.from({length: 32}, (_, i) => i);
        const vecPlain = await decryptLanFolderBytes(
            hexToBytes("000102030405060708090a0b7733e428f1d0f42cb578f6e9d28d1d0b14da336805a3faf997c86b1bfcc9c172"),
            vecKey,
            new TextEncoder().encode("aad-0710"),
        );
        rec("aes_cross_version_node_cipher_compat",
            new TextDecoder().decode(vecPlain) === "0123456789abcdef" && vecPlain.length === 16,
            {plain: new TextDecoder().decode(vecPlain)});

        const plain = new Uint8Array(96 * 1024);
        for (let i = 0; i < plain.length; i++) plain[i] = (i * 31 + 7) & 255;
        const aad = new TextEncoder().encode("syfe-0710-roundtrip");
        const aesKey = await deriveLanFolderEncKey("task-crypto-0710-r", "pw-r-0710");
        const ct = await encryptLanFolderBytes(plain, aesKey, aad);
        const dec = await decryptLanFolderBytes(ct, aesKey, aad);
        let tamperRejected = false;
        try {
            const bad = ct.slice();
            bad[bad.length - 1] ^= 1;
            await decryptLanFolderBytes(bad, aesKey, aad);
        } catch { tamperRejected = true; }
        let aadRejected = false;
        try {
            await decryptLanFolderBytes(ct, aesKey, new TextEncoder().encode("syfe-0710-other-aad"));
        } catch { aadRejected = true; }
        rec("aes_async_roundtrip_and_tamper",
            ct.length === plain.length + LAN_FOLDER_ENC_OVERHEAD && equalBytes(dec, plain) && tamperRejected && aadRejected,
            {cipherLen: ct.length, plainLen: plain.length, roundtrip: equalBytes(dec, plain), tamperRejected, aadRejected});

        if (nodeCrypto) {
            const big = new Uint8Array(16 * 1024 * 1024);
            big.fill(7);
            const bigAad = new TextEncoder().encode("syfe-0710-big");
            let best = {elapsed: 0, timerAt: -1, okLen: false};
            for (let attempt = 0; attempt < 2; attempt++) {
                const m = await timerLead(() => encryptLanFolderBytes(big, aesKey, bigAad));
                const okLen = m.value?.length === big.length + LAN_FOLDER_ENC_OVERHEAD;
                if (m.elapsed - m.timerAt > best.elapsed - best.timerAt) best = {elapsed: m.elapsed, timerAt: m.timerAt, okLen};
                if (okLen && m.elapsed - m.timerAt >= 1) break;
            }
            rec("aes_async_nonblocking",
                best.okLen && best.timerAt >= 0 && best.elapsed - best.timerAt >= 1,
                {elapsed: Math.round(best.elapsed * 10) / 10, timerAt: Math.round(best.timerAt * 10) / 10, okLen: best.okLen});
        }
    } catch (e: any) {
        rec("crypto_async_hook_error", false, {error: String(e?.stack || e)});
    }
    return {ok: checks.every(c => c.pass), checks};
}
