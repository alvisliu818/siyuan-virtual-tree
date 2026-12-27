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
    if (node?.pbkdf2Sync) {
        return new Uint8Array(node.pbkdf2Sync(Buffer.from(pass, "utf8"), Buffer.from(salt), LAN_FOLDER_ENC_KDF_ITERATIONS, 32, "sha256"));
    }
    const s = subtle();
    if (s?.importKey && s?.deriveBits) {
        const baseKey = await s.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveBits"]);
        const bits = await s.deriveBits({name: "PBKDF2", salt, iterations: LAN_FOLDER_ENC_KDF_ITERATIONS, hash: "SHA-256"}, baseKey, 256);
        return new Uint8Array(bits);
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
    const node = reqNode();
    if (node?.createCipheriv) {
        const cipher = node.createCipheriv("aes-256-gcm", Buffer.from(key), Buffer.from(iv));
        cipher.setAAD(Buffer.from(aad));
        const enc = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
        const tag = cipher.getAuthTag();
        return concatBytes([iv, new Uint8Array(enc), new Uint8Array(tag)]);
    }
    const s = subtle();
    if (s?.importKey && s?.encrypt) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["encrypt"]);
        const out = new Uint8Array(await s.encrypt({name: "AES-GCM", iv, additionalData: aad, tagLength: 128}, cryptoKey, plain));
        return concatBytes([iv, out]);
    }
    throw new Error("当前环境不支持加密");
}

/** 解开 encryptLanFolderBytes 的密文；认证失败（密码错误/密文被改/块被调换）会抛错。 */
export async function decryptLanFolderBytes(enc: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
    if (!(enc instanceof Uint8Array) || enc.length < LAN_FOLDER_ENC_OVERHEAD) throw new Error("加密数据块格式无效");
    const iv = enc.slice(0, LAN_FOLDER_ENC_IV_BYTES);
    const body = enc.slice(LAN_FOLDER_ENC_IV_BYTES);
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
    const s = subtle();
    if (s?.importKey && s?.decrypt) {
        const cryptoKey = await s.importKey("raw", key, {name: "AES-GCM"}, false, ["decrypt"]);
        return new Uint8Array(await s.decrypt({name: "AES-GCM", iv, additionalData: aad, tagLength: 128}, cryptoKey, body));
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
