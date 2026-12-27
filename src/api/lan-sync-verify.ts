// 局域网设备身份验证（参考 LocalSend app/lib/pages/verify_page.dart 与 util/fingerprint_alphabet.dart）。
// 双方证书指纹按字典序排序后拼接；把拼接串 SHA-256 的前 128 位按 260 个图标的字母表做进制转换，
// 得到固定 16 个图标（文本模式下直接展示 128 位十六进制拼接串）。两端显示一致才说明身份可信。
import {LAN_FINGERPRINT_ICON_ALPHABET, type LanFingerprintIcon} from "./lan-sync-verify-alphabet";
import {lanTempSha256HexForTest} from "./lan-sync-temp";

export interface LanFingerprintVerification {
    /** 两端证书指纹（已归一化为大写十六进制） */
    myFingerprint: string;
    peerFingerprint: string;
    /** 字典序排序后拼接的 128 位十六进制（文本模式展示 / 复制） */
    combined: string;
    /** SHA-256(combined) 前 16 字节（32 位十六进制），用于映射图标 */
    iconHex: string;
    /** 16 个 Material 图标（顺序即 LocalSend 的 iconAlphabet 索引顺序） */
    icons: LanFingerprintIcon[];
}

/** 归一化证书指纹：去掉冒号/空白等分隔符并转大写；非十六进制字符一律丢弃。 */
export function normalizeLanVerifyFingerprint(raw: unknown): string {
    return String(raw ?? "").replace(/[^0-9a-f]/gi, "").toUpperCase();
}

/** 是否为可验证的证书指纹：归一化后必须是 64 位十六进制（SHA-256），避免把设备 ID 等误当指纹。 */
export function isLanCertificateFingerprint(raw: unknown): boolean {
    return /^[0-9A-F]{64}$/.test(normalizeLanVerifyFingerprint(raw));
}

export interface LanPeerIdentityCandidate {
    fingerprint?: unknown;
    /** 通道是否经过 HTTPS 证书校验；明文 HTTP 或仅口头声明指纹时不可用于身份验证 */
    httpsVerified?: boolean;
}

/**
 * 仅 HTTPS 加密且证书指纹已验证的对端才提供身份验证入口（参考 LocalSend a075ce9f：非加密连接不展示验证页）。
 * 明文 HTTP 对端返回的指纹可被中间人伪造，不能作为联合指纹验证依据。
 */
export function canVerifyLanPeerIdentity(candidate: LanPeerIdentityCandidate | null | undefined): boolean {
    return !!candidate && candidate.httpsVerified === true && isLanCertificateFingerprint(candidate.fingerprint);
}

/** 发现记录的身份验证门槛：必须已验证 HTTPS 证书（record.verified），仅有 HTTP 声称的指纹不展示入口。 */
export function canVerifyLanDiscoveryIdentity(record: {fingerprint?: unknown; verified?: boolean} | null | undefined): boolean {
    return canVerifyLanPeerIdentity({fingerprint: record?.fingerprint, httpsVerified: record?.verified === true});
}

/** 临时传送发送目标的身份验证门槛：仅第三方互传目标且通道为 HTTPS（tls 标记或 https 地址）并带有效证书指纹时可用。 */
export function canVerifyLanTempTargetIdentity(target: {protocol?: string; tls?: boolean; baseUrl?: string; fingerprint?: unknown} | null | undefined): boolean {
    if (!target || target.protocol !== "localsend") return false;
    const https = target.tls === true || /^https:\/\//i.test(String(target.baseUrl || "").trim());
    return canVerifyLanPeerIdentity({fingerprint: target.fingerprint, httpsVerified: https});
}

