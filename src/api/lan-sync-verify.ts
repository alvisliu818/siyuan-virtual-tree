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