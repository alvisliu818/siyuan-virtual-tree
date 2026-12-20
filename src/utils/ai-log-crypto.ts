// AI 对话历史与工作流执行日志的可选自包含加密：PBKDF2-SHA256(200000) 派生 256 位密钥 + AES-256-GCM。
// 密文 JSON 自带 salt/iv/tag，脱离插件后也可用密码解密；不保存密码明文。
import {getNativeRequire} from "./native-require";

export const AI_LOG_ENCRYPTION_ALG = "PBKDF2-SHA256-200000+AES-256-GCM";
export const AI_LOG_PBKDF2_ITERATIONS = 200000;
export const AI_LOG_VERIFIER_TEXT = "SYFE_AI_LOG_VERIFIER_V1";

export interface AiLogEncryptedEnvelope {
    __syfeEncrypted: 1;
    v: 1;
    alg: string;
    salt: string;
    iv: string;
    tag: string;
    data: string;
}

export interface AiLogEnvelopeOptions {
    salt?: string;
    iv?: string;
}

function reqCrypto(): any | null {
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

export function aiLogEncryptionSupported(): boolean {
    return !!(subtle() || reqCrypto());
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
    const binary = atob(String(b64 || ""));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}

function randomBytes(length: number): Uint8Array {
    const c = (globalThis as any).crypto;
    if (c?.getRandomValues) {
        const out = new Uint8Array(length);
        c.getRandomValues(out);
        return out;
    }
    const node = reqCrypto();
    if (node) return new Uint8Array(node.randomBytes(length));
    throw new Error("当前环境没有安全随机数，无法加密");
}

export function newAiLogSalt(): string {
    return bytesToBase64(randomBytes(16));
}

async function deriveAesKey(password: string, saltB64: string): Promise<any> {
    const passwordText = String(password ?? "");
    if (!passwordText) throw new Error("密码不能为空");
    const salt = base64ToBytes(saltB64);
    const s = subtle();
    if (s) {
        const baseKey = await s.importKey("raw", new TextEncoder().encode(passwordText), "PBKDF2", false, ["deriveKey"]);
        return s.deriveKey(
            {name: "PBKDF2", salt, iterations: AI_LOG_PBKDF2_ITERATIONS, hash: "SHA-256"},
            baseKey,
            {name: "AES-GCM", length: 256},
            false,
            ["encrypt", "decrypt"],
        );
    }
    const node = reqCrypto();
    if (node) {
        const key = node.pbkdf2Sync(Buffer.from(passwordText, "utf8"), Buffer.from(salt), AI_LOG_PBKDF2_ITERATIONS, 32, "sha256");
        return {nodeKey: key, nodeCrypto: node};
    }
    throw new Error("当前环境不支持加密（需要 WebCrypto 或桌面端 Node）");
}

export async function encryptAiLogText(plainText: string, password: string, options: AiLogEnvelopeOptions = {}): Promise<string> {
    const saltB64 = options.salt || newAiLogSalt();
    const iv = options.iv ? base64ToBytes(options.iv) : randomBytes(12);
    if (iv.length !== 12) throw new Error("AES-GCM IV 必须为 12 字节");
    const key = await deriveAesKey(password, saltB64);
    const plain = new TextEncoder().encode(String(plainText ?? ""));
    let data: Uint8Array;
    let tag: Uint8Array;
    if (key?.nodeKey) {
        const cipher = key.nodeCrypto.createCipheriv("aes-256-gcm", key.nodeKey, Buffer.from(iv));
        const first = cipher.update(Buffer.from(plain));
        const last = cipher.final();
        data = new Uint8Array(Buffer.concat([first, last]));
        tag = new Uint8Array(cipher.getAuthTag());
    } else {
        const combined = new Uint8Array(await subtle().encrypt({name: "AES-GCM", iv, tagLength: 128}, key, plain));
        data = combined.slice(0, combined.length - 16);
        tag = combined.slice(combined.length - 16);
    }
    const env: AiLogEncryptedEnvelope = {
        __syfeEncrypted: 1,
        v: 1,
        alg: AI_LOG_ENCRYPTION_ALG,
        salt: saltB64,
        iv: bytesToBase64(iv),
        tag: bytesToBase64(tag),
        data: bytesToBase64(data),
    };
    return JSON.stringify(env);
}

export function parseAiLogEnvelope(text: string): AiLogEncryptedEnvelope | null {
    const raw = String(text || "").trim();
    if (!raw.startsWith("{")) return null;
    try {
        const obj = JSON.parse(raw);
        if (!obj || obj.__syfeEncrypted !== 1 || typeof obj.data !== "string" || typeof obj.salt !== "string"
            || typeof obj.iv !== "string" || typeof obj.tag !== "string") return null;
        return obj as AiLogEncryptedEnvelope;
    } catch {
        return null;
    }
}

export function isAiLogEncrypted(text: string): boolean {
    return !!parseAiLogEnvelope(text);
}

export async function decryptAiLogText(encryptedText: string, password: string): Promise<string> {
    const env = parseAiLogEnvelope(encryptedText);
    if (!env) return String(encryptedText ?? "");
    const iv = base64ToBytes(env.iv);
    const data = base64ToBytes(env.data);
    const tag = base64ToBytes(env.tag);
    if (iv.length !== 12 || tag.length !== 16) throw new Error("密文格式无效");
    const key = await deriveAesKey(password, env.salt);
    try {
        if (key?.nodeKey) {
            const decipher = key.nodeCrypto.createDecipheriv("aes-256-gcm", key.nodeKey, Buffer.from(iv));
            decipher.setAuthTag(Buffer.from(tag));
            const first = decipher.update(Buffer.from(data));
            const last = decipher.final();
            return new TextDecoder().decode(Buffer.concat([first, last]));
        }
        const combined = new Uint8Array(data.length + tag.length);
        combined.set(data, 0);
        combined.set(tag, data.length);
        const plain = await subtle().decrypt({name: "AES-GCM", iv, tagLength: 128}, key, combined);
        return new TextDecoder().decode(plain);
    } catch {
        throw new Error("密码错误或密文已损坏");
    }
}

export async function makeAiLogVerifier(password: string, salt: string): Promise<string> {
    return encryptAiLogText(AI_LOG_VERIFIER_TEXT, password, {salt});
}

export async function verifyAiLogPassword(password: string, salt: string, verifier: string): Promise<boolean> {
    try {
        const plain = await decryptAiLogText(verifier, password);
        return plain === AI_LOG_VERIFIER_TEXT;
    } catch {
        return false;
    }
}