/** 0.6.609 自检：非加密连接不提供身份验证入口（参考 LocalSend a075ce9f）。 */
export function lanVerifyIdentity0609ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    const fpA = "A".repeat(64);
    const fpB = "B".repeat(64);
    try {
        rec("https_verified_allowed",
            canVerifyLanPeerIdentity({fingerprint: fpA, httpsVerified: true}) === true
            && canVerifyLanPeerIdentity({fingerprint: fpA.toLowerCase(), httpsVerified: true}) === true,
            {fpA, lower: true});
    } catch (e: any) {
        rec("https_verified_allowed", false, String(e?.stack || e));
    }
    try {
        rec("http_claimed_rejected",
            canVerifyLanPeerIdentity({fingerprint: fpA, httpsVerified: false}) === false
            && canVerifyLanPeerIdentity({fingerprint: fpA}) === false
            && canVerifyLanPeerIdentity({fingerprint: fpA, httpsVerified: "true" as any}) === false,
            {missingFlag: canVerifyLanPeerIdentity({fingerprint: fpA})});
    } catch (e: any) {
        rec("http_claimed_rejected", false, String(e?.stack || e));
    }
    try {
        rec("invalid_fingerprint_rejected",
            canVerifyLanPeerIdentity({fingerprint: "not-a-cert", httpsVerified: true}) === false
            && canVerifyLanPeerIdentity({fingerprint: "", httpsVerified: true}) === false
            && canVerifyLanPeerIdentity({fingerprint: fpA.slice(0, 32), httpsVerified: true}) === false
            && canVerifyLanPeerIdentity(null) === false,
            {short: fpA.slice(0, 32)});
    } catch (e: any) {
        rec("invalid_fingerprint_rejected", false, String(e?.stack || e));
    }
    try {
        const httpClaim = {fingerprint: fpA, verified: false};
        const missingVerified = {fingerprint: fpA};
        rec("discovery_http_claim_rejected",
            canVerifyLanDiscoveryIdentity(httpClaim) === false
            && canVerifyLanDiscoveryIdentity(missingVerified) === false
            && canVerifyLanDiscoveryIdentity(null) === false,
            {httpClaim: canVerifyLanDiscoveryIdentity(httpClaim), missingVerified: canVerifyLanDiscoveryIdentity(missingVerified)});
    } catch (e: any) {
        rec("discovery_http_claim_rejected", false, String(e?.stack || e));
    }
    try {
        const httpsRecord = {fingerprint: fpA, verified: true};
        const badFpRecord = {fingerprint: "uuid-like-device-id", verified: true};
        rec("discovery_https_verified_allowed",
            canVerifyLanDiscoveryIdentity(httpsRecord) === true
            && canVerifyLanDiscoveryIdentity(badFpRecord) === false,
            {httpsRecord: canVerifyLanDiscoveryIdentity(httpsRecord), badFpRecord: canVerifyLanDiscoveryIdentity(badFpRecord)});
    } catch (e: any) {
        rec("discovery_https_verified_allowed", false, String(e?.stack || e));
    }
    try {
        const httpFavorite = {protocol: "localsend", tls: false, baseUrl: "http://192.168.1.5:53317", fingerprint: fpA};
        const httpSchemeNoTls = {protocol: "localsend", baseUrl: "http://192.168.1.5:53317", fingerprint: fpA};
        rec("temp_target_http_with_saved_fp_rejected",
            canVerifyLanTempTargetIdentity(httpFavorite) === false
            && canVerifyLanTempTargetIdentity(httpSchemeNoTls) === false,
            {httpFavorite: canVerifyLanTempTargetIdentity(httpFavorite), httpSchemeNoTls: canVerifyLanTempTargetIdentity(httpSchemeNoTls)});
    } catch (e: any) {
        rec("temp_target_http_with_saved_fp_rejected", false, String(e?.stack || e));
    }
    try {
        const httpsTls = {protocol: "localsend", tls: true, baseUrl: "https://192.168.1.5:53317", fingerprint: fpB};
        const httpsScheme = {protocol: "localsend", baseUrl: "https://192.168.1.5:53317", fingerprint: fpB};
        rec("temp_target_https_tls_and_scheme_allowed",
            canVerifyLanTempTargetIdentity(httpsTls) === true
            && canVerifyLanTempTargetIdentity(httpsScheme) === true,
            {httpsTls: canVerifyLanTempTargetIdentity(httpsTls), httpsScheme: canVerifyLanTempTargetIdentity(httpsScheme)});
    } catch (e: any) {
        rec("temp_target_https_tls_and_scheme_allowed", false, String(e?.stack || e));
    }
    try {
        const syfeTls = {protocol: "syfe", tls: true, baseUrl: "https://192.168.1.5:6806", fingerprint: fpA};
        const lsNoFp = {protocol: "localsend", tls: true, baseUrl: "https://192.168.1.5:53317"};
        const lsBadFp = {protocol: "localsend", tls: true, baseUrl: "https://192.168.1.5:53317", fingerprint: "device-uuid"};
        rec("temp_target_protocol_and_fp_required",
            canVerifyLanTempTargetIdentity(syfeTls) === false
            && canVerifyLanTempTargetIdentity(lsNoFp) === false
            && canVerifyLanTempTargetIdentity(lsBadFp) === false
            && canVerifyLanTempTargetIdentity(null) === false,
            {syfeTls: canVerifyLanTempTargetIdentity(syfeTls), lsNoFp: canVerifyLanTempTargetIdentity(lsNoFp), lsBadFp: canVerifyLanTempTargetIdentity(lsBadFp)});
    } catch (e: any) {
        rec("temp_target_protocol_and_fp_required", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 按 LocalSend CombinedFingerprint 规则合并两端指纹：各自归一化后按字典序排序并拼接（相同指纹也保留两份）。 */
export function combineLanFingerprints(myFingerprint: unknown, peerFingerprint: unknown): string {
    const mine = normalizeLanVerifyFingerprint(myFingerprint);
    const peer = normalizeLanVerifyFingerprint(peerFingerprint);
    // 只接受完整的 64 位 SHA-256 证书指纹，避免把设备 ID 或短十六进制片段误当证书指纹
    if (!isLanCertificateFingerprint(mine) || !isLanCertificateFingerprint(peer)) return "";
    return [mine, peer].sort().join("");
}

/**
 * 把 32 位十六进制摘要转换为 16 个字母表图标（等价于 LocalSend convertFingerprintToAlphabet）：
 * 以字母表长度为基数做 BigInteger 进制转换，长度 = ceil(hex.length * 4 * log(2) / log(alphabet.length))。
 */
export function convertLanFingerprintHexToIcons(hex: string): LanFingerprintIcon[] {
    const clean = normalizeLanVerifyFingerprint(hex).toLowerCase();
    if (!clean) return [];
    const alphabet = LAN_FINGERPRINT_ICON_ALPHABET;
    const base = BigInt(alphabet.length);
    const length = Math.ceil(clean.length * 4 * Math.log(2) / Math.log(alphabet.length));
    let value = BigInt(`0x${clean}`);
    const result = new Array<LanFingerprintIcon>(length);
    for (let i = length - 1; i >= 0; i--) {
        result[i] = alphabet[Number(value % base)];
        value /= base;
    }
    return result;
}

/** 由拼接后的指纹生成图标序列：SHA-256 后取前 16 字节（32 位十六进制）再映射。 */
export function lanFingerprintIconsFromCombined(combined: string): LanFingerprintIcon[] {
    const raw = String(combined || "");
    if (!raw) return [];
    const digest = lanTempSha256HexForTest(raw);
    return convertLanFingerprintHexToIcons(digest.slice(0, 32));
}

/** 构建一次完整的设备身份验证视图数据；任一指纹缺失返回 null。 */
export function buildLanFingerprintVerification(myFingerprint: unknown, peerFingerprint: unknown): LanFingerprintVerification | null {
    const mine = normalizeLanVerifyFingerprint(myFingerprint);
    const peer = normalizeLanVerifyFingerprint(peerFingerprint);
    const combined = combineLanFingerprints(mine, peer);
    if (!mine || !peer || !combined) return null;
    const iconHex = lanTempSha256HexForTest(combined).slice(0, 32);
    return {
        myFingerprint: mine,
        peerFingerprint: peer,
        combined,
        iconHex,
        icons: convertLanFingerprintHexToIcons(iconHex),
    };
}