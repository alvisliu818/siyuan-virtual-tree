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
