// HS256 JWT：OnlyOffice Document Server 的请求签名。
// 不引入 jose/jsonwebtoken，直接用 Node crypto，避免给插件再加运行时依赖。
import {getNativeRequire} from "../../utils/native-require";

function b64url(input: string | Buffer): string {
    return Buffer.from(input).toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
}

export function signOnlyOfficeToken(payload: Record<string, unknown>, secret: string): string {
    if (!secret) return "";
    const req = getNativeRequire();
    if (!req) throw new Error("OnlyOffice JWT 需要桌面端 Node 环境");
    const crypto = req("crypto");
    const header = b64url(JSON.stringify({alg: "HS256", typ: "JWT"}));
    const body = b64url(JSON.stringify(payload));
    const data = `${header}.${body}`;
    const sig = crypto.createHmac("sha256", secret).update(data).digest("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
    return `${data}.${sig}`;
}

/** 校验 OnlyOffice 回调里的 Authorization JWT；没有密钥时直接放行。 */
export function verifyOnlyOfficeToken(token: string | undefined, secret: string): boolean {
    if (!secret) return true;
    if (!token) return false;
    const raw = token.replace(/^Bearer\s+/i, "");
    const parts = raw.split(".");
    if (parts.length !== 3) return false;
    try {
        const req = getNativeRequire();
        if (!req) return false;
        const crypto = req("crypto");
        const expected = crypto.createHmac("sha256", secret)
            .update(`${parts[0]}.${parts[1]}`)
            .digest("base64")
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/g, "");
        return expected === parts[2];
    } catch {
        return false;
    }
}
