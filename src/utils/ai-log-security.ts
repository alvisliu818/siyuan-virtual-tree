// AI 日志加密设置与密码会话缓存（参考 LLM Hub Encryption：分别控制 AI 对话历史与工作流执行日志）。
// 密码仅在本会话内存中缓存，不写入磁盘；设置文件只保存 salt 与校验密文。
import {loadLocalStateJson, removeLocalState, saveLocalStateJson} from "./local-state";
import {
    aiLogEncryptionSupported,
    decryptAiLogText,
    encryptAiLogText,
    isAiLogEncrypted,
    makeAiLogVerifier,
    newAiLogSalt,
    verifyAiLogPassword,
} from "./ai-log-crypto";

export const AI_LOG_SECURITY_FILE = "ai-log-security.json";

export interface AiLogSecurityConfig {
    version: 1;
    salt: string;
    verifier: string;
    encryptChat: boolean;
    encryptWorkflow: boolean;
    createdAt: number;
    updatedAt: number;
}

export class AiLogLockedError extends Error {
    code = "AI_LOG_LOCKED";
    constructor(message = "AI 日志已加密，请先输入密码解锁") {
        super(message);
        this.name = "AiLogLockedError";
    }
}

let cachedConfig: AiLogSecurityConfig | null = null;
let configLoaded = false;
let sessionPassword = "";

export function isAiLogLockedError(e: unknown): boolean {
    return !!(e && typeof e === "object" && (e as any).code === "AI_LOG_LOCKED");
}

export function isAiLogUnlocked(): boolean {
    return !!sessionPassword;
}

function sanitizeConfig(raw: any): AiLogSecurityConfig | null {
    if (!raw || typeof raw !== "object") return null;
    const salt = String(raw.salt || "").trim();
    const verifier = String(raw.verifier || "").trim();
    if (!salt || !verifier) return null;
    const now = Date.now();
    return {
        version: 1,
        salt,
        verifier,
        encryptChat: !!raw.encryptChat,
        encryptWorkflow: !!raw.encryptWorkflow,
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
        updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
    };
}

export async function loadAiLogSecurityConfig(force = false): Promise<AiLogSecurityConfig | null> {
    if (!force && configLoaded) return cachedConfig;
    try {
        const raw = await loadLocalStateJson<AiLogSecurityConfig>(AI_LOG_SECURITY_FILE);
        cachedConfig = sanitizeConfig(raw);
    } catch {
        cachedConfig = null;
    }
    configLoaded = true;
    if (!cachedConfig) sessionPassword = "";
    return cachedConfig;
}

async function persistConfig(config: AiLogSecurityConfig): Promise<void> {
    cachedConfig = config;
    configLoaded = true;
    await saveLocalStateJson(AI_LOG_SECURITY_FILE, config);
}

/** 首次设置密码：创建随机 salt、校验密文，默认同时开启对话与工作流日志加密。 */
export async function setupAiLogPassword(password: string): Promise<AiLogSecurityConfig> {
    if (!aiLogEncryptionSupported()) throw new Error("当前环境不支持加密（需要 WebCrypto 或桌面端 Node）");
    const clean = String(password ?? "");
    if (clean.length < 4) throw new Error("密码至少 4 位");
    const salt = newAiLogSalt();
    const verifier = await makeAiLogVerifier(clean, salt);
    const now = Date.now();
    const config: AiLogSecurityConfig = {
        version: 1,
        salt,
        verifier,
        encryptChat: true,
        encryptWorkflow: true,
        createdAt: now,
        updatedAt: now,
    };
    await persistConfig(config);
    sessionPassword = clean;
    return config;
}

/** 校验并缓存密码；失败返回 false。 */
export async function unlockAiLogSecurity(password: string): Promise<boolean> {
    const config = await loadAiLogSecurityConfig(true);
    if (!config) return false;
    const ok = await verifyAiLogPassword(String(password ?? ""), config.salt, config.verifier);
    if (ok) sessionPassword = String(password ?? "");
    return ok;
}

export function lockAiLogSecurity(): void {
    sessionPassword = "";
}

export async function requireAiLogSessionPassword(): Promise<string> {
    const config = await loadAiLogSecurityConfig();
    if (!config) return "";
    if (!sessionPassword) throw new AiLogLockedError();
    return sessionPassword;
}

export function peekAiLogSessionPassword(): string {
    return sessionPassword;
}

export async function setAiLogEncryptionOptions(options: {encryptChat?: boolean; encryptWorkflow?: boolean}): Promise<AiLogSecurityConfig> {
    const config = await loadAiLogSecurityConfig(true);
    if (!config) throw new Error("尚未设置日志加密密码");
    if (!sessionPassword) throw new AiLogLockedError();
    config.encryptChat = options.encryptChat ?? config.encryptChat;
    config.encryptWorkflow = options.encryptWorkflow ?? config.encryptWorkflow;
    config.updatedAt = Date.now();
    await persistConfig(config);
    return config;
}

/** 修改密码：校验旧密码并生成新 salt/校验密文，返回新配置。 */
export async function changeAiLogPassword(oldPassword: string, newPassword: string): Promise<AiLogSecurityConfig> {
    const config = await loadAiLogSecurityConfig(true);
    if (!config) throw new Error("尚未设置日志加密密码");
    const cleanNew = String(newPassword ?? "");
    if (cleanNew.length < 4) throw new Error("新密码至少 4 位");
    const ok = await verifyAiLogPassword(String(oldPassword ?? ""), config.salt, config.verifier);
    if (!ok) throw new Error("旧密码错误");
    const salt = newAiLogSalt();
    const verifier = await makeAiLogVerifier(cleanNew, salt);
    config.salt = salt;
    config.verifier = verifier;
    config.updatedAt = Date.now();
    await persistConfig(config);
    sessionPassword = cleanNew;
    return config;
}

/** 移除加密配置（调用方需先解密并回写已有文件）。 */
export async function removeAiLogSecurityConfig(): Promise<void> {
    cachedConfig = null;
    configLoaded = true;
    sessionPassword = "";
    await removeLocalState(AI_LOG_SECURITY_FILE).catch(() => undefined);
}

/** 按当前设置加密要落盘的文件文本；未启用则原样返回。 */
export async function encryptAiLogFileText(plain: string, kind: "chat" | "workflow"): Promise<string> {
    const config = await loadAiLogSecurityConfig();
    if (!config) return plain;
    const enabled = kind === "chat" ? config.encryptChat : config.encryptWorkflow;
    if (!enabled) return plain;
    if (!sessionPassword) throw new AiLogLockedError();
    return encryptAiLogText(plain, sessionPassword, {salt: config.salt});
}

/** 解密已读取的文件文本；明文原样返回。 */
export async function decryptAiLogFileText(text: string): Promise<string> {
    if (!isAiLogEncrypted(text)) return text;
    if (!sessionPassword) throw new AiLogLockedError();
    return decryptAiLogText(text, sessionPassword);
}

/** 使用指定密码/salt 重新加密文本（改密码迁移时使用）。 */
export async function encryptAiLogFileTextWith(password: string, salt: string, plain: string): Promise<string> {
    return encryptAiLogText(plain, password, {salt});
}

/** 使用指定密码解密文本（改密码迁移时使用）。 */
export async function decryptAiLogFileTextWith(password: string, text: string): Promise<string> {
    if (!isAiLogEncrypted(text)) return text;
    return decryptAiLogText(text, password);
}