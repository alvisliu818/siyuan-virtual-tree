// 局域网同步设备发现:UDP 广播本机服务(名称/端口/共享根),对端对话框据此
// 一键填入「地址 + 共享根」,不用再手抄 IP。令牌不广播,只通过设置页的连接串
// 复制(含令牌)传递,避免同一网段的任意设备直接拿到同步权限。
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";
import {parseLanSharedRoots} from "../utils/lan-shared-roots";
import {deviceLocalRoot} from "../utils/sync-root";
import {agentTempReceivers} from "./lan-sync-agent";
import {recordLanVerbose} from "./lan-sync-events";
import {noteLanSystemError} from "./lan-sync-stats";

const MAGIC = "syfe-lan-sync";
export const DISCOVERY_PORT = 39098;
export const DISCOVERY_PORT_MIN = 1024;
export const DISCOVERY_PORT_MAX = 65535;
export const DISCOVERY_INTERVAL_DEFAULT_SEC = 5;
export const DISCOVERY_INTERVAL_MIN_SEC = 1;
export const DISCOVERY_INTERVAL_MAX_SEC = 300;
// IPv6 本地发现组播组（参考 Syncthing LocalAnnMCAddr 默认 [ff12::8384]:21027）
export const DISCOVERY_MULTICAST_GROUP_DEFAULT = "ff12::8384";
// LocalSend 组播发现（参考 packages/core/src/multicast/mod.rs：IPv4 224.0.0.167:53317 与 IPv6 [ff12::fd3a:e420]:53317，
// 公告按 ANNOUNCE_DELAYS 突发 3 次并按网卡逐地址发送；IPv4 组播组可在设置页自定义）
export const LOCALSEND_MULTICAST_GROUP_DEFAULT = "224.0.0.167";
export const LOCALSEND_MULTICAST_GROUP_V6_DEFAULT = "ff12::fd3a:e420";
export const LOCALSEND_MULTICAST_PORT = 53317;
export const LOCALSEND_ANNOUNCE_DELAYS_MS = [100, 500, 2000] as const;
const BROADCAST_INTERVAL_MS = DISCOVERY_INTERVAL_DEFAULT_SEC * 1000;
// 在线设备超时（参考 LocalSend discoveryTimeout，默认 20 秒，可在设置页 5~300 秒调整）
export const DISCOVERY_TIMEOUT_DEFAULT_SEC = 20;
export const DISCOVERY_TIMEOUT_MIN_SEC = 5;
export const DISCOVERY_TIMEOUT_MAX_SEC = 300;
const PEER_TTL_MS = DISCOVERY_TIMEOUT_DEFAULT_SEC * 1000;
const DEVICE_ID_KEY = "syfe-lan-device-id";
// 最近在线设备缓存（参考 Syncthing Android PREF_CACHE_DEVICE_LASTSEEN_*）：只存名称/地址/端口/时间，不存临时令牌
const RECENT_PEERS_KEY = "syfe-lan-recent-peers-v1";
const RECENT_PEER_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_PEER_MAX = 50;
const RECENT_PEER_NAME_MAX = 80;
// 0.6.846：无认证的局域网组播/探测输入必须有界（参考 Syncthing 合理上限与内存清理思路）。
// 单包额外限制共享根与转发代理条目数，避免一个伪造 UDP 包把单个 peer 对象撑大。
export const LAN_DISCOVERY_ONLINE_PEER_MAX = 512;
export const LAN_DISCOVERY_ROOTS_PER_PEER_MAX = 256;
export const LAN_DISCOVERY_AGENTS_PER_PACKET_MAX = 64;
export const LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX = 512;
const LAN_DISCOVERY_PEER_ID_MAX_LEN = 256;
const LAN_DISCOVERY_PEER_NAME_MAX_LEN = 256;
const LAN_DISCOVERY_ROOT_ID_MAX_LEN = 256;
const LAN_DISCOVERY_ROOT_NAME_MAX_LEN = 256;
const LAN_DISCOVERY_TEMP_TOKEN_MAX_LEN = 512;
const LAN_DISCOVERY_SENDER_ID_MAX_LEN = 256;
const LAN_DISCOVERY_AGENT_ID_MAX_LEN = 128;
const LAN_DISCOVERY_AGENT_NAME_MAX_LEN = 80;

/** 0.6.846：发现在线表有界写入；新增键超过上限时按 lastSeen 最旧（同毫秒按最早插入）淘汰。 */
export function setLanDiscoveryPeerBounded<T>(
    map: Map<string, T>,
    key: string,
    peer: T,
    maxEntries: number = LAN_DISCOVERY_ONLINE_PEER_MAX,
): void {
    if (!key) return;
    const limit = Math.max(1, Math.floor(Number(maxEntries) || LAN_DISCOVERY_ONLINE_PEER_MAX));
    if (!map.has(key) && map.size >= limit) {
        let oldestKey: string | undefined;
        let oldestSeen = Number.POSITIVE_INFINITY;
        for (const [candidateKey, candidate] of map) {
            const seen = Number((candidate as any)?.lastSeen) || 0;
            if (seen < oldestSeen) {
                oldestSeen = seen;
                oldestKey = candidateKey;
            }
        }
        if (oldestKey === undefined) {
            const first = map.keys().next();
            if (!first.done) oldestKey = first.value;
        }
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, peer);
}

/** 0.6.846：第三方互传公告去重签名表按 LRU 有界；重复签名只刷新最近使用位置，不重复打日志。 */
export function setLanDiscoveryAnnouncementSignatureBounded(
    signatures: Map<string, string>,
    key: string,
    signature: string,
    maxEntries: number = LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX,
): void {
    if (!key || !signature) return;
    const limit = Math.max(1, Math.floor(Number(maxEntries) || LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX));
    const previous = signatures.get(key);
    if (previous === signature) {
        signatures.delete(key);
        signatures.set(key, signature);
        return;
    }
    if (previous !== undefined) signatures.delete(key);
    while (signatures.size >= limit) {
        const first = signatures.keys().next();
        if (first.done) break;
        signatures.delete(first.value);
    }
    signatures.set(key, signature);
}

/** 0.6.846：只取 UDP 发现包数组字段的前 max 项（共享根、转发代理），限制单个伪造包的内存占用。 */
export function boundLanDiscoveryPacketList<T>(list: unknown, maxEntries: number): T[] {
    const limit = Math.max(0, Math.floor(Number(maxEntries) || 0));
    if (!Array.isArray(list) || limit <= 0) return [];
    return list.slice(0, limit) as T[];
}

/**
 * 清理远端设备名/发送方别名等单行展示文本（参考 LocalSend 564389bd cli/src/sanitize.rs single_line）：
 * 制表符与换行折成空格，其余 C0/DEL/C1 控制字符移除，避免远端输入伪造日志换行、终端转义或破坏通知/界面。
 */
export function sanitizeLanRemoteSingleLineText(raw: unknown): string {
    let out = "";
    for (const ch of String(raw ?? "")) {
        if (ch === "\t" || ch === "\n" || ch === "\r") {
            out += " ";
            continue;
        }
        const cp = ch.codePointAt(0) ?? 0;
        if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
        out += ch;
    }
    return out;
}

/** 清理远端多行文本（参考 LocalSend 564389bd multi_line）：CRLF/孤立 CR 归一为 LF，保留 \n 与 \t，其余控制字符移除。 */
export function sanitizeLanRemoteMultiLineText(raw: unknown): string {
    const chars = Array.from(String(raw ?? ""));
    let out = "";
    for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === "\r") {
            if (chars[i + 1] === "\n") i++;
            out += "\n";
            continue;
        }
        if (ch === "\n" || ch === "\t") {
            out += ch;
            continue;
        }
        const cp = ch.codePointAt(0) ?? 0;
        if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
        out += ch;
    }
    return out;
}

/** 规范化远端设备别名：单行清理、去首尾空白并截断到 120 字符；清理后为空时返回 fallback。 */
export function normalizeLanRemoteAlias(raw: unknown, fallback = ""): string {
    const cleaned = sanitizeLanRemoteSingleLineText(raw).trim().slice(0, 120);
    return cleaned || String(fallback || "");
}

/** 调试/测试：0.6.605 远端字符串控制字符清理（参考 LocalSend 564389bd，跨端纯逻辑）。 */
export function lanSyncRemoteText0605ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    try {
        const ansi = sanitizeLanRemoteSingleLineText("\x1b[31mred\x1b[0m");
        const mixed = sanitizeLanRemoteSingleLineText("a\r\nb\tc\nd");
        const c0delc1 = sanitizeLanRemoteSingleLineText("x\u0000\u0007\u007f\u0085\u009fy");
        const unicode = sanitizeLanRemoteSingleLineText(" 手机📱-LAN ");
        rec("single_line_strips_controls_folds_whitespace",
            ansi === "[31mred[0m" && mixed === "a  b c d" && c0delc1 === "xy" && unicode === " 手机📱-LAN ",
            {ansi, mixed, c0delc1, unicode});
    } catch (e: any) {
        rec("single_line_strips_controls_folds_whitespace", false, String(e?.stack || e));
    }
    try {
        const lineEndings = sanitizeLanRemoteMultiLineText("a\r\nb\rc\nd\te");
        const osc = sanitizeLanRemoteMultiLineText("\x1b]0;title\x07text");
        const nul = sanitizeLanRemoteMultiLineText("a\u0000b\u007fc");
        rec("multi_line_normalizes_crlf_keeps_tab_newline",
            lineEndings === "a\nb\nc\nd\te" && osc === "]0;titletext" && nul === "abc",
            {lineEndings, osc, nul});
    } catch (e: any) {
        rec("multi_line_normalizes_crlf_keeps_tab_newline", false, String(e?.stack || e));
    }
    try {
        const trimmed = normalizeLanRemoteAlias(" \x1b[31m 手机 \u0007 ");
        const longAlias = normalizeLanRemoteAlias("设".repeat(130));
        const onlyControls = normalizeLanRemoteAlias("\u0001\u0002\u007f", "局域网设备");
        const emptyFallback = normalizeLanRemoteAlias(null, "局域网设备");
        const noFallback = normalizeLanRemoteAlias("\u0000", "");
        rec("alias_trims_truncates_and_uses_fallback",
            trimmed === "[31m 手机" && longAlias.length === 120
            && onlyControls === "局域网设备" && emptyFallback === "局域网设备" && noFallback === "",
            {trimmed, longLen: longAlias.length, onlyControls, emptyFallback, noFallback});
    } catch (e: any) {
        rec("alias_trims_truncates_and_uses_fallback", false, String(e?.stack || e));
    }
    try {
        const alias = normalizeLanRemoteAlias("发送方\u001b[2J\n名字");
        const cleanedAgain = normalizeLanRemoteAlias(alias);
        rec("alias_idempotent_after_cleanup",
            alias === "发送方[2J 名字" && cleanedAgain === alias
            && sanitizeLanRemoteMultiLineText(sanitizeLanRemoteMultiLineText("a\r\nb\rc")) === "a\nb\nc",
            {alias, cleanedAgain});
    } catch (e: any) {
        rec("alias_idempotent_after_cleanup", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

// ===== 第三方局域网互传 v2 HTTPS/mTLS 证书身份（参考 LocalSend packages/core/src/crypto/cert.rs） =====
// 官方客户端默认启用 HTTPS：双方共用同一张 RSA-2048 自签证书既作服务端证书也作客户端证书，
// 指纹 = SHA-256(DER) 大写十六进制；发现公告 fingerprint 在 HTTPS 模式下换成证书指纹。
const LS_TLS_CERT_KEY = "lanTempLocalSendTlsCert";
const LS_TLS_KEY_KEY = "lanTempLocalSendTlsKey";
const LS_TLS_FP_KEY = "lanTempLocalSendTlsFingerprint";
// 自定义 HTTPS 证书身份（参考 Syncthing Android 自定义 HTTPS 证书：允许使用用户导入的
// 有效期内自签证书与匹配私钥替代自动生成证书；自动生成的证书与私钥仍保留，重置后恢复）。
const LS_CUSTOM_CERT_KEY = "lanTempLocalSendCustomCert";
const LS_CUSTOM_KEY_KEY = "lanTempLocalSendCustomKey";
const LS_CUSTOM_FP_KEY = "lanTempLocalSendCustomFingerprint";
// 自定义证书与私钥文件上限（参考 Syncthing Android 自定义 HTTPS 证书校验：64 KB 足以容纳完整 PEM 链，
// 同时避免过大输入占用配置与渲染进程内存）。
const LS_CUSTOM_PEM_MAX_BYTES = 64 * 1024;
const LS_HTTPS_DEFAULT_PORT = 53317;
interface LocalSendIdentityApplySnapshot {
    cert: any;
    key: any;
    fp: any;
    tlsFp: any;
    tlsCert: any;
    tlsKey: any;
    cache: {certPem: string; keyPem: string; fingerprint: string; custom?: boolean} | null;
    custom: boolean;
    err: string;
}
/**
 * 0.6.1143：互传 HTTPS 证书身份缓存、在途异步生成与自定义证书变更状态共享运行时生命周期计划。
 * 证书身份缓存、在途生成 Promise、身份代次、变更代次、自定义标记与错误、最近一次应用回滚快照提升到全局运行时；
 * 热更新后新旧 bundle 共用同一份证书身份缓存与同一在途生成，已有在途生成加入同一 Promise，无在途时登记共享在途生成；
 * 仅仍持有当前在途槽位且身份代次未变化的生成结果才提交共享身份缓存，已被新生成替换或已重置的旧结果拒绝提交且收尾不清理新在途，
 * 当前在途收尾清空槽位；自定义证书应用/回滚/重置共享变更代次与缓存状态，未知阶段与无效共享一律拒绝。
 */
export type LanLocalSendIdentitySharedPhase = "init-existing" | "init-new" | "pending-join" | "pending-begin" | "commit-current" | "commit-stale" | "settle-current" | "settle-stale";
export interface LanLocalSendIdentitySharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    joinPending: boolean;
    beginWork: boolean;
    commitCache: boolean;
    clearPending: boolean;
}
export function lanLocalSendIdentitySharedLifecyclePlan(sharedValid: boolean, slotValid: boolean, phase: LanLocalSendIdentitySharedPhase): LanLocalSendIdentitySharedPlan {
    const off: LanLocalSendIdentitySharedPlan = {proceed: false, reuseShared: false, createShared: false, joinPending: false, beginWork: false, commitCache: false, clearPending: false};
    const known: LanLocalSendIdentitySharedPhase[] = ["init-existing", "init-new", "pending-join", "pending-begin", "commit-current", "commit-stale", "settle-current", "settle-stale"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "pending-join") return slotValid === true ? {...off, proceed: true, joinPending: true} : off;
    if (phase === "pending-begin") return slotValid === false ? {...off, proceed: true, beginWork: true} : off;
    if (phase === "commit-current") return {...off, proceed: true, commitCache: true};
    if (phase === "commit-stale") return off;
    if (phase === "settle-current") return {...off, proceed: true, clearPending: true};
    return off;
}
export function lanLocalSendIdentitySharedLifecycle1143ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLocalSendIdentitySharedLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const join = p(true, true, "pending-join");
    const joinInvalid = p(true, false, "pending-join");
    const begin = p(true, false, "pending-begin");
    const beginBusy = p(true, true, "pending-begin");
    const commitCurrent = p(true, false, "commit-current");
    const commitStale = p(true, false, "commit-stale");
    const settleCurrent = p(true, false, "settle-current");
    const settleStale = p(true, false, "settle-stale");
    const unknown = p(true, true, "unknown" as LanLocalSendIdentitySharedPhase);
    const off = (x: LanLocalSendIdentitySharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.joinPending === false && x.beginWork === false && x.commitCache === false && x.clearPending === false;
    const checks = [
        {name: "初始化发现已有有效共享证书身份运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享证书身份运行时创建缓存与在途生成槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "同证书身份已在途生成时允许加入同一共享 Promise，无在途时登记共享在途生成", pass: join.proceed === true && join.joinPending === true && join.beginWork === false && off(joinInvalid) && begin.proceed === true && begin.beginWork === true && off(beginBusy)},
        {name: "当前证书身份生成完成提交共享身份缓存并记录生成结果", pass: commitCurrent.proceed === true && commitCurrent.commitCache === true && commitCurrent.clearPending === false},
        {name: "旧证书身份生成结果被新生成替换后拒绝提交共享缓存", pass: off(commitStale) && commitCurrent.commitCache === true},
        {name: "当前在途证书身份生成收尾清空共享在途槽位", pass: settleCurrent.proceed === true && settleCurrent.clearPending === true && settleCurrent.commitCache === false},
        {name: "旧在途证书身份生成收尾不清理新生成槽位", pass: off(settleStale) && settleCurrent.clearPending === true},
        {name: "未知证书身份共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(p(false, true, "pending-join")) && off(p(false, false, "pending-begin")) && off(p(false, false, "commit-current")) && off(p(false, false, "settle-current"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanLocalSendIdentitySharedRuntimeState {
    cache: LocalSendIdentity | null;
    pending: Promise<LocalSendIdentity | null> | null;
    epoch: number;
    mutationEpoch: number;
    custom: boolean;
    customError: string;
    rollback: {snapshot: LocalSendIdentityApplySnapshot; expectedFingerprint: string} | null;
}
const localSendIdentitySharedFallback: LanLocalSendIdentitySharedRuntimeState = {cache: null, pending: null, epoch: 0, mutationEpoch: 0, custom: false, customError: "", rollback: null};
export function sharedLocalSendIdentityState(): LanLocalSendIdentitySharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanLocalSendIdentitySharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing && "pending" in existing && "epoch" in existing && "mutationEpoch" in existing && "custom" in existing && "customError" in existing && "rollback" in existing);
        const init = lanLocalSendIdentitySharedLifecyclePlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanLocalSendIdentitySharedRuntimeState;
        if (init.createShared) {
            const created: LanLocalSendIdentitySharedRuntimeState = {cache: null, pending: null, epoch: 0, mutationEpoch: 0, custom: false, customError: "", rollback: null};
            g.__syfeLanLocalSendIdentitySharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return localSendIdentitySharedFallback;
}
const lsIdentityShared = sharedLocalSendIdentityState();
/**
 * 0.6.1160：互传 HTTPS 旁路监听端点与错误状态共享运行时。插件热更新/重载后新 bundle 仍能读取旧 bundle 监听成功的端口与错误，
 * 避免新 bundle 误判 HTTPS 未监听、公告退回 HTTP 或诊断/互传流程读不到端口；监听成功、监听停止、清空、证书身份错误与读取均按阶段门控。
 */
export type LanLocalSendHttpsEndpointSharedPhase = "init-existing" | "init-new" | "write-listening" | "write-stopped" | "write-clear" | "write-identity-error" | "read";
export interface LanLocalSendHttpsEndpointSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    setPort: boolean;
    setError: boolean;
    clearError: boolean;
    readPort: boolean;
    readError: boolean;
}
export function lanLocalSendHttpsEndpointSharedPlan(sharedValid: boolean, phase: LanLocalSendHttpsEndpointSharedPhase): LanLocalSendHttpsEndpointSharedPlan {
    const off: LanLocalSendHttpsEndpointSharedPlan = {proceed: false, reuseShared: false, createShared: false, setPort: false, setError: false, clearError: false, readPort: false, readError: false};
    const known: LanLocalSendHttpsEndpointSharedPhase[] = ["init-existing", "init-new", "write-listening", "write-stopped", "write-clear", "write-identity-error", "read"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "write-listening") return {...off, proceed: true, setPort: true, setError: true};
    if (phase === "write-stopped") return {...off, proceed: true, setPort: true, setError: true};
    if (phase === "write-clear") return {...off, proceed: true, setPort: true, clearError: true};
    if (phase === "write-identity-error") return {...off, proceed: true, setError: true};
    return {...off, proceed: true, readPort: true, readError: true};
}
export function lanLocalSendHttpsEndpointShared1160ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLocalSendHttpsEndpointSharedPlan;
    const off = (x: LanLocalSendHttpsEndpointSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setPort === false && x.setError === false && x.clearError === false && x.readPort === false && x.readError === false;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const listening = p(true, "write-listening");
    const stopped = p(true, "write-stopped");
    const cleared = p(true, "write-clear");
    const identityError = p(true, "write-identity-error");
    const read = p(true, "read");
    const unknown = p(true, "unknown" as LanLocalSendHttpsEndpointSharedPhase);
    const checks = [
        {name: "初始化已有有效共享端点运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && initOld.setPort === false && off(initOldMissing)},
        {name: "初始化无有效共享端点运行时创建端口与错误槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.setPort === false && off(initNewExisting)},
        {name: "HTTPS 监听成功写入端口与错误信息，不清理错误不读取", pass: listening.proceed === true && listening.setPort === true && listening.setError === true && listening.clearError === false && listening.readPort === false && listening.readError === false},
        {name: "HTTPS 监听停止或失败写入端口 0 与错误信息，不当作清空处理", pass: stopped.proceed === true && stopped.setPort === true && stopped.setError === true && stopped.clearError === false && stopped.readPort === false},
        {name: "HTTPS 监听清空写入端口 0 并清空错误，不保留旧错误不读取", pass: cleared.proceed === true && cleared.setPort === true && cleared.clearError === true && cleared.setError === false && cleared.readPort === false && cleared.readError === false},
        {name: "证书身份生成失败仅覆盖错误信息，不修改已监听端口也不读取", pass: identityError.proceed === true && identityError.setError === true && identityError.setPort === false && identityError.clearError === false && identityError.readPort === false && identityError.readError === false},
        {name: "读取端点仅返回端口与错误的读取标记，不写入不清理", pass: read.proceed === true && read.readPort === true && read.readError === true && read.setPort === false && read.setError === false && read.clearError === false},
        {name: "无效共享拒绝全部写入与读取，未知阶段即使共享有效也拒绝全部动作", pass: off(p(false, "write-listening")) && off(p(false, "write-stopped")) && off(p(false, "write-clear")) && off(p(false, "write-identity-error")) && off(p(false, "read")) && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanLocalSendHttpsEndpointSharedState {
    port: number;
    error: string;
}
const lsHttpsEndpointSharedFallback: LanLocalSendHttpsEndpointSharedState = {port: 0, error: ""};
export function sharedLocalSendHttpsEndpointState(): LanLocalSendHttpsEndpointSharedState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanLocalSendHttpsEndpointSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && typeof existing.port === "number" && typeof existing.error === "string");
        const init = lanLocalSendHttpsEndpointSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanLocalSendHttpsEndpointSharedState;
        if (init.createShared) {
            const created: LanLocalSendHttpsEndpointSharedState = {port: 0, error: ""};
            g.__syfeLanLocalSendHttpsEndpointSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lsHttpsEndpointSharedFallback;
}
const lsHttpsEndpointShared = sharedLocalSendHttpsEndpointState();
function isLocalSendHttpsEndpointSharedValid(): boolean {
    return typeof lsHttpsEndpointShared.port === "number" && typeof lsHttpsEndpointShared.error === "string";
}

export type LocalSendCustomCheckStatus = "pass" | "warn" | "fail";
export interface LocalSendCustomIdentityCheck {
    id: string;
    label: string;
    status: LocalSendCustomCheckStatus;
    message: string;
}
export interface LocalSendCustomIdentityValidation {
    ok: boolean;
    certPem?: string;
    keyPem?: string;
    fingerprint?: string;
    error?: string;
    warnings: string[];
    checks: LocalSendCustomIdentityCheck[];
    certAlgorithm?: string;
    keyAlgorithm?: string;
}

function lsDerLength(n: number): Buffer {
    if (n < 128) return Buffer.from([n]);
    const bytes: number[] = [];
    let v = n;
    while (v > 0) {
        bytes.unshift(v & 0xff);
        v = Math.floor(v / 256);
    }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function lsDerTlv(tag: number, content: Buffer): Buffer {
    return Buffer.concat([Buffer.from([tag]), lsDerLength(content.length), content]);
}

function lsDerSeq(...items: Buffer[]): Buffer {
    return lsDerTlv(0x30, Buffer.concat(items));
}

function lsDerSet(...items: Buffer[]): Buffer {
    return lsDerTlv(0x31, Buffer.concat(items));
}

function lsDerOid(raw: Buffer): Buffer {
    return lsDerTlv(0x06, raw);
}

function lsDerInteger(raw: Buffer): Buffer {
    let b = Buffer.from(raw);
    while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
    if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
    return lsDerTlv(0x02, b);
}

function lsDerAlgId(oid: Buffer): Buffer {
    return lsDerSeq(lsDerOid(oid), lsDerTlv(0x05, Buffer.alloc(0)));
}

function lsDerPem(der: Buffer, label: string): string {
    const b64 = der.toString("base64").match(/.{1,64}/g) || [];
    return `-----BEGIN ${label}-----\n${b64.join("\n")}\n-----END ${label}-----\n`;
}

interface LocalSendIdentity {
    certPem: string;
    keyPem: string;
    fingerprint: string;
    custom?: boolean;
}

/** 由已生成的 RSA 密钥对构造 LocalSend 兼容自签证书（CN=LocalSend User、1975~4096、无扩展）。 */
function buildLocalSendIdentityFromKeyPair(crypto: any, privateKey: any, publicKey: any): {certPem: string; keyPem: string; fingerprint: string} {
    const spkiDer: Buffer = publicKey.export({type: "spki", format: "der"});
    const sha256WithRsa = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]);
    const cnOid = Buffer.from([0x55, 0x04, 0x03]);
    const name = lsDerSeq(lsDerSet(lsDerSeq(lsDerOid(cnOid), lsDerTlv(0x0c, Buffer.from("LocalSend User", "utf8")))));
    const validity = lsDerSeq(
        lsDerTlv(0x17, Buffer.from("750101000000Z", "ascii")),
        lsDerTlv(0x18, Buffer.from("40960101000000Z", "ascii")),
    );
    const tbs = lsDerSeq(
        lsDerTlv(0xa0, lsDerInteger(Buffer.from([2]))),
        lsDerInteger(crypto.randomBytes(16)),
        lsDerAlgId(sha256WithRsa),
        name,
        validity,
        name,
        spkiDer,
    );
    const sig: Buffer = crypto.sign("sha256", tbs, privateKey);
    const certDer = lsDerSeq(tbs, lsDerAlgId(sha256WithRsa), lsDerTlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
    const keyPem = String(privateKey.export({type: "pkcs8", format: "pem"}));
    const certPem = lsDerPem(certDer, "CERTIFICATE");
    const fingerprint = crypto.createHash("sha256").update(certDer).digest("hex").toUpperCase();
    return {certPem, keyPem, fingerprint};
}

/** 生成一张 LocalSend 兼容的 RSA-2048 自签证书（CN=LocalSend User、1975~4096、无扩展）。 */
export function generateLocalSendIdentity(): {certPem: string; keyPem: string; fingerprint: string} {
    const req = getNativeRequire();
    const crypto = req?.("crypto");
    if (!crypto) throw new Error("局域网互传 HTTPS 证书生成需要思源桌面端");
    const {privateKey, publicKey} = crypto.generateKeyPairSync("rsa", {modulusLength: 2048});
    return buildLocalSendIdentityFromKeyPair(crypto, privateKey, publicKey);
}

/**
 * 0.6.714：异步生成 LocalSend 兼容的 RSA-2048 自签证书。
 * 桌面端优先使用 Node crypto.generateKeyPair 异步回调（libuv 线程池），避免首次启用 HTTPS / 重置证书身份时
 * 同步生成密钥阻塞界面线程；移动端或旧环境无异步 API 时保持原有同步回退/报错语义。
 */
export function generateLocalSendIdentityAsync(): Promise<{certPem: string; keyPem: string; fingerprint: string}> {
    return new Promise((resolve, reject) => {
        const req = getNativeRequire();
        const crypto = req?.("crypto");
        if (!crypto) {
            reject(new Error("局域网互传 HTTPS 证书生成需要思源桌面端"));
            return;
        }
        if (typeof crypto.generateKeyPair !== "function") {
            Promise.resolve().then(() => resolve(generateLocalSendIdentity())).catch(reject);
            return;
        }
        try {
            crypto.generateKeyPair("rsa", {modulusLength: 2048}, (err: any, publicKey: any, privateKey: any) => {
                if (err) {
                    reject(err);
                    return;
                }
                try {
                    resolve(buildLocalSendIdentityFromKeyPair(crypto, privateKey, publicKey));
                } catch (e) {
                    reject(e);
                }
            });
        } catch (e) {
            reject(e);
        }
    });
}

/** 校验自签证书签名与有效期；成功返回 SHA-256(DER) 大写指纹。 */
export function verifyLocalSendSelfSignedCert(rawDer: Buffer | Uint8Array): {ok: boolean; fingerprint?: string; error?: string} {
    try {
        const req = getNativeRequire();
        const crypto = req?.("crypto");
        if (!crypto) return {ok: false, error: "当前环境不支持证书校验"};
        const cert = new crypto.X509Certificate(Buffer.from(rawDer as any));
        const from = cert.validFromDate instanceof Date ? cert.validFromDate.getTime() : Date.parse(String(cert.validFrom || ""));
        const to = cert.validToDate instanceof Date ? cert.validToDate.getTime() : Date.parse(String(cert.validTo || ""));
        const now = Date.now();
        if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) {
            return {ok: false, error: "证书不在有效期内"};
        }
        if (!cert.verify(cert.publicKey)) return {ok: false, error: "证书自签名无效"};
        const fingerprint = String(cert.fingerprint256 || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
        if (!fingerprint) return {ok: false, error: "无法计算证书指纹"};
        return {ok: true, fingerprint};
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e)};
    }
}

function rawBytesToBuffer(raw: string | Uint8Array | ArrayBuffer): Buffer {
    if (typeof raw === "string") return Buffer.from(raw, "utf8");
    if (ArrayBuffer.isView(raw as any)) {
        const view = raw as Uint8Array;
        return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    }
    return Buffer.from(new Uint8Array(raw as ArrayBuffer));
}

/** 输入原始字节数（不依赖 Buffer，移动端也可执行大小上限校验）。 */
function localStorageInputByteLength(raw: string | Uint8Array | ArrayBuffer): number {
    if (typeof raw === "string") {
        try {
            if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(raw).length;
        } catch { /* 回退到近似长度 */ }
        return raw.length * 2;
    }
    if (ArrayBuffer.isView(raw as any)) return (raw as Uint8Array).byteLength;
    return (raw as ArrayBuffer).byteLength || 0;
}

function canonicalLocalSendKeyAlgorithm(raw: unknown): string {
    const s = String(raw || "").trim().toLowerCase();
    if (s === "rsa" || s === "rsa-pss" || s === "rsassa-pss") return "rsa";
    if (s === "ec" || s === "ecdsa" || s === "ec-public" || s === "ec-private") return "ec";
    if (s === "ed25519" || s === "eddsa") return "ed25519";
    if (s === "ed448") return "ed448";
    if (s === "dsa") return "dsa";
    if (s === "x25519") return "x25519";
    if (s === "x448") return "x448";
    return s;
}

function localSendKeyAlgorithmLabel(canonical: string): string {
    switch (canonical) {
        case "rsa": return "RSA";
        case "ec": return "EC";
        case "ed25519": return "Ed25519";
        case "ed448": return "Ed448";
        case "dsa": return "DSA";
        case "x25519": return "X25519";
        case "x448": return "X448";
        default: return canonical ? canonical.toUpperCase() : "未知";
    }
}

// 证书公钥兼容性（参考 Syncthing Android 95c05aa5：拒绝 Android 无法连接的证书密钥类型）：
// Android 原生 TLS/WebView 只可靠支持 RSA 与 EC P-256/P-384，Ed25519/Ed448、EC P-521、secp256k1 等会被拒绝。
const LS_ANDROID_COMPATIBLE_EC_CURVES: Record<string, string> = {
    "prime256v1": "P-256", "secp256r1": "P-256", "p-256": "P-256", "p256": "P-256", "nistp256": "P-256",
    "1.2.840.10045.3.1.7": "P-256",
    "secp384r1": "P-384", "p-384": "P-384", "p384": "P-384", "nistp384": "P-384",
    "1.3.132.0.34": "P-384",
};
const LS_ANDROID_UNSUPPORTED_EC_CURVES: Record<string, string> = {
    "secp521r1": "P-521", "p-521": "P-521", "p521": "P-521", "nistp521": "P-521", "1.3.132.0.35": "P-521",
    "secp256k1": "secp256k1", "1.3.132.0.10": "secp256k1",
};
export interface LocalSendHttpsKeyCompatibility {
    supported: boolean;
    label: string;
    algorithm: string;
    curve?: string;
    reason?: string;
}

/** 判断证书公钥类型是否可被 Android 互传客户端连接（仅 RSA 与 EC P-256/P-384）。 */
export function evaluateLocalSendHttpsKeyCompatibility(
    algorithmRaw: unknown,
    details?: {namedCurve?: unknown; modulusLength?: unknown} | null,
): LocalSendHttpsKeyCompatibility {
    const alg = canonicalLocalSendKeyAlgorithm(algorithmRaw);
    const algLabel = localSendKeyAlgorithmLabel(alg);
    if (alg === "rsa") {
        const bits = Number(details?.modulusLength);
        return {
            supported: true,
            label: Number.isFinite(bits) && bits > 0 ? `RSA-${Math.floor(bits)}` : "RSA",
            algorithm: "RSA",
        };
    }
    if (alg === "ec") {
        const rawCurve = String(details?.namedCurve || "").trim().toLowerCase();
        const supportedCurve = LS_ANDROID_COMPATIBLE_EC_CURVES[rawCurve] || "";
        const curve = supportedCurve || LS_ANDROID_UNSUPPORTED_EC_CURVES[rawCurve] || rawCurve || "未知曲线";
        const knownLabel = !!supportedCurve || curve === "P-521" || curve === "secp256k1";
        const label = knownLabel ? `EC ${curve}` : `EC（${curve}）`;
        if (supportedCurve) {
            return {supported: true, label, algorithm: "EC", curve: supportedCurve};
        }
        return {
            supported: false,
            label,
            algorithm: "EC",
            curve,
            reason: `Android 客户端无法连接该证书公钥类型：${label}（仅支持 RSA 与 EC P-256/P-384）`,
        };
    }
    const label = algLabel || "未知";
    return {
        supported: false,
        label,
        algorithm: algLabel,
        reason: `Android 客户端无法连接该证书公钥类型：${label}（仅支持 RSA 与 EC P-256/P-384）`,
    };
}

/** 规范化自定义证书输入：支持 PEM 文本或 DER 二进制（自动转为 PEM CERTIFICATE）；原始文件上限 64 KB。 */
export function normalizeLocalSendCertificateInput(raw: string | Uint8Array | ArrayBuffer): {ok: boolean; certPem?: string; error?: string} {
    try {
        const size = localStorageInputByteLength(raw);
        if (size > LS_CUSTOM_PEM_MAX_BYTES) {
            return {ok: false, error: `证书文件过大（${size} 字节），证书与私钥文件上限为 64 KB`};
        }
        let text = "";
        if (typeof raw === "string") {
            text = raw.replace(/^\uFEFF/, "").trim();
        } else {
            const bytes = rawBytesToBuffer(raw);
            const head = bytes.subarray(0, 24).toString("ascii").replace(/^\uFEFF/, "").trimStart();
            if (head.startsWith("-----BEGIN")) {
                text = bytes.toString("utf8").replace(/^\uFEFF/, "").trim();
            } else if (bytes.length > 0) {
                const b64 = bytes.toString("base64").match(/.{1,64}/g) || [];
                text = `-----BEGIN CERTIFICATE-----\n${b64.join("\n")}\n-----END CERTIFICATE-----`;
            }
        }
        if (!text) return {ok: false, error: "证书内容为空"};
        if (!text.includes("-----BEGIN CERTIFICATE-----") || !text.includes("-----END CERTIFICATE-----")) {
            return {ok: false, error: "证书需为 PEM 或 DER 格式的 X.509 证书"};
        }
        return {ok: true, certPem: text.endsWith("\n") ? text : text + "\n"};
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e).slice(0, 200)};
    }
}

/** 规范化自定义私钥输入：仅接受未加密的 PEM 文本（PKCS#8 / RSA / EC PRIVATE KEY）；原始文件上限 64 KB。 */
export function normalizeLocalSendPrivateKeyInput(raw: string | Uint8Array | ArrayBuffer): {ok: boolean; keyPem?: string; error?: string} {
    try {
        const size = localStorageInputByteLength(raw);
        if (size > LS_CUSTOM_PEM_MAX_BYTES) {
            return {ok: false, error: `私钥文件过大（${size} 字节），证书与私钥文件上限为 64 KB`};
        }
        let text = "";
        if (typeof raw === "string") text = raw.replace(/^\uFEFF/, "").trim();
        else {
            const bytes = rawBytesToBuffer(raw);
            if (bytes.includes(0)) return {ok: false, error: "私钥文件需为 PEM 文本格式"};
            text = bytes.toString("utf8").replace(/^\uFEFF/, "").trim();
        }
        if (!text) return {ok: false, error: "私钥内容为空"};
        // 加密私钥两种形态：PKCS#8 的 ENCRYPTED PRIVATE KEY，以及传统 OpenSSL PEM 的 DEK-Info / Proc-Type 头。
        // 参考 Syncthing Android 自定义 HTTPS 证书校验：直接判失败，不再乐观允许应用。
        if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(text)
            || /(?:^|\r?\n)\s*DEK-Info\s*:/i.test(text)
            || /(?:^|\r?\n)\s*Proc-Type\s*:\s*4\s*,\s*ENCRYPTED\b/i.test(text)) {
            return {ok: false, error: "私钥已加密，当前无法使用加密私钥，请先解密后再导入"};
        }
        const begin = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(text);
        if (!begin) return {ok: false, error: "私钥需为 PEM 格式（例如 -----BEGIN PRIVATE KEY-----）"};
        const label = begin[1];
        if (label !== "PRIVATE KEY" && label !== "RSA PRIVATE KEY" && label !== "EC PRIVATE KEY") {
            if (label.includes("PRIVATE KEY")) return {ok: false, error: "不支持的私钥格式，仅支持 PKCS#8、RSA 与 EC 私钥"};
            return {ok: false, error: "私钥文件需包含 PRIVATE KEY 块（支持 PKCS#8、RSA、EC 格式）"};
        }
        if (!text.includes(`-----END ${label}-----`)) {
            return {ok: false, error: `私钥 PEM 块不完整：缺少 -----END ${label}-----`};
        }
        return {ok: true, keyPem: text.endsWith("\n") ? text : text + "\n"};
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e).slice(0, 200)};
    }
}

/** 校验自定义证书与私钥：证书须自签且在有效期内、私钥须未加密且与证书匹配，指纹 = SHA-256(DER)。
 *  返回分项 PASS/WARN/FAIL 结果供导入前校验面板展示；参考 Syncthing Android 自定义 HTTPS 证书校验增强。 */
export function validateCustomLocalSendIdentity(
    certRaw: string | Uint8Array | ArrayBuffer,
    keyRaw: string | Uint8Array | ArrayBuffer,
): LocalSendCustomIdentityValidation {
    const checks: LocalSendCustomIdentityCheck[] = [];
    const pushCheck = (id: string, label: string, status: LocalSendCustomCheckStatus, message: string): void => {
        checks.push({id, label, status, message});
    };
    const finish = (extra: Partial<LocalSendCustomIdentityValidation> = {}): LocalSendCustomIdentityValidation => {
        const firstFail = checks.find(c => c.status === "fail");
        const warnings = checks.filter(c => c.status === "warn").map(c => c.message);
        return {
            ok: !firstFail,
            warnings,
            checks,
            ...(firstFail ? {error: firstFail.message} : {}),
            ...extra,
        };
    };
    const certNorm = normalizeLocalSendCertificateInput(certRaw);
    if (!certNorm.ok || !certNorm.certPem) {
        pushCheck("certificate", "证书格式", "fail", certNorm.error || "证书无效");
        return finish();
    }
    pushCheck("certificate", "证书格式", "pass", "证书 PEM/DER 格式可解析");
    const keyNorm = normalizeLocalSendPrivateKeyInput(keyRaw);
    if (!keyNorm.ok || !keyNorm.keyPem) {
        const keyError = keyNorm.error || "私钥无效";
        const isEncrypted = keyError.includes("加密");
        pushCheck(isEncrypted ? "keyEncrypted" : "keyFormat", isEncrypted ? "私钥加密检查" : "私钥格式", "fail", keyError);
        return finish({certPem: certNorm.certPem});
    }
    pushCheck("keyEncrypted", "私钥加密检查", "pass", "私钥未加密");
    pushCheck("keyFormat", "私钥格式", "pass", "私钥 PEM 格式可解析");
    const req = getNativeRequire();
    const crypto = req?.("crypto");
    if (!crypto?.X509Certificate || typeof crypto.createPrivateKey !== "function") {
        pushCheck("crypto", "加密环境", "fail", "当前环境不支持解析证书与私钥");
        return finish({certPem: certNorm.certPem, keyPem: keyNorm.keyPem});
    }
    let x509: any;
    try {
        x509 = new crypto.X509Certificate(certNorm.certPem);
    } catch (e) {
        pushCheck("certificate", "证书解析", "fail", `证书无法解析：${String((e as Error)?.message || e).slice(0, 160)}`);
        return finish({certPem: certNorm.certPem, keyPem: keyNorm.keyPem});
    }
    const from = x509.validFromDate instanceof Date ? x509.validFromDate.getTime() : Date.parse(String(x509.validFrom || ""));
    const to = x509.validToDate instanceof Date ? x509.validToDate.getTime() : Date.parse(String(x509.validTo || ""));
    const now = Date.now();
    if (!Number.isFinite(from) || !Number.isFinite(to) || now < from || now > to) {
        pushCheck("validity", "证书有效期", "fail", `证书不在有效期内（${String(x509.validFrom || "未知")} ~ ${String(x509.validTo || "未知")}）`);
    } else {
        pushCheck("validity", "证书有效期", "pass", `证书在有效期内（${String(x509.validFrom || "")} ~ ${String(x509.validTo || "")}）`);
    }
    let selfSignedOk = false;
    try {
        selfSignedOk = typeof x509.verify === "function" ? !!x509.verify(x509.publicKey) : false;
    } catch {
        selfSignedOk = false;
    }
    if (!selfSignedOk) {
        pushCheck("selfSigned", "证书自签名", "fail", "证书自签名无效，需导入自签名证书");
    } else {
        pushCheck("selfSigned", "证书自签名", "pass", "证书自签名校验通过");
    }
    const fingerprint = String(x509.fingerprint256 || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (!fingerprint) {
        pushCheck("fingerprint", "证书指纹", "fail", "无法计算证书指纹");
    } else {
        pushCheck("fingerprint", "证书指纹", "pass", `SHA-256 指纹 ${fingerprint.slice(0, 16)}…`);
    }
    let priv: any;
    try {
        priv = crypto.createPrivateKey(keyNorm.keyPem);
    } catch (e) {
        pushCheck("keyFormat", "私钥解析", "fail", `私钥不可用：${String((e as Error)?.message || e).slice(0, 160)}`);
        return finish({certPem: certNorm.certPem, keyPem: keyNorm.keyPem, fingerprint: fingerprint || undefined});
    }
    const keyAlg = canonicalLocalSendKeyAlgorithm(priv?.asymmetricKeyType);
    const certAlg = canonicalLocalSendKeyAlgorithm(x509.publicKey?.asymmetricKeyType);
    const keyAlgLabel = localSendKeyAlgorithmLabel(keyAlg);
    const certAlgLabel = localSendKeyAlgorithmLabel(certAlg);
    if (!keyAlg || !["rsa", "ec", "ed25519", "ed448"].includes(keyAlg)) {
        pushCheck("keyAlgorithm", "私钥算法", "fail", `不支持用于 HTTPS 的私钥算法：${keyAlgLabel}`);
    } else if (certAlg && keyAlg !== certAlg) {
        pushCheck("keyAlgorithm", "私钥算法", "fail", `私钥与证书算法不匹配（证书：${certAlgLabel}，私钥：${keyAlgLabel}）`);
    } else {
        pushCheck("keyAlgorithm", "私钥算法", "pass", `私钥算法：${keyAlgLabel}，与证书一致`);
    }
    const certCompatibility = evaluateLocalSendHttpsKeyCompatibility(
        certAlg,
        x509.publicKey?.asymmetricKeyDetails,
    );
    if (certCompatibility.supported) {
        pushCheck("keyType", "公钥类型兼容", "pass", `证书公钥：${certCompatibility.label}，Android 客户端可连接`);
    } else {
        pushCheck("keyType", "公钥类型兼容", "fail", certCompatibility.reason || `不兼容的证书公钥类型：${certCompatibility.label}`);
    }
    let matchOk: boolean | null = null;
    let matchWarning = "";
    if (checks.some(c => c.id === "keyAlgorithm" && c.status === "fail")) {
        matchOk = false;
        pushCheck("keyMatch", "私钥匹配", "fail", "私钥与证书算法不一致，无法配对使用");
    } else {
        try {
            if (typeof x509.checkPrivateKey === "function") {
                matchOk = !!x509.checkPrivateKey(priv);
            } else {
                throw new Error("checkPrivateKey unavailable");
            }
        } catch {
            // checkPrivateKey 不可用或个别算法抛错时，用签名探针校验（Ed25519/Ed448 使用纯 EdDSA 签名）。
            try {
                const probe = Buffer.from("syfe-lansend-identity-probe", "utf8");
                const digest = keyAlg === "ed25519" || keyAlg === "ed448" ? null : "sha256";
                const sig = crypto.sign(digest, probe, priv);
                matchOk = typeof crypto.verify === "function" ? !!crypto.verify(digest, probe, x509.publicKey, sig) : null;
                if (matchOk === null) matchWarning = "当前环境无法进一步校验私钥与证书是否匹配，应用时将再次核验";
            } catch {
                matchOk = null;
                matchWarning = "当前环境无法进一步校验私钥与证书是否匹配，应用时将再次核验";
            }
        }
        if (matchOk === true) pushCheck("keyMatch", "私钥匹配", "pass", "私钥与证书匹配");
        else if (matchOk === false) pushCheck("keyMatch", "私钥匹配", "fail", "私钥与证书不匹配");
        else pushCheck("keyMatch", "私钥匹配", "warn", matchWarning || "无法校验私钥与证书是否匹配");
    }
    return finish({
        certPem: certNorm.certPem,
        keyPem: keyNorm.keyPem,
        fingerprint: fingerprint || undefined,
        certAlgorithm: certAlgLabel,
        keyAlgorithm: keyAlgLabel,
    });
}

function restoreLocalSendConfigValue(cfg: any, key: string, value: any): void {
    if (value === undefined) {
        try { delete cfg[key]; } catch { cfg[key] = undefined; }
    } else {
        cfg[key] = value;
    }
}

/** 应用自定义 LocalSend HTTPS 证书身份（参考 Syncthing Android 自定义 HTTPS 证书），立即持久化。
 *  保存成功后记录上一份证书身份快照；HTTPS 旁路重启后由 verifyLocalSendIdentityApplied / ensureLocalSendIdentityApplied 核验，
 *  若实际生效证书被回退为自动生成证书则恢复快照。 */
/** 0.6.1050：本机 HTTPS 证书身份变更（应用自定义/回滚/重置）异步流程的并发代次计划。每次变更入口递增代次，生成证书或保存配置返回后仅最新代次允许写回内存/配置、记录回滚快照或恢复旧值，旧代次静默退出避免覆盖并发新操作。 */
export type LanIdentityMutationPhase = "begin" | "after-generate" | "after-save-ok" | "save-error";
export interface LanIdentityMutationPlan {
    proceed: boolean;
    writeState: boolean;
    persist: boolean;
    restorePrevious: boolean;
    finish: boolean;
}
export function lanIdentityMutationPlan(token: number, currentToken: number, phase: LanIdentityMutationPhase): LanIdentityMutationPlan {
    const off: LanIdentityMutationPlan = {proceed: false, writeState: false, persist: false, restorePrevious: false, finish: false};
    const known: LanIdentityMutationPhase[] = ["begin", "after-generate", "after-save-ok", "save-error"];
    if (!known.includes(phase)) return off;
    if (!(Number(token) > 0) || token !== currentToken) return off;
    if (phase === "begin" || phase === "after-generate") return {proceed: true, writeState: true, persist: true, restorePrevious: false, finish: false};
    if (phase === "after-save-ok") return {proceed: true, writeState: false, persist: false, restorePrevious: false, finish: true};
    return {proceed: true, writeState: false, persist: false, restorePrevious: true, finish: false};
}

/** 测试用：0.6.1050 本机 HTTPS 证书身份应用/回滚/重置在异步生成与保存配置返回后的并发代次门控（8 项）。 */
export function lanIdentityMutationLifecycle1050ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const beginLive = lanIdentityMutationPlan(3, 3, "begin");
    const beginStale = lanIdentityMutationPlan(2, 3, "begin");
    const genLive = lanIdentityMutationPlan(3, 3, "after-generate");
    const genStale = lanIdentityMutationPlan(2, 3, "after-generate");
    const okLive = lanIdentityMutationPlan(3, 3, "after-save-ok");
    const okStale = lanIdentityMutationPlan(2, 3, "after-save-ok");
    const errLive = lanIdentityMutationPlan(3, 3, "save-error");
    const errStale = lanIdentityMutationPlan(2, 3, "save-error");
    const zeroToken = lanIdentityMutationPlan(0, 0, "begin");
    const unknownLive = lanIdentityMutationPlan(3, 3, "unknown" as LanIdentityMutationPhase);
    const off = (p: LanIdentityMutationPlan): boolean => p.proceed === false && p.writeState === false && p.persist === false && p.restorePrevious === false && p.finish === false;
    const checks = [
        {name: "证书身份变更入口当前代允许写内存与配置并持久化", pass: beginLive.proceed === true && beginLive.writeState === true && beginLive.persist === true && beginLive.restorePrevious === false && beginLive.finish === false},
        {name: "证书身份变更入口旧代次拒绝写状态与持久化", pass: off(beginStale)},
        {name: "证书异步生成返回后当前代允许写回新身份并持久化", pass: genLive.proceed === true && genLive.writeState === true && genLive.persist === true && genLive.restorePrevious === false && genLive.finish === false},
        {name: "证书异步生成返回后旧代次静默不覆盖并发新身份", pass: off(genStale)},
        {name: "配置保存成功后当前代允许完成收尾记录或清理回滚快照", pass: okLive.proceed === true && okLive.finish === true && okLive.writeState === false && okLive.persist === false && okLive.restorePrevious === false},
        {name: "配置保存成功后旧代次不覆盖新代回滚快照也不清理新代状态", pass: off(okStale)},
        {name: "配置保存失败后当前代允许恢复旧快照且不写不持久化", pass: errLive.proceed === true && errLive.restorePrevious === true && errLive.writeState === false && errLive.persist === false && errLive.finish === false},
        {name: "配置保存失败后旧代次不恢复旧值且非法代次与未知阶段一律拒绝", pass: off(errStale) && off(zeroToken) && off(unknownLive)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1098：本机互传 HTTPS 证书身份配置持久化的单飞排空与最新配置写回计划。身份自动写入、修复写入与自定义证书应用/回滚/重置共用同一串行队列，避免未等待的旧快照保存晚到覆盖新配置。 */
export type LanIdentityPersistPhase = "request" | "drain-next" | "after-write" | "write-error";
export interface LanIdentityPersistPlan {
    proceed: boolean;
    startDrain: boolean;
    markPending: boolean;
    write: boolean;
    snapshotLatest: boolean;
    settleWaiters: boolean;
    rejectWaiters: boolean;
    continueDrain: boolean;
    finishDrain: boolean;
}
export function lanIdentityPersistLifecyclePlan(running: boolean, requested: boolean, hasConfig: boolean, phase: LanIdentityPersistPhase): LanIdentityPersistPlan {
    const off: LanIdentityPersistPlan = {
        proceed: false, startDrain: false, markPending: false, write: false, snapshotLatest: false,
        settleWaiters: false, rejectWaiters: false, continueDrain: false, finishDrain: false,
    };
    const known: LanIdentityPersistPhase[] = ["request", "drain-next", "after-write", "write-error"];
    if (!known.includes(phase)) return off;
    if (phase === "request") {
        const busy = running === true;
        return {...off, proceed: true, startDrain: !busy, markPending: busy};
    }
    if (phase === "drain-next") {
        if (requested !== true) return {...off, proceed: true, finishDrain: true};
        if (hasConfig !== true) return {...off, proceed: true, settleWaiters: true, finishDrain: true};
        return {...off, proceed: true, write: true, snapshotLatest: true};
    }
    const more = requested === true;
    if (phase === "after-write") {
        return {...off, proceed: true, settleWaiters: true, continueDrain: more, finishDrain: !more};
    }
    return {...off, proceed: true, rejectWaiters: true, continueDrain: more, finishDrain: !more};
}

/** 测试用：0.6.1098 本机互传身份配置持久化请求合并、最新配置写回、成功/失败收尾与排空继续门控（8 项）。 */
export function lanIdentityPersistLifecycle1098ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const reqIdle = lanIdentityPersistLifecyclePlan(false, true, true, "request");
    const reqBusy = lanIdentityPersistLifecyclePlan(true, true, true, "request");
    const drainWrite = lanIdentityPersistLifecyclePlan(true, true, true, "drain-next");
    const drainIdle = lanIdentityPersistLifecyclePlan(true, false, false, "drain-next");
    const drainNoConfig = lanIdentityPersistLifecyclePlan(true, true, false, "drain-next");
    const okContinue = lanIdentityPersistLifecyclePlan(true, true, true, "after-write");
    const okFinish = lanIdentityPersistLifecyclePlan(true, false, true, "after-write");
    const errContinue = lanIdentityPersistLifecyclePlan(true, true, true, "write-error");
    const errFinish = lanIdentityPersistLifecyclePlan(true, false, true, "write-error");
    const unknown = lanIdentityPersistLifecyclePlan(true, true, true, "unknown" as LanIdentityPersistPhase);
    const off = (p: LanIdentityPersistPlan): boolean => p.proceed === false && p.startDrain === false && p.markPending === false
        && p.write === false && p.snapshotLatest === false && p.settleWaiters === false && p.rejectWaiters === false
        && p.continueDrain === false && p.finishDrain === false;
    const plain = (p: LanIdentityPersistPlan): boolean => p.write === false && p.snapshotLatest === false
        && p.settleWaiters === false && p.rejectWaiters === false && p.continueDrain === false;
    const checks = [
        {name: "持久化请求空闲时立即启动串行写入", pass: reqIdle.proceed === true && reqIdle.startDrain === true && reqIdle.markPending === false && plain(reqIdle)},
        {name: "写入进行中再次请求仅合并待写标记不并行启动第二次写入", pass: reqBusy.proceed === true && reqBusy.startDrain === false && reqBusy.markPending === true && plain(reqBusy)},
        {name: "队列存在待写请求且配置可用时按最新配置快照发起写入", pass: drainWrite.proceed === true && drainWrite.write === true && drainWrite.snapshotLatest === true && drainWrite.finishDrain === false},
        {name: "队列无待写请求时结束排空且不发起多余写入", pass: drainIdle.proceed === true && drainIdle.finishDrain === true && plain(drainIdle)},
        {name: "待写请求缺少可用配置时结清等待者并结束排空不写入", pass: drainNoConfig.proceed === true && drainNoConfig.settleWaiters === true && drainNoConfig.finishDrain === true && drainNoConfig.write === false},
        {name: "写入成功后结清当前等待者且期间有新请求时继续排空写入最新配置", pass: okContinue.proceed === true && okContinue.settleWaiters === true && okContinue.rejectWaiters === false && okContinue.continueDrain === true && okContinue.finishDrain === false},
        {name: "写入成功后无新请求时结清等待者并结束排空", pass: okFinish.proceed === true && okFinish.settleWaiters === true && okFinish.rejectWaiters === false && okFinish.continueDrain === false && okFinish.finishDrain === true},
        {name: "写入失败时拒绝当前等待者且按是否有新请求决定继续或结束排空并拒绝未知阶段", pass: errContinue.rejectWaiters === true && errContinue.settleWaiters === false && errContinue.continueDrain === true && errContinue.finishDrain === false && errFinish.rejectWaiters === true && errFinish.continueDrain === false && errFinish.finishDrain === true && off(unknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

interface LocalSendIdentityPersistWaiter {
    resolve: () => void;
    reject: (err: any) => void;
}
interface LocalSendIdentityPersistState {
    running: boolean;
    requested: boolean;
    plugin: any;
    fallbackConfig: any;
    waiters: LocalSendIdentityPersistWaiter[];
}
const localSendIdentityPersistFallbackState: LocalSendIdentityPersistState = {running: false, requested: false, plugin: null, fallbackConfig: null, waiters: []};
function sharedLocalSendIdentityPersistState(): LocalSendIdentityPersistState {
    try {
        const w = window as any;
        const cur = w.__syfeLocalSendIdentityPersistState;
        if (!cur || typeof cur !== "object" || !Array.isArray(cur.waiters)) {
            w.__syfeLocalSendIdentityPersistState = {running: false, requested: false, plugin: null, fallbackConfig: null, waiters: []};
        }
        return w.__syfeLocalSendIdentityPersistState as LocalSendIdentityPersistState;
    } catch {
        return localSendIdentityPersistFallbackState;
    }
}

async function drainLocalSendIdentityPersist(state: LocalSendIdentityPersistState): Promise<void> {
    while (true) {
        const liveCfg = state.plugin && state.plugin.config && typeof state.plugin.config === "object" ? state.plugin.config : state.fallbackConfig;
        const next = lanIdentityPersistLifecyclePlan(state.running === true, state.requested === true, !!(liveCfg && typeof liveCfg === "object"), "drain-next");
        if (!next.proceed) {
            state.running = false;
            return;
        }
        if (!next.write) {
            if (next.settleWaiters) {
                for (const w of state.waiters.splice(0)) {
                    try { w.resolve(); } catch { /* 忽略 */ }
                }
            }
            if (next.finishDrain) {
                state.running = false;
                return;
            }
            state.running = false;
            return;
        }
        state.requested = false;
        const pl = state.plugin;
        const waiters = state.waiters.splice(0);
        let err: any = null;
        try {
            const {saveConfig} = await import("../utils/config");
            // 真正写入前重新读取当前插件配置，避免等待动态导入或前一轮写盘期间用户改了其他设置时写回旧快照。
            const latestCfg = pl && pl.config && typeof pl.config === "object" ? pl.config : state.fallbackConfig;
            if (latestCfg && typeof latestCfg === "object") await saveConfig(pl, latestCfg);
        } catch (e) {
            err = e;
        }
        const after = lanIdentityPersistLifecyclePlan(state.running === true, (state.requested as boolean) === true, true, err ? "write-error" : "after-write");
        if (after.rejectWaiters && err) {
            for (const w of waiters) {
                try { w.reject(err); } catch { /* 忽略 */ }
            }
        } else if (after.settleWaiters) {
            for (const w of waiters) {
                try { w.resolve(); } catch { /* 忽略 */ }
            }
        }
        if (after.continueDrain) continue;
        state.running = false;
        return;
    }
}

/** 把本机互传身份配置写入挂到单飞串行队列：并发请求合并为一次最新配置写盘，等待者按当前批次成功/失败结清。 */
export function persistLocalSendIdentityConfigAsync(plugin: any, fallbackConfig?: any): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const state = sharedLocalSendIdentityPersistState();
        state.plugin = plugin;
        state.fallbackConfig = fallbackConfig;
        state.requested = true;
        state.waiters.push({resolve, reject});
        const req = lanIdentityPersistLifecyclePlan(state.running === true, true, true, "request");
        if (req.markPending) return;
        if (req.startDrain) {
            state.running = true;
            void drainLocalSendIdentityPersist(state);
        }
    });
}

function scheduleLocalSendIdentityConfigPersist(plugin: any, cfg: any): void {
    void persistLocalSendIdentityConfigAsync(plugin, cfg).catch(() => undefined);
}

export async function applyCustomLocalSendIdentity(
    plugin: any,
    certRaw: string | Uint8Array | ArrayBuffer,
    keyRaw: string | Uint8Array | ArrayBuffer,
    opts?: {persist?: boolean},
): Promise<{ok: boolean; fingerprint?: string; error?: string; warnings?: string[]}> {
    const pl = plugin || pluginRef;
    const checked = validateCustomLocalSendIdentity(certRaw, keyRaw);
    if (!checked.ok || !checked.certPem || !checked.keyPem || !checked.fingerprint) {
        return {ok: false, error: checked.error || "自定义证书无效"};
    }
    const cfg = pl?.config;
    if (!cfg || typeof cfg !== "object") return {ok: false, error: "无法读取插件配置"};
    const mutation = ++lsIdentityShared.mutationEpoch;
    const mutationPlan = (phase: LanIdentityMutationPhase): LanIdentityMutationPlan => lanIdentityMutationPlan(mutation, lsIdentityShared.mutationEpoch, phase);
    if (!mutationPlan("begin").proceed) return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
    const prev: LocalSendIdentityApplySnapshot = {
        cert: cfg[LS_CUSTOM_CERT_KEY],
        key: cfg[LS_CUSTOM_KEY_KEY],
        fp: cfg[LS_CUSTOM_FP_KEY],
        tlsFp: cfg[LS_TLS_FP_KEY],
        tlsCert: cfg[LS_TLS_CERT_KEY],
        tlsKey: cfg[LS_TLS_KEY_KEY],
        cache: lsIdentityShared.cache,
        custom: lsIdentityShared.custom,
        err: lsIdentityShared.customError,
    };
    cfg[LS_CUSTOM_CERT_KEY] = checked.certPem;
    cfg[LS_CUSTOM_KEY_KEY] = checked.keyPem;
    cfg[LS_CUSTOM_FP_KEY] = checked.fingerprint;
    cfg[LS_TLS_FP_KEY] = checked.fingerprint;
    lsIdentityShared.cache = {certPem: checked.certPem, keyPem: checked.keyPem, fingerprint: checked.fingerprint, custom: true};
    lsIdentityShared.custom = true;
    lsIdentityShared.customError = "";
    if (opts?.persist !== false) {
        try {
            await persistLocalSendIdentityConfigAsync(pl, cfg);
        } catch (e) {
            const failPlan = mutationPlan("save-error");
            if (failPlan.restorePrevious) {
                restoreLocalSendConfigValue(cfg, LS_CUSTOM_CERT_KEY, prev.cert);
                restoreLocalSendConfigValue(cfg, LS_CUSTOM_KEY_KEY, prev.key);
                restoreLocalSendConfigValue(cfg, LS_CUSTOM_FP_KEY, prev.fp);
                restoreLocalSendConfigValue(cfg, LS_TLS_FP_KEY, prev.tlsFp);
                restoreLocalSendConfigValue(cfg, LS_TLS_CERT_KEY, prev.tlsCert);
                restoreLocalSendConfigValue(cfg, LS_TLS_KEY_KEY, prev.tlsKey);
                lsIdentityShared.cache = prev.cache;
                lsIdentityShared.custom = prev.custom;
                lsIdentityShared.customError = prev.err;
            }
            return {ok: false, error: `保存配置失败：${String((e as Error)?.message || e).slice(0, 180)}`};
        }
    }
    if (!mutationPlan("after-save-ok").finish) {
        return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
    }
    lsIdentityShared.rollback = {snapshot: prev, expectedFingerprint: checked.fingerprint};
    return {ok: true, fingerprint: checked.fingerprint, warnings: checked.warnings};
}

/** 核验刚应用的自定义证书是否仍是当前生效身份（参考 Syncthing Android applyCertChangeWithVerify：
 *  防止服务端无法加载新证书时静默回退到自动生成证书）。 */
export function verifyLocalSendIdentityApplied(plugin: any, expectedFingerprint: string): {ok: boolean; actualFingerprint?: string; error?: string} {
    const pl = plugin || pluginRef;
    const expected = String(expectedFingerprint || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (!expected) return {ok: false, error: "缺少期望的证书指纹"};
    const cfg = pl?.config;
    if (!cfg || typeof cfg !== "object") return {ok: false, error: "无法读取插件配置"};
    const customCert = String(cfg[LS_CUSTOM_CERT_KEY] || "").trim();
    const customKey = String(cfg[LS_CUSTOM_KEY_KEY] || "").trim();
    if (!customCert || !customKey) return {ok: false, error: "自定义证书配置已被清除"};
    const checked = validateCustomLocalSendIdentity(customCert, customKey);
    if (!checked.ok || !checked.fingerprint) {
        return {ok: false, error: checked.error || "自定义证书校验失败"};
    }
    if (checked.fingerprint !== expected) {
        return {
            ok: false,
            actualFingerprint: checked.fingerprint,
            error: `自定义证书指纹与期望不一致（期望 ${expected.slice(0, 16)}…，实际 ${checked.fingerprint.slice(0, 16)}…）`,
        };
    }
    const current = getLocalSendIdentity(pl);
    if (!current?.fingerprint || current.fingerprint !== expected || current.custom !== true) {
        return {
            ok: false,
            actualFingerprint: current?.fingerprint,
            error: `当前生效证书已不是刚导入的自定义证书（实际 ${String(current?.fingerprint || "无").slice(0, 16)}…）`,
        };
    }
    return {ok: true, actualFingerprint: current.fingerprint};
}

/** 回滚最近一次应用的自定义证书身份（恢复快照中的证书/私钥配置与内存缓存）。 */
export async function rollbackLocalSendIdentityApply(
    plugin?: any,
    opts?: {persist?: boolean},
): Promise<{ok: boolean; fingerprint?: string; error?: string}> {
    const pl = plugin || pluginRef;
    const pending = lsIdentityShared.rollback;
    if (!pending) return {ok: false, error: "没有可回滚的自定义证书变更"};
    const cfg = pl?.config;
    if (!cfg || typeof cfg !== "object") return {ok: false, error: "无法读取插件配置"};
    const mutation = ++lsIdentityShared.mutationEpoch;
    const mutationPlan = (phase: LanIdentityMutationPhase): LanIdentityMutationPlan => lanIdentityMutationPlan(mutation, lsIdentityShared.mutationEpoch, phase);
    if (!mutationPlan("begin").proceed) return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
    const snap = pending.snapshot;
    restoreLocalSendConfigValue(cfg, LS_CUSTOM_CERT_KEY, snap.cert);
    restoreLocalSendConfigValue(cfg, LS_CUSTOM_KEY_KEY, snap.key);
    restoreLocalSendConfigValue(cfg, LS_CUSTOM_FP_KEY, snap.fp);
    restoreLocalSendConfigValue(cfg, LS_TLS_FP_KEY, snap.tlsFp);
    restoreLocalSendConfigValue(cfg, LS_TLS_CERT_KEY, snap.tlsCert);
    restoreLocalSendConfigValue(cfg, LS_TLS_KEY_KEY, snap.tlsKey);
    lsIdentityShared.cache = snap.cache;
    lsIdentityShared.custom = snap.custom;
    lsIdentityShared.customError = snap.err;
    if (opts?.persist !== false) {
        try {
            await persistLocalSendIdentityConfigAsync(pl, cfg);
        } catch (e) {
            return {ok: false, error: `恢复配置失败：${String((e as Error)?.message || e).slice(0, 180)}`};
        }
    }
    if (!mutationPlan("after-save-ok").finish) {
        return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
    }
    lsIdentityShared.rollback = null;
    const restoredFp = String(snap.fp || snap.cache?.fingerprint || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    return {ok: true, fingerprint: restoredFp || undefined};
}

/** 应用后核验并在失败时回滚（参考 Syncthing Android 的 FAILED_CERT_REJECTED / FAILED_NOT_ONLINE 处理）。 */
export async function ensureLocalSendIdentityApplied(
    plugin: any,
    expectedFingerprint: string,
    opts?: {persist?: boolean; forceReason?: string},
): Promise<{ok: boolean; rolledBack?: boolean; fingerprint?: string; error?: string}> {
    const verified = opts?.forceReason
        ? {ok: false, error: opts.forceReason}
        : verifyLocalSendIdentityApplied(plugin, expectedFingerprint);
    if (verified.ok) {
        lsIdentityShared.rollback = null;
        return {ok: true, fingerprint: verified.actualFingerprint};
    }
    const reason = verified.error || "HTTPS 服务未使用刚导入的自定义证书";
    const rolled = await rollbackLocalSendIdentityApply(plugin, {persist: opts?.persist});
    if (rolled.ok) {
        return {ok: false, rolledBack: true, fingerprint: rolled.fingerprint, error: `证书未能生效，已恢复之前的证书身份：${reason}`};
    }
    return {ok: false, rolledBack: false, error: `证书未能生效，且回滚失败：${rolled.error || reason}`};
}

/** 读取已有/已缓存的可直接复用身份（自定义证书优先，其次校验配置中的自动证书）；未命中时返回 null 交给生成流程。 */
function resolveExistingLocalSendIdentity(pl: any): LocalSendIdentity | null {
    const cfg = pl?.config;
    if (cfg && typeof cfg === "object") {
        // 参考 Syncthing Android 8d70d046：配置文件缺失/被清空时清除内存中的设备身份缓存，
        // 避免继续沿用旧证书身份，导致运行期与重启后的设备指纹不一致。
        const hasPersistedCustom = !!(String(cfg[LS_CUSTOM_CERT_KEY] || "").trim() && String(cfg[LS_CUSTOM_KEY_KEY] || "").trim());
        const hasPersistedAuto = !!(String(cfg[LS_TLS_CERT_KEY] || "").trim() && String(cfg[LS_TLS_KEY_KEY] || "").trim());
        if (!hasPersistedCustom && !hasPersistedAuto && lsIdentityShared.cache) {
            lsIdentityShared.cache = null;
            lsIdentityShared.pending = null;
            lsIdentityShared.epoch++;
        }
        const customCert = String(cfg[LS_CUSTOM_CERT_KEY] || "").trim();
        const customKey = String(cfg[LS_CUSTOM_KEY_KEY] || "").trim();
        if (customCert && customKey) {
            if (lsIdentityShared.cache && lsIdentityShared.cache.custom && lsIdentityShared.cache.certPem === customCert && lsIdentityShared.cache.keyPem === customKey) {
                let fpChanged = false;
                if (String(cfg[LS_TLS_FP_KEY] || "").toUpperCase() !== lsIdentityShared.cache.fingerprint) {
                    cfg[LS_TLS_FP_KEY] = lsIdentityShared.cache.fingerprint;
                    fpChanged = true;
                }
                if (fpChanged) scheduleLocalSendIdentityConfigPersist(pl, cfg);
                return lsIdentityShared.cache;
            }
            const checked = validateCustomLocalSendIdentity(customCert, customKey);
            if (checked.ok && checked.certPem && checked.keyPem && checked.fingerprint) {
                lsIdentityShared.cache = {certPem: checked.certPem, keyPem: checked.keyPem, fingerprint: checked.fingerprint, custom: true};
                lsIdentityShared.custom = true;
                lsIdentityShared.customError = "";
                const changed = String(cfg[LS_TLS_FP_KEY] || "").toUpperCase() !== checked.fingerprint
                    || String(cfg[LS_CUSTOM_FP_KEY] || "").toUpperCase() !== checked.fingerprint;
                cfg[LS_TLS_FP_KEY] = checked.fingerprint;
                cfg[LS_CUSTOM_FP_KEY] = checked.fingerprint;
                if (changed) {
                    scheduleLocalSendIdentityConfigPersist(pl, cfg);
                }
                return lsIdentityShared.cache;
            }
            lsIdentityShared.custom = false;
            lsIdentityShared.customError = checked.error || "自定义证书无效";
        } else {
            lsIdentityShared.custom = false;
            lsIdentityShared.customError = "";
        }
        const certPem = String(cfg[LS_TLS_CERT_KEY] || "").trim();
        const keyPem = String(cfg[LS_TLS_KEY_KEY] || "").trim();
        const fp = String(cfg[LS_TLS_FP_KEY] || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
        const fallbackFromCustom = !!(String(cfg[LS_CUSTOM_CERT_KEY] || "").trim() && String(cfg[LS_CUSTOM_KEY_KEY] || "").trim());
        if (certPem && keyPem) {
            if (lsIdentityShared.cache && !lsIdentityShared.cache.custom && lsIdentityShared.cache.certPem === certPem && lsIdentityShared.cache.keyPem === keyPem) return lsIdentityShared.cache;
            const req = getNativeRequire();
            const crypto = req?.("crypto");
            try {
                const x509 = new crypto.X509Certificate(certPem);
                const parsedFp = String(x509.fingerprint256 || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
                let keyMatches = true;
                if (typeof x509.checkPrivateKey === "function") {
                    try { keyMatches = !!x509.checkPrivateKey(crypto.createPrivateKey(keyPem)); } catch { keyMatches = false; }
                }
                // 自定义证书失效回退时，cfg 里的 TLS 指纹可能还指向自定义证书；此时只要原自动证书与私钥仍配对应恢复原自动身份，
                // 不再把自动证书覆盖成全新生成的一张（防止回滚时丢失原自动证书）。
                if (parsedFp && keyMatches && (parsedFp === fp || fallbackFromCustom)) {
                    lsIdentityShared.cache = {certPem, keyPem, fingerprint: parsedFp, custom: false};
                    if (parsedFp !== fp) {
                        cfg[LS_TLS_FP_KEY] = parsedFp;
                        scheduleLocalSendIdentityConfigPersist(pl, cfg);
                    }
                    return lsIdentityShared.cache;
                }
            } catch {
                // 损坏的证书：回退到重新生成
            }
        }
    }
    if (lsIdentityShared.cache && !lsIdentityShared.cache.custom) return lsIdentityShared.cache;
    return null;
}

/** 把新生成/已就绪的自动证书身份写入缓存与配置（配置有变化时异步保存，不阻塞调用方）。 */
function commitLocalSendIdentity(pl: any, identity: LocalSendIdentity): LocalSendIdentity {
    lsIdentityShared.cache = identity;
    const cfg = pl?.config;
    if (cfg && typeof cfg === "object") {
        const changed = String(cfg[LS_TLS_CERT_KEY] || "") !== identity.certPem
            || String(cfg[LS_TLS_KEY_KEY] || "") !== identity.keyPem
            || String(cfg[LS_TLS_FP_KEY] || "").toUpperCase() !== identity.fingerprint;
        cfg[LS_TLS_CERT_KEY] = identity.certPem;
        cfg[LS_TLS_KEY_KEY] = identity.keyPem;
        cfg[LS_TLS_FP_KEY] = identity.fingerprint;
        if (changed) {
            scheduleLocalSendIdentityConfigPersist(pl, cfg);
        }
    }
    return identity;
}

/** 读取/生成并持久化本机 LocalSend HTTPS 证书身份（自定义证书优先，缺失或损坏时回退自动生成）。 */
export function getLocalSendIdentity(plugin?: any): {certPem: string; keyPem: string; fingerprint: string; custom?: boolean} | null {
    const pl = plugin || pluginRef;
    const existing = resolveExistingLocalSendIdentity(pl);
    if (existing) return existing;
    let generated: LocalSendIdentity;
    try {
        generated = {...generateLocalSendIdentity(), custom: false};
    } catch (e) {
        const errorPlan = lanLocalSendHttpsEndpointSharedPlan(isLocalSendHttpsEndpointSharedValid(), "write-identity-error");
        if (errorPlan.proceed && errorPlan.setError) lsHttpsEndpointShared.error = String((e as Error)?.message || e).slice(0, 200);
        return null;
    }
    return commitLocalSendIdentity(pl, generated);
}

/**
 * 0.6.714：读取/生成并持久化本机 LocalSend HTTPS 证书身份的异步版。
 * 需要新生成 RSA-2048 证书时走 generateLocalSendIdentityAsync（Node libuv 线程池），避免首次启用 HTTPS、
 * 重置证书或首次 TLS 互传时同步生成密钥阻塞界面；并发调用复用同一个在途 Promise。
 */
export async function getLocalSendIdentityAsync(plugin?: any): Promise<{certPem: string; keyPem: string; fingerprint: string; custom?: boolean} | null> {
    const pl = plugin || pluginRef;
    const existing = resolveExistingLocalSendIdentity(pl);
    if (existing) return existing;
    const state = sharedLocalSendIdentityState();
    const join = lanLocalSendIdentitySharedLifecyclePlan(true, !!state.pending, "pending-join");
    if (join.proceed && join.joinPending && state.pending) return await state.pending;
    const begin = lanLocalSendIdentitySharedLifecyclePlan(true, false, "pending-begin");
    if (!begin.proceed || !begin.beginWork) return null;
    const epoch = state.epoch;
    let pending!: Promise<LocalSendIdentity | null>;
    pending = (async (): Promise<LocalSendIdentity | null> => {
        try {
            const generated = await generateLocalSendIdentityAsync();
            const current = epoch === state.epoch && state.pending === pending;
            const commit = lanLocalSendIdentitySharedLifecyclePlan(true, false, current ? "commit-current" : "commit-stale");
            if (!commit.proceed || !commit.commitCache) return null;
            return commitLocalSendIdentity(pl, {...generated, custom: false});
        } catch (e) {
            const errorPlan = lanLocalSendHttpsEndpointSharedPlan(isLocalSendHttpsEndpointSharedValid(), "write-identity-error");
            if (epoch === state.epoch && errorPlan.proceed && errorPlan.setError) lsHttpsEndpointShared.error = String((e as Error)?.message || e).slice(0, 200);
            return null;
        } finally {
            const settle = lanLocalSendIdentitySharedLifecyclePlan(true, false, state.pending === pending ? "settle-current" : "settle-stale");
            if (settle.proceed && settle.clearPending && state.pending === pending) state.pending = null;
        }
    })();
    state.pending = pending;
    return await pending;
}

/** 0.6.714 自检：LocalSend HTTPS 身份异步生成、非阻塞与并发缓存复用。 */
export async function lanSyncIdentityAsync0714ForTest(plugin?: any): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const desktop = !!getNativeRequire()?.("crypto");
    try {
        if (!desktop) {
            let rejected = false;
            try { await generateLocalSendIdentityAsync(); } catch (e: any) { rejected = String(e?.message || e).includes("思源桌面端"); }
            const asyncNull = (await getLocalSendIdentityAsync({config: {}})) === null;
            rec("identity_async_generate_and_validate", rejected && asyncNull, {desktop: false, rejected, asyncNull});
            rec("identity_async_nonblocking", true, {desktop: false, skipped: true});
            rec("identity_async_cache_dedupe", true, {desktop: false, skipped: true});
        } else {
            const generated = await generateLocalSendIdentityAsync();
            const validated = validateCustomLocalSendIdentity(generated.certPem, generated.keyPem);
            const vectorOk = validated.ok === true && validated.fingerprint === generated.fingerprint
                && generated.fingerprint.length === 64 && generated.certPem.includes("BEGIN CERTIFICATE")
                && generated.keyPem.includes("BEGIN PRIVATE KEY");
            rec("identity_async_generate_and_validate", vectorOk, {
                desktop: true, ok: validated.ok, fpMatch: validated.fingerprint === generated.fingerprint,
                algorithm: validated.certAlgorithm || "", error: validated.error || "",
            });

            const t0 = performance.now();
            let timerAt = -1;
            const timer = new Promise<void>(resolve => setTimeout(() => {
                timerAt = performance.now() - t0;
                resolve();
            }, 1));
            const pending = generateLocalSendIdentityAsync();
            const second = await pending;
            const elapsedMs = performance.now() - t0;
            await timer;
            const timerLeadMs = elapsedMs - timerAt;
            rec("identity_async_nonblocking", !!second.fingerprint && second.fingerprint !== generated.fingerprint && timerAt >= 0 && timerLeadMs >= 1.5, {
                desktop: true, elapsedMs: Math.round(elapsedMs * 10) / 10,
                timerAtMs: Math.round(timerAt * 10) / 10, timerLeadMs: Math.round(timerLeadMs * 10) / 10,
            });

            resetLocalSendIdentityCacheForTest();
            const fake: any = {config: {}, saveData: async () => undefined};
            const [a, b] = await Promise.all([getLocalSendIdentityAsync(fake), getLocalSendIdentityAsync(fake)]);
            const syncSame = getLocalSendIdentity(fake);
            const persisted = !!a && fake.config[LS_TLS_CERT_KEY] === a.certPem
                && fake.config[LS_TLS_KEY_KEY] === a.keyPem && fake.config[LS_TLS_FP_KEY] === a.fingerprint;
            const dedupeOk = !!a && !!b && a === b && a.custom !== true
                && !!syncSame && syncSame.fingerprint === a.fingerprint && persisted
                && validated.fingerprint !== a.fingerprint;
            rec("identity_async_cache_dedupe", dedupeOk, {
                desktop: true, sameObject: a === b, persisted,
                syncMatch: syncSame?.fingerprint === a?.fingerprint, fp: String(a?.fingerprint || "").slice(0, 16),
            });
        }
        return {ok: checks.every(c => c.ok), skipped: false, platform: desktop ? "desktop" : "mobile", checks};
    } catch (e: any) {
        rec("identity_async_0714_unexpected_error", false, String(e?.stack || e?.message || e));
        return {ok: false, skipped: false, platform: desktop ? "desktop" : "mobile", checks};
    } finally {
        resetLocalSendIdentityCacheForTest();
        try { if (desktop) getLocalSendIdentity(plugin); } catch { /* 恢复真实插件身份缓存失败不影响自检结果 */ }
    }
}

/** 0.6.597 自检：自定义 HTTPS 证书/私钥校验加固与应用后指纹核验/回滚（参考 Syncthing Android da8016d1）。 */
export async function lanTempCustomCert0597ForTest(plugin?: any): Promise<any> {
    const checks: {name: string; pass: boolean; detail?: string}[] = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        let text = "";
        if (detail !== undefined) {
            try { text = typeof detail === "string" ? detail : JSON.stringify(detail); } catch { text = String(detail); }
        }
        checks.push({name, pass, ...(text ? {detail: text.slice(0, 420)} : {})});
    };
    const max = LS_CUSTOM_PEM_MAX_BYTES;
    const certBig = normalizeLocalSendCertificateInput("A".repeat(max + 1));
    rec("cert_size_limit", certBig.ok === false && String(certBig.error || "").includes("64 KB"), certBig);
    const keyBig = normalizeLocalSendPrivateKeyInput(`-----BEGIN PRIVATE KEY-----\n${"A".repeat(max)}\n-----END PRIVATE KEY-----`);
    rec("key_size_limit", keyBig.ok === false && String(keyBig.error || "").includes("64 KB"), keyBig);
    const encPkcs8 = normalizeLocalSendPrivateKeyInput("-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIB\n-----END ENCRYPTED PRIVATE KEY-----");
    rec("encrypted_pkcs8_rejected", encPkcs8.ok === false && String(encPkcs8.error || "").includes("加密"), encPkcs8);
    const encLegacy = normalizeLocalSendPrivateKeyInput("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0011223344556677\nMIIB\n-----END RSA PRIVATE KEY-----");
    rec("encrypted_legacy_rejected", encLegacy.ok === false && String(encLegacy.error || "").includes("加密"), encLegacy);
    const pubAsKey = normalizeLocalSendPrivateKeyInput("-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----");
    rec("public_key_rejected_as_private", pubAsKey.ok === false && String(pubAsKey.error || "").includes("PRIVATE KEY"), pubAsKey);
    const brokenBlock = normalizeLocalSendPrivateKeyInput("-----BEGIN PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----");
    rec("mismatched_pem_block_rejected", brokenBlock.ok === false && String(brokenBlock.error || "").includes("PRIVATE KEY"), brokenBlock);

    const req = getNativeRequire();
    const crypto = req?.("crypto");
    const hasCrypto = !!crypto?.X509Certificate && typeof crypto.createPrivateKey === "function";
    if (!hasCrypto) {
        const noCrypto = validateCustomLocalSendIdentity(
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
            "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
        );
        rec("crypto_unavailable_reported", noCrypto.ok === false && noCrypto.checks.some(c => c.id === "crypto" && c.status === "fail"), {ok: noCrypto.ok, error: noCrypto.error});
        return {ok: checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node crypto，仅执行纯输入校验断言"};
    }

    const g1 = generateLocalSendIdentity();
    const g2 = generateLocalSendIdentity();
    const vOk = validateCustomLocalSendIdentity(g1.certPem, g1.keyPem);
    rec("valid_identity_passes_with_checks", vOk.ok === true && vOk.fingerprint === g1.fingerprint
        && vOk.checks.length >= 8 && vOk.checks.every(c => c.status !== "fail")
        && vOk.certAlgorithm === "RSA" && vOk.keyAlgorithm === "RSA",
        {ok: vOk.ok, fpMatch: vOk.fingerprint === g1.fingerprint, certAlg: vOk.certAlgorithm, keyAlg: vOk.keyAlgorithm, checks: vOk.checks.map(c => `${c.id}:${c.status}`)});
    const vMismatch = validateCustomLocalSendIdentity(g1.certPem, g2.keyPem);
    rec("mismatched_key_rejected", vMismatch.ok === false && String(vMismatch.error || "").includes("不匹配")
        && vMismatch.checks.some(c => c.id === "keyMatch" && c.status === "fail"),
        {ok: vMismatch.ok, error: vMismatch.error, checks: vMismatch.checks.filter(c => c.id === "keyMatch")});
    let ecKeyPem = "";
    try {
        ecKeyPem = String(crypto.generateKeyPairSync("ec", {namedCurve: "prime256v1"}).privateKey.export({type: "pkcs8", format: "pem"}));
    } catch { /* 环境不支持 EC 密钥生成 */ }
    if (ecKeyPem) {
        const vAlg = validateCustomLocalSendIdentity(g1.certPem, ecKeyPem);
        rec("algorithm_mismatch_rejected", vAlg.ok === false && String(vAlg.error || "").includes("算法不匹配")
            && vAlg.checks.some(c => c.id === "keyAlgorithm" && c.status === "fail"),
            {ok: vAlg.ok, error: vAlg.error, checks: vAlg.checks.filter(c => c.id === "keyAlgorithm")});
    } else {
        rec("algorithm_mismatch_rejected", true, "skip: EC key generation unavailable");
    }
    let encryptedPem = "";
    try {
        encryptedPem = String(crypto.generateKeyPairSync("rsa", {
            modulusLength: 1024,
            privateKeyEncoding: {type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "syfe-test"},
        }).privateKey);
    } catch { /* 环境不支持加密私钥导出 */ }
    if (encryptedPem) {
        const vEnc = validateCustomLocalSendIdentity(g1.certPem, encryptedPem);
        rec("encrypted_real_key_rejected", vEnc.ok === false
            && vEnc.checks.some(c => c.id === "keyEncrypted" && c.status === "fail"),
            {ok: vEnc.ok, error: vEnc.error, checks: vEnc.checks.filter(c => c.id === "keyEncrypted" || c.id === "keyFormat")});
    } else {
        rec("encrypted_real_key_rejected", true, "skip: encrypted key export unavailable");
    }

    // 用内存假插件验证应用、指纹核验与失败回滚（persist:false，不写真实配置）。
    const prevConfig = {...(plugin?.config || {})};
    const fake: any = {
        config: {
            ...prevConfig,
            [LS_CUSTOM_CERT_KEY]: "",
            [LS_CUSTOM_KEY_KEY]: "",
            [LS_CUSTOM_FP_KEY]: "",
            [LS_TLS_CERT_KEY]: g1.certPem,
            [LS_TLS_KEY_KEY]: g1.keyPem,
            [LS_TLS_FP_KEY]: g1.fingerprint,
        },
    };
    try {
        resetLocalSendIdentityCacheForTest();
        const autoBefore = getLocalSendIdentity(fake);
        rec("fake_initial_auto_identity", autoBefore?.fingerprint === g1.fingerprint && autoBefore.custom !== true, {fpMatch: autoBefore?.fingerprint === g1.fingerprint, custom: autoBefore?.custom});
        const badApply = await applyCustomLocalSendIdentity(fake, g1.certPem, g2.keyPem, {persist: false});
        rec("invalid_apply_keeps_previous_identity", badApply.ok === false
            && fake.config[LS_CUSTOM_CERT_KEY] === "" && getLocalSendIdentity(fake)?.fingerprint === g1.fingerprint,
            {ok: badApply.ok, error: badApply.error});
        const applied = await applyCustomLocalSendIdentity(fake, g2.certPem, g2.keyPem, {persist: false});
        const verified = verifyLocalSendIdentityApplied(fake, g2.fingerprint);
        rec("apply_and_verify_custom_identity", applied.ok === true && verified.ok === true
            && fake.config[LS_TLS_FP_KEY] === g2.fingerprint
            && getLocalSendIdentity(fake)?.fingerprint === g2.fingerprint && getLocalSendIdentity(fake)?.custom === true,
            {applied: applied.ok, verified: verified.ok, error: verified.error});
        // 模拟证书/私钥在加载时失效或服务端回退：核验应识别并恢复上一份自动证书。
        fake.config[LS_CUSTOM_KEY_KEY] = g1.keyPem;
        const verifyRejected = verifyLocalSendIdentityApplied(fake, g2.fingerprint);
        rec("fallback_detected_by_verify", verifyRejected.ok === false && !!verifyRejected.error, verifyRejected);
        const ensured = await ensureLocalSendIdentityApplied(fake, g2.fingerprint, {persist: false});
        const afterRollback = getLocalSendIdentity(fake);
        rec("rollback_restores_previous_identity", ensured.ok === false && ensured.rolledBack === true
            && ensured.fingerprint === g1.fingerprint
            && fake.config[LS_CUSTOM_CERT_KEY] === "" && fake.config[LS_CUSTOM_KEY_KEY] === ""
            && fake.config[LS_TLS_FP_KEY] === g1.fingerprint
            && afterRollback?.fingerprint === g1.fingerprint && afterRollback?.custom !== true,
            {ensured, fpMatch: afterRollback?.fingerprint === g1.fingerprint, custom: afterRollback?.custom, customCertBlank: fake.config[LS_CUSTOM_CERT_KEY] === ""});
        // 服务端重启失败（forceReason）同样应回滚到上一份证书身份。
        const applied2 = await applyCustomLocalSendIdentity(fake, g2.certPem, g2.keyPem, {persist: false});
        const ensured2 = await ensureLocalSendIdentityApplied(fake, g2.fingerprint, {persist: false, forceReason: "HTTPS 互传旁路启动失败"});
        rec("restart_failure_rolls_back", applied2.ok === true && ensured2.ok === false && ensured2.rolledBack === true
            && fake.config[LS_CUSTOM_CERT_KEY] === "" && getLocalSendIdentity(fake)?.fingerprint === g1.fingerprint,
            ensured2);
        // 正常核验通过后应清理快照，后续无待回滚变更。
        const applied3 = await applyCustomLocalSendIdentity(fake, g2.certPem, g2.keyPem, {persist: false});
        const ensured3 = await ensureLocalSendIdentityApplied(fake, g2.fingerprint, {persist: false});
        const rollbackAfterCommit = await rollbackLocalSendIdentityApply(fake, {persist: false});
        rec("successful_verify_commits_snapshot", applied3.ok === true && ensured3.ok === true
            && fake.config[LS_CUSTOM_CERT_KEY] === g2.certPem && rollbackAfterCommit.ok === false,
            {ensured: ensured3.ok, rollbackAfterCommit: rollbackAfterCommit.ok});
    } finally {
        // 恢复模块级证书缓存为真实插件当前身份，避免污染运行态。
        resetLocalSendIdentityCacheForTest();
        try { getLocalSendIdentity(plugin); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: "desktop",
        checks,
        checksPassed: checks.filter(c => c.pass).length,
        checksTotal: checks.length,
    };
}

/** 0.6.599 自检：拒绝 Android 无法连接的证书公钥类型（参考 Syncthing Android 95c05aa5）。
 *  桌面端生成真实 RSA / EC P-256 / P-384 / EC P-521 / Ed25519 / Ed448 自签证书走完整校验与应用路径；
 *  移动端无 Node crypto 时执行纯公钥类型兼容判定断言并报告跳过原生加密实测。 */
export async function lanTempCustomCertKeyType0599ForTest(plugin?: any): Promise<any> {
    const checks: {name: string; pass: boolean; detail?: string}[] = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        let text = "";
        if (detail !== undefined) {
            try { text = typeof detail === "string" ? detail : JSON.stringify(detail); } catch { text = String(detail); }
        }
        checks.push({name, pass, ...(text ? {detail: text.slice(0, 460)} : {})});
    };
    const rsaPure = evaluateLocalSendHttpsKeyCompatibility("rsa", {modulusLength: 2048});
    rec("rsa_classified_supported", rsaPure.supported === true && rsaPure.label === "RSA-2048", rsaPure);
    const p256Pure = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "prime256v1"});
    rec("ec_p256_classified_supported", p256Pure.supported === true && p256Pure.label === "EC P-256", p256Pure);
    const p384Pure = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "secp384r1"});
    rec("ec_p384_classified_supported", p384Pure.supported === true && p384Pure.label === "EC P-384", p384Pure);
    const aliasA = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "secp256r1"});
    const aliasB = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "P-384"});
    const aliasOid = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "1.2.840.10045.3.1.7"});
    rec("ec_curve_aliases_classified_supported", aliasA.supported && aliasA.label === "EC P-256"
        && aliasB.supported && aliasB.label === "EC P-384"
        && aliasOid.supported && aliasOid.label === "EC P-256", {aliasA, aliasB, aliasOid});
    const p521Pure = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "secp521r1"});
    rec("ec_p521_classified_rejected", p521Pure.supported === false && p521Pure.label === "EC P-521"
        && String(p521Pure.reason || "").includes("仅支持 RSA 与 EC P-256/P-384"), p521Pure);
    const k1Pure = evaluateLocalSendHttpsKeyCompatibility("ec", {namedCurve: "secp256k1"});
    rec("ec_secp256k1_classified_rejected", k1Pure.supported === false && k1Pure.label === "EC secp256k1"
        && String(k1Pure.reason || "").includes("仅支持 RSA 与 EC P-256/P-384"), k1Pure);
    const edPure = evaluateLocalSendHttpsKeyCompatibility("ed25519", {});
    rec("ed25519_classified_rejected", edPure.supported === false && edPure.label === "Ed25519"
        && String(edPure.reason || "").includes("Android 客户端无法连接"), edPure);
    const ed448Pure = evaluateLocalSendHttpsKeyCompatibility("ed448", {});
    rec("ed448_classified_rejected", ed448Pure.supported === false && ed448Pure.label === "Ed448"
        && String(ed448Pure.reason || "").includes("Android 客户端无法连接"), ed448Pure);
    const unknownPure = evaluateLocalSendHttpsKeyCompatibility("ec", {});
    const dsaPure = evaluateLocalSendHttpsKeyCompatibility("dsa", {});
    rec("missing_curve_and_unsupported_alg_rejected", unknownPure.supported === false
        && unknownPure.label.includes("未知曲线") && dsaPure.supported === false && dsaPure.label === "DSA",
        {unknownPure, dsaPure});

    const req = getNativeRequire();
    const crypto = req?.("crypto");
    const hasNativeCrypto = !!crypto?.X509Certificate && typeof crypto.createPrivateKey === "function"
        && typeof crypto.generateKeyPairSync === "function" && typeof crypto.sign === "function";
    if (!hasNativeCrypto) {
        rec("native_crypto_skipped_report", true, "移动端无 Node crypto，仅执行纯公钥类型兼容判定断言");
        return {
            ok: checks.every(c => c.pass),
            platform: "mobile",
            skipped: false,
            cryptoSkipped: true,
            cryptoChecks: 0,
            checks,
            checksPassed: checks.filter(c => c.pass).length,
            checksTotal: checks.length,
        };
    }

    const buildTestSelfSignedCert = (
        keyType: string,
        options: any,
        signatureOid: number[],
        digest: any,
        paramsNull: boolean,
    ): {certPem: string; keyPem: string; fingerprint: string} => {
        const {publicKey, privateKey} = crypto.generateKeyPairSync(keyType, options);
        const spkiDer: Buffer = publicKey.export({type: "spki", format: "der"});
        const algId = paramsNull
            ? lsDerAlgId(Buffer.from(signatureOid))
            : lsDerSeq(lsDerOid(Buffer.from(signatureOid)));
        const cnOid = Buffer.from([0x55, 0x04, 0x03]);
        const name = lsDerSeq(lsDerSet(lsDerSeq(lsDerOid(cnOid), lsDerTlv(0x0c, Buffer.from("LocalSend User", "utf8")))));
        const validity = lsDerSeq(
            lsDerTlv(0x17, Buffer.from("750101000000Z", "ascii")),
            lsDerTlv(0x18, Buffer.from("40960101000000Z", "ascii")),
        );
        const tbs = lsDerSeq(
            lsDerTlv(0xa0, lsDerInteger(Buffer.from([2]))),
            lsDerInteger(crypto.randomBytes(16)),
            algId,
            name,
            validity,
            name,
            spkiDer,
        );
        const sig: Buffer = crypto.sign(digest, tbs, privateKey);
        const certDer = lsDerSeq(tbs, algId, lsDerTlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
        const keyPem = String(privateKey.export({type: "pkcs8", format: "pem"}));
        const certPem = lsDerPem(certDer, "CERTIFICATE");
        const fingerprint = crypto.createHash("sha256").update(certDer).digest("hex").toUpperCase();
        return {certPem, keyPem, fingerprint};
    };
    const generateReal = (
        label: string,
        fn: () => {certPem: string; keyPem: string; fingerprint: string},
    ): {ok: boolean; id?: {certPem: string; keyPem: string; fingerprint: string}; error?: string} => {
        try {
            return {ok: true, id: fn()};
        } catch (e) {
            return {ok: false, error: `${label}: ${String((e as Error)?.message || e).slice(0, 180)}`};
        }
    };

    let rsaId: {certPem: string; keyPem: string; fingerprint: string} | null = null;
    try {
        rsaId = generateLocalSendIdentity();
        const vRsa = validateCustomLocalSendIdentity(rsaId.certPem, rsaId.keyPem);
        const keyType = vRsa.checks.find(c => c.id === "keyType");
        rec("rsa_real_cert_keytype_pass", vRsa.ok === true && vRsa.checks.length === 9
            && keyType?.status === "pass" && /RSA/.test(keyType.message),
            {ok: vRsa.ok, error: vRsa.error, keyType, checks: vRsa.checks.map(c => `${c.id}:${c.status}`)});
    } catch (e) {
        rec("rsa_real_cert_keytype_pass", false, String((e as Error)?.message || e));
    }

    const ecP256 = generateReal("EC P-256", () => buildTestSelfSignedCert(
        "ec", {namedCurve: "prime256v1"},
        [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02], "sha256", false,
    ));
    const ecP384 = generateReal("EC P-384", () => buildTestSelfSignedCert(
        "ec", {namedCurve: "secp384r1"},
        [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03], "sha384", false,
    ));
    const ecP521 = generateReal("EC P-521", () => buildTestSelfSignedCert(
        "ec", {namedCurve: "secp521r1"},
        [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04], "sha512", false,
    ));
    const ed25519 = generateReal("Ed25519", () => buildTestSelfSignedCert(
        "ed25519", {}, [0x2b, 0x65, 0x70], null, false,
    ));
    const ed448 = generateReal("Ed448", () => buildTestSelfSignedCert(
        "ed448", {}, [0x2b, 0x65, 0x71], null, false,
    ));

    if (ecP256.ok && ecP256.id) {
        const v = validateCustomLocalSendIdentity(ecP256.id.certPem, ecP256.id.keyPem);
        const keyType = v.checks.find(c => c.id === "keyType");
        rec("ec_p256_real_cert_accepted", v.ok === true && v.certAlgorithm === "EC"
            && keyType?.status === "pass" && /EC P-256/.test(keyType.message),
            {ok: v.ok, error: v.error, keyType, checks: v.checks.map(c => `${c.id}:${c.status}`)});
    } else {
        rec("ec_p256_real_cert_accepted", true, `skip: ${ecP256.error || "EC P-256 generation unavailable"}`);
    }
    if (ecP384.ok && ecP384.id) {
        const v = validateCustomLocalSendIdentity(ecP384.id.certPem, ecP384.id.keyPem);
        const keyType = v.checks.find(c => c.id === "keyType");
        rec("ec_p384_real_cert_accepted", v.ok === true && v.certAlgorithm === "EC"
            && keyType?.status === "pass" && /EC P-384/.test(keyType.message),
            {ok: v.ok, error: v.error, keyType, checks: v.checks.map(c => `${c.id}:${c.status}`)});
    } else {
        rec("ec_p384_real_cert_accepted", true, `skip: ${ecP384.error || "EC P-384 generation unavailable"}`);
    }
    if (ecP521.ok && ecP521.id) {
        const v = validateCustomLocalSendIdentity(ecP521.id.certPem, ecP521.id.keyPem);
        const keyType = v.checks.find(c => c.id === "keyType");
        const keyAlg = v.checks.find(c => c.id === "keyAlgorithm");
        rec("ec_p521_real_cert_rejected", v.ok === false
            && keyAlg?.status === "pass" && keyType?.status === "fail"
            && /P-521/.test(keyType.message)
            && String(v.error || "").includes("仅支持 RSA 与 EC P-256/P-384"),
            {ok: v.ok, error: v.error, keyAlg, keyType, checks: v.checks.map(c => `${c.id}:${c.status}`)});
    } else {
        rec("ec_p521_real_cert_rejected", true, `skip: ${ecP521.error || "EC P-521 generation unavailable"}`);
    }
    if (ed25519.ok && ed25519.id) {
        const v = validateCustomLocalSendIdentity(ed25519.id.certPem, ed25519.id.keyPem);
        const keyType = v.checks.find(c => c.id === "keyType");
        const keyAlg = v.checks.find(c => c.id === "keyAlgorithm");
        rec("ed25519_real_cert_rejected", v.ok === false
            && keyAlg?.status === "pass" && keyType?.status === "fail"
            && /Ed25519/.test(keyType.message)
            && String(v.error || "").includes("Android 客户端无法连接"),
            {ok: v.ok, error: v.error, keyAlg, keyType, checks: v.checks.map(c => `${c.id}:${c.status}`)});
    } else {
        rec("ed25519_real_cert_rejected", true, `skip: ${ed25519.error || "Ed25519 generation unavailable"}`);
    }
    if (ed448.ok && ed448.id) {
        const v = validateCustomLocalSendIdentity(ed448.id.certPem, ed448.id.keyPem);
        const keyType = v.checks.find(c => c.id === "keyType");
        rec("ed448_real_cert_rejected", v.ok === false && keyType?.status === "fail"
            && /Ed448/.test(keyType.message) && String(v.error || "").includes("Android 客户端无法连接"),
            {ok: v.ok, error: v.error, keyType, checks: v.checks.map(c => `${c.id}:${c.status}`)});
    } else {
        rec("ed448_real_cert_rejected", true, `skip: ${ed448.error || "Ed448 generation unavailable"}`);
    }

    const rejectId = (ecP521.ok && ecP521.id) ? ecP521.id : (ed25519.ok && ed25519.id ? ed25519.id : null);
    const prevConfig = {...(plugin?.config || {})};
    const fakeReject: any = {
        config: {
            ...prevConfig,
            [LS_CUSTOM_CERT_KEY]: "keep-custom-cert",
            [LS_CUSTOM_KEY_KEY]: "keep-custom-key",
            [LS_CUSTOM_FP_KEY]: "KEEP-CUSTOM-FP",
            [LS_TLS_CERT_KEY]: rsaId?.certPem || "",
            [LS_TLS_KEY_KEY]: rsaId?.keyPem || "",
            [LS_TLS_FP_KEY]: rsaId?.fingerprint || "KEEP-TLS-FP",
        },
    };
    try {
        resetLocalSendIdentityCacheForTest();
        if (rejectId) {
            const applyBad = await applyCustomLocalSendIdentity(fakeReject, rejectId.certPem, rejectId.keyPem, {persist: false});
            rec("incompatible_apply_rejected_keeps_config", applyBad.ok === false
                && fakeReject.config[LS_CUSTOM_CERT_KEY] === "keep-custom-cert"
                && fakeReject.config[LS_CUSTOM_KEY_KEY] === "keep-custom-key"
                && fakeReject.config[LS_CUSTOM_FP_KEY] === "KEEP-CUSTOM-FP"
                && fakeReject.config[LS_TLS_FP_KEY] === (rsaId?.fingerprint || "KEEP-TLS-FP")
                && String(applyBad.error || "").includes("仅支持 RSA 与 EC P-256/P-384"),
                {ok: applyBad.ok, error: applyBad.error});
        } else {
            rec("incompatible_apply_rejected_keeps_config", true, "skip: incompatible cert generation unavailable");
        }
        if (rejectId) {
            resetLocalSendIdentityCacheForTest();
            const fakeStored: any = {
                config: {
                    ...prevConfig,
                    [LS_CUSTOM_CERT_KEY]: rejectId.certPem,
                    [LS_CUSTOM_KEY_KEY]: rejectId.keyPem,
                    [LS_CUSTOM_FP_KEY]: rejectId.fingerprint,
                    [LS_TLS_CERT_KEY]: "",
                    [LS_TLS_KEY_KEY]: "",
                    [LS_TLS_FP_KEY]: "",
                },
            };
            const fallback = getLocalSendIdentity(fakeStored);
            const details = getLocalSendIdentityDetails(fakeStored);
            rec("incompatible_stored_identity_falls_back", !!fallback && fallback.custom !== true
                && fallback.fingerprint !== rejectId.fingerprint
                && details?.custom === false
                && /仅支持 RSA 与 EC P-256\/P-384/.test(String(details?.customError || "")),
                {fallbackFp: fallback?.fingerprint?.slice(0, 16), custom: fallback?.custom, customError: details?.customError});
        } else {
            rec("incompatible_stored_identity_falls_back", true, "skip: incompatible cert generation unavailable");
        }
    } finally {
        resetLocalSendIdentityCacheForTest();
        try { getLocalSendIdentity(plugin); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.every(c => c.pass),
        platform: "desktop",
        skipped: false,
        cryptoSkipped: false,
        cryptoChecks: checks.filter(c => !c.name.endsWith("_classified_supported") && !c.name.endsWith("_classified_rejected")
            && c.name !== "ec_curve_aliases_classified_supported" && c.name !== "missing_curve_and_unsupported_alg_rejected").length,
        checks,
        checksPassed: checks.filter(c => c.pass).length,
        checksTotal: checks.length,
    };
}

export function resetLocalSendIdentityCacheForTest(): void {
    lsIdentityShared.cache = null;
    lsIdentityShared.pending = null;
    lsIdentityShared.epoch++;
    lsIdentityShared.mutationEpoch++;
    lsIdentityShared.custom = false;
    lsIdentityShared.customError = "";
    lsIdentityShared.rollback = null;
}

export interface LocalSendIdentityDetails {
    fingerprint: string;
    certPem: string;
    publicKeyPem: string;
    subject: string;
    issuer: string;
    validFrom: string;
    validTo: string;
    serialNumber: string;
    publicKeyType: string;
    httpsEnabled: boolean;
    configuredPort: number;
    httpsPort: number;
    httpsError: string;
    /** 当前生效身份是否来自用户导入的自定义证书 */
    custom: boolean;
    /** 配置中是否填写了自定义证书与私钥（即使校验失败） */
    customConfigured: boolean;
    /** 自定义证书校验失败并回退自动生成时的原因 */
    customError: string;
}

/** 把已读取的本机证书身份组装为展示详情（不包含私钥字段）。 */
function buildLocalSendIdentityDetails(
    pl: any,
    identity: {certPem: string; fingerprint: string; custom?: boolean},
): LocalSendIdentityDetails {
    const ep = getLocalSendHttpsEndpoint();
    const cfg = pl?.config || {};
    const details: LocalSendIdentityDetails = {
        fingerprint: identity.fingerprint,
        certPem: identity.certPem,
        publicKeyPem: "",
        subject: "",
        issuer: "",
        validFrom: "",
        validTo: "",
        serialNumber: "",
        publicKeyType: "",
        httpsEnabled: cfg.lanTempLocalSendHttps !== false,
        configuredPort: normalizeLocalSendHttpsPort(cfg.lanTempLocalSendHttpsPort),
        httpsPort: ep.port,
        httpsError: ep.error || "",
        custom: identity.custom === true || lsIdentityShared.custom,
        customConfigured: !!(String(cfg[LS_CUSTOM_CERT_KEY] || "").trim() && String(cfg[LS_CUSTOM_KEY_KEY] || "").trim()),
        customError: lsIdentityShared.customError || "",
    };
    try {
        const req = getNativeRequire();
        const crypto = req?.("crypto");
        if (crypto?.X509Certificate) {
            const x509 = new crypto.X509Certificate(identity.certPem);
            const neutralBrand = (v: unknown): string => String(v || "").replace(/LocalSend\s*User/gi, "局域网互传用户").replace(/LocalSend/gi, "局域网互传");
            details.subject = neutralBrand(x509.subject);
            details.issuer = neutralBrand(x509.issuer);
            details.validFrom = String(x509.validFrom || "");
            details.validTo = String(x509.validTo || "");
            details.serialNumber = String(x509.serialNumber || "");
            try {
                const pub = x509.publicKey?.export?.({type: "spki", format: "pem"});
                details.publicKeyPem = pub ? String(pub) : "";
            } catch { /* 公钥导出失败不影响证书展示 */ }
            try {
                details.publicKeyType = String(x509.publicKey?.asymmetricKeyType || "");
            } catch { /* 忽略 */ }
        }
    } catch { /* 证书详情解析失败时仍返回指纹与 PEM */ }
    return details;
}

/** 读取本机 LocalSend HTTPS 证书身份详情（同步兼容入口，供旧调用方/测试使用；不返回私钥）。 */
export function getLocalSendIdentityDetails(plugin?: any): LocalSendIdentityDetails | null {
    const pl = plugin || pluginRef;
    const identity = getLocalSendIdentity(pl);
    if (!identity) return null;
    return buildLocalSendIdentityDetails(pl, identity);
}

/**
 * 0.6.716：异步读取本机 LocalSend HTTPS 证书身份详情（供安全调试窗口、诊断报告与支持包使用）。
 * 缓存冷或 HTTPS 未启动时经 getLocalSendIdentityAsync 在 libuv 线程池生成 RSA 证书，避免阻塞界面/事件循环。
 */
export async function getLocalSendIdentityDetailsAsync(
    plugin?: any,
    deps?: {getIdentityAsync?: (plugin?: any) => Promise<{certPem: string; fingerprint: string; custom?: boolean} | null>},
): Promise<LocalSendIdentityDetails | null> {
    const pl = plugin || pluginRef;
    try {
        const loader = deps?.getIdentityAsync || getLocalSendIdentityAsync;
        const identity = await loader(pl);
        if (!identity) return null;
        return buildLocalSendIdentityDetails(pl, identity);
    } catch {
        return null;
    }
}

/** 0.6.716 自检：证书身份详情异步读取（不阻塞事件循环、配置字段与私钥隔离、失败安全回退）。 */
export async function lanSyncIdentityDetailsAsync0716ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const apiReady = typeof getLocalSendIdentityDetailsAsync === "function"
        && typeof getLocalSendIdentityDetails === "function"
        && typeof getLocalSendIdentityAsync === "function";
    rec("identity_details_async_api_ready", apiReady);
    const fp = "9".repeat(64);
    const certPem = "-----BEGIN CERTIFICATE-----\nFAKE-DETAILS-CERT\n-----END CERTIFICATE-----";
    const keyPem = "-----BEGIN PRIVATE KEY-----\nSECRET-DETAILS-KEY\n-----END PRIVATE KEY-----";
    const fake: any = {config: {
        lanTempLocalSendHttps: true,
        lanTempLocalSendHttpsPort: 53320,
        lanTempLocalSendCustomCert: certPem,
        lanTempLocalSendCustomKey: keyPem,
    }};
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    const t0 = performance.now();
    let details: any = null;
    try {
        details = await getLocalSendIdentityDetailsAsync(fake, {
            getIdentityAsync: async () => {
                await new Promise(resolve => setTimeout(resolve, 24));
                return {certPem, keyPem, fingerprint: fp, custom: true};
            },
        });
    } finally {
        clearInterval(timer);
    }
    const elapsedMs = performance.now() - t0;
    rec("details_async_nonblocking", !!details && elapsedMs >= 18 && ticks >= 2, {
        elapsedMs: Math.round(elapsedMs * 10) / 10, ticks,
    });
    const serialized = details ? JSON.stringify(details) : "";
    const configOk = !!details && details.fingerprint === fp
        && details.certPem === certPem
        && details.custom === true
        && details.customConfigured === true
        && details.httpsEnabled === true
        && details.configuredPort === 53320
        && !("keyPem" in details)
        && !serialized.includes("SECRET-DETAILS-KEY");
    rec("details_async_config_and_no_private_key", configOk, {
        fingerprint: details?.fingerprint, custom: details?.custom,
        customConfigured: details?.customConfigured, configuredPort: details?.configuredPort,
    });
    let rejectedResult: any = "not-called";
    try {
        rejectedResult = await getLocalSendIdentityDetailsAsync(fake, {
            getIdentityAsync: async () => { throw new Error("fake details failure"); },
        });
    } catch (e: any) {
        rejectedResult = "threw:" + String(e?.message || e);
    }
    rec("details_async_error_returns_null", rejectedResult === null, {result: rejectedResult});
    return {skipped: false, checks, ok: checks.every(c => c.ok)};
}

/** 重置本机 LocalSend HTTPS 证书身份：清除自定义证书并生成新的 RSA-2048 自签证书持久化（参考 LocalSend ResetSecurityContextAction）。 */
export async function resetLocalSendIdentity(plugin?: any): Promise<{ok: boolean; fingerprint?: string; error?: string}> {
    const pl = plugin || pluginRef;
    try {
        const mutation = ++lsIdentityShared.mutationEpoch;
        const mutationPlan = (phase: LanIdentityMutationPhase): LanIdentityMutationPlan => lanIdentityMutationPlan(mutation, lsIdentityShared.mutationEpoch, phase);
        if (!mutationPlan("begin").proceed) return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
        lsIdentityShared.epoch++;
        lsIdentityShared.pending = null;
        const next = {...(await generateLocalSendIdentityAsync()), custom: false};
        if (!mutationPlan("after-generate").proceed) {
            return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
        }
        lsIdentityShared.cache = next;
        lsIdentityShared.custom = false;
        lsIdentityShared.customError = "";
        lsIdentityShared.rollback = null;
        const cfg = pl?.config;
        if (cfg && typeof cfg === "object") {
            cfg[LS_TLS_CERT_KEY] = next.certPem;
            cfg[LS_TLS_KEY_KEY] = next.keyPem;
            cfg[LS_TLS_FP_KEY] = next.fingerprint;
            cfg[LS_CUSTOM_CERT_KEY] = "";
            cfg[LS_CUSTOM_KEY_KEY] = "";
            cfg[LS_CUSTOM_FP_KEY] = "";
            await persistLocalSendIdentityConfigAsync(pl, cfg);
        }
        if (!mutationPlan("after-save-ok").finish) {
            return {ok: false, error: "证书身份操作已被新的操作取代，请重试"};
        }
        return {ok: true, fingerprint: next.fingerprint};
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e).slice(0, 200)};
    }
}

/** 由局域网服务端在 LocalSend HTTPS 旁路监听成功后写入/停止时清零。 */
export function setLocalSendHttpsEndpoint(port: number, error = ""): void {
    const nextPort = Math.max(0, Math.round(Number(port) || 0));
    const nextError = String(error || "").slice(0, 200);
    const phase: LanLocalSendHttpsEndpointSharedPhase = nextPort > 0 ? "write-listening" : (nextError ? "write-stopped" : "write-clear");
    const plan = lanLocalSendHttpsEndpointSharedPlan(isLocalSendHttpsEndpointSharedValid(), phase);
    if (!plan.proceed) return;
    if (plan.setPort) lsHttpsEndpointShared.port = nextPort;
    if (plan.setError) lsHttpsEndpointShared.error = nextError;
    else if (plan.clearError) lsHttpsEndpointShared.error = "";
}

export function getLocalSendHttpsEndpoint(): {port: number; error: string} {
    const plan = lanLocalSendHttpsEndpointSharedPlan(isLocalSendHttpsEndpointSharedValid(), "read");
    return {
        port: plan.proceed && plan.readPort ? lsHttpsEndpointShared.port : 0,
        error: plan.proceed && plan.readError ? lsHttpsEndpointShared.error : "",
    };
}

export function normalizeLocalSendHttpsPort(raw: unknown): number {
    const n = Math.floor(Number(raw));
    return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : LS_HTTPS_DEFAULT_PORT;
}

export {LS_HTTPS_DEFAULT_PORT};

export interface LanDiscoverySettings {
    enabled: boolean;
    port: number;
    intervalSec: number;
    intervalMs: number;
    /** 在线设备超时秒（参考 LocalSend discoveryTimeout；默认 20，5~300） */
    timeoutSec: number;
    timeoutMs: number;
    /** 网卡白名单/黑名单（按整张网卡全部地址匹配；空白名单=不限制，黑名单命中即忽略） */
    interfaceWhitelist: string[];
    interfaceBlacklist: string[];
    /** IPv6 组播发现开关（参考 Syncthing LocalAnnMCAddr / lib/beacon/multicast.go） */
    multicastEnabled: boolean;
    multicastGroup: string;
    multicastPort: number;
    /** 生效的 [组播组]:端口 文本 */
    multicastAddr: string;
    /** 第三方局域网互传组播发现 IPv4 组地址（参考 LocalSend multicastGroup；默认 224.0.0.167） */
    localSendMulticastGroup: string;
}

/** 从 URL / host:port / 裸 IP 中提取主机名（去端口、方括号与 IPv6 zone）。 */
function extractLanHost(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (s.includes("://")) {
        try {
            s = new URL(s).hostname || "";
        } catch {
            return "";
        }
    } else if (s.startsWith("[")) {
        const end = s.indexOf("]");
        s = end > 0 ? s.slice(1, end) : "";
    } else if (s.split(":").length === 2) {
        const m = /^([^:]+):(\d+)$/.exec(s);
        if (m) s = m[1];
    }
    return s.replace(/^\[|\]$/g, "").replace(/%.+$/, "").trim().toLowerCase().replace(/\.$/, "");
}

type ParsedLanIp =
    | {family: 4; value: number}
    | {family: 6; words: number[]};

interface LanNetRule {
    family: 4 | 6;
    prefix: number;
    v4?: number;
    v6?: number[];
    text: string;
}

function parseIpv4Value(raw: string): number | null {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(raw || "").trim());
    if (!m) return null;
    const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    return ((nums[0] * 256 + nums[1]) * 256 + nums[2]) * 256 + nums[3];
}

function formatIpv4Value(value: number): string {
    const n = value >>> 0;
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

function parseIpv6Words(raw: string): number[] | null {
    let s = String(raw || "").trim().toLowerCase();
    if (!s || !s.includes(":")) return null;
    s = s.replace(/^\[|\]$/g, "").split("%")[0];
    const halves = s.split("::");
    if (halves.length > 2) return null;
    const parseHalf = (part: string): number[] | null => {
        if (!part) return [];
        const tokens = part.split(":");
        const out: number[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (!tok) return null;
            if (i === tokens.length - 1 && tok.includes(".")) {
                const v4 = parseIpv4Value(tok);
                if (v4 === null) return null;
                out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
                continue;
            }
            if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
            out.push(parseInt(tok, 16));
        }
        return out;
    };
    const head = parseHalf(halves[0]);
    if (!head) return null;
    const tail = halves.length === 2 ? parseHalf(halves[1]) : [];
    if (!tail) return null;
    if (halves.length === 1) {
        return head.length === 8 ? head : null;
    }
    if (head.length + tail.length >= 8) return null;
    const zeros = new Array(8 - head.length - tail.length).fill(0);
    return [...head, ...zeros, ...tail];
}

function formatIpv6Words(words: number[]): string {
    const hex = words.map(w => (w & 0xffff).toString(16));
    let bestStart = -1;
    let bestLen = 1;
    for (let i = 0; i < hex.length;) {
        if (hex[i] !== "0") { i++; continue; }
        let j = i;
        while (j < hex.length && hex[j] === "0") j++;
        if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
        i = j;
    }
    if (bestStart < 0) return hex.join(":");
    const before = hex.slice(0, bestStart).join(":");
    const after = hex.slice(bestStart + bestLen).join(":");
    return `${before}::${after}`;
}

function parseLanIp(raw: string): ParsedLanIp | null {
    const text = String(raw || "").trim().replace(/^\[|\]$/g, "").split("%")[0];
    if (!text) return null;
    const v4 = parseIpv4Value(text);
    if (v4 !== null) return {family: 4, value: v4};
    if (text.includes(":")) {
        const words = parseIpv6Words(text);
        if (words) return {family: 6, words};
    }
    return null;
}

function ipv4Mask(prefix: number): number {
    if (prefix <= 0) return 0;
    if (prefix >= 32) return 0xffffffff;
    return (0xffffffff << (32 - prefix)) >>> 0;
}

function ipv6Masked(words: number[], prefix: number): number[] {
    return words.map((word, index) => {
        const bits = prefix - index * 16;
        if (bits <= 0) return 0;
        if (bits >= 16) return word & 0xffff;
        const mask = (0xffff << (16 - bits)) & 0xffff;
        return word & mask;
    });
}

function ipv6MaskPrefix(words: number[]): number {
    let prefix = 0;
    for (const raw of words) {
        const word = raw & 0xffff;
        if (word === 0xffff) { prefix += 16; continue; }
        for (let bit = 15; bit >= 0; bit--) {
            if ((word & (1 << bit)) !== 0) prefix++;
            else return prefix;
        }
    }
    return prefix;
}

function ruleFromLanText(rawEntry: string): LanNetRule | null {
    let text = String(rawEntry || "").trim().toLowerCase();
    if (!text) return null;
    text = text.replace(/^\[([^\]]+)\](?=\/|$)/, "$1");
    const slash = text.lastIndexOf("/");
    const addrText = slash >= 0 ? text.slice(0, slash) : text;
    const ip = parseLanIp(addrText);
    if (!ip) return null;
    const maxPrefix = ip.family === 4 ? 32 : 128;
    let prefix = maxPrefix;
    if (slash >= 0) {
        const prefixText = text.slice(slash + 1).trim();
        if (!/^\d+$/.test(prefixText)) return null;
        const n = Number(prefixText);
        if (!Number.isInteger(n) || n < 0 || n > maxPrefix) return null;
        prefix = n;
    }
    if (ip.family === 4) {
        const network = (ip.value & ipv4Mask(prefix)) >>> 0;
        return {family: 4, prefix, v4: network, text: `${formatIpv4Value(network)}/${prefix}`};
    }
    const masked = ipv6Masked(ip.words, prefix);
    return {family: 6, prefix, v6: masked, text: `${formatIpv6Words(masked)}/${prefix}`};
}

/** 解析并规范化「始终视为局域网的网段」（参考 Syncthing AlwaysLocalNets，支持 IP / IPv4 CIDR / IPv6 CIDR，逗号或换行分隔）。 */
export function normalizeLanAlwaysLocalNets(raw: unknown): string[] {
    const list: string[] = Array.isArray(raw)
        ? raw.map(v => String(v || ""))
        : String(raw ?? "").split(/[\s,;，；]+/);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const rule = ruleFromLanText(item);
        if (!rule) continue;
        const key = `${rule.family}:${rule.prefix}:${rule.family === 4 ? rule.v4 : (rule.v6 || []).join(".")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(rule.text);
    }
    return out;
}

function parseAlwaysLocalRules(raw: unknown): LanNetRule[] {
    const list = normalizeLanAlwaysLocalNets(raw);
    const out: LanNetRule[] = [];
    for (const item of list) {
        const rule = ruleFromLanText(item);
        if (rule) out.push(rule);
    }
    return out;
}

/**
 * 0.6.1136：本机网段规则缓存共享运行时生命周期计划。
 * 本机网卡网段规则集合与时间戳提升到全局运行时；热更新后新旧 bundle 共用同一份本机网段缓存，有效期内命中直接复用共享规则集合不重复枚举网卡，过期或缺失才重新枚举本机网卡并提交共享规则集合与时间戳，避免跨 bundle 各自持有旧网段快照导致本机/局域网判断与网段规则判断不一致。
 */
export type LanLocalNetsCacheSharedPhase = "init-existing" | "init-new" | "cache-hit" | "cache-miss" | "commit";
export interface LanLocalNetsCacheSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    useSharedCache: boolean;
    probeInterfaces: boolean;
    commitRules: boolean;
}
export function lanLocalNetsCacheSharedLifecyclePlan(sharedValid: boolean, needRefresh: boolean, phase: LanLocalNetsCacheSharedPhase): LanLocalNetsCacheSharedPlan {
    const off: LanLocalNetsCacheSharedPlan = {proceed: false, reuseShared: false, createShared: false, useSharedCache: false, probeInterfaces: false, commitRules: false};
    const known: LanLocalNetsCacheSharedPhase[] = ["init-existing", "init-new", "cache-hit", "cache-miss", "commit"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "cache-hit") return needRefresh === false ? {...off, proceed: true, useSharedCache: true} : off;
    if (phase === "cache-miss") return needRefresh === true ? {...off, proceed: true, probeInterfaces: true} : off;
    return {...off, proceed: true, commitRules: true};
}
export function lanLocalNetsCacheSharedLifecycle1136ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLocalNetsCacheSharedLifecyclePlan;
    const initOld = p(true, false, "init-existing");
    const initOldMissing = p(false, false, "init-existing");
    const initNew = p(false, true, "init-new");
    const initNewExisting = p(true, true, "init-new");
    const hit = p(true, false, "cache-hit");
    const hitExpired = p(true, true, "cache-hit");
    const miss = p(true, true, "cache-miss");
    const missFresh = p(true, false, "cache-miss");
    const commit = p(true, true, "commit");
    const invalidHit = p(false, false, "cache-hit");
    const invalidMiss = p(false, true, "cache-miss");
    const unknown = p(true, true, "unknown" as LanLocalNetsCacheSharedPhase);
    const off = (x: LanLocalNetsCacheSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.useSharedCache === false && x.probeInterfaces === false && x.commitRules === false;
    const checks = [
        {name: "初始化发现已有有效共享本机网段缓存运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享本机网段缓存运行时创建共享缓存槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "有效期内命中共享本机网段缓存直接复用，不重复枚举网卡", pass: hit.proceed === true && hit.useSharedCache === true && hit.probeInterfaces === false && off(hitExpired)},
        {name: "过期或缺失时轮到探测允许重新枚举本机网卡生成最新网段规则", pass: miss.proceed === true && miss.probeInterfaces === true && miss.useSharedCache === false && off(missFresh)},
        {name: "本机网卡枚举完成后提交共享网段规则集合并替换缓存对象", pass: commit.proceed === true && commit.commitRules === true && commit.probeInterfaces === false && commit.useSharedCache === false},
        {name: "有效期内拒绝重新探测，已过期或缺失时拒绝命中旧缓存", pass: off(missFresh) && off(hitExpired) && hit.useSharedCache === true && miss.probeInterfaces === true},
        {name: "无效共享运行时拒绝命中缓存与重新探测", pass: off(invalidHit) && off(invalidMiss)},
        {name: "未知本机网段缓存共享阶段一律拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanLocalNetsSharedRuntimeState {
    cache: {at: number; rules: LanNetRule[]} | null;
}
const lanLocalNetsSharedFallback: LanLocalNetsSharedRuntimeState = {cache: null};
export function lanLocalNetsSharedRuntime(): LanLocalNetsSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanLocalNetsSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "cache" in existing);
        const init = lanLocalNetsCacheSharedLifecyclePlan(valid, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanLocalNetsSharedRuntimeState;
        if (init.createShared) {
            const created: LanLocalNetsSharedRuntimeState = {cache: null};
            g.__syfeLanLocalNetsSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanLocalNetsSharedFallback;
}

function localInterfaceLanRules(): LanNetRule[] {
    const rt = lanLocalNetsSharedRuntime();
    const now = Date.now();
    const needRefresh = !(rt.cache && rt.cache.at && now - rt.cache.at < 10000);
    const hit = lanLocalNetsCacheSharedLifecyclePlan(true, needRefresh, "cache-hit");
    if (hit.proceed && hit.useSharedCache && rt.cache) return rt.cache.rules;
    const miss = lanLocalNetsCacheSharedLifecyclePlan(true, needRefresh, "cache-miss");
    if (!miss.proceed || !miss.probeInterfaces) return rt.cache?.rules || [];
    const rules: LanNetRule[] = [];
    try {
        const req = getNativeRequire();
        const os = req?.("os");
        const nets = os?.networkInterfaces?.() || {};
        for (const [name, list] of Object.entries(nets)) {
            const entries = Array.isArray(list) ? list : [];
            if (!entries.length) continue;
            if (!describeLanInterfaceEligibility(name, entries).eligible) continue;
            for (const item of entries) {
                if (!item || item.internal) continue;
                const familyText = String(item.family || "");
                const isV6 = familyText === "IPv6" || familyText === "6" || Number(item.family) === 6;
                const address = String(item.address || "").split("%")[0];
                let prefix = isV6 ? -1 : -1;
                if (item.cidr) {
                    const slash = String(item.cidr).lastIndexOf("/");
                    if (slash >= 0) {
                        const n = Number(String(item.cidr).slice(slash + 1));
                        if (Number.isInteger(n)) prefix = n;
                    }
                }
                if (isV6) {
                    const words = parseIpv6Words(address);
                    if (!words) continue;
                    if (prefix < 0) {
                        const mask = parseIpv6Words(String(item.netmask || ""));
                        if (!mask) continue;
                        prefix = ipv6MaskPrefix(mask);
                    }
                    if (prefix < 0 || prefix > 128) continue;
                    const masked = ipv6Masked(words, prefix);
                    rules.push({family: 6, prefix, v6: masked, text: `${formatIpv6Words(masked)}/${prefix}`});
                } else {
                    const value = parseIpv4Value(address);
                    if (value === null) continue;
                    if (prefix < 0) {
                        const maskValue = parseIpv4Value(String(item.netmask || ""));
                        if (maskValue === null) continue;
                        const mask = maskValue >>> 0;
                        let bits = 0;
                        for (let bit = 31; bit >= 0; bit--) {
                            if ((mask & (1 << bit)) !== 0) bits++;
                            else break;
                        }
                        prefix = bits;
                    }
                    if (prefix < 0 || prefix > 32) continue;
                    const masked = (value & ipv4Mask(prefix)) >>> 0;
                    rules.push({family: 4, prefix, v4: masked, text: `${formatIpv4Value(masked)}/${prefix}`});
                }
            }
        }
    } catch {
        // 拿不到网卡信息时只按内建私有网段/额外网段判断
    }
    const commit = lanLocalNetsCacheSharedLifecyclePlan(true, needRefresh, "commit");
    if (commit.proceed && commit.commitRules) rt.cache = {at: now, rules};
    return rt.cache?.rules || rules;
}

function ipMatchesLanRule(ip: ParsedLanIp, rule: LanNetRule): boolean {
    if (ip.family !== rule.family) return false;
    if (ip.family === 4 && rule.v4 !== undefined) {
        return ((ip.value & ipv4Mask(rule.prefix)) >>> 0) === rule.v4;
    }
    if (ip.family === 6 && rule.v6) {
        const masked = ipv6Masked(ip.words, rule.prefix);
        return masked.every((word, index) => word === rule.v6![index]);
    }
    return false;
}

/** 规范化任务级「允许访问的远端网段」（参考 Syncthing DeviceConfiguration AllowedNetworks）。 */
export function normalizeLanAllowedRemoteNets(raw: unknown): string[] {
    return normalizeLanAlwaysLocalNets(raw);
}

/** 判断单个 IP 是否落在给定 IP/CIDR 列表内（仅匹配同地址族；IPv4 映射的 IPv6 按 IPv4 处理）。 */
export function isLanIpInNets(rawIp: string, rawNets: unknown): boolean {
    const rules = parseAlwaysLocalRules(rawNets);
    if (!rules.length) return true;
    let ip = parseLanIp(String(rawIp || "").trim());
    if (!ip) return false;
    if (ip.family === 6 && ip.words.slice(0, 5).every(w => w === 0) && ip.words[5] === 0xffff) {
        ip = {family: 4, value: ((ip.words[6] << 16) | ip.words[7]) >>> 0};
    }
    return rules.some(rule => ipMatchesLanRule(ip!, rule));
}

/** 判断字符串是否为 IP 字面量（IPv4/IPv6，忽略端口方括号与 %zone）。 */
export function isLanIpLiteral(raw: unknown): boolean {
    return !!parseLanIp(String(raw ?? "").trim());
}

function lanAllowedNetworkRuleTokens(raw: unknown): string[] {
    const out: string[] = [];
    const push = (value: unknown): void => {
        for (const item of String(value ?? "").split(/[\s,;，；]+/)) {
            const text = item.trim();
            if (text) out.push(text);
        }
    };
    if (Array.isArray(raw)) raw.forEach(push);
    else push(raw);
    return out;
}

function parseLanAllowedNetworkRuleList(raw: unknown): Array<{allow: boolean; text: string; rule: LanNetRule}> {
    const out: Array<{allow: boolean; text: string; rule: LanNetRule}> = [];
    const seen = new Set<string>();
    for (const token of lanAllowedNetworkRuleTokens(raw)) {
        let text = token.toLowerCase();
        let allow = true;
        if (text.startsWith("!")) {
            allow = false;
            text = text.slice(1).trim();
        }
        const rule = ruleFromLanText(text);
        if (!rule) continue;
        const key = `${allow ? "+" : "-"}${rule.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({allow, rule, text: `${allow ? "" : "!"}${rule.text}`});
        if (out.length >= 128) break;
    }
    return out;
}

/**
 * 规范化设备级允许网络规则（参考 Syncthing DeviceConfiguration.AllowedNetworks）：
 * 支持 CIDR/IP 与 ! 拒绝前缀；只保留可解析规则并规范化为网络地址/前缀，按原顺序去重。
 */
export function normalizeLanAllowedNetworkRules(raw: unknown): string[] {
    return parseLanAllowedNetworkRuleList(raw).map(item => item.text);
}

/**
 * 判断单个 IP 是否被设备级允许网络规则放行（参考 Syncthing connections.IsAllowedNetwork）：
 * 规则按顺序逐条匹配，首个命中的 CIDR 决定允许/拒绝；无规则 = 不限制；有规则但全部无效 = 拒绝（fail-closed）。
 */
export function lanAllowedNetworkRulesAllowIp(rawIp: string, rawRules: unknown): boolean {
    if (!lanAllowedNetworkRuleTokens(rawRules).length) return true;
    const rules = parseLanAllowedNetworkRuleList(rawRules);
    if (!rules.length) return false;
    let ip = parseLanIp(String(rawIp || "").trim());
    if (!ip) return false;
    if (ip.family === 6 && ip.words.slice(0, 5).every(w => w === 0) && ip.words[5] === 0xffff) {
        ip = {family: 4, value: ((ip.words[6] << 16) | ip.words[7]) >>> 0};
    }
    for (const item of rules) {
        if (ipMatchesLanRule(ip, item.rule)) return item.allow;
    }
    return false;
}

/**
 * 判断对端地址是否属于局域网/本机（参考 Syncthing connections.isLANHost）：
 * 环回、链路本地、私有网段、本机各网卡同网段地址、以及用户配置的 AlwaysLocalNets 视为 LAN。
 * 用于 LimitBandwidthInLan 关闭时跳过限速。
 */
export function isLanOrLocalHost(rawHostOrUrl: string, extraNets?: unknown): boolean {
    const host = extractLanHost(rawHostOrUrl);
    if (!host) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    let ip = parseLanIp(host);
    if (!ip) return false;
    if (ip.family === 6 && ip.words.slice(0, 5).every(w => w === 0) && ip.words[5] === 0xffff) {
        ip = {family: 4, value: ((ip.words[6] << 16) | ip.words[7]) >>> 0};
    }
    if (ip.family === 4) {
        const value = ip.value >>> 0;
        const a = value >>> 24;
        const b = (value >>> 16) & 255;
        if (a === 127 || a === 10) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 169 && b === 254) return true;
        // CGNAT / Tailscale 等 100.64.0.0/10 常见于同一虚拟局域网；Syncthing 会把本机同网段接口地址视为 LAN
        if (a === 100 && b >= 64 && b <= 127) return true;
    } else {
        const words = ip.words;
        if (words.every(w => w === 0) || (words.slice(0, 7).every(w => w === 0) && words[7] === 1)) return true;
        if ((words[0] & 0xffc0) === 0xfe80) return true;
        if ((words[0] & 0xfe00) === 0xfc00) return true;
    }
    const rules = [...localInterfaceLanRules(), ...parseAlwaysLocalRules(extraNets)];
    return rules.some(rule => ipMatchesLanRule(ip!, rule));
}

/** 规范化局域网发现端口（参考 Syncthing LocalAnnPort；非法/留空回退默认 39098）。 */
export function normalizeLanDiscoveryPort(raw: unknown): number {
    const n = typeof raw === "string" ? Number(String(raw).trim()) : Number(raw);
    if (!Number.isFinite(n)) return DISCOVERY_PORT;
    const port = Math.trunc(n);
    if (port < DISCOVERY_PORT_MIN || port > DISCOVERY_PORT_MAX) return DISCOVERY_PORT;
    return port;
}

/** 规范化局域网发现广播间隔秒（参考 Syncthing LocalAnnInterval；非法/留空回退默认 5 秒，范围 1~300）。 */
export function normalizeLanDiscoveryIntervalSec(raw: unknown): number {
    const n = typeof raw === "string" ? Number(String(raw).trim()) : Number(raw);
    if (!Number.isFinite(n)) return DISCOVERY_INTERVAL_DEFAULT_SEC;
    return Math.min(DISCOVERY_INTERVAL_MAX_SEC, Math.max(DISCOVERY_INTERVAL_MIN_SEC, Math.round(n)));
}

/** 规范化在线设备超时秒（参考 LocalSend discoveryTimeout；非法/留空回退默认 20 秒，范围 5~300）。 */
export function normalizeLanDiscoveryTimeoutSec(raw: unknown): number {
    const n = typeof raw === "string" ? Number(String(raw).trim()) : Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DISCOVERY_TIMEOUT_DEFAULT_SEC;
    return Math.min(DISCOVERY_TIMEOUT_MAX_SEC, Math.max(DISCOVERY_TIMEOUT_MIN_SEC, Math.round(n)));
}

function normalizeLanInterfaceFilterEntry(raw: unknown): string {
    let text = String(raw ?? "").trim().toLowerCase();
    if (!text) return "";
    if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1).trim();
    const percent = text.indexOf("%");
    if (percent >= 0) text = text.slice(0, percent);
    if (!text || /[\s,;，；]/.test(text)) return "";
    return text.slice(0, 128);
}

/**
 * 规范化网卡白名单/黑名单（参考 LocalSend networkWhitelist / networkBlacklist）：
 * 支持逗号、分号、换行或空白分隔；每条为 IP 地址或带 * 通配的网段（如 192.168.1.*），
 * 规范化小写并去重，最多 64 条。空数组表示不限制。
 */
export function normalizeLanDiscoveryInterfaceList(raw: unknown): string[] {
    const parts = Array.isArray(raw)
        ? raw
        : String(raw ?? "").split(/[\s,;，；]+/);
    const out: string[] = [];
    for (const part of parts) {
        const entry = normalizeLanInterfaceFilterEntry(part);
        if (!entry || out.includes(entry)) continue;
        out.push(entry);
        if (out.length >= 64) break;
    }
    return out;
}

/**
 * 校验单条网卡过滤规则（弹窗保存用）：允许完整 IPv4/IPv6 地址，或带 * 通配的网段；
 * IPv4 通配规则必须是 4 段（如 192.168.1.*、10.*.*.*），每段为 0~255 或 *；
 * IPv6 通配规则只允许十六进制、冒号与 *，且最多一个 :: 压缩段。
 */
export function isValidLanInterfaceFilterRule(raw: unknown): boolean {
    const entry = normalizeLanInterfaceFilterEntry(raw);
    if (!entry || entry.length > 128) return false;
    if (!entry.includes("*")) return parseIpv4Value(entry) !== null || parseIpv6Words(entry) !== null;
    if (entry.includes(":")) {
        if (!/^[0-9a-f:*]+$/.test(entry)) return false;
        if (entry.indexOf("::") !== entry.lastIndexOf("::")) return false;
        if (/^:|:$/.test(entry) && !entry.includes("::")) return false;
        return entry.includes(":") && /[0-9a-f*]/.test(entry);
    }
    const segments = entry.split(".");
    if (segments.length !== 4) return false;
    return segments.every(seg => {
        if (seg === "*") return true;
        if (!/^\d{1,3}$/.test(seg)) return false;
        const n = Number(seg);
        return Number.isInteger(n) && n >= 0 && n <= 255;
    });
}

function lanInterfacePatternRegExp(pattern: string): RegExp | null {
    const entry = normalizeLanInterfaceFilterEntry(pattern);
    if (!entry) return null;
    // 与 LocalSend buildRegExpFromIpFilter 对齐：转义普通字符，* 匹配一个 IP 分段（[^.]+）
    const source = entry.split("*")
        .map(segment => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^.]+");
    try {
        return new RegExp(`^${source}$`, "i");
    } catch {
        return null;
    }
}

function normalizeLanInterfaceAddress(raw: unknown): string {
    let text = String(raw ?? "").trim().toLowerCase();
    if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1).trim();
    const percent = text.indexOf("%");
    if (percent >= 0) text = text.slice(0, percent);
    return text;
}

/**
 * 判断一块网卡（传入该网卡的全部地址）是否允许参与设备发现/地址公告：
 * 白名单非空时至少要有一个地址命中，黑名单非空时任意一个地址命中即忽略。
 */
export function isLanInterfaceFilterAllowed(addresses: unknown[], whitelistRaw: unknown, blacklistRaw: unknown): boolean {
    const list = (Array.isArray(addresses) ? addresses : []).map(normalizeLanInterfaceAddress).filter(Boolean);
    const whitelist = normalizeLanDiscoveryInterfaceList(whitelistRaw);
    const blacklist = normalizeLanDiscoveryInterfaceList(blacklistRaw);
    if (whitelist.length) {
        const hit = list.some(address => whitelist.some(pattern => lanInterfacePatternRegExp(pattern)?.test(address) === true));
        if (!hit) return false;
    }
    if (blacklist.length) {
        const hit = list.some(address => blacklist.some(pattern => lanInterfacePatternRegExp(pattern)?.test(address) === true));
        if (hit) return false;
    }
    return true;
}

function interfaceFilterConfig(configOverride?: any): {whitelist: string[]; blacklist: string[]} {
    const cfg = configOverride && typeof configOverride === "object" ? configOverride : (pluginRef?.config || {});
    return {
        whitelist: normalizeLanDiscoveryInterfaceList(cfg.lanDiscoveryInterfaceWhitelist),
        blacklist: normalizeLanDiscoveryInterfaceList(cfg.lanDiscoveryInterfaceBlacklist),
    };
}

function interfaceFilterActive(configOverride?: any): boolean {
    const filter = interfaceFilterConfig(configOverride);
    return filter.whitelist.length > 0 || filter.blacklist.length > 0;
}

function interfaceEntriesAllowed(addresses: unknown[], configOverride?: any): boolean {
    const filter = interfaceFilterConfig(configOverride);
    if (!filter.whitelist.length && !filter.blacklist.length) return true;
    return isLanInterfaceFilterAllowed(addresses, filter.whitelist, filter.blacklist);
}

// 参考 Syncthing lib/beacon（801ef0e22 跳过不支持组播的网卡、b7b494b7c Android 跳过点对点/蜂窝网卡）：
// Node os.networkInterfaces() 不提供 IFF_MULTICAST/IFF_POINTOPOINT 标志，这里结合接口命名特征
// （tun/utun/tap/wg/ppp/p2p、rmnet/ccmni 等蜂窝与隧道接口）和可选的 multicast:false 标志统一判定。
const LAN_NON_MULTICAST_TUNNEL_IFACE_RE = /^(?:lo\d*|tun\d*|utun\d*|tap\d*|wg\d*|ppp\d*|ip6tnl\d*|sit\d*|gre\d*|erspan\d*|vti\d*|xfrm\d*|p2p(?:[\d_-].*)?|dummy\d*|ifb\d*|nlmon\d*|bonding_masters)$/i;
const LAN_TUNNEL_IFACE_KEYWORD_RE = /wireguard|wintun|openvpn|tap-windows|clash|mihomo|sing-box|nordlynx|(?:^|[\s_-])meta(?:$|[\s_-])/i;
const LAN_CELLULAR_P2P_IFACE_RE = /^(?:rmnet(?:_|$)|ccmni\d*|pdp\d*|seth\d*|wwan\d*|clat\d*)/i;

export interface LanInterfaceEligibility {
    /** 是否允许参与设备发现/组播/广播地址枚举 */
    eligible: boolean;
    /** 被忽略时的中文原因；允许时为空串 */
    reason: string;
    pointToPoint: boolean;
    nonMulticast: boolean;
    androidCellular: boolean;
    tunnel: boolean;
}

function lanRuntimePlatform(): string {
    try {
        const req = getNativeRequire();
        const proc = req?.("process");
        const p = String(proc?.platform || "").trim().toLowerCase();
        if (p) return p;
    } catch {
        // 非桌面端没有 process 模块时回退 UA 判断
    }
    try {
        const ua = typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "";
        if (/Android/i.test(ua)) return "android";
    } catch {
        // 忽略
    }
    return "";
}

/**
 * 判断一块网卡是否允许参与设备发现与收发组播：
 * - 显式标记 multicast/supportsMulticast 全为 false 的网卡：不支持组播；
 * - 蜂窝/点对点网卡（rmnet/ccmni/pdp/wwan 等，尤其 Android 蜂窝接口）：跳过；
 * - 点对点/隧道网卡（tun/utun/tap/wg/ppp/p2p/WireGuard/OpenVPN 等）：跳过。
 */
export function describeLanInterfaceEligibility(
    name: string,
    entries: any[] = [],
    platformOverride?: string,
): LanInterfaceEligibility {
    const ifaceName = String(name || "").trim();
    const list = Array.isArray(entries) ? entries : [];
    const explicitValues = list.map(item => {
        if (!item || typeof item !== "object") return undefined;
        if (typeof item.multicast === "boolean") return item.multicast;
        if (typeof item.supportsMulticast === "boolean") return item.supportsMulticast;
        return undefined;
    }).filter((value): value is boolean => typeof value === "boolean");
    const explicitNonMulticast = explicitValues.length > 0 && explicitValues.every(value => value === false);
    const platform = String(platformOverride ?? lanRuntimePlatform()).trim().toLowerCase();
    const android = platform === "android" || /android/i.test(platform);
    const cellular = LAN_CELLULAR_P2P_IFACE_RE.test(ifaceName);
    const tunnel = !cellular && (LAN_NON_MULTICAST_TUNNEL_IFACE_RE.test(ifaceName)
        || LAN_TUNNEL_IFACE_KEYWORD_RE.test(ifaceName));
    if (explicitNonMulticast) {
        return {
            eligible: false,
            reason: "不支持组播",
            pointToPoint: cellular || tunnel,
            nonMulticast: true,
            androidCellular: false,
            tunnel,
        };
    }
    if (cellular) {
        return {
            eligible: false,
            reason: android ? "Android 蜂窝/点对点接口" : "蜂窝/点对点接口",
            pointToPoint: true,
            nonMulticast: false,
            androidCellular: android,
            tunnel: false,
        };
    }
    if (tunnel) {
        return {
            eligible: false,
            reason: "点对点/隧道接口",
            pointToPoint: true,
            nonMulticast: false,
            androidCellular: false,
            tunnel: true,
        };
    }
    return {
        eligible: true,
        reason: "",
        pointToPoint: false,
        nonMulticast: false,
        androidCellular: false,
        tunnel: false,
    };
}

export interface LanNetworkInterfacePreview {
    index: number;
    name: string;
    addresses: string[];
    ipv4: string[];
    ipv6: string[];
    internal: boolean;
    virtual: boolean;
    /** 是否通过网卡白名单/黑名单规则（不考虑回环/虚拟/地址可用性） */
    filterAllowed: boolean;
    usable: boolean;
    /** 最终是否被设备发现/地址公告/组播忽略 */
    ignored: boolean;
    reason: string;
}

/**
 * 生成网络接口预览（参考 LocalSend NetworkInterfacesPage 的网卡+地址+忽略状态展示）：
 * 按整张网卡全部地址匹配白名单/黑名单，再标记回环、虚拟网卡与无可用地址的接口。
 */
export function buildLanNetworkInterfacePreview(
    nets: Record<string, any[]>,
    whitelistRaw?: unknown,
    blacklistRaw?: unknown,
    platformOverride?: string,
): LanNetworkInterfacePreview[] {
    const whitelist = normalizeLanDiscoveryInterfaceList(whitelistRaw);
    const blacklist = normalizeLanDiscoveryInterfaceList(blacklistRaw);
    const out: LanNetworkInterfacePreview[] = [];
    let index = 0;
    for (const [name, rawList] of Object.entries(nets && typeof nets === "object" ? nets : {})) {
        index++;
        const entries = Array.isArray(rawList) ? rawList.filter(item => item && item.address) : [];
        if (!entries.length) continue;
        const addresses: string[] = [];
        const ipv4: string[] = [];
        const ipv6: string[] = [];
        let mac = "";
        for (const item of entries) {
            const rawAddr = String(item.address || "").trim();
            const addr = rawAddr.replace(/^\[|\]$/g, "").replace(/%.+$/, "");
            if (!addr) continue;
            if (!addresses.includes(addr)) addresses.push(addr);
            if (isIpv4Family(item.family)) {
                if (!ipv4.includes(addr)) ipv4.push(addr);
            } else if (isIpv6Family(item.family)) {
                if (!ipv6.includes(addr)) ipv6.push(addr);
            }
            if (!mac && item.mac) mac = String(item.mac);
        }
        const normalized = addresses.map(normalizeLanInterfaceAddress).filter(Boolean);
        const whitelistHit = whitelist.length === 0
            || normalized.some(address => whitelist.some(pattern => lanInterfacePatternRegExp(pattern)?.test(address) === true));
        const blacklistHit = blacklist.length > 0
            && normalized.some(address => blacklist.some(pattern => lanInterfacePatternRegExp(pattern)?.test(address) === true));
        const filterAllowed = whitelistHit && !blacklistHit;
        const eligibility = describeLanInterfaceEligibility(name, entries, platformOverride);
        const internal = entries.every(item => item?.internal === true);
        const virtual = isVirtualInterface(name, mac);
        const usable = entries.some(item => {
            if (item?.internal) return false;
            const addr = String(item?.address || "").trim();
            if (!addr || addr.startsWith("127.") || addr.startsWith("169.254.") || /^fe80:/i.test(addr)) return false;
            return isIpv4Family(item?.family) || isIpv6Family(item?.family);
        });
        let reason = "使用中";
        if (!filterAllowed) reason = whitelistHit ? "命中黑名单" : "白名单未命中";
        else if (internal) reason = "回环/内部接口";
        else if (!eligibility.eligible) reason = eligibility.reason;
        else if (virtual) reason = "虚拟网卡";
        else if (!usable) reason = "无可用地址";
        out.push({
            index,
            name,
            addresses,
            ipv4,
            ipv6,
            internal,
            virtual,
            filterAllowed,
            usable,
            ignored: !filterAllowed || !eligibility.eligible || internal || virtual || !usable,
            reason,
        });
    }
    return out;
}

/** 读取当前系统网络接口并附带当前网卡过滤规则的预览结果（无法读取时返回空数组）。 */
export function listLanNetworkInterfaces(configOverride?: any): LanNetworkInterfacePreview[] {
    try {
        const req = getNativeRequire();
        if (!req) return [];
        const os = req("os");
        const nets = os?.networkInterfaces?.() || {};
        const filter = interfaceFilterConfig(configOverride);
        return buildLanNetworkInterfacePreview(nets, filter.whitelist, filter.blacklist);
    } catch {
        return [];
    }
}

export interface LanDiscoveryInterfaceGuardCheck {
    name: string;
    pass: boolean;
    detail?: string;
}

export interface LanDiscoveryInterfaceGuardResult {
    ok: boolean;
    checks: LanDiscoveryInterfaceGuardCheck[];
    nativeChecks: number;
}

/**
 * 0.6.598 测试钩子：验证局域网发现跳过点对点/蜂窝/隧道/不支持组播网卡（参考 Syncthing 801ef0e22、b7b494b7c）。
 * 纯函数检查在桌面与移动端均执行；桌面端额外临时替换 os.networkInterfaces 验证原生枚举/广播/scope 解析链路。
 */
export function lanDiscoveryInterfaceGuard0598ForTest(): LanDiscoveryInterfaceGuardResult {
    const checks: LanDiscoveryInterfaceGuardCheck[] = [];
    const add = (name: string, pass: boolean, detail?: string): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 240)} : {})});
    };
    const fakeNets: Record<string, any[]> = {
        "WLAN": [
            {address: "192.168.1.23", family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:ff"},
            {address: "fe80::1234", family: "IPv6", internal: false, mac: "aa:bb:cc:dd:ee:ff", scopeid: 77},
        ],
        "tun0": [
            {address: "198.18.0.1", family: "IPv4", internal: false, mac: "00:00:00:00:00:00"},
            {address: "fe80::9", family: "IPv6", internal: false, mac: "00:00:00:00:00:00", scopeid: 88},
        ],
        "rmnet_data0": [
            {address: "10.55.0.8", family: "IPv4", internal: false, mac: "00:00:00:00:00:00"},
        ],
        "p2p-wlan0-0": [
            {address: "192.168.49.1", family: "IPv4", internal: false, mac: "aa:bb:cc:dd:ee:01"},
        ],
        "lo": [
            {address: "127.0.0.1", family: "IPv4", internal: true},
        ],
        "non-multicast": [
            {address: "192.168.2.9", family: "IPv4", internal: false, multicast: false, mac: "aa:bb:cc:dd:ee:02"},
        ],
    };
    const preview = buildLanNetworkInterfacePreview(fakeNets, "", "", "android");
    const byName = new Map(preview.map(row => [row.name, row]));
    const row = (name: string): LanNetworkInterfacePreview | undefined => byName.get(name);
    add("wifi_kept", row("WLAN")?.ignored === false && row("WLAN")?.reason === "使用中", row("WLAN")?.reason);
    add("tunnel_ignored", row("tun0")?.ignored === true && /点对点/.test(row("tun0")?.reason || ""), row("tun0")?.reason);
    add("android_cellular_ignored", row("rmnet_data0")?.ignored === true && /Android/.test(row("rmnet_data0")?.reason || ""), row("rmnet_data0")?.reason);
    add("p2p_ignored", row("p2p-wlan0-0")?.ignored === true && /点对点/.test(row("p2p-wlan0-0")?.reason || ""), row("p2p-wlan0-0")?.reason);
    add("loopback_reason_kept", row("lo")?.ignored === true && /回环/.test(row("lo")?.reason || ""), row("lo")?.reason);
    add("non_multicast_ignored", row("non-multicast")?.ignored === true && /组播/.test(row("non-multicast")?.reason || ""), row("non-multicast")?.reason);
    const wifiElig = describeLanInterfaceEligibility("WLAN", fakeNets.WLAN, "android");
    add("descriptor_wifi_eligible", wifiElig.eligible === true && !wifiElig.pointToPoint && !wifiElig.nonMulticast);
    const windowsLanElig = describeLanInterfaceEligibility("Local Area Connection", [{address: "192.168.1.24", family: "IPv4", internal: false}], "win32");
    add("descriptor_windows_local_name_kept", windowsLanElig.eligible === true && !windowsLanElig.tunnel);
    const cellularElig = describeLanInterfaceEligibility("rmnet_data0", fakeNets.rmnet_data0, "android");
    add("descriptor_android_cellular", cellularElig.eligible === false && cellularElig.androidCellular && cellularElig.pointToPoint && /Android/.test(cellularElig.reason), cellularElig.reason);
    const tunnelElig = describeLanInterfaceEligibility("wg0", [{address: "10.0.0.2", family: "IPv4", internal: false}], "win32");
    add("descriptor_tunnel", tunnelElig.eligible === false && tunnelElig.pointToPoint && !tunnelElig.androidCellular, tunnelElig.reason);
    const nonMcElig = describeLanInterfaceEligibility("eth9", fakeNets["non-multicast"], "win32");
    add("descriptor_explicit_non_multicast", nonMcElig.eligible === false && nonMcElig.nonMulticast, nonMcElig.reason);
    add("desktop_cellular_ignored", buildLanNetworkInterfacePreview(fakeNets, "", "", "win32").find(item => item.name === "rmnet_data0")?.ignored === true);
    add("windows_tunnel_keyword_ignored", describeLanInterfaceEligibility("Clash", [{address: "198.18.0.2", family: "IPv4"}], "win32").eligible === false);
    let nativeChecks = 0;
    const req = getNativeRequire();
    let os: any = null;
    if (req) {
        try { os = req("os"); } catch { os = null; }
    }
    if (os?.networkInterfaces) {
        const original = os.networkInterfaces;
        try {
            os.networkInterfaces = () => fakeNets;
            const v4 = ipv4Entries({});
            add("native_ipv4_skips_filtered", v4.length === 1 && v4[0].name === "WLAN" && v4[0].address === "192.168.1.23", JSON.stringify(v4));
            const v6 = ipv6InterfaceEntries({});
            add("native_ipv6_skips_filtered", v6.length === 1 && v6[0].name === "WLAN" && v6[0].address === "fe80::1234", JSON.stringify(v6.map(item => `${item.name}/${item.address}`)));
            const local = localIPv4({});
            add("native_local_ipv4_clean", local.length === 1 && local[0] === "192.168.1.23", JSON.stringify(local));
            const broadcast = broadcastAddresses({});
            add("native_broadcast_clean", broadcast.includes("192.168.1.255")
                && !broadcast.includes("198.18.0.255")
                && !broadcast.includes("10.55.0.255")
                && !broadcast.includes("192.168.49.255"), JSON.stringify(broadcast));
            const scopeV4 = interfaceIPv4ForScope("fe80::abcd%77");
            add("native_scope_ipv4_eligible", scopeV4 === "192.168.1.23", scopeV4);
            const scopeFiltered = interfaceIPv4ForScope("fe80::abcd%88");
            add("native_scope_filtered_empty", scopeFiltered === "", scopeFiltered);
            const resolved = resolveLanDiscoveryPeerAddress("fe80::abcd%77", []);
            add("native_peer_resolve_scope", resolved === "192.168.1.23", resolved);
            const list = listLanNetworkInterfaces({});
            const listWifi = list.find(item => item.name === "WLAN");
            const listTun = list.find(item => item.name === "tun0");
            add("native_preview_clean", Array.isArray(list) && list.length === 6 && listWifi?.ignored === false
                && listTun?.ignored === true, JSON.stringify(list.map(item => `${item.name}:${item.ignored}:${item.reason}`)));
            nativeChecks = 8;
        } catch (e) {
            add("native_check_error", false, String((e as Error)?.message || e));
        } finally {
            try { os.networkInterfaces = original; } catch { /* 忽略 */ }
        }
    } else {
        add("native_os_skipped_report", true, "当前环境无 Node os.networkInterfaces，已跳过原生枚举检查");
    }
    return {ok: checks.every(item => item.pass), checks, nativeChecks};
}

/**
 * 规范化设备发现 IPv6 组播地址（参考 Syncthing OptionsConfiguration.LocalAnnMCAddr）。
 * 接受 `ff12::8384`、`[ff12::8384]` 或 `[ff12::8384]:39098`；组播组必须是 IPv6 multicast(ff00::/8)，
 * 端口留空跟随设备发现 UDP 端口，指定时必须在 1024~65535。空串/非法输入返回 ""（使用默认组播地址）。
 */
export function normalizeLanDiscoveryMulticastAddr(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    let groupRaw = text;
    let portRaw: string | null = null;
    if (text.startsWith("[")) {
        const m = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
        if (!m) return "";
        groupRaw = m[1];
        portRaw = m[2] ?? null;
    }
    groupRaw = groupRaw.trim();
    if (!groupRaw || groupRaw.includes("%") || !groupRaw.includes(":")) return "";
    const words = parseIpv6Words(groupRaw);
    if (!words || (words[0] & 0xff00) !== 0xff00) return "";
    const group = formatIpv6Words(words);
    if (portRaw !== null) {
        const port = Number(portRaw);
        if (!Number.isInteger(port) || port < DISCOVERY_PORT_MIN || port > DISCOVERY_PORT_MAX) return "";
        return `[${group}]:${port}`;
    }
    return `[${group}]`;
}

function parseLanDiscoveryMulticastAddr(raw: unknown, defaultPort: number): {group: string; port: number; text: string} | null {
    const text = String(raw ?? "").trim();
    if (!text) {
        return {group: DISCOVERY_MULTICAST_GROUP_DEFAULT, port: defaultPort, text: `[${DISCOVERY_MULTICAST_GROUP_DEFAULT}]:${defaultPort}`};
    }
    const normalized = normalizeLanDiscoveryMulticastAddr(text);
    if (!normalized) return null;
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(normalized);
    if (!m) return null;
    const group = m[1];
    const port = m[2] ? Number(m[2]) : defaultPort;
    return {group, port, text: `[${group}]:${port}`};
}

/** 校验是否为合法 IPv4 组播组（224.0.0.0/4，参考 LocalSend multicastGroup 自定义值）。 */
export function isValidLocalSendMulticastGroup(raw: unknown): boolean {
    const text = String(raw ?? "").trim();
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
    if (!m) return false;
    const n = m.slice(1).map(Number);
    return n.every(v => v >= 0 && v <= 255) && n[0] >= 224 && n[0] <= 239;
}

/** 规范化第三方局域网互传 IPv4 组播组；空/非法值回退默认 224.0.0.167，避免监听/发送绑到非法组。 */
export function normalizeLocalSendMulticastGroup(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (!isValidLocalSendMulticastGroup(text)) return LOCALSEND_MULTICAST_GROUP_DEFAULT;
    return text.split(".").map(v => String(Number(v))).join(".");
}

export function resolveLanDiscoverySettings(config: any): LanDiscoverySettings {
    const cfg = config && typeof config === "object" ? config : {};
    const port = normalizeLanDiscoveryPort(cfg.lanDiscoveryPort);
    const intervalSec = normalizeLanDiscoveryIntervalSec(cfg.lanDiscoveryIntervalSec);
    const timeoutSec = normalizeLanDiscoveryTimeoutSec(cfg.lanDiscoveryTimeoutSec);
    const multicastEnabled = cfg.lanDiscoveryMulticast !== false;
    const mc = parseLanDiscoveryMulticastAddr(cfg.lanDiscoveryMulticastAddr, port)
        || {group: DISCOVERY_MULTICAST_GROUP_DEFAULT, port, text: `[${DISCOVERY_MULTICAST_GROUP_DEFAULT}]:${port}`};
    return {
        enabled: cfg.lanDiscoveryEnabled !== false,
        port,
        intervalSec,
        intervalMs: intervalSec * 1000,
        timeoutSec,
        timeoutMs: timeoutSec * 1000,
        interfaceWhitelist: normalizeLanDiscoveryInterfaceList(cfg.lanDiscoveryInterfaceWhitelist),
        interfaceBlacklist: normalizeLanDiscoveryInterfaceList(cfg.lanDiscoveryInterfaceBlacklist),
        multicastEnabled,
        multicastGroup: mc.group,
        multicastPort: mc.port,
        multicastAddr: mc.text,
        localSendMulticastGroup: normalizeLocalSendMulticastGroup(cfg.lanTempLocalSendMulticastGroup),
    };
}

// ===== 第三方局域网互传设备类型/型号（参考 LocalSend DeviceType / deviceModel 设置） =====
export const LAN_DEVICE_TYPE_VALUES = ["desktop", "mobile", "web", "headless", "server"] as const;

/** 规范化自定义设备类型；留空或非法值返回 ""（自动按平台区分 desktop / mobile）。 */
export function normalizeLanTempDeviceType(raw: unknown): string {
    const text = String(raw ?? "").trim().toLowerCase();
    return (LAN_DEVICE_TYPE_VALUES as readonly string[]).includes(text) ? text : "";
}

/** 规范化自定义设备型号（最多 80 字符）；留空自动使用 SiYuan Desktop / SiYuan Mobile。 */
export function normalizeLanTempDeviceModel(raw: unknown): string {
    return String(raw ?? "").trim().replace(/\s+/g, " ").slice(0, 80);
}

/** 临时传送/发现公告中本机上报的设备类型（参考 LocalSend DeviceType；未配置按平台默认）。 */
export function lanDeviceType(plugin?: any): string {
    const cfg = plugin?.config ?? pluginRef?.config ?? {};
    return normalizeLanTempDeviceType(cfg.lanTempDeviceType) || (isMobileFrontend() ? "mobile" : "desktop");
}

/** 临时传送/发现公告中本机上报的设备型号（参考 LocalSend deviceModel；未配置按平台默认）。 */
export function lanDeviceModel(plugin?: any): string {
    const cfg = plugin?.config ?? pluginRef?.config ?? {};
    return normalizeLanTempDeviceModel(cfg.lanTempDeviceModel) || (isMobileFrontend() ? "SiYuan Mobile" : "SiYuan Desktop");
}

/** 当前插件配置下实际生效的设备发现参数（设置页/设备面板/同步对话框共用）。 */
export function getLanDiscoverySettings(plugin?: any): LanDiscoverySettings {
    return resolveLanDiscoverySettings(plugin?.config ?? pluginRef?.config ?? {});
}

export function lanDiscoveryPort(plugin?: any): number {
    return getLanDiscoverySettings(plugin).port;
}

export interface LanPeerRoot {
    id: string;
    name: string;
    chunked?: boolean;
}

export interface LanPeer {
    deviceId: string;
    name: string;
    address: string;
    port: number;
    roots: LanPeerRoot[];
    lastSeen: number;
    /** 是否开启局域网临时文件接收 */
    tempEnabled?: boolean;
    /** 临时传送专用令牌（仅对端开启接收时随 UDP 广播，与服务端同步令牌隔离） */
    tempToken?: string;
    /** 对端临时接收设置了 PIN（参考 LocalSend receivePin），发送时需填写 */
    tempPinRequired?: boolean;
    /** 对端临时传送 senderId（移动端 agent 本机设备 ID，用于收藏设备自动接收匹配） */
    tempSenderId?: string;
    /** 移动端临时接收经电脑端服务端转发（地址是本机电脑 IP:端口） */
    viaAgent?: boolean;
    /** 发现协议：syfe 为本插件私有 UDP 广播（缺省），localsend 为官方 LocalSend v2 局域网客户端 */
    protocol?: "syfe" | "localsend";
    /** LocalSend 客户端协议版本（如 2.2） */
    version?: string;
    /** LocalSend 设备型号（如 Windows / iPhone） */
    deviceModel?: string;
    /** LocalSend 对端是否启用 HTTPS（mTLS） */
    tls?: boolean;
    /** LocalSend 对端 HTTPS 证书指纹（SHA-256 DER 大写十六进制；HTTP 模式无） */
    certFingerprint?: string;
    /** LocalSend 对端公告支持 v2.2 共享下载接口（download: true） */
    hasDownload?: boolean;
}

interface DiscoveryPacket {
    magic?: string;
    v?: number;
    id?: string;
    name?: string;
    port?: number;
    roots?: LanPeerRoot[];
    temp?: {enabled?: boolean; token?: string; pinRequired?: boolean; senderId?: string};
    agents?: Array<{deviceId?: string; name?: string; tempToken?: string; pinRequired?: boolean; senderId?: string}>;
    /** 本机可用于 HTTP 访问的地址（IPv4 与非链路本地 IPv6），供 IPv6 组播发现解析对端可用地址 */
    addrs?: string[];
    ts?: number;
}

/** 最近在线设备（离线缓存，不包含临时令牌等敏感字段）。 */
export interface LanRecentPeer {
    deviceId: string;
    name: string;
    address: string;
    port: number;
    lastSeen: number;
}

function readRecentPeers(): LanRecentPeer[] {
    try {
        const raw = localStorage.getItem(RECENT_PEERS_KEY) || "";
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const now = Date.now();
        const seen = new Set<string>();
        const out: LanRecentPeer[] = [];
        for (const item of parsed) {
            const deviceId = String(item?.deviceId || "").trim();
            if (!deviceId || seen.has(deviceId)) continue;
            const lastSeen = Math.max(0, Number(item?.lastSeen) || 0);
            if (!lastSeen || now - lastSeen > RECENT_PEER_TTL_MS) continue;
            seen.add(deviceId);
            out.push({
                deviceId,
                name: String(item?.name || "SiYuan 设备").slice(0, RECENT_PEER_NAME_MAX),
                address: String(item?.address || ""),
                port: Math.max(0, Number(item?.port) || 0),
                lastSeen,
            });
            if (out.length >= RECENT_PEER_MAX) break;
        }
        return out.sort((a, b) => b.lastSeen - a.lastSeen);
    } catch {
        return [];
    }
}

function writeRecentPeers(list: LanRecentPeer[]): void {
    try {
        localStorage.setItem(RECENT_PEERS_KEY, JSON.stringify(list.slice(0, RECENT_PEER_MAX)));
    } catch {
        // 隐私模式/存储超限时静默忽略，不影响设备发现
    }
}

function rememberRecentPeer(peer: LanPeer): void {
    if (String(peer.deviceId || "").includes(":")) return; // 经转发的临时 agent 不写入设备最近在线缓存
    const now = Date.now();
    const list = readRecentPeers().filter(item => item.deviceId !== peer.deviceId);
    list.unshift({
        deviceId: peer.deviceId,
        name: String(peer.name || "SiYuan 设备").slice(0, RECENT_PEER_NAME_MAX),
        address: String(peer.address || ""),
        port: Math.max(0, Number(peer.port) || 0),
        lastSeen: now,
    });
    writeRecentPeers(list);
}

/** 最近在线过的设备（离线缓存，参考 Syncthing Android 设备 lastSeen 缓存；30 天过期，最多 50 台）。 */
export function listLanRecentPeers(excludeIds?: Iterable<string>): LanRecentPeer[] {
    const exclude = new Set<string>(excludeIds || []);
    return readRecentPeers().filter(peer => !exclude.has(peer.deviceId));
}

/** 清空最近在线设备缓存（测试/隐私清理用）。 */
export function clearLanRecentPeers(): void {
    try {
        localStorage.removeItem(RECENT_PEERS_KEY);
    } catch {
        // 忽略
    }
}

// ===== 设备发现记录（参考 LocalSend discovery/store.rs） =====
// 为每台发现过的设备维护通道状态（出站探测结果、入站时间）与最近观察日志：
// - 每个通道协议/地址/端口唯一，同一地址换端口时替换旧通道并保留入站时间；
// - 经 HTTPS 通道验证指纹后的设备标记 verified，之后忽略未认证（HTTP）通道的公告与观察；
// - 出站通道按「可达 > 未测试 > 失败」、地址优先级（公网/ULA IPv6 > IPv4/映射/主机名 > 链路本地）、
//   最近确认时间排序，拨号时优先选靠前通道；
// - 每台设备最多保留 100 条日志（组播、出站成功/失败、入站请求），最多跟踪 200 台设备。

export type LanDiscoveryChannelProtocol = "http" | "https";
export type LanDiscoveryOutboundState = "untested" | "reachable" | "failed";

export interface LanDiscoveryChannel {
    protocol: LanDiscoveryChannelProtocol;
    host: string;
    port: number;
    outbound: LanDiscoveryOutboundState;
    outboundAt: number;
    outboundError: string;
    inboundAt: number;
    lastConfirmedAt: number;
}

export type LanDiscoveryLogEvent =
    | {type: "multicast"; timestamp: number; address: string}
    | {type: "outbound"; timestamp: number; channel: string}
    | {type: "outbound-failed"; timestamp: number; channel: string; error: string}
    | {type: "inbound"; timestamp: number; channel: string};

export interface LanDiscoveryDeviceRecord {
    deviceId: string;
    fingerprint: string;
    alias: string;
    protocol: "syfe" | "localsend";
    confirmed: boolean;
    verified: boolean;
    version: string;
    deviceModel: string;
    download: boolean;
    firstSeenAt: number;
    lastUpdatedAt: number;
    channels: LanDiscoveryChannel[];
    logs: LanDiscoveryLogEvent[];
}

const LAN_DISCOVERY_MAX_LOGS = 100;
const LAN_DISCOVERY_MAX_DEVICES = 200;
const LAN_DISCOVERY_MAX_CHANNELS = 16;

// ===== 发现调试日志（参考 LocalSend discovery_logs_provider.dart / discovery_debug_page.dart） =====
// 会话内存环形缓冲（最多 200 条，不落盘）：记录发现服务启动/停止、组播监听、设备公告、/register 请求与主动公告等；
// 界面显示与复制均按新 → 旧排序，行格式 [HH:mm:ss] 文本；结构化发现记录（每设备通道/日志）仍由 discoveryRecords 维护。

export interface LanDiscoveryDebugLogEntry {
    timestamp: number;
    text: string;
}

export const LAN_DISCOVERY_DEBUG_LOG_MAX = 200;
const discoveryDebugLogs: LanDiscoveryDebugLogEntry[] = [];

function padDiscoveryLogTimePart(n: number): string {
    return String(n).padStart(2, "0");
}

/** 发现调试日志时间戳：本地时间 HH:mm:ss（参考 LocalSend DateFormat.Hms）。 */
export function formatLanDiscoveryDebugLogTime(timestamp: number): string {
    const ts = Number(timestamp) > 0 ? Number(timestamp) : Date.now();
    const d = new Date(ts);
    return `${padDiscoveryLogTimePart(d.getHours())}:${padDiscoveryLogTimePart(d.getMinutes())}:${padDiscoveryLogTimePart(d.getSeconds())}`;
}

export function recordLanDiscoveryDebugLog(text: string): void {
    const clean = String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
    if (!clean) return;
    const now = Date.now();
    const last = discoveryDebugLogs[discoveryDebugLogs.length - 1];
    if (last && last.text === clean && now - last.timestamp < 500) {
        last.timestamp = now;
        return;
    }
    discoveryDebugLogs.push({timestamp: now, text: clean});
    if (discoveryDebugLogs.length > LAN_DISCOVERY_DEBUG_LOG_MAX) {
        discoveryDebugLogs.splice(0, discoveryDebugLogs.length - LAN_DISCOVERY_DEBUG_LOG_MAX);
    }
}

/** 读取发现调试日志（按时间正序旧 → 新返回副本；界面展示/复制时反转）。 */
export function listLanDiscoveryDebugLogs(): LanDiscoveryDebugLogEntry[] {
    return discoveryDebugLogs.map(entry => ({...entry}));
}

export function getLanDiscoveryDebugLogCount(): number {
    return discoveryDebugLogs.length;
}

export function clearLanDiscoveryDebugLogs(): number {
    const n = discoveryDebugLogs.length;
    discoveryDebugLogs.length = 0;
    return n;
}

export function resetLanDiscoveryDebugLogsForTest(): void {
    discoveryDebugLogs.length = 0;
}

/** 单行格式：[HH:mm:ss] 文本（参考 LocalSend DiscoveryDebugPage 前缀格式）。 */
export function formatLanDiscoveryDebugLogLine(entry: Pick<LanDiscoveryDebugLogEntry, "timestamp" | "text"> | null | undefined): string {
    if (!entry) return "";
    return `[${formatLanDiscoveryDebugLogTime(Number(entry.timestamp) || 0)}] ${String(entry.text || "").replace(/\s+/g, " ").trim()}`;
}

/** 复制全部格式：每行一条，按传入顺序（空行忽略）。 */
export function formatLanDiscoveryDebugLogsForCopy(entries?: LanDiscoveryDebugLogEntry[] | null): string {
    const list = Array.isArray(entries) ? entries : discoveryDebugLogs;
    return list.map(entry => formatLanDiscoveryDebugLogLine(entry)).filter(Boolean).join("\n");
}

/**
 * 0.6.1161：设备发现记录表（每设备通道/验证状态/诊断日志）共享运行时。插件热更新/重载后新 bundle 继续沿用旧 bundle 的发现记录表，
 * 避免已发现设备通道、HTTPS 验证状态与诊断记录被清空；登记设备、按容量淘汰最早设备、读取记录及手动/测试清空均按阶段门控。
 */
export type LanDiscoveryRecordsSharedPhase = "init-existing" | "init-new" | "upsert" | "evict" | "read" | "clear-manual" | "clear-reset";
export interface LanDiscoveryRecordsSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    setRecord: boolean;
    deleteRecord: boolean;
    readRecords: boolean;
    clearRecords: boolean;
}
export function lanDiscoveryRecordsSharedPlan(sharedValid: boolean, phase: LanDiscoveryRecordsSharedPhase): LanDiscoveryRecordsSharedPlan {
    const off: LanDiscoveryRecordsSharedPlan = {proceed: false, reuseShared: false, createShared: false, setRecord: false, deleteRecord: false, readRecords: false, clearRecords: false};
    const known: LanDiscoveryRecordsSharedPhase[] = ["init-existing", "init-new", "upsert", "evict", "read", "clear-manual", "clear-reset"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "upsert") return {...off, proceed: true, setRecord: true};
    if (phase === "evict") return {...off, proceed: true, deleteRecord: true};
    if (phase === "read") return {...off, proceed: true, readRecords: true};
    return {...off, proceed: true, clearRecords: true};
}
export function lanDiscoveryRecordsShared1161ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoveryRecordsSharedPlan;
    const off = (x: LanDiscoveryRecordsSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setRecord === false && x.deleteRecord === false && x.readRecords === false && x.clearRecords === false;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const upsert = p(true, "upsert");
    const evict = p(true, "evict");
    const read = p(true, "read");
    const clearManual = p(true, "clear-manual");
    const clearReset = p(true, "clear-reset");
    const unknown = p(true, "unknown" as LanDiscoveryRecordsSharedPhase);
    const checks = [
        {name: "初始化发现已有有效共享记录运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && initOld.setRecord === false && off(initOldMissing)},
        {name: "初始化无有效共享记录运行时创建记录表，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.setRecord === false && off(initNewExisting)},
        {name: "收到新设备时仅允许写入共享记录表，不淘汰不清空不读取", pass: upsert.proceed === true && upsert.setRecord === true && upsert.deleteRecord === false && upsert.clearRecords === false && upsert.readRecords === false},
        {name: "记录表超过容量上限时仅允许删除最早设备记录，不写入不清空不读取", pass: evict.proceed === true && evict.deleteRecord === true && evict.setRecord === false && evict.clearRecords === false && evict.readRecords === false},
        {name: "列出或查询设备记录仅允许读取共享记录表，不写入不删除不清空", pass: read.proceed === true && read.readRecords === true && read.setRecord === false && read.deleteRecord === false && read.clearRecords === false},
        {name: "手动清空与测试重置均只允许清空共享记录表，不写入不删除不读取", pass: clearManual.proceed === true && clearManual.clearRecords === true && clearReset.proceed === true && clearReset.clearRecords === true && clearManual.setRecord === false && clearManual.deleteRecord === false && clearReset.setRecord === false && clearReset.readRecords === false},
        {name: "无效共享运行时拒绝登记、淘汰、读取与清空全部操作", pass: off(p(false, "upsert")) && off(p(false, "evict")) && off(p(false, "read")) && off(p(false, "clear-manual")) && off(p(false, "clear-reset"))},
        {name: "未知记录表共享阶段即使共享有效也拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanDiscoveryRecordsSharedState {
    records: Map<string, LanDiscoveryDeviceRecord>;
}
const lanDiscoveryRecordsSharedFallback: LanDiscoveryRecordsSharedState = {records: new Map()};
export function sharedLanDiscoveryRecordsState(): LanDiscoveryRecordsSharedState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanDiscoveryRecordsSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.records instanceof Map);
        const init = lanDiscoveryRecordsSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanDiscoveryRecordsSharedState;
        if (init.createShared) {
            const created: LanDiscoveryRecordsSharedState = {records: new Map()};
            g.__syfeLanDiscoveryRecordsSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanDiscoveryRecordsSharedFallback;
}
const discoveryRecords = sharedLanDiscoveryRecordsState().records;
// 参考 LocalSend DiscoveryState.confirmations：本轮扫描期间只要有任何设备被确认（新设备或已知设备重新确认），
// 分级扫描就不再升级到昂贵的 /24 子网探测。
let discoveryConfirmationCount = 0;

/** 当前发现确认累计次数（只增计数器，用于分级扫描判断廉价阶段是否已确认到设备）。 */
export function getLanDiscoveryConfirmationCount(): number {
    return discoveryConfirmationCount;
}

// 参考 LocalSend nearby_devices_provider.dart RegisterDeviceAction：确认设备时若已收藏且用户未自定义别名，
// 自动用设备最新自报名刷新收藏别名（通过回调注入，避免发现模块反向依赖临时传送模块）。
type LanDiscoveryFavoriteAliasUpdater = (deviceId: string, alias: string, fingerprint: string) => void;
let discoveryFavoriteAliasUpdater: LanDiscoveryFavoriteAliasUpdater | null = null;

export function setLanDiscoveryFavoriteAliasUpdater(updater: LanDiscoveryFavoriteAliasUpdater | null): void {
    discoveryFavoriteAliasUpdater = updater;
}

// 参考 LocalSend discovery/mod.rs answer_announcement / dial：组播公告本身未认证，不直接作为可发送设备；
// 收到公告后通过回调让临时收发模块回发 register 探测，成功确认后才进入在线设备表，失败只记诊断日志。
export type LanDiscoveryLocalSendAnnouncementHandler = (peer: LanPeer) => void | Promise<void>;
let discoveryLocalSendAnnouncementHandler: LanDiscoveryLocalSendAnnouncementHandler | null = null;

export function setLanDiscoveryLocalSendAnnouncementHandler(handler: LanDiscoveryLocalSendAnnouncementHandler | null): void {
    discoveryLocalSendAnnouncementHandler = handler;
}

function notifyLanDiscoveryFavoriteAlias(record: LanDiscoveryDeviceRecord, alias: unknown): void {
    const name = normalizeLanRemoteAlias(alias);
    if (!name || !discoveryFavoriteAliasUpdater) return;
    try {
        discoveryFavoriteAliasUpdater(record.deviceId, name, record.fingerprint || "");
    } catch { /* 收藏别名同步失败不影响发现流程 */ }
}

function normalizeDiscoveryChannelProtocol(raw: unknown): LanDiscoveryChannelProtocol {
    return String(raw || "").trim().toLowerCase() === "https" ? "https" : "http";
}

/**
 * 规范化发现通道主机名（参考 LocalSend 89aacaac 的 IpAddr::to_canonical 与 IPv4-mapped 归并）：
 * IPv4 用点分十进制；IPv4-mapped IPv6（点分或十六进制形式）规整为 IPv4，避免 ::ffff:c0a8:105 被误切成 7f00:1 之类的非法主机；
 * 其它 IPv6 规整为小写压缩形式并保留 %zone；主机名保持原样。
 */
export function canonicalizeLanDiscoveryHost(raw: unknown): string {
    let host = String(raw ?? "").trim();
    if (!host) return "";
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    const pct = host.indexOf("%");
    const zone = pct >= 0 ? host.slice(pct) : "";
    const core = pct >= 0 ? host.slice(0, pct) : host;
    const parsed = parseLanIp(core);
    if (parsed) {
        if (parsed.family === 4) return formatIpv4Value(parsed.value);
        const words = parsed.words;
        if (words.slice(0, 5).every(w => w === 0) && words[5] === 0xffff) {
            return formatIpv4Value(((words[6] << 16) | words[7]) >>> 0);
        }
        return `${formatIpv6Words(words)}${zone}`;
    }
    // 容错兜底：点分形式 ::ffff:192.168.1.5 即使解析器拒绝也按旧行为剥离前缀。
    if (/^::ffff:/i.test(host)) {
        const tail = host.slice(7);
        const v4 = parseIpv4Value(tail);
        if (v4 !== null) return formatIpv4Value(v4);
    }
    return host;
}

function normalizeDiscoveryHost(raw: unknown): string {
    return canonicalizeLanDiscoveryHost(raw);
}

function discoveryHostKey(host: string): string {
    return normalizeDiscoveryHost(host).toLowerCase();
}

/** 地址优先级（参考 LocalSend AddressPreference）：可路由 IPv6/ULA 最高，IPv4/映射地址/主机名其次，链路本地最低。 */
function discoveryAddressPreference(host: string): number {
    const parsed = parseLanIp(normalizeDiscoveryHost(host));
    if (!parsed) return 0;
    if (parsed.family === 4) return 1;
    const words = parsed.words;
    const mapped = words.slice(0, 5).every(w => w === 0) && words[5] === 0xffff;
    if (mapped) return 1;
    if ((words[0] & 0xe000) === 0x2000 || (words[0] & 0xfe00) === 0xfc00) return 2;
    return 0;
}

function discoveryChannelKey(channel: Pick<LanDiscoveryChannel, "protocol" | "host" | "port">): string {
    return `${channel.protocol}://${formatLanHostForUrl(channel.host)}:${channel.port}`;
}

function cloneDiscoveryRecord(record: LanDiscoveryDeviceRecord): LanDiscoveryDeviceRecord {
    return {
        ...record,
        channels: record.channels.map(c => ({...c})),
        logs: record.logs.map(l => ({...l})),
    };
}

function normalizeDiscoveryDeviceId(raw: unknown): string {
    const id = String(raw || "").trim();
    if (/^localsend:/i.test(id)) return `localsend:${id.slice("localsend:".length).toUpperCase()}`;
    return id;
}

function findDiscoveryRecord(deviceId: string, fingerprint?: string): LanDiscoveryDeviceRecord | null {
    const readPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "read");
    if (!readPlan.proceed || !readPlan.readRecords) return null;
    const rawId = String(deviceId || "").trim();
    const id = normalizeDiscoveryDeviceId(rawId);
    if (id && discoveryRecords.has(id)) return discoveryRecords.get(id)!;
    if (rawId && discoveryRecords.has(rawId)) return discoveryRecords.get(rawId)!;
    const fp = String(fingerprint || "").trim().toUpperCase();
    if (fp) {
        for (const record of discoveryRecords.values()) {
            if (record.fingerprint && record.fingerprint.toUpperCase() === fp) return record;
        }
        const prefixed = `localsend:${fp}`;
        if (discoveryRecords.has(prefixed)) return discoveryRecords.get(prefixed)!;
    }
    return null;
}

function ensureDiscoveryRecord(input: {
    deviceId?: string;
    fingerprint?: string;
    alias?: string;
    protocol?: "syfe" | "localsend";
    now: number;
}): LanDiscoveryDeviceRecord {
    const fp = String(input.fingerprint || "").trim().toUpperCase();
    const rawId = String(input.deviceId || "").trim();
    const id = rawId ? normalizeDiscoveryDeviceId(rawId) : (fp ? `localsend:${fp}` : "");
    const existing = findDiscoveryRecord(id, fp);
    if (existing) {
        if (!existing.deviceId && id) existing.deviceId = id;
        return existing;
    }
    let deviceId = id || `unknown:${input.now.toString(36)}`;
    let suffix = 1;
    while (discoveryRecords.has(deviceId)) deviceId = `${id}#${suffix++}`;
    const record: LanDiscoveryDeviceRecord = {
        deviceId,
        fingerprint: fp || "",
        alias: normalizeLanRemoteAlias(input.alias),
        protocol: input.protocol || (deviceId.startsWith("localsend:") ? "localsend" : "syfe"),
        confirmed: false,
        verified: false,
        version: "",
        deviceModel: "",
        download: false,
        firstSeenAt: input.now,
        lastUpdatedAt: input.now,
        channels: [],
        logs: [],
    };
    const upsertPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "upsert");
    if (upsertPlan.proceed && upsertPlan.setRecord) discoveryRecords.set(deviceId, record);
    if (discoveryRecords.size > LAN_DISCOVERY_MAX_DEVICES) {
        const evictPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "evict");
        if (evictPlan.proceed && evictPlan.deleteRecord) {
            const oldest = Array.from(discoveryRecords.values()).sort((a, b) => a.firstSeenAt - b.firstSeenAt)[0];
            if (oldest) discoveryRecords.delete(oldest.deviceId);
        }
    }
    return record;
}

function pushDiscoveryLog(record: LanDiscoveryDeviceRecord, event: LanDiscoveryLogEvent): void {
    // 同一次探测/发送可能先后经过原始请求与上层观察两次记录：500ms 内同类型同通道日志合并
    const last = record.logs[record.logs.length - 1];
    if (last && last.type === event.type && event.timestamp - last.timestamp < 500) {
        const sameTarget = last.type === "multicast" && event.type === "multicast"
            ? last.address === event.address
            : (last.type === "outbound" || last.type === "outbound-failed" || last.type === "inbound")
                && (event.type === "outbound" || event.type === "outbound-failed" || event.type === "inbound")
                && last.channel === event.channel;
        if (sameTarget) {
            last.timestamp = event.timestamp;
            record.lastUpdatedAt = Math.max(record.lastUpdatedAt, event.timestamp);
            return;
        }
    }
    record.logs.push(event);
    if (record.logs.length > LAN_DISCOVERY_MAX_LOGS) record.logs.splice(0, record.logs.length - LAN_DISCOVERY_MAX_LOGS);
    record.lastUpdatedAt = Math.max(record.lastUpdatedAt, event.timestamp);
}

function trimDiscoveryChannels(record: LanDiscoveryDeviceRecord): void {
    if (record.channels.length <= LAN_DISCOVERY_MAX_CHANNELS) return;
    record.channels = [...record.channels]
        .sort((a, b) => Math.max(b.lastConfirmedAt, b.outboundAt, b.inboundAt) - Math.max(a.lastConfirmedAt, a.outboundAt, a.inboundAt))
        .slice(0, LAN_DISCOVERY_MAX_CHANNELS);
}

/** 未认证通道观察是否应被忽略：已验证 HTTPS 指纹的设备，不再接受 HTTP 公告/出站/入站观察。 */
function discoveryObservationIgnored(record: LanDiscoveryDeviceRecord, protocol: LanDiscoveryChannelProtocol): boolean {
    return record.protocol === "localsend" && record.verified && protocol !== "https";
}

function discoveryMarkVerified(record: LanDiscoveryDeviceRecord): void {
    record.verified = true;
    // 参考 LocalSend：认证成功后丢弃未认证通道，避免被降级回 HTTP
    record.channels = record.channels.filter(c => c.protocol === "https");
}

function discoveryApplyReached(record: LanDiscoveryDeviceRecord, channel: LanDiscoveryChannel, now: number): void {
    const hostKey = discoveryHostKey(channel.host);
    const previous = record.channels.find(c => discoveryHostKey(c.host) === hostKey);
    record.channels = record.channels.filter(c => discoveryHostKey(c.host) !== hostKey);
    record.channels.push({
        protocol: channel.protocol,
        host: channel.host,
        port: channel.port,
        outbound: "reachable",
        outboundAt: now,
        outboundError: "",
        inboundAt: previous?.inboundAt || 0,
        lastConfirmedAt: now,
    });
    trimDiscoveryChannels(record);
}

function discoveryApplyInbound(record: LanDiscoveryDeviceRecord, channel: LanDiscoveryChannel, now: number): void {
    const hostKey = discoveryHostKey(channel.host);
    const index = record.channels.findIndex(c => discoveryHostKey(c.host) === hostKey);
    if (index >= 0) {
        const known = record.channels[index];
        const exact = known.protocol === channel.protocol && known.port === channel.port;
        if (!exact) {
            record.channels.splice(index, 1);
            record.channels.push({
                protocol: channel.protocol,
                host: channel.host,
                port: channel.port,
                outbound: "untested",
                outboundAt: 0,
                outboundError: "",
                inboundAt: now,
                lastConfirmedAt: now,
            });
            trimDiscoveryChannels(record);
            return;
        }
        known.inboundAt = now;
        known.lastConfirmedAt = now;
        return;
    }
    record.channels.push({
        protocol: channel.protocol,
        host: channel.host,
        port: channel.port,
        outbound: "untested",
        outboundAt: 0,
        outboundError: "",
        inboundAt: now,
        lastConfirmedAt: now,
    });
    trimDiscoveryChannels(record);
}

function discoveryApplyFailed(record: LanDiscoveryDeviceRecord, channel: LanDiscoveryChannel, error: string, now: number): void {
    const hostKey = discoveryHostKey(channel.host);
    const exactIndex = record.channels.findIndex(c =>
        c.protocol === channel.protocol && c.port === channel.port && discoveryHostKey(c.host) === hostKey);
    if (exactIndex >= 0) {
        const known = record.channels[exactIndex];
        known.outbound = "failed";
        known.outboundAt = now;
        known.outboundError = String(error || "").slice(0, 200);
        return;
    }
    // 参考 LocalSend：失败只作用于明确知道的通道；同名地址换端口的新通道不创建失败记录
    const sameHost = record.channels.some(c => discoveryHostKey(c.host) === hostKey);
    if (sameHost) return;
    record.channels.push({
        protocol: channel.protocol,
        host: channel.host,
        port: channel.port,
        outbound: "failed",
        outboundAt: now,
        outboundError: String(error || "").slice(0, 200),
        inboundAt: 0,
        lastConfirmedAt: 0,
    });
    trimDiscoveryChannels(record);
}

export interface LanDiscoveryObservationInput {
    deviceId?: string;
    fingerprint?: string;
    alias?: string;
    protocol?: "syfe" | "localsend";
    address: string;
    port: number;
    tls?: boolean;
    protocolVersion?: string;
    deviceModel?: string;
    download?: boolean;
}

function observationChannel(input: LanDiscoveryObservationInput): LanDiscoveryChannel | null {
    const host = normalizeDiscoveryHost(input.address);
    const port = Math.max(0, Math.floor(Number(input.port) || 0));
    if (!host || !port) return null;
    return {
        protocol: normalizeDiscoveryChannelProtocol(input.tls ? "https" : "http"),
        host,
        port,
        outbound: "untested",
        outboundAt: 0,
        outboundError: "",
        inboundAt: 0,
        lastConfirmedAt: 0,
    };
}

/** 记录组播/广播公告观察（不确认设备、不标记通道可达）；已验证设备忽略未认证 HTTP 公告。 */
export function recordLanDeviceMulticast(input: LanDiscoveryObservationInput): {ignored: boolean; record: LanDiscoveryDeviceRecord | null} {
    const channel = observationChannel(input);
    if (!channel) return {ignored: false, record: null};
    const now = Date.now();
    const record = ensureDiscoveryRecord({
        deviceId: input.deviceId,
        fingerprint: input.fingerprint,
        alias: input.alias,
        protocol: input.protocol,
        now,
    });
    if (discoveryObservationIgnored(record, channel.protocol)) return {ignored: true, record: cloneDiscoveryRecord(record)};
    const wasConfirmed = record.confirmed;
    if (!wasConfirmed) {
        const alias = normalizeLanRemoteAlias(input.alias);
        if (alias) record.alias = alias;
        if (input.protocolVersion) record.version = sanitizeLanRemoteSingleLineText(input.protocolVersion).slice(0, 40);
        if (input.deviceModel) record.deviceModel = sanitizeLanRemoteSingleLineText(input.deviceModel).slice(0, 80);
        if (input.download !== undefined) record.download = input.download === true;
        if (!record.fingerprint && input.fingerprint) record.fingerprint = String(input.fingerprint).trim().toUpperCase();
        // 未确认设备的公告只补充一个未测试通道（同地址已有通道不覆盖状态）
        const hostKey = discoveryHostKey(channel.host);
        if (!record.channels.some(c => discoveryHostKey(c.host) === hostKey)) {
            record.channels.push({...channel});
            trimDiscoveryChannels(record);
        }
    }
    pushDiscoveryLog(record, {type: "multicast", timestamp: now, address: `${formatLanHostForUrl(channel.host)}:${channel.port}`});
    return {ignored: false, record: cloneDiscoveryRecord(record)};
}

/** 记录出站探测/请求成功（register 探测、同步发送等）：确认设备，HTTPS 且指纹匹配时标记已验证并丢弃 HTTP 通道。 */
export function recordLanDeviceReached(input: LanDiscoveryObservationInput & {certFingerprint?: string}): {ignored: boolean; record: LanDiscoveryDeviceRecord | null} {
    const channel = observationChannel(input);
    if (!channel) return {ignored: false, record: null};
    const now = Date.now();
    const record = ensureDiscoveryRecord({
        deviceId: input.deviceId,
        fingerprint: input.certFingerprint || input.fingerprint,
        alias: input.alias,
        protocol: input.protocol,
        now,
    });
    if (discoveryObservationIgnored(record, channel.protocol)) return {ignored: true, record: cloneDiscoveryRecord(record)};
    const certFp = String(input.certFingerprint || input.fingerprint || "").trim().toUpperCase();
    if (channel.protocol === "https" && certFp && record.fingerprint && record.fingerprint.toUpperCase() !== certFp) {
        // 证书指纹与记录不一致：不是同一设备，忽略该观察
        return {ignored: true, record: cloneDiscoveryRecord(record)};
    }
    record.confirmed = true;
    discoveryConfirmationCount++;
    const reachedAlias = normalizeLanRemoteAlias(input.alias);
    if (reachedAlias) record.alias = reachedAlias;
    if (input.protocolVersion) record.version = sanitizeLanRemoteSingleLineText(input.protocolVersion).slice(0, 40);
    if (input.deviceModel) record.deviceModel = sanitizeLanRemoteSingleLineText(input.deviceModel).slice(0, 80);
    if (input.download !== undefined) record.download = input.download === true;
    if (!record.fingerprint && (certFp || input.fingerprint)) record.fingerprint = String(certFp || input.fingerprint).trim().toUpperCase();
    if (channel.protocol === "https") {
        if (certFp && record.fingerprint && record.fingerprint.toUpperCase() !== certFp) {
            return {ignored: true, record: cloneDiscoveryRecord(record)};
        }
        discoveryMarkVerified(record);
    }
    discoveryApplyReached(record, channel, now);
    pushDiscoveryLog(record, {type: "outbound", timestamp: now, channel: discoveryChannelKey(channel)});
    if (reachedAlias) notifyLanDiscoveryFavoriteAlias(record, reachedAlias);
    return {ignored: false, record: cloneDiscoveryRecord(record)};
}

/** 记录对端入站请求（register/prepare-upload/临时传送 ping/offer）：确认设备并更新当前入站通道。
 *  tls 表示对端声称提供 HTTPS 通道；只有 tlsVerified（实际客户端证书匹配）才把设备标记为已验证。 */
export function recordLanDeviceInbound(input: LanDiscoveryObservationInput & {certFingerprint?: string; tlsVerified?: boolean}): {ignored: boolean; record: LanDiscoveryDeviceRecord | null} {
    const host = normalizeDiscoveryHost(input.address);
    if (!host) return {ignored: false, record: null};
    const port = Math.max(0, Math.floor(Number(input.port) || 0));
    const tlsVerified = input.tlsVerified === true;
    const protocol = normalizeDiscoveryChannelProtocol(input.tls || tlsVerified ? "https" : "http");
    const now = Date.now();
    const record = ensureDiscoveryRecord({
        deviceId: input.deviceId,
        fingerprint: input.certFingerprint || input.fingerprint,
        alias: input.alias,
        protocol: input.protocol,
        now,
    });
    // 已验证设备：未认证（非 mTLS 证书匹配）的入站请求不能新增/替换通道
    if (record.protocol === "localsend" && record.verified && !tlsVerified) {
        return {ignored: true, record: cloneDiscoveryRecord(record)};
    }
    if (discoveryObservationIgnored(record, protocol)) return {ignored: true, record: cloneDiscoveryRecord(record)};
    const certFp = String(input.certFingerprint || "").trim().toUpperCase();
    if (tlsVerified && certFp && record.fingerprint && record.fingerprint.toUpperCase() !== certFp) {
        return {ignored: true, record: cloneDiscoveryRecord(record)};
    }
    let channelPort = port;
    if (!channelPort) {
        const sameHost = record.channels.find(c => discoveryHostKey(c.host) === discoveryHostKey(host));
        channelPort = sameHost?.port || 0;
    }
    record.confirmed = true;
    discoveryConfirmationCount++;
    const inboundAlias = normalizeLanRemoteAlias(input.alias);
    if (inboundAlias) record.alias = inboundAlias;
    if (input.protocolVersion) record.version = sanitizeLanRemoteSingleLineText(input.protocolVersion).slice(0, 40);
    if (input.deviceModel) record.deviceModel = sanitizeLanRemoteSingleLineText(input.deviceModel).slice(0, 80);
    if (input.download !== undefined) record.download = input.download === true;
    const claimedFp = String(input.fingerprint || "").trim().toUpperCase();
    if (!record.fingerprint && (certFp || claimedFp)) record.fingerprint = String(certFp || claimedFp).trim().toUpperCase();
    if (tlsVerified) discoveryMarkVerified(record);
    if (!channelPort) {
        pushDiscoveryLog(record, {type: "inbound", timestamp: now, channel: `${protocol}://${formatLanHostForUrl(host)}`});
        if (inboundAlias) notifyLanDiscoveryFavoriteAlias(record, inboundAlias);
        return {ignored: false, record: cloneDiscoveryRecord(record)};
    }
    const channel: LanDiscoveryChannel = {
        protocol,
        host,
        port: channelPort,
        outbound: "untested",
        outboundAt: 0,
        outboundError: "",
        inboundAt: 0,
        lastConfirmedAt: 0,
    };
    discoveryApplyInbound(record, channel, now);
    pushDiscoveryLog(record, {type: "inbound", timestamp: now, channel: discoveryChannelKey(channel)});
    if (input.alias) notifyLanDiscoveryFavoriteAlias(record, input.alias);
    return {ignored: false, record: cloneDiscoveryRecord(record)};
}

function parseDiscoveryBaseUrl(baseUrl: string): {protocol: LanDiscoveryChannelProtocol; host: string; port: number} | null {
    const raw = String(baseUrl || "").trim();
    if (!raw) return null;
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        const url = new URL(withScheme);
        const protocol = normalizeDiscoveryChannelProtocol(url.protocol.replace(/:$/, ""));
        const host = normalizeDiscoveryHost(url.hostname);
        const port = Number(url.port) || (protocol === "https" ? 443 : 80);
        if (!host || !port) return null;
        return {protocol, host, port};
    } catch {
        return null;
    }
}

export interface LanDiscoveryEndpointOutcomeInput {
    peerId?: string;
    fingerprint?: string;
    baseUrl?: string;
    protocol?: string;
    host?: string;
    port?: number;
    ok: boolean;
    error?: string;
}

function findDiscoveryRecordByChannel(channel: {protocol: LanDiscoveryChannelProtocol; host: string; port: number}, fingerprint?: string): LanDiscoveryDeviceRecord | null {
    const fp = String(fingerprint || "").trim().toUpperCase();
    const hostKey = discoveryHostKey(channel.host);
    let fallback: LanDiscoveryDeviceRecord | null = null;
    for (const record of discoveryRecords.values()) {
        const has = record.channels.some(c =>
            c.protocol === channel.protocol && c.port === channel.port && discoveryHostKey(c.host) === hostKey);
        if (!has) continue;
        if (fp && record.fingerprint && record.fingerprint.toUpperCase() === fp) return record;
        if (!fallback) fallback = record;
    }
    return fallback;
}

/** 记录任意出站 HTTP(S) 请求结果（临时发送、下载、LocalSend 原始请求等）：只更新已知设备/通道，不创建新设备。 */
export function recordLanDeviceOutbound(input: LanDiscoveryEndpointOutcomeInput): LanDiscoveryDeviceRecord | null {
    let channel: {protocol: LanDiscoveryChannelProtocol; host: string; port: number} | null = null;
    if (input.baseUrl) {
        channel = parseDiscoveryBaseUrl(input.baseUrl);
    } else if (input.host && input.port) {
        channel = {
            protocol: normalizeDiscoveryChannelProtocol(input.protocol),
            host: normalizeDiscoveryHost(input.host),
            port: Math.max(0, Math.floor(Number(input.port) || 0)),
        };
    }
    if (!channel || !channel.host || !channel.port) return null;
    const peerId = String(input.peerId || "").trim();
    let record = peerId && !peerId.startsWith("manual:") ? findDiscoveryRecord(peerId) : null;
    if (!record && input.fingerprint) record = findDiscoveryRecord("", input.fingerprint);
    if (!record) record = findDiscoveryRecordByChannel(channel, input.fingerprint);
    if (!record) return null;
    if (discoveryObservationIgnored(record, channel.protocol)) return cloneDiscoveryRecord(record);
    const now = Date.now();
    if (input.ok) {
        const fp = String(input.fingerprint || "").trim().toUpperCase();
        if (channel.protocol === "https" && fp && record.fingerprint && record.fingerprint.toUpperCase() !== fp) {
            // 该地址当前证书属于另一台设备，不更新当前记录
            return null;
        }
        record.confirmed = true;
        if (channel.protocol === "https") discoveryMarkVerified(record);
        const full: LanDiscoveryChannel = {...channel, outbound: "reachable", outboundAt: now, outboundError: "", inboundAt: 0, lastConfirmedAt: now};
        discoveryApplyReached(record, full, now);
        pushDiscoveryLog(record, {type: "outbound", timestamp: now, channel: discoveryChannelKey(channel)});
    } else {
        discoveryApplyFailed(record, {...channel, outbound: "failed", outboundAt: now, outboundError: String(input.error || "").slice(0, 200), inboundAt: 0, lastConfirmedAt: 0}, String(input.error || ""), now);
        pushDiscoveryLog(record, {type: "outbound-failed", timestamp: now, channel: discoveryChannelKey(channel), error: String(input.error || "").slice(0, 200)});
    }
    return cloneDiscoveryRecord(record);
}

function discoveryChannelRank(channel: LanDiscoveryChannel): number {
    if (channel.outbound === "reachable") return 2;
    if (channel.outbound === "untested") return 1;
    return 0;
}

/** 返回设备当前最佳通道（按可达性、地址优先级、最近确认时间排序；参考 LocalSend DiscoveryStore::get_best_channel）。 */
export function getLanDeviceBestChannel(deviceId: string): LanDiscoveryChannel | null {
    const record = findDiscoveryRecord(deviceId);
    if (!record || !record.channels.length) return null;
    const sorted = [...record.channels].sort((a, b) => {
        const rank = discoveryChannelRank(b) - discoveryChannelRank(a);
        if (rank !== 0) return rank;
        const pref = discoveryAddressPreference(b.host) - discoveryAddressPreference(a.host);
        if (pref !== 0) return pref;
        return b.lastConfirmedAt - a.lastConfirmedAt;
    });
    return {...sorted[0]};
}

export type LanDiscoveryDirectionState = "works" | "unknown" | "failed";

export interface LanDiscoveryReachability {
    /** 本机 → 对端：任一通道可达即 works；没有可达但至少一条失败为 failed；其余 unknown（未测试/无通道） */
    outgoing: "works" | "unknown" | "failed";
    /** 对端 → 本机：任一通道收到过入站请求即 works，否则 unknown */
    incoming: "works" | "unknown";
    channels: number;
    inboundAt: number;
    outboundAt: number;
    outboundError: string;
    https: boolean;
}

/** 把设备各通道方向状态汇总为每方向一个状态（参考 LocalSend ef257891 device_details_page.dart 方向箭头）。 */
export function computeLanDiscoveryReachability(record: LanDiscoveryDeviceRecord | null | undefined): LanDiscoveryReachability {
    const channels = Array.isArray(record?.channels) ? record!.channels : [];
    let incomingAt = 0;
    let reachableAt = 0;
    let failedAt = 0;
    let failedError = "";
    let https = false;
    for (const channel of channels) {
        if (channel.protocol === "https") https = true;
        if (channel.inboundAt > incomingAt) incomingAt = channel.inboundAt;
        if (channel.outbound === "reachable" && channel.outboundAt >= reachableAt) reachableAt = channel.outboundAt;
        if (channel.outbound === "failed" && channel.outboundAt >= failedAt) {
            failedAt = channel.outboundAt;
            failedError = channel.outboundError || "";
        }
    }
    const outgoing: LanDiscoveryReachability["outgoing"] = reachableAt > 0 || channels.some(c => c.outbound === "reachable")
        ? "works"
        : channels.some(c => c.outbound === "failed") ? "failed" : "unknown";
    return {
        outgoing,
        incoming: channels.some(c => c.inboundAt > 0) ? "works" : "unknown",
        channels: channels.length,
        inboundAt: incomingAt,
        outboundAt: outgoing === "works" ? reachableAt : failedAt,
        outboundError: outgoing === "failed" ? failedError : "",
        https,
    };
}

/** 读取设备当前通道方向汇总；设备不存在时返回 null。 */
export function getLanDeviceReachability(deviceId: string): LanDiscoveryReachability | null {
    const record = findDiscoveryRecord(deviceId);
    return record ? computeLanDiscoveryReachability(record) : null;
}

/** 精确查找某设备的指定协议/地址/端口通道（用于入站注册后判断是否需要回拨探测）。 */
export function getLanDeviceChannel(deviceId: string, protocol: string, host: string, port: number): LanDiscoveryChannel | null {
    const record = findDiscoveryRecord(deviceId);
    const normalizedHost = normalizeDiscoveryHost(host);
    const normalizedPort = Math.max(0, Math.floor(Number(port) || 0));
    if (!record || !normalizedHost || !normalizedPort) return null;
    const normalizedProtocol = normalizeDiscoveryChannelProtocol(protocol);
    const key = discoveryHostKey(normalizedHost);
    const found = record.channels.find(c =>
        c.protocol === normalizedProtocol
        && c.port === normalizedPort
        && discoveryHostKey(c.host) === key);
    return found ? {...found} : null;
}

export interface LanDiscoveryPreferredBaseUrl {
    baseUrl: string;
    protocol: LanDiscoveryChannelProtocol;
    host: string;
    port: number;
    fingerprint: string;
    verified: boolean;
    source: "channel" | "fallback";
}

/** 按发现记录选择拨号地址；无记录时回退到调用方给出的地址（用于收藏/手工目标）。 */
export function resolveLanPreferredBaseUrl(deviceId: string, fallbackBaseUrl = "", fallbackFingerprint = ""): LanDiscoveryPreferredBaseUrl | null {
    const record = findDiscoveryRecord(deviceId);
    const best = getLanDeviceBestChannel(deviceId);
    if (best) {
        return {
            baseUrl: discoveryChannelKey(best),
            protocol: best.protocol,
            host: best.host,
            port: best.port,
            fingerprint: record?.fingerprint || fallbackFingerprint || "",
            verified: record?.verified === true,
            source: "channel",
        };
    }
    const parsed = parseDiscoveryBaseUrl(fallbackBaseUrl);
    if (!parsed) return null;
    return {
        baseUrl: discoveryChannelKey(parsed),
        protocol: parsed.protocol,
        host: parsed.host,
        port: parsed.port,
        fingerprint: record?.fingerprint || fallbackFingerprint || "",
        verified: record?.verified === true,
        source: "fallback",
    };
}

export function getLanDeviceDiscoveryRecord(deviceId: string): LanDiscoveryDeviceRecord | null {
    const record = findDiscoveryRecord(deviceId);
    return record ? cloneDiscoveryRecord(record) : null;
}

/** 列出所有发现记录（按首次发现顺序；参考 LocalSend DiscoveryStore::devices）。 */
export function listLanDiscoveryRecords(): LanDiscoveryDeviceRecord[] {
    const readPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "read");
    if (!readPlan.proceed || !readPlan.readRecords) return [];
    return Array.from(discoveryRecords.values())
        .sort((a, b) => a.firstSeenAt - b.firstSeenAt)
        .map(cloneDiscoveryRecord);
}

/** 汇总设备通道状态文本（设备面板/诊断用）。 */
export function describeLanDeviceDiscovery(deviceId: string): string {
    const record = findDiscoveryRecord(deviceId);
    if (!record || !record.channels.length) return "";
    const best = getLanDeviceBestChannel(deviceId);
    const verified = record.verified ? " · HTTPS 已验证" : "";
    const bestText = best ? `${best.protocol.toUpperCase()} ${best.outbound === "reachable" ? "可达" : best.outbound === "failed" ? "失败" : "待测"}` : "";
    return `通道 ${record.channels.length}${bestText ? ` · ${bestText}` : ""}${verified} · 日志 ${record.logs.length}`;
}

/** 清空发现记录（传 deviceId 只清该设备日志保留通道；不传 deviceId 清空全部设备记录）。 */
export function clearLanDeviceDiscoveryLogs(deviceId?: string): void {
    if (deviceId) {
        const record = findDiscoveryRecord(deviceId);
        if (record) {
            record.logs = [];
            record.lastUpdatedAt = Date.now();
        }
        return;
    }
    const clearPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "clear-manual");
    if (clearPlan.proceed && clearPlan.clearRecords) discoveryRecords.clear();
}

/** 测试用：彻底重置发现记录。 */
export function resetLanDiscoveryStoreForTest(): void {
    const clearPlan = lanDiscoveryRecordsSharedPlan(discoveryRecords instanceof Map, "clear-reset");
    if (clearPlan.proceed && clearPlan.clearRecords) discoveryRecords.clear();
    discoveryConfirmationCount = 0;
    discoveryLifecycleShared.localSendAnnouncementLogSignatures.clear();
}

/**
 * 0.6.1156：设备发现与互传 UDP 套接字及广播定时器共享运行时生命周期计划。
 * IPv4 发现套接字、IPv6 组播套接字、互传 IPv4/IPv6 监听套接字与广播周期定时器提升到全局运行时；
 * 热更新后新 bundle 复用旧 bundle 的监听句柄与广播定时器，停止/重启时可关闭旧套接字并清除旧定时器，避免重复绑定与泄漏；
 * 仅当前赋值允许登记套接字、仅匹配当前句柄允许清空或错误清理、旧句柄关闭不影响新句柄、停止互传同时清空两个互传句柄；未知阶段与无效共享一律拒绝。
 */
export type LanDiscoverySocketsSharedPhase = "init-existing" | "init-new" | "socket-assign" | "socket-close-current" | "socket-close-stale" | "socket6-assign" | "socket6-close-current" | "localsend-v4-assign" | "localsend-v4-close-current" | "localsend-v4-close-stale" | "localsend-v6-assign" | "localsend-v6-close-current" | "localsend-v6-close-stale" | "timer-arm" | "timer-clear" | "localsend-stop";
export interface LanDiscoverySocketsSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    setSocket: boolean;
    clearSocket: boolean;
    setSocket6: boolean;
    clearSocket6: boolean;
    setLocalSendSocket: boolean;
    clearLocalSendSocket: boolean;
    setLocalSendSocket6: boolean;
    clearLocalSendSocket6: boolean;
    setTimer: boolean;
    clearTimer: boolean;
    ignore: boolean;
}
export function lanDiscoverySocketsSharedPlan(sharedValid: boolean, phase: LanDiscoverySocketsSharedPhase): LanDiscoverySocketsSharedPlan {
    const off: LanDiscoverySocketsSharedPlan = {proceed: false, reuseShared: false, createShared: false, setSocket: false, clearSocket: false, setSocket6: false, clearSocket6: false, setLocalSendSocket: false, clearLocalSendSocket: false, setLocalSendSocket6: false, clearLocalSendSocket6: false, setTimer: false, clearTimer: false, ignore: false};
    const known: LanDiscoverySocketsSharedPhase[] = ["init-existing", "init-new", "socket-assign", "socket-close-current", "socket-close-stale", "socket6-assign", "socket6-close-current", "localsend-v4-assign", "localsend-v4-close-current", "localsend-v4-close-stale", "localsend-v6-assign", "localsend-v6-close-current", "localsend-v6-close-stale", "timer-arm", "timer-clear", "localsend-stop"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "socket-assign") return {...off, proceed: true, setSocket: true};
    if (phase === "socket-close-current") return {...off, proceed: true, clearSocket: true};
    if (phase === "socket-close-stale") return {...off, ignore: true};
    if (phase === "socket6-assign") return {...off, proceed: true, setSocket6: true};
    if (phase === "socket6-close-current") return {...off, proceed: true, clearSocket6: true};
    if (phase === "localsend-v4-assign") return {...off, proceed: true, setLocalSendSocket: true};
    if (phase === "localsend-v4-close-current") return {...off, proceed: true, clearLocalSendSocket: true};
    if (phase === "localsend-v4-close-stale") return {...off, ignore: true};
    if (phase === "localsend-v6-assign") return {...off, proceed: true, setLocalSendSocket6: true};
    if (phase === "localsend-v6-close-current") return {...off, proceed: true, clearLocalSendSocket6: true};
    if (phase === "localsend-v6-close-stale") return {...off, ignore: true};
    if (phase === "timer-arm") return {...off, proceed: true, setTimer: true};
    if (phase === "timer-clear") return {...off, proceed: true, clearTimer: true};
    if (phase === "localsend-stop") return {...off, proceed: true, clearLocalSendSocket: true, clearLocalSendSocket6: true};
    return off;
}
export function lanDiscoverySocketsShared1156ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoverySocketsSharedPlan;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const sockAssign = p(true, "socket-assign");
    const sockClear = p(true, "socket-close-current");
    const sockStale = p(true, "socket-close-stale");
    const sock6Assign = p(true, "socket6-assign");
    const sock6Clear = p(true, "socket6-close-current");
    const ls4Assign = p(true, "localsend-v4-assign");
    const ls4Clear = p(true, "localsend-v4-close-current");
    const ls4Stale = p(true, "localsend-v4-close-stale");
    const ls6Assign = p(true, "localsend-v6-assign");
    const ls6Clear = p(true, "localsend-v6-close-current");
    const ls6Stale = p(true, "localsend-v6-close-stale");
    const timerArm = p(true, "timer-arm");
    const timerClear = p(true, "timer-clear");
    const lsStop = p(true, "localsend-stop");
    const unknown = p(true, "unknown" as LanDiscoverySocketsSharedPhase);
    const off = (x: LanDiscoverySocketsSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setSocket === false && x.clearSocket === false && x.setSocket6 === false && x.clearSocket6 === false && x.setLocalSendSocket === false && x.clearLocalSendSocket === false && x.setLocalSendSocket6 === false && x.clearLocalSendSocket6 === false && x.setTimer === false && x.clearTimer === false && x.ignore === false;
    const ignored = (x: LanDiscoverySocketsSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.setSocket === false && x.clearSocket === false && x.setSocket6 === false && x.clearSocket6 === false && x.setLocalSendSocket === false && x.clearLocalSendSocket === false && x.setLocalSendSocket6 === false && x.clearLocalSendSocket6 === false && x.setTimer === false && x.clearTimer === false && x.ignore === true;
    const checks = [
        {name: "初始化发现已有有效共享套接字运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享套接字运行时创建套接字与广播定时器槽位，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "发现 IPv4 套接字当前赋值登记，当前关闭清理句柄，旧句柄关闭忽略", pass: sockAssign.proceed === true && sockAssign.setSocket === true && sockClear.proceed === true && sockClear.clearSocket === true && ignored(sockStale)},
        {name: "发现 IPv6 组播套接字当前赋值登记与当前关闭清理", pass: sock6Assign.proceed === true && sock6Assign.setSocket6 === true && sock6Clear.proceed === true && sock6Clear.clearSocket6 === true},
        {name: "互传 IPv4 监听套接字当前赋值/当前关闭清理，旧句柄关闭忽略", pass: ls4Assign.proceed === true && ls4Assign.setLocalSendSocket === true && ls4Clear.proceed === true && ls4Clear.clearLocalSendSocket === true && ignored(ls4Stale)},
        {name: "互传 IPv6 监听套接字当前赋值/当前关闭清理，旧句柄关闭忽略", pass: ls6Assign.proceed === true && ls6Assign.setLocalSendSocket6 === true && ls6Clear.proceed === true && ls6Clear.clearLocalSendSocket6 === true && ignored(ls6Stale)},
        {name: "广播定时器当前布置登记与当前停止清理", pass: timerArm.proceed === true && timerArm.setTimer === true && timerClear.proceed === true && timerClear.clearTimer === true},
        {name: "停止互传同时清空 IPv4/IPv6 句柄，未知共享阶段与无效共享拒绝全部动作", pass: lsStop.proceed === true && lsStop.clearLocalSendSocket === true && lsStop.clearLocalSendSocket6 === true && off(unknown) && off(p(false, "socket-assign")) && off(p(false, "localsend-stop")) && off(p(false, "timer-arm"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanDiscoverySocketsSharedRuntimeState {
    socket: any;
    socket6: any;
    localSendSocket: any;
    localSendSocket6: any;
    broadcastTimer: any;
}
const discoverySocketsSharedFallback: LanDiscoverySocketsSharedRuntimeState = {socket: null, socket6: null, localSendSocket: null, localSendSocket6: null, broadcastTimer: null};
export function sharedDiscoverySocketsState(): LanDiscoverySocketsSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanDiscoverySocketsSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "socket" in existing && "socket6" in existing && "localSendSocket" in existing && "localSendSocket6" in existing && "broadcastTimer" in existing);
        const init = lanDiscoverySocketsSharedPlan(valid, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanDiscoverySocketsSharedRuntimeState;
        if (init.createShared) {
            const created: LanDiscoverySocketsSharedRuntimeState = {socket: null, socket6: null, localSendSocket: null, localSendSocket6: null, broadcastTimer: null};
            g.__syfeLanDiscoverySocketsSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return discoverySocketsSharedFallback;
}
const discoverySocketsShared = sharedDiscoverySocketsState();
// 0.6.1156：发现/互传组播套接字与广播定时器已提升到共享运行时 discoverySocketsShared（见上方）。
let ipv4Error = "";
let ipv4ReusePortAttempted = false;
let ipv4ReusePortUsed = false;
let ipv4ReusePortFallbackError = "";
let multicastReady = false;
let multicastJoined = 0;
let multicastError = "";
let multicastGroup = "";
let multicastPort = 0;
let localSendReady = false;
let localSendError = "";
let localSendJoined = 0;
let localSendV6Ready = false;
let localSendV6Error = "";
let localSendV6Joined = 0;
let localSendBoundGroup = "";
let localSendDgram: any = null;
/**
 * 0.6.1144：互传协议组播监听自动重启定时器与退避延迟共享运行时生命周期计划。
 * 重启定时器句柄、退避延迟、代次与归属令牌提升到全局运行时；热更新后新 bundle 启动监听时接管并清除旧 bundle 遗留重启定时器、
 * 重置退避延迟与代次；无在途定时器时按当前退避延迟布置新定时器，已有定时器不重复布置；仅仍为当前归属、当前句柄与当前代次的重启回调
 * 才允许重新绑定，已被替换或清理的旧回调忽略；仅当前归属清理才取消定时器并重置退避延迟，旧归属停止不影响新定时器；未知阶段与无效共享一律拒绝。
 */
export type LanLocalSendRestartTimerSharedPhase = "init-existing" | "init-new" | "arm" | "fire-current" | "fire-stale" | "clear-current" | "clear-stale";
export interface LanLocalSendRestartTimerSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    armTimer: boolean;
    advanceDelay: boolean;
    runRestart: boolean;
    clearTimer: boolean;
    resetDelay: boolean;
    ignore: boolean;
}
export function lanLocalSendRestartTimerSharedLifecyclePlan(sharedValid: boolean, slotValid: boolean, phase: LanLocalSendRestartTimerSharedPhase): LanLocalSendRestartTimerSharedPlan {
    const off: LanLocalSendRestartTimerSharedPlan = {proceed: false, reuseShared: false, createShared: false, armTimer: false, advanceDelay: false, runRestart: false, clearTimer: false, resetDelay: false, ignore: false};
    const known: LanLocalSendRestartTimerSharedPhase[] = ["init-existing", "init-new", "arm", "fire-current", "fire-stale", "clear-current", "clear-stale"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "arm") return slotValid === false ? {...off, proceed: true, armTimer: true, advanceDelay: true} : off;
    if (phase === "fire-current") return slotValid === true ? {...off, proceed: true, runRestart: true} : off;
    if (phase === "fire-stale") return {...off, ignore: true};
    if (phase === "clear-current") return {...off, proceed: true, clearTimer: true, resetDelay: true};
    return {...off, ignore: true};
}
export function lanLocalSendRestartTimerSharedLifecycle1144ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLocalSendRestartTimerSharedLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const armIdle = p(true, false, "arm");
    const armBusy = p(true, true, "arm");
    const fireCurrent = p(true, true, "fire-current");
    const fireBusyEmpty = p(true, false, "fire-current");
    const fireStale = p(true, false, "fire-stale");
    const clearCurrent = p(true, true, "clear-current");
    const clearStale = p(true, false, "clear-stale");
    const unknown = p(true, true, "unknown" as LanLocalSendRestartTimerSharedPhase);
    const off = (x: LanLocalSendRestartTimerSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.armTimer === false && x.advanceDelay === false && x.runRestart === false && x.clearTimer === false && x.resetDelay === false && x.ignore === false;
    const ignored = (x: LanLocalSendRestartTimerSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.armTimer === false && x.advanceDelay === false && x.runRestart === false && x.clearTimer === false && x.resetDelay === false && x.ignore === true;
    const checks = [
        {name: "初始化发现已有有效共享重启定时器运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享重启定时器运行时创建定时器槽位与退避延迟，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "无在途重启定时器时按当前退避延迟布置新定时器并递增退避", pass: armIdle.proceed === true && armIdle.armTimer === true && armIdle.advanceDelay === true && armIdle.runRestart === false && armIdle.clearTimer === false},
        {name: "已有在途重启定时器时不重复布置新的重启定时器", pass: off(armBusy)},
        {name: "当前归属且句柄未替换的重启定时器触发允许重新绑定", pass: fireCurrent.proceed === true && fireCurrent.runRestart === true && fireCurrent.armTimer === false && fireCurrent.clearTimer === false && off(fireBusyEmpty)},
        {name: "已被替换或已清理的旧重启定时器触发忽略", pass: ignored(fireStale)},
        {name: "当前归属清理取消定时器并重置退避延迟，旧归属清理忽略不影响新定时器", pass: clearCurrent.proceed === true && clearCurrent.clearTimer === true && clearCurrent.resetDelay === true && clearCurrent.armTimer === false && ignored(clearStale)},
        {name: "未知重启定时器共享阶段与无效共享拒绝全部动作", pass: off(unknown) && off(p(false, false, "arm")) && off(p(false, true, "fire-current")) && off(p(false, true, "clear-current")) && off(p(false, false, "fire-stale"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanLocalSendRestartTimerSharedRuntimeState {
    timer: any;
    delayMs: number;
    epoch: number;
    owner: object | null;
}
const localSendRestartTimerSharedFallback: LanLocalSendRestartTimerSharedRuntimeState = {timer: null, delayMs: 0, epoch: 0, owner: null};
export function sharedLocalSendRestartTimerState(): LanLocalSendRestartTimerSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanLocalSendRestartTimerSharedRuntime;
        const valid = !!(existing && typeof existing === "object" && "timer" in existing && "delayMs" in existing && "epoch" in existing && "owner" in existing);
        const init = lanLocalSendRestartTimerSharedLifecyclePlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanLocalSendRestartTimerSharedRuntimeState;
        if (init.createShared) {
            const created: LanLocalSendRestartTimerSharedRuntimeState = {timer: null, delayMs: 0, epoch: 0, owner: null};
            g.__syfeLanLocalSendRestartTimerSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return localSendRestartTimerSharedFallback;
}
const localSendRestartTimerOwnerToken = {};
const localSendRestartShared = sharedLocalSendRestartTimerState();
let localSendRestartTimerSet: ((fn: () => void, ms: number) => any) | null = null;
let localSendRestartTimerClear: ((timer: any) => void) | null = null;
const LOCALSEND_LISTENER_RESTART_BASE_MS = 1000;
const LOCALSEND_LISTENER_RESTART_MAX_MS = 30000;
/**
 * 0.6.1150：设备发现与互传公告生命周期共享运行时计划。插件热更新/一键局域网更新后复用旧 bundle 的发现绑定代次、
 * 组播监听代次、互传公告与 IPv4/IPv6 绑定代次、公告定时器集合、互传对端表、公告日志去重表与发送错误去重集合，
 * 新 bundle 停止发现/互传时递增共享代次并清理共享定时器与对端表，旧 bundle 的异步发送回调与旧公告定时器回调因代次或定时器归属不匹配而失效。
 */
export type LanDiscoveryLifecycleSharedPhase = "init-existing" | "init-new" | "stop-discovery" | "stop-local-send" | "announce-clear" | "announce-add" | "timer-fire-current" | "timer-fire-stale";
export interface LanDiscoveryLifecycleSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    advanceDiscoveryEpochs: boolean;
    advanceLocalSendEpochs: boolean;
    clearAnnounceTimers: boolean;
    clearLocalSendPeers: boolean;
    clearLogSignatures: boolean;
    addTimer: boolean;
    removeTimer: boolean;
    sendAnnounce: boolean;
    ignore: boolean;
}
export function lanDiscoveryLifecycleSharedPlan(sharedValid: boolean, slotValid: boolean, phase: LanDiscoveryLifecycleSharedPhase): LanDiscoveryLifecycleSharedPlan {
    const off: LanDiscoveryLifecycleSharedPlan = {proceed: false, reuseShared: false, createShared: false, advanceDiscoveryEpochs: false, advanceLocalSendEpochs: false, clearAnnounceTimers: false, clearLocalSendPeers: false, clearLogSignatures: false, addTimer: false, removeTimer: false, sendAnnounce: false, ignore: false};
    const known: LanDiscoveryLifecycleSharedPhase[] = ["init-existing", "init-new", "stop-discovery", "stop-local-send", "announce-clear", "announce-add", "timer-fire-current", "timer-fire-stale"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "stop-discovery") return {...off, proceed: true, advanceDiscoveryEpochs: true};
    if (phase === "stop-local-send") return {...off, proceed: true, advanceLocalSendEpochs: true, clearAnnounceTimers: true, clearLocalSendPeers: true, clearLogSignatures: true};
    if (phase === "announce-clear") return {...off, proceed: true, clearAnnounceTimers: true};
    if (phase === "announce-add") return {...off, proceed: true, addTimer: true};
    if (phase === "timer-fire-current") return slotValid === true ? {...off, proceed: true, removeTimer: true, sendAnnounce: true} : off;
    return slotValid === false ? {...off, ignore: true} : off;
}
export function lanDiscoveryLifecycleShared1150ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoveryLifecycleSharedPlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, false, "init-new");
    const stopDiscovery = p(true, false, "stop-discovery");
    const stopLocalSend = p(true, false, "stop-local-send");
    const announceClear = p(true, false, "announce-clear");
    const announceAdd = p(true, false, "announce-add");
    const timerCurrent = p(true, true, "timer-fire-current");
    const timerCurrentMissing = p(true, false, "timer-fire-current");
    const timerStale = p(true, false, "timer-fire-stale");
    const timerStaleBusy = p(true, true, "timer-fire-stale");
    const invalidStop = p(false, false, "stop-local-send");
    const invalidAdd = p(false, false, "announce-add");
    const invalidFire = p(false, true, "timer-fire-current");
    const unknown = p(true, true, "unknown" as LanDiscoveryLifecycleSharedPhase);
    const off = (x: LanDiscoveryLifecycleSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.advanceDiscoveryEpochs === false && x.advanceLocalSendEpochs === false && x.clearAnnounceTimers === false && x.clearLocalSendPeers === false && x.clearLogSignatures === false && x.addTimer === false && x.removeTimer === false && x.sendAnnounce === false && x.ignore === false;
    const checks = [
        {name: "初始化发现已有有效共享发现生命周期运行时直接复用，缺失时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享发现生命周期运行时创建发现与互传代次、公告定时器集合和互传对端表，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "停止发现递增共享发现与组播监听代次，旧 bundle 异步回调因代次不匹配失效", pass: stopDiscovery.proceed === true && stopDiscovery.advanceDiscoveryEpochs === true && stopDiscovery.advanceLocalSendEpochs === false && stopDiscovery.clearAnnounceTimers === false && stopDiscovery.ignore === false},
        {name: "停止互传监听递增共享公告与绑定代次并清理共享公告定时器、互传对端表与公告日志去重表", pass: stopLocalSend.proceed === true && stopLocalSend.advanceLocalSendEpochs === true && stopLocalSend.clearAnnounceTimers === true && stopLocalSend.clearLocalSendPeers === true && stopLocalSend.clearLogSignatures === true && stopLocalSend.advanceDiscoveryEpochs === false && stopLocalSend.ignore === false},
        {name: "安排互传公告突发时先清理共享公告定时器集合再登记新定时器", pass: announceClear.proceed === true && announceClear.clearAnnounceTimers === true && announceClear.addTimer === false && announceAdd.proceed === true && announceAdd.addTimer === true && announceAdd.clearAnnounceTimers === false},
        {name: "当前共享公告定时器触发时从共享集合移除并按当前代次发送公告", pass: timerCurrent.proceed === true && timerCurrent.removeTimer === true && timerCurrent.sendAnnounce === true && timerCurrent.ignore === false && off(timerCurrentMissing)},
        {name: "已被清理或替换的旧公告定时器回调直接忽略，不移除新定时器也不发送公告", pass: timerStale.ignore === true && timerStale.removeTimer === false && timerStale.sendAnnounce === false && timerStale.proceed === false && off(timerStaleBusy)},
        {name: "未知共享发现生命周期阶段与无效共享拒绝全部动作", pass: off(unknown) && off(invalidStop) && off(invalidAdd) && off(invalidFire) && off(p(false, false, "stop-discovery")) && off(p(false, false, "announce-clear")) && off(p(false, false, "timer-fire-stale"))},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

/**
 * 0.6.1159：设备发现同协议对端表（peers）纳入共享发现生命周期运行时，避免热更新/重载后已发现设备丢失。
 * 初始化复用已有运行时并确保 peers 表存在，旧版本共享运行时缺少 peers 字段时就地补齐；
 * 新运行时创建时一并创建 peers 表；收到公告写入/刷新对端、过期清理、读取与清空均按阶段门控。
 */
export type LanDiscoveryPeersSharedPhase = "init-existing" | "init-new" | "upsert" | "expire" | "read" | "clear-start" | "clear-stop" | "clear-manual";
export interface LanDiscoveryPeersSharedPlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    ensurePeers: boolean;
    mutatePeers: boolean;
    deletePeer: boolean;
    readPeers: boolean;
    clearPeers: boolean;
}
export function lanDiscoveryPeersSharedPlan(sharedValid: boolean, phase: LanDiscoveryPeersSharedPhase): LanDiscoveryPeersSharedPlan {
    const off: LanDiscoveryPeersSharedPlan = {proceed: false, reuseShared: false, createShared: false, ensurePeers: false, mutatePeers: false, deletePeer: false, readPeers: false, clearPeers: false};
    const known: LanDiscoveryPeersSharedPhase[] = ["init-existing", "init-new", "upsert", "expire", "read", "clear-start", "clear-stop", "clear-manual"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true, ensurePeers: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "upsert") return {...off, proceed: true, mutatePeers: true};
    if (phase === "expire") return {...off, proceed: true, deletePeer: true};
    if (phase === "read") return {...off, proceed: true, readPeers: true};
    return {...off, proceed: true, clearPeers: true};
}
export function lanDiscoveryPeersShared1159ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoveryPeersSharedPlan;
    const off = (x: LanDiscoveryPeersSharedPlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.ensurePeers === false && x.mutatePeers === false && x.deletePeer === false && x.readPeers === false && x.clearPeers === false;
    const initOld = p(true, "init-existing");
    const initOldMissing = p(false, "init-existing");
    const initNew = p(false, "init-new");
    const initNewExisting = p(true, "init-new");
    const upsert = p(true, "upsert");
    const expire = p(true, "expire");
    const read = p(true, "read");
    const clearStart = p(true, "clear-start");
    const clearStop = p(true, "clear-stop");
    const clearManual = p(true, "clear-manual");
    const unknown = p(true, "unknown" as LanDiscoveryPeersSharedPhase);
    const checks = [
        {name: "初始化发现已有有效共享运行时复用并确保对端表存在，缺失共享时拒绝复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.ensurePeers === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享运行时创建运行时与对端表，已有共享时拒绝重复创建", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && initNew.ensurePeers === false && off(initNewExisting)},
        {name: "收到设备公告时仅允许写入或刷新共享对端表，不清理不读取不删除", pass: upsert.proceed === true && upsert.mutatePeers === true && upsert.clearPeers === false && upsert.deletePeer === false && upsert.readPeers === false},
        {name: "超时清理仅允许删除过期对端项，不整体清空不写入不读取", pass: expire.proceed === true && expire.deletePeer === true && expire.mutatePeers === false && expire.clearPeers === false && expire.readPeers === false},
        {name: "列出设备仅允许读取共享对端表，不修改不删除不清空", pass: read.proceed === true && read.readPeers === true && read.mutatePeers === false && read.deletePeer === false && read.clearPeers === false},
        {name: "启动清空、停止清空与手动清空三种场景均只允许清空共享对端表", pass: clearStart.proceed === true && clearStart.clearPeers === true && clearStop.proceed === true && clearStop.clearPeers === true && clearManual.proceed === true && clearManual.clearPeers === true && clearStart.mutatePeers === false && clearStop.deletePeer === false && clearManual.readPeers === false},
        {name: "无效共享运行时拒绝写入、清理、读取与清空全部操作", pass: off(p(false, "upsert")) && off(p(false, "expire")) && off(p(false, "read")) && off(p(false, "clear-start")) && off(p(false, "clear-stop")) && off(p(false, "clear-manual"))},
        {name: "未知对端表共享阶段即使共享有效也拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanDiscoveryLifecycleSharedRuntimeState {
    discoveryBindEpoch: number;
    multicastListenEpoch: number;
    localSendAnnounceEpoch: number;
    localSendV4BindEpoch: number;
    localSendV6BindEpoch: number;
    localSendAnnounceTimers: Set<ReturnType<typeof setTimeout>>;
    localSendPeers: Map<string, LanPeer>;
    localSendAnnouncementLogSignatures: Map<string, string>;
    reportedErrors: Set<string>;
    /** 0.6.1159：同协议设备发现在线对端表（热更新后继续沿用，不随旧 bundle 丢失）。 */
    peers: Map<string, LanPeer>;
}
const discoveryLifecycleSharedFallback: LanDiscoveryLifecycleSharedRuntimeState = {
    discoveryBindEpoch: 0, multicastListenEpoch: 0, localSendAnnounceEpoch: 0, localSendV4BindEpoch: 0, localSendV6BindEpoch: 0,
    localSendAnnounceTimers: new Set(), localSendPeers: new Map(), localSendAnnouncementLogSignatures: new Map(), reportedErrors: new Set(), peers: new Map(),
};
export function sharedLanDiscoveryLifecycleRuntime(): LanDiscoveryLifecycleSharedRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanDiscoveryLifecycleSharedRuntime;
        const valid = !!(existing && typeof existing === "object"
            && typeof existing.discoveryBindEpoch === "number" && typeof existing.multicastListenEpoch === "number"
            && typeof existing.localSendAnnounceEpoch === "number" && typeof existing.localSendV4BindEpoch === "number" && typeof existing.localSendV6BindEpoch === "number"
            && "localSendAnnounceTimers" in existing && "localSendPeers" in existing && "localSendAnnouncementLogSignatures" in existing && "reportedErrors" in existing);
        const init = lanDiscoveryLifecycleSharedPlan(valid, false, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) {
            const peersInit = lanDiscoveryPeersSharedPlan(true, "init-existing");
            if (peersInit.ensurePeers && !(existing.peers instanceof Map)) existing.peers = new Map<string, LanPeer>();
            return existing as LanDiscoveryLifecycleSharedRuntimeState;
        }
        if (init.createShared) {
            const peersInit = lanDiscoveryPeersSharedPlan(false, "init-new");
            if (!peersInit.createShared) return discoveryLifecycleSharedFallback;
            const created: LanDiscoveryLifecycleSharedRuntimeState = {
                discoveryBindEpoch: 0, multicastListenEpoch: 0, localSendAnnounceEpoch: 0, localSendV4BindEpoch: 0, localSendV6BindEpoch: 0,
                localSendAnnounceTimers: new Set(), localSendPeers: new Map(), localSendAnnouncementLogSignatures: new Map(), reportedErrors: new Set(),
                peers: new Map(),
            };
            g.__syfeLanDiscoveryLifecycleSharedRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return discoveryLifecycleSharedFallback;
}
const discoveryLifecycleShared = sharedLanDiscoveryLifecycleRuntime();

/** 0.6.1093：互传协议组播监听 IPv4/IPv6 异步绑定回调与关闭自动重启代际门控。startLocalSendListener/startLocalSendV6Listener 发起绑定时递增各自代次并捕获，旧套接字迟到的 onSocket/onBound/onError 不再登记全局套接字、置 ready、加入组播或公告，而是关闭遗留套接字；迟到的 onClose 不再登记自动重启；重启定时器回调仅在其所属族代次仍有效时继续重新绑定。stopLocalSendListener 递增两族代次使全部迟到回调失效。 */
export type LanLocalSendBindPhase = "socket" | "bound" | "error" | "closed" | "restart-fire";
export interface LanLocalSendBindPlan {
    proceed: boolean;
    assignSocket: boolean;
    updateReady: boolean;
    joinGroup: boolean;
    announce: boolean;
    reportError: boolean;
    armRestart: boolean;
    closeStale: boolean;
}
export function lanLocalSendBindLifecyclePlan(epoch: number, currentEpoch: number, phase: LanLocalSendBindPhase): LanLocalSendBindPlan {
    const off: LanLocalSendBindPlan = {proceed: false, assignSocket: false, updateReady: false, joinGroup: false, announce: false, reportError: false, armRestart: false, closeStale: false};
    const known: LanLocalSendBindPhase[] = ["socket", "bound", "error", "closed", "restart-fire"];
    if (!known.includes(phase)) return off;
    const current = epoch === currentEpoch;
    if (!current) return phase === "closed" || phase === "restart-fire" ? off : {...off, closeStale: true};
    if (phase === "socket") return {...off, proceed: true, assignSocket: true};
    if (phase === "bound") return {...off, proceed: true, assignSocket: true, updateReady: true, joinGroup: true, announce: true};
    if (phase === "error") return {...off, proceed: true, reportError: true};
    if (phase === "closed") return {...off, proceed: true, armRestart: true};
    return {...off, proceed: true};
}

/** 测试用：0.6.1093 互传协议组播监听 IPv4/IPv6 绑定异步回调与自动重启定时器代际门控（8 项）。 */
export function lanLocalSendBindLifecycle1093ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanLocalSendBindLifecyclePlan;
    const sockNow = p(4, 4, "socket");
    const sockOld = p(3, 4, "socket");
    const boundNow = p(4, 4, "bound");
    const boundOld = p(3, 4, "bound");
    const errNow = p(4, 4, "error");
    const errOld = p(3, 4, "error");
    const closedNow = p(4, 4, "closed");
    const closedOld = p(3, 4, "closed");
    const restartNow = p(4, 4, "restart-fire");
    const restartOld = p(3, 4, "restart-fire");
    const unknown = p(4, 4, "unknown" as LanLocalSendBindPhase);
    const off = (x: LanLocalSendBindPlan): boolean => x.proceed === false && x.assignSocket === false && x.updateReady === false && x.joinGroup === false && x.announce === false && x.reportError === false && x.armRestart === false && x.closeStale === false;
    const checks = [
        {name: "当前代互传监听套接字回调允许登记套接字", pass: sockNow.proceed === true && sockNow.assignSocket === true && sockNow.updateReady === false && sockNow.closeStale === false},
        {name: "过期代互传监听套接字回调拒绝登记并关闭遗留套接字", pass: sockOld.proceed === false && sockOld.assignSocket === false && sockOld.closeStale === true},
        {name: "当前代互传监听绑定成功允许更新就绪加入组播并公告", pass: boundNow.proceed === true && boundNow.assignSocket === true && boundNow.updateReady === true && boundNow.joinGroup === true && boundNow.announce === true && boundNow.closeStale === false},
        {name: "过期代互传监听绑定成功拒绝更新加入组播公告并关闭套接字", pass: boundOld.proceed === false && boundOld.assignSocket === false && boundOld.updateReady === false && boundOld.joinGroup === false && boundOld.announce === false && boundOld.closeStale === true},
        {name: "当前代互传监听错误允许记录错误", pass: errNow.proceed === true && errNow.reportError === true && errNow.assignSocket === false && errNow.updateReady === false},
        {name: "过期代互传监听错误拒绝记录错误并关闭过期套接字", pass: errOld.proceed === false && errOld.reportError === false && errOld.assignSocket === false && errOld.closeStale === true},
        {name: "当前代互传监听关闭允许登记自动重启而过期代关闭忽略", pass: closedNow.proceed === true && closedNow.armRestart === true && closedOld.proceed === false && closedOld.armRestart === false && closedOld.closeStale === false},
        {name: "重启定时器仅所属当前代触发且未知阶段全部拒绝", pass: restartNow.proceed === true && restartNow.assignSocket === false && restartNow.armRestart === false && restartOld.proceed === false && restartOld.assignSocket === false && withoutPlan(unknown)},
    ];
    function withoutPlan(x: LanLocalSendBindPlan): boolean { return off(x); }
    return {ok: checks.every(c => c.pass === true), checks};
}
/** 0.6.1095：IPv6 组播监听异步绑定/消息/错误回调与组播发送回调的代际门控。startLanMulticastSocket 每次发起监听前递增并捕获 discoveryLifecycleShared.multicastListenEpoch，旧代绑定的迟到 bound 不再更新 multicastReady/multicastJoined、加入组播或广播；旧代 message/error 不再投递或记录错误覆盖新代状态，只关闭遗留套接字；旧代发送成功/失败回调不再清理或污染 discoveryLifecycleShared.reportedErrors 去重集合；stopLanDiscovery 递增代次使所有旧回调失效。 */
export type LanMulticastListenPhase = "bound" | "message" | "error" | "send-success" | "send-error" | "stop";
export interface LanMulticastListenPlan {
    proceed: boolean;
    updateReady: boolean;
    joinGroup: boolean;
    broadcast: boolean;
    deliverMessage: boolean;
    reportSocketError: boolean;
    clearSendError: boolean;
    recordSendError: boolean;
    closeStale: boolean;
    stopCleanup: boolean;
}
export function lanMulticastListenLifecyclePlan(epoch: number, currentEpoch: number, phase: LanMulticastListenPhase): LanMulticastListenPlan {
    const off: LanMulticastListenPlan = {proceed: false, updateReady: false, joinGroup: false, broadcast: false, deliverMessage: false, reportSocketError: false, clearSendError: false, recordSendError: false, closeStale: false, stopCleanup: false};
    const known: LanMulticastListenPhase[] = ["bound", "message", "error", "send-success", "send-error", "stop"];
    if (!known.includes(phase)) return off;
    if (phase === "stop") return {...off, proceed: true, stopCleanup: true};
    if (epoch !== currentEpoch) {
        if (phase === "send-success" || phase === "send-error") return off;
        return {...off, closeStale: true};
    }
    if (phase === "bound") return {...off, proceed: true, updateReady: true, joinGroup: true, broadcast: true};
    if (phase === "message") return {...off, proceed: true, deliverMessage: true};
    if (phase === "error") return {...off, proceed: true, reportSocketError: true};
    if (phase === "send-success") return {...off, proceed: true, clearSendError: true};
    return {...off, proceed: true, recordSendError: true};
}

/** 测试用：0.6.1095 IPv6 组播监听绑定/消息/错误回调与组播发送错误标记代际门控（8 项）。 */
export function lanMulticastListenLifecycle1095ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanMulticastListenLifecyclePlan;
    const boundNow = p(5, 5, "bound");
    const boundOld = p(4, 5, "bound");
    const msgNow = p(5, 5, "message");
    const msgOld = p(4, 5, "message");
    const errNow = p(5, 5, "error");
    const errOld = p(4, 5, "error");
    const sendOkNow = p(5, 5, "send-success");
    const sendOkOld = p(4, 5, "send-success");
    const sendErrNow = p(5, 5, "send-error");
    const sendErrOld = p(4, 5, "send-error");
    const stopOld = p(1, 5, "stop");
    const stopNow = p(5, 5, "stop");
    const unknownNow = p(5, 5, "unknown" as LanMulticastListenPhase);
    const unknownOld = p(4, 5, "unknown" as LanMulticastListenPhase);
    const off = (x: LanMulticastListenPlan): boolean => x.proceed === false && x.updateReady === false && x.joinGroup === false && x.broadcast === false && x.deliverMessage === false && x.reportSocketError === false && x.clearSendError === false && x.recordSendError === false && x.closeStale === false && x.stopCleanup === false;
    const checks = [
        {name: "当前代 IPv6 组播绑定成功允许更新就绪加入组播并广播", pass: boundNow.proceed === true && boundNow.updateReady === true && boundNow.joinGroup === true && boundNow.broadcast === true && boundNow.closeStale === false},
        {name: "过期代 IPv6 组播绑定成功拒绝更新加入广播并关闭旧套接字", pass: boundOld.proceed === false && boundOld.updateReady === false && boundOld.joinGroup === false && boundOld.broadcast === false && boundOld.closeStale === true},
        {name: "当前代 IPv6 组播收到消息允许投递而过期代忽略并关闭", pass: msgNow.proceed === true && msgNow.deliverMessage === true && msgOld.proceed === false && msgOld.deliverMessage === false && msgOld.closeStale === true},
        {name: "当前代 IPv6 组播套接字错误允许记录而过期代错误不记录并关闭", pass: errNow.proceed === true && errNow.reportSocketError === true && errOld.proceed === false && errOld.reportSocketError === false && errOld.closeStale === true},
        {name: "当前代 IPv6 组播发送成功允许清理错误标记", pass: sendOkNow.proceed === true && sendOkNow.clearSendError === true && sendOkNow.recordSendError === false && sendOkNow.closeStale === false},
        {name: "过期代 IPv6 组播发送成功不清理新代错误标记", pass: off(sendOkOld)},
        {name: "当前代 IPv6 组播发送失败允许记录而过期代失败不污染错误标记", pass: sendErrNow.proceed === true && sendErrNow.recordSendError === true && sendErrNow.clearSendError === false && off(sendErrOld)},
        {name: "IPv6 组播停止阶段始终允许清理套接字且未知阶段全部拒绝", pass: stopOld.proceed === true && stopOld.stopCleanup === true && stopOld.updateReady === false && stopOld.broadcast === false && stopNow.proceed === true && stopNow.stopCleanup === true && off(unknownNow) && off(unknownOld)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
/** 0.6.1096：设备发现 IPv4 广播与第三方互传 IPv4/IPv6 公告发送异步回调的代际门控。广播发送捕获 discoveryLifecycleShared.discoveryBindEpoch，互传公告发送分别捕获 discoveryLifecycleShared.localSendV4BindEpoch/discoveryLifecycleShared.localSendV6BindEpoch；停止、重启或监听重新绑定后旧代发送成功回调不得清理新代 discoveryLifecycleShared.reportedErrors 错误去重标记，旧代失败回调不得向共享集合登记错误或重复记录日志，当前代仍按原流程成功清理失败登记并提示。 */
export type LanDiscoverySendPhase = "send-success" | "send-error";
export interface LanDiscoverySendPlan {
    proceed: boolean;
    clearReportedError: boolean;
    recordReportedError: boolean;
    logError: boolean;
}
export function lanDiscoverySendLifecyclePlan(epoch: number, currentEpoch: number, phase: LanDiscoverySendPhase): LanDiscoverySendPlan {
    const off: LanDiscoverySendPlan = {proceed: false, clearReportedError: false, recordReportedError: false, logError: false};
    const known: LanDiscoverySendPhase[] = ["send-success", "send-error"];
    if (!known.includes(phase)) return off;
    if (epoch !== currentEpoch) return off;
    if (phase === "send-success") return {...off, proceed: true, clearReportedError: true};
    return {...off, proceed: true, recordReportedError: true, logError: true};
}

/** 测试用：0.6.1096 设备发现广播与互传公告异步发送回调代际与共享错误标记门控（8 项）。 */
export function lanDiscoverySendLifecycle1096ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoverySendLifecyclePlan;
    const v4OkNow = p(7, 7, "send-success");
    const v4OkOld = p(6, 7, "send-success");
    const v4ErrNow = p(7, 7, "send-error");
    const v4ErrOld = p(6, 7, "send-error");
    const ls4OkNow = p(4, 4, "send-success");
    const ls6ErrNow = p(9, 9, "send-error");
    const ls4OkOld = p(3, 4, "send-success");
    const ls6ErrOld = p(8, 9, "send-error");
    const unknownNow = p(7, 7, "unknown" as LanDiscoverySendPhase);
    const unknownOld = p(6, 7, "unknown" as LanDiscoverySendPhase);
    const off = (x: LanDiscoverySendPlan): boolean => x.proceed === false && x.clearReportedError === false && x.recordReportedError === false && x.logError === false;
    const checks = [
        {name: "当前代 IPv4 广播发送成功允许清理错误标记", pass: v4OkNow.proceed === true && v4OkNow.clearReportedError === true && v4OkNow.recordReportedError === false && v4OkNow.logError === false},
        {name: "过期代 IPv4 广播发送成功不清理新代错误标记", pass: off(v4OkOld)},
        {name: "当前代 IPv4 广播发送失败允许登记错误标记并记录日志", pass: v4ErrNow.proceed === true && v4ErrNow.recordReportedError === true && v4ErrNow.logError === true && v4ErrNow.clearReportedError === false},
        {name: "过期代 IPv4 广播发送失败拒绝登记与记录日志", pass: off(v4ErrOld)},
        {name: "当前代互传 IPv4 公告发送成功允许清理错误标记", pass: ls4OkNow.proceed === true && ls4OkNow.clearReportedError === true && ls4OkNow.recordReportedError === false && ls4OkNow.logError === false},
        {name: "当前代互传 IPv6 公告发送失败允许登记错误标记并记录日志", pass: ls6ErrNow.proceed === true && ls6ErrNow.recordReportedError === true && ls6ErrNow.logError === true && ls6ErrNow.clearReportedError === false},
        {name: "过期代互传 IPv4 与 IPv6 公告发送回调拒绝清理和登记", pass: off(ls4OkOld) && off(ls6ErrOld)},
        {name: "发现发送回调未知阶段无论代次一律拒绝", pass: off(unknownNow) && off(unknownOld)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
// 公告仅用于诊断去重（同一设备连续突发公告只记一次），不参与可发送设备表。
let boundMulticastKey = "off";
let boundLocalSendKey = "off";
let boundInterfaceKey = "";
// 0.6.1156：广播定时器见共享运行时 discoverySocketsShared.broadcastTimer。
let pluginRef: any = null;
let advertisePort = 0;
let advertiseListenHost = "";
let boundPort = DISCOVERY_PORT;
let boundIntervalMs = BROADCAST_INTERVAL_MS;
let started = false;
let starting = false;
// 0.6.1159：同协议发现在线对端表改为共享运行时 discoveryLifecycleShared.peers，热更新后继续沿用。
const peers = discoveryLifecycleShared.peers;

/** 0.6.1092：设备发现 IPv4 UDP 绑定异步回调代际门控。startLanDiscovery 发起绑定前递增代次并捕获本次代次；stopLanDiscovery 或再次 start/restart 会递增代次，使旧套接字迟到的 onSocket/onBound/onError 只关闭遗留套接字，不再写入全局 socket、开始标记、广播定时器或错误状态；当前代回调仍按原流程登记套接字、更新 started/starting、创建广播定时器并立即广播。 */
export type LanDiscoveryBindPhase = "socket" | "bound" | "error" | "stop";
export interface LanDiscoveryBindPlan {
    proceed: boolean;
    assignSocket: boolean;
    updateBoundFlags: boolean;
    startTimer: boolean;
    broadcast: boolean;
    reportError: boolean;
    closeStale: boolean;
    stopCleanup: boolean;
}
export function lanDiscoveryBindLifecyclePlan(epoch: number, currentEpoch: number, phase: LanDiscoveryBindPhase): LanDiscoveryBindPlan {
    const off: LanDiscoveryBindPlan = {proceed: false, assignSocket: false, updateBoundFlags: false, startTimer: false, broadcast: false, reportError: false, closeStale: false, stopCleanup: false};
    const known: LanDiscoveryBindPhase[] = ["socket", "bound", "error", "stop"];
    if (!known.includes(phase)) return off;
    if (phase === "stop") return {...off, proceed: true, stopCleanup: true};
    const current = epoch === currentEpoch;
    if (!current) return {...off, closeStale: true};
    if (phase === "socket") return {...off, proceed: true, assignSocket: true};
    if (phase === "bound") return {...off, proceed: true, assignSocket: true, updateBoundFlags: true, startTimer: true, broadcast: true};
    return {...off, proceed: true, reportError: true};
}

/** 测试用：0.6.1092 设备发现 IPv4 UDP 绑定异步回调整体代际与遗留套接字关闭门控（8 项）。 */
export function lanDiscoveryBindLifecycle1092ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanDiscoveryBindLifecyclePlan;
    const sockNow = p(3, 3, "socket");
    const sockOld = p(2, 3, "socket");
    const boundNow = p(3, 3, "bound");
    const boundOld = p(2, 3, "bound");
    const errNow = p(3, 3, "error");
    const errOld = p(2, 3, "error");
    const stop = p(1, 3, "stop");
    const stopNow = p(3, 3, "stop");
    const unknown = p(3, 3, "unknown" as LanDiscoveryBindPhase);
    const off = (x: LanDiscoveryBindPlan): boolean => x.proceed === false && x.assignSocket === false && x.updateBoundFlags === false && x.startTimer === false && x.broadcast === false && x.reportError === false && x.closeStale === false && x.stopCleanup === false;
    const checks = [
        {name: "当前代绑定套接字回调允许登记套接字且不启动定时器", pass: sockNow.proceed === true && sockNow.assignSocket === true && sockNow.startTimer === false && sockNow.broadcast === false && sockNow.closeStale === false},
        {name: "过期代绑定套接字回调拒绝登记并关闭遗留套接字", pass: sockOld.proceed === false && sockOld.assignSocket === false && sockOld.closeStale === true && sockOld.startTimer === false},
        {name: "当前代绑定成功允许更新状态登记套接字启动广播定时器并立即广播", pass: boundNow.proceed === true && boundNow.assignSocket === true && boundNow.updateBoundFlags === true && boundNow.startTimer === true && boundNow.broadcast === true && boundNow.closeStale === false},
        {name: "过期代绑定成功拒绝更新状态登记启动定时器广播并关闭套接字", pass: boundOld.proceed === false && boundOld.assignSocket === false && boundOld.updateBoundFlags === false && boundOld.startTimer === false && boundOld.broadcast === false && boundOld.closeStale === true},
        {name: "当前代绑定错误允许记录错误且不更新绑定成功状态", pass: errNow.proceed === true && errNow.reportError === true && errNow.assignSocket === false && errNow.updateBoundFlags === false && errNow.startTimer === false},
        {name: "过期代绑定错误拒绝记录错误或影响新代并关闭过期套接字", pass: errOld.proceed === false && errOld.reportError === false && errOld.assignSocket === false && errOld.updateBoundFlags === false && errOld.closeStale === true},
        {name: "发现服务停止阶段始终允许清理且不做绑定成功动作", pass: stop.proceed === true && stop.stopCleanup === true && stop.assignSocket === false && stop.updateBoundFlags === false && stop.startTimer === false && stop.broadcast === false && stopNow.proceed === true && stopNow.stopCleanup === true},
        {name: "未知发现绑定阶段拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

function isIpv6Family(family: unknown): boolean {
    return family === "IPv6" || family === "6" || Number(family) === 6;
}

function isIpv4Family(family: unknown): boolean {
    return family === "IPv4" || family === "4" || Number(family) === 4;
}

function ipv6InterfaceEntries(configOverride?: any): Array<{name: string; address: string; joinArg: string; routable: boolean; scopeId?: number; mac: string}> {
    try {
        const req = getNativeRequire();
        if (!req) return [];
        const os = req("os");
        const nets = os.networkInterfaces?.() || {};
        const out: Array<{name: string; address: string; joinArg: string; routable: boolean; scopeId?: number; mac: string}> = [];
        for (const [name, list] of Object.entries(nets) as Array<[string, any[]]>) {
            const entries = list || [];
            if (!entries.length) continue;
            // 跳过点对点/蜂窝/隧道与不支持组播的网卡（参考 Syncthing 801ef0e22 / b7b494b7c）
            if (!describeLanInterfaceEligibility(name, entries).eligible) continue;
            // 网卡白名单/黑名单按整张网卡全部地址匹配（参考 LocalSend networkWhitelist/networkBlacklist）
            if (!interfaceEntriesAllowed(entries.map(item => item?.address), configOverride)) continue;
            for (const item of entries) {
                if (!item || item.internal || !isIpv6Family(item.family)) continue;
                const rawAddress = String(item.address || "").trim();
                if (!rawAddress) continue;
                const percent = rawAddress.indexOf("%");
                const embeddedScope = percent >= 0 ? rawAddress.slice(percent + 1) : "";
                const address = percent >= 0 ? rawAddress.slice(0, percent) : rawAddress;
                const words = parseIpv6Words(address);
                if (!words) continue;
                const numericScope = Number(item.scopeid);
                const scopeId = Number.isFinite(numericScope) && numericScope > 0 ? numericScope : undefined;
                const scopeText = embeddedScope || (scopeId ? String(scopeId) : "");
                const joinArg = scopeText ? `${address}%${scopeText}` : address;
                const loopback = words.slice(0, 7).every(w => w === 0) && words[7] === 1;
                const linkLocal = (words[0] & 0xffc0) === 0xfe80;
                const multicast = (words[0] & 0xff00) === 0xff00;
                const unspecified = words.every(w => w === 0);
                out.push({
                    name,
                    address,
                    joinArg,
                    routable: !loopback && !linkLocal && !multicast && !unspecified,
                    scopeId,
                    mac: String(item.mac || "").toLowerCase(),
                });
            }
        }
        return out;
    } catch {
        return [];
    }
}

function interfaceIPv4ForScope(rawAddress: string): string {
    const m = /%([^%]+)$/.exec(String(rawAddress || "").trim());
    if (!m) return "";
    const scope = m[1];
    try {
        const req = getNativeRequire();
        const os = req ? req("os") : null;
        const nets = os?.networkInterfaces?.() || {};
        let virtualFallback = "";
        for (const [name, list] of Object.entries(nets) as Array<[string, any[]]>) {
            const entries = list || [];
            if (!entries.length || !describeLanInterfaceEligibility(name, entries).eligible) continue;
            if (!interfaceEntriesAllowed(entries.map(item => item?.address))) continue;
            const matched = entries.some(item => {
                if (!item || item.internal || !isIpv6Family(item.family)) return false;
                return String(item.scopeid || "") === scope
                    || String(item.address || "").endsWith("%" + scope)
                    || name === scope;
            });
            if (!matched) continue;
            const v4 = entries.find(item => item && !item.internal && isIpv4Family(item.family)
                && item.address && !String(item.address || "").startsWith("169.254.") && !String(item.address || "").startsWith("127."));
            if (!v4) continue;
            const address = String(v4.address || "");
            if (!isVirtualInterface(name, String(v4.mac || ""))) return address;
            if (!virtualFallback) virtualFallback = address;
        }
        return virtualFallback;
    } catch {
        return "";
    }
}

function isUsableAdvertisedIpv4(address: string): boolean {
    return !!address && !address.startsWith("127.") && !address.startsWith("169.254.") && address !== "0.0.0.0";
}

/**
 * 根据 UDP 来源地址与包内声明的可用地址，选出最终用于 HTTP 连接的对端主机地址。
 * 参考 Syncthing dialer 的地址筛选：IPv6 组播收到的是链路本地来源，不能直接用于 URL
 * （WHATWG URL 不支持 IPv6 zone），优先采用接收网卡对应的 IPv4 / 包内声明的 IPv4，
 * 纯 IPv6 网络则回退到全局/ULA IPv6。
 */
export function resolveLanDiscoveryPeerAddress(rinfoAddress: string, advertised?: unknown): string {
    const raw = String(rinfoAddress || "").trim().replace(/^\[|\]$/g, "");
    const clean = raw.split("%")[0];
    const ip = parseLanIp(clean);
    if (!ip) return "";
    if (ip.family === 4) return clean;
    const adv = Array.isArray(advertised) ? advertised : [];
    const advIps = adv.map(item => parseLanIp(String(item || "").trim().replace(/^\[|\]$/g, "")))
        .filter((item): item is NonNullable<ReturnType<typeof parseLanIp>> => !!item);
    const adv4 = advIps.find((item): item is {family: 4; value: number} => item.family === 4 && isUsableAdvertisedIpv4(formatIpv4Value(item.value)));
    if (ip.words[0] === 0 && ip.words[1] === 0 && ip.words[2] === 0 && ip.words[3] === 0
        && ip.words[4] === 0 && ip.words[5] === 0xffff) {
        return formatIpv4Value(((ip.words[6] << 16) | ip.words[7]) >>> 0);
    }
    const scopedV4 = interfaceIPv4ForScope(raw);
    if (scopedV4) return scopedV4;
    if (adv4) return formatIpv4Value(adv4.value);
    const loopback = ip.words.slice(0, 7).every(w => w === 0) && ip.words[7] === 1;
    const linkLocal = (ip.words[0] & 0xffc0) === 0xfe80;
    const multicast = (ip.words[0] & 0xff00) === 0xff00;
    if (!loopback && !linkLocal && !multicast) return formatIpv6Words(ip.words);
    const adv6 = advIps.find((item): item is {family: 6; words: number[]} => {
        if (item.family !== 6) return false;
        const words = item.words;
        const v6Loop = words.slice(0, 7).every(w => w === 0) && words[7] === 1;
        return !v6Loop && (words[0] & 0xffc0) !== 0xfe80 && (words[0] & 0xff00) !== 0xff00;
    });
    if (adv6) return formatIpv6Words(adv6.words);
    // 纯 IPv6 链路本地网络：WHATWG URL 不接受 [fe80::1%scope]，沿用 LocalSend
    // scoped_host 思路保留数值 scope，由传输层编码成合成主机名再还原拨号地址。
    if (linkLocal && raw.includes("%")) {
        const scopeText = raw.slice(raw.indexOf("%") + 1).trim();
        if (/^\d{1,10}$/.test(scopeText) && Number(scopeText) <= 4294967295) {
            return `${formatIpv6Words(ip.words)}%${Number(scopeText)}`;
        }
    }
    return "";
}

/** LocalSend scoped_host 合成主机后缀：内部保留域，不会在公网 DNS 解析（参考 scoped_host.rs）。 */
const LAN_SCOPED_HOST_SUFFIX = ".scoped.localsend.internal";

/**
 * 把带数字接口作用域的 IPv6 链路本地地址编码成 URL 可表示的合成主机名。
 * 参考 LocalSend scoped_host::encode：fe80::1%3 -> fe80--1s3.scoped.localsend.internal。
 * 仅接受 IPv6 字面量 + u32 数字 scope；其它输入返回空串。
 */
export function encodeLanScopedIpv6Host(host: string): string {
    const raw = String(host || "").trim().replace(/^\[|\]$/g, "");
    const percent = raw.indexOf("%");
    if (percent <= 0 || percent !== raw.lastIndexOf("%")) return "";
    const addressText = raw.slice(0, percent);
    const scopeText = raw.slice(percent + 1);
    if (!/^\d{1,10}$/.test(scopeText)) return "";
    const scope = Number(scopeText);
    if (!Number.isInteger(scope) || scope < 0 || scope > 4294967295) return "";
    // 与 Rust Ipv6Addr Display 对齐：拒绝含点号的 IPv4 映射写法，输出压缩小写形式。
    if (addressText.includes(".")) return "";
    const words = parseIpv6Words(addressText);
    if (!words) return "";
    return `${formatIpv6Words(words).replace(/:/g, "-")}s${scope}${LAN_SCOPED_HOST_SUFFIX}`;
}

/**
 * 把合成主机名还原成可拨号的带 scope IPv6 地址；非合成主机或非法编码返回空串。
 * 参考 LocalSend scoped_host::decode。
 */
export function decodeLanScopedIpv6Host(host: string): string {
    const raw = String(host || "").trim().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!raw.endsWith(LAN_SCOPED_HOST_SUFFIX)) return "";
    const encoded = raw.slice(0, raw.length - LAN_SCOPED_HOST_SUFFIX.length);
    const split = encoded.indexOf("s");
    if (split <= 0 || split === encoded.length - 1) return "";
    const addressText = encoded.slice(0, split).replace(/-/g, ":");
    const scopeText = encoded.slice(split + 1);
    if (!/^\d{1,10}$/.test(scopeText)) return "";
    const scope = Number(scopeText);
    if (!Number.isInteger(scope) || scope < 0 || scope > 4294967295) return "";
    const words = parseIpv6Words(addressText);
    if (!words) return "";
    return `${formatIpv6Words(words)}%${scope}`;
}

/** 生成 URL 可表示的主机部分：带作用域的 IPv6 编码为合成主机名，其它 IPv6 加方括号。 */
export function formatLanHostForUrl(address: string): string {
    const raw = String(address || "").trim().replace(/^\[|\]$/g, "");
    if (!raw) return "";
    const scoped = encodeLanScopedIpv6Host(raw);
    if (scoped) return scoped;
    return raw.includes(":") ? `[${raw}]` : raw;
}

/** 生成界面展示/复制用的主机部分：把合成作用域主机名还原成 [fe80::1%3] 形式。 */
export function formatLanHostForDisplay(address: string): string {
    const decoded = decodeLanScopedIpv6Host(address);
    const raw = decoded || String(address || "").trim().replace(/^\[|\]$/g, "");
    if (!raw) return "";
    return raw.includes(":") ? `[${raw}]` : raw;
}

/** 0.6.663 自检：IPv6 链路本地作用域地址编码/解码、URL 格式与发现地址选择。 */
export function lanScopedHost0663ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    const enc = encodeLanScopedIpv6Host("fe80::1%3");
    const encMax = encodeLanScopedIpv6Host("fe80::abcd:ef12:3456:789a%4294967295");
    const encCanonical = encodeLanScopedIpv6Host("FE80:0:0:0:0:0:0:1%03");
    add("encode_scoped_host", enc === "fe80--1s3.scoped.localsend.internal"
        && encMax === "fe80--abcd-ef12-3456-789as4294967295.scoped.localsend.internal"
        && encCanonical === enc, JSON.stringify({enc, encMax, encCanonical}));
    const rejects = ["fe80::1", "192.168.1.1", "example.com", "fe80::1%eth0", "not-an-address%3", "::ffff:192.168.1.1%3", "fe80::1%4294967296"]
        .every(value => encodeLanScopedIpv6Host(value) === "");
    add("encode_rejects_non_scoped_or_invalid", rejects);
    const dec = decodeLanScopedIpv6Host("fe80--1s3.scoped.localsend.internal");
    const decMax = decodeLanScopedIpv6Host("fe80--abcd-ef12-3456-789as4294967295.scoped.localsend.internal");
    add("decode_reverses_encode", dec === "fe80::1%3" && decMax === "fe80::abcd:ef12:3456:789a%4294967295",
        JSON.stringify({dec, decMax}));
    const decodeRejects = ["example.com", "fe80--1.scoped.localsend.internal", "fe80--1sx.scoped.localsend.internal", "s3.scoped.localsend.internal"]
        .every(value => decodeLanScopedIpv6Host(value) === "");
    add("decode_rejects_other_names", decodeRejects);
    const urlEncoded = formatLanHostForUrl("fe80::abcd%77");
    const urlV6 = formatLanHostForUrl("fd00::5");
    const displayScoped = formatLanHostForDisplay("fe80::abcd%77");
    const displaySynthetic = formatLanHostForDisplay("fe80--abcds77.scoped.localsend.internal");
    const displayV6 = formatLanHostForDisplay("fd00::5");
    add("format_url_and_display_hosts",
        urlEncoded === "fe80--abcds77.scoped.localsend.internal"
        && urlV6 === "[fd00::5]"
        && displayScoped === "[fe80::abcd%77]"
        && displaySynthetic === "[fe80::abcd%77]"
        && displayV6 === "[fd00::5]",
        JSON.stringify({urlEncoded, urlV6, displayScoped, displaySynthetic, displayV6}));
    const scopedPeer = resolveLanDiscoveryPeerAddress("fe80::abcd%77", []);
    const prefV4 = resolveLanDiscoveryPeerAddress("fe80::abcd%77", ["192.168.1.5"]);
    const advV6 = resolveLanDiscoveryPeerAddress("fe80::abcd%77", ["fd12::9"]);
    const unscoped = resolveLanDiscoveryPeerAddress("fe80::1", []);
    add("resolve_peer_link_local_scope",
        scopedPeer === "fe80::abcd%77" && prefV4 === "192.168.1.5" && advV6 === "fd12::9" && unscoped === "",
        JSON.stringify({scopedPeer, prefV4, advV6, unscoped}));
    const failed = checks.filter(item => !item.pass).map(item => item.name);
    return {
        name: "lanScopedHost0663",
        passed: failed.length === 0,
        total: checks.length,
        failed,
        checks,
    };
}

function ipv4Entries(configOverride?: any): Array<{name: string; address: string; mac: string}> {
    try {
        const req = getNativeRequire();
        if (!req) return [];
        const os = req("os");
        const nets = os.networkInterfaces?.() || {};
        const out: Array<{name: string; address: string; mac: string}> = [];
        for (const [name, list] of Object.entries(nets) as Array<[string, any[]]>) {
            const entries = list || [];
            if (!entries.length) continue;
            // 跳过点对点/蜂窝/隧道与不支持组播的网卡（参考 Syncthing 801ef0e22 / b7b494b7c）
            if (!describeLanInterfaceEligibility(name, entries).eligible) continue;
            // 网卡白名单/黑名单按整张网卡全部地址匹配（参考 LocalSend networkWhitelist/networkBlacklist）
            if (!interfaceEntriesAllowed(entries.map(item => item?.address), configOverride)) continue;
            for (const item of entries) {
                if (!item || item.internal || !isIpv4Family(item.family)) continue;
                const address = String(item.address || "");
                if (!address || address.startsWith("169.254.") || address.startsWith("127.")) continue;
                out.push({name, address, mac: String(item.mac || "").toLowerCase()});
            }
        }
        return out;
    } catch {
        return [];
    }
}

// 虚拟网卡(VirtualBox/VMware/Hyper-V/WSL/Docker)地址在「扫描设备」里只会干扰选择,
// 不参与广播,也不列进连接信息;真机 Wi-Fi/热点/网线保留。
// Windows 的 VirtualBox 常显示成「以太网 3」,只能靠 MAC 前缀识别。
function isVirtualInterface(name: string, mac: string): boolean {
    if (/virtualbox|vmware|vethernet|hyper-v|wsl|docker|loopback|tailscale/i.test(String(name || ""))) return true;
    const normalized = String(mac || "").replace(/-/g, ":").toLowerCase();
    return /^(0a:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d|00:16:3e|02:42):/.test(normalized);
}

function localIPv4(configOverride?: any): string[] {
    return ipv4Entries(configOverride)
        .filter(item => !isVirtualInterface(item.name, item.mac))
        .map(item => item.address)
        .filter((address, index, all) => all.indexOf(address) === index);
}

function broadcastAddresses(configOverride?: any): string[] {
    // 配置了网卡白名单/黑名单时不再发送 limited broadcast（255.255.255.255 会走系统默认网卡，可能从被排除网卡泄漏）
    const out: string[] = interfaceFilterActive(configOverride) ? [] : ["255.255.255.255"];
    for (const item of ipv4Entries(configOverride)) {
        if (isVirtualInterface(item.name, item.mac)) continue;
        // 同网段广播用 x.x.x.255 覆盖常见 /24 热点/路由器,limited broadcast 处理其余情况。
        const parts = item.address.split(".");
        if (parts.length === 4) out.push(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
    }
    return Array.from(new Set(out));
}

function deviceId(): string {
    try {
        let id = localStorage.getItem(DEVICE_ID_KEY) || "";
        if (!id) {
            id = "dev" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            localStorage.setItem(DEVICE_ID_KEY, id);
        }
        return id;
    } catch {
        return "dev" + Math.random().toString(36).slice(2, 10);
    }
}

const LAN_DEVICE_ALIAS_ADJECTIVES = ["安静的", "勇敢的", "敏捷的", "明亮的", "温和的", "好奇的", "轻快的", "可靠的", "灵动的", "沉稳的", "清爽的", "热情的"];
const LAN_DEVICE_ALIAS_ANIMALS = ["海豚", "狐狸", "猫头鹰", "白鹭", "水獭", "松鼠", "鲸鱼", "小熊", "猎豹", "企鹅", "云雀", "萤火虫"];

/** 生成随机设备别名（参考 LocalSend 6d356ed7 设备别名重新生成按钮）；传入 rand 便于确定性测试。 */
export function generateLanDeviceAlias(rand?: () => number): string {
    const pick = (list: string[]): string => {
        let r = 0;
        try { r = typeof rand === "function" ? Number(rand()) : Math.random(); } catch { r = Math.random(); }
        if (!Number.isFinite(r) || r < 0) r = 0;
        if (r >= 1) r = 1 - Number.EPSILON;
        return list[Math.floor(r * list.length)] || list[0];
    };
    return `${pick(LAN_DEVICE_ALIAS_ADJECTIVES)}${pick(LAN_DEVICE_ALIAS_ANIMALS)}`;
}

/**
 * 从浏览器 User-Agent 提取本机系统展示名（参考 LocalSend 7088cadd 使用 Android 设备名称/型号）。
 * 仅识别明确的设备型号：Android UA 的设备段、iPhone/iPad/iPod；泛化占位（K/wv/Android）返回空串回退默认名。
 */
export function parseLanSystemNameFromUserAgent(raw: unknown): string {
    const ua = String(raw ?? "").trim();
    if (!ua) return "";
    const android = /Android\s+[\d.]+;\s*([^;)]+)/i.exec(ua);
    if (android) {
        let name = String(android[1] || "").replace(/\s+Build\/.*$/i, "").replace(/\s+wv$/i, "").trim();
        name = name.replace(/\s+/g, " ");
        if (name && !/^(?:K|wv|mobile|tablet|android)$/i.test(name)) return name.slice(0, 80);
    }
    const apple = /\b(iPhone|iPad|iPod)\b/i.exec(ua);
    if (apple) return apple[1];
    return "";
}

/** 本机系统名称：移动端优先取 UA 中的设备型号，桌面端取主机名，取不到时回退平台默认展示名。 */
export function lanLocalSystemName(): string {
    if (isMobileFrontend()) {
        try {
            const uaName = parseLanSystemNameFromUserAgent(typeof navigator !== "undefined" ? navigator.userAgent : "");
            if (uaName) return uaName;
        } catch {
            // 忽略
        }
    }
    try {
        const req = getNativeRequire();
        if (req) {
            const os = req("os");
            const host = String(os.hostname?.() || "").trim();
            if (host) return host;
        }
    } catch {
        // 忽略
    }
    return isMobileFrontend() ? "SiYuan 移动端" : "SiYuan 桌面端";
}

function deviceName(plugin?: any): string {
    const cfg = plugin?.config ?? pluginRef?.config ?? {};
    const configured = String(cfg.lanSyncDeviceName || "").trim();
    if (configured) return configured;
    const host = lanLocalSystemName();
    if (host && host !== "SiYuan 移动端" && host !== "SiYuan 桌面端") return `${host} · SiYuan`;
    return host || (isMobileFrontend() ? "SiYuan 移动端" : "SiYuan 桌面端");
}

function sharedRoots(): LanPeerRoot[] {
    const out: LanPeerRoot[] = [];
    const ids = new Set<string>();
    try {
        const raw = String(pluginRef?.config?.lanSyncTasks || "");
        const tasks = raw ? JSON.parse(raw) : [];
        if (Array.isArray(tasks)) {
            for (const task of tasks) {
                if (!task || !task.id || !deviceLocalRoot(task) || ids.has(String(task.id))) continue;
                ids.add(String(task.id));
                out.push({id: String(task.id), name: String(task.name || task.id), chunked: true});
            }
        }
    } catch {
        // 坏配置忽略,独立共享根仍然可用
    }
    for (const root of parseLanSharedRoots(pluginRef?.config?.lanSyncSharedRoots)) {
        if (ids.has(root.id)) continue;
        ids.add(root.id);
        out.push({id: root.id, name: root.name || root.id, chunked: true});
    }
    return out;
}

/** 发现公告是否携带本机网卡地址（参考 Syncthing Options.AnnounceLANAddresses；默认开启，仅显式 false 关闭）。 */
function discoveryAnnounceAddressesEnabled(): boolean {
    return pluginRef?.config?.lanDiscoveryAnnounceAddresses !== false;
}

/**
 * 绑定监听地址时过滤发现公告的 addrs（参考 Syncthing 632209146：只在通配监听时公告通配地址）：
 * 通配/空/非法主机名回退全部地址；指定具体 IP 时只公告该规范化地址，避免对端拿到未监听网卡的地址；
 * 回环监听不对外公告。
 */
export function filterLanDiscoveryAdvertisedAddresses(addresses: unknown, listenHostRaw: unknown): string[] {
    const rawAll = Array.isArray(addresses) ? addresses.map(x => String(x ?? "").trim()).filter(Boolean) : [];
    const all = Array.from(new Set(rawAll));
    const raw = String(listenHostRaw ?? "").trim();
    if (!raw || /^(default|\*|any)$/i.test(raw)) return all;
    let host = canonicalizeLanDiscoveryHost(raw);
    const pct = host.indexOf("%");
    if (pct > 0) host = host.slice(0, pct);
    const lower = host.toLowerCase();
    if (!lower || lower === "0.0.0.0" || lower === "::") return all;
    if (lower === "localhost" || lower === "::1" || /^127\./.test(lower)) return [];
    if (parseLanIp(lower)) return [lower];
    return all;
}

function discoveryAdvertisedAddresses(): string[] {
    if (!discoveryAnnounceAddressesEnabled()) return [];
    const out = localIPv4().slice();
    for (const entry of ipv6InterfaceEntries()) {
        if (!entry.routable || isVirtualInterface(entry.name, entry.mac)) continue;
        out.push(entry.address);
    }
    return filterLanDiscoveryAdvertisedAddresses(out, advertiseListenHost);
}

function packet(): Uint8Array {
    const tempEnabled = pluginRef?.config?.lanTempReceiveEnabled === true;
    const tempPinRequired = !!(String(pluginRef?.config?.lanTempReceivePin || "").trim());
    const agents = agentTempReceivers().map(a => ({
        deviceId: a.deviceId,
        name: a.name,
        tempToken: a.tempToken,
        pinRequired: a.pinRequired === true,
        senderId: String(a.senderId || ""),
    }));
    const announceAddresses = discoveryAnnounceAddressesEnabled();
    const payload = JSON.stringify({
        magic: MAGIC,
        v: 1,
        id: deviceId(),
        name: deviceName(),
        port: advertisePort,
        roots: sharedRoots(),
        temp: tempEnabled
            ? {enabled: true, token: String(pluginRef?.config?.lanTempToken || ""), pinRequired: tempPinRequired, senderId: deviceId()}
            : {enabled: false},
        agents,
        ...(announceAddresses ? {addrs: discoveryAdvertisedAddresses()} : {}),
        ts: Date.now(),
    });
    return new Uint8Array(new TextEncoder().encode(payload));
}

/** 与临时传送共享下载状态解耦读取：临时传送模块把共享快照挂在 globalThis.__syfeLanTempDownloadShare。 */
function localSendDownloadActive(): boolean {
    try {
        return !!(globalThis as any)?.__syfeLanTempDownloadShare?.share;
    } catch {
        return false;
    }
}

function buildLocalSendAnnouncementPayload(
    pl: any,
    opts: {port: number; protocol: "http" | "https"; fingerprint: string; downloadActive: boolean},
): Uint8Array | null {
    if (!opts.port) return null;
    const payload = JSON.stringify({
        alias: deviceName(pl),
        version: "2.2",
        deviceModel: lanDeviceModel(pl),
        deviceType: lanDeviceType(pl),
        fingerprint: opts.fingerprint,
        port: opts.port,
        protocol: opts.protocol,
        download: opts.downloadActive,
        announce: true,
    });
    return new Uint8Array(new TextEncoder().encode(payload));
}

function localSendAnnouncementPacket(): Uint8Array | null {
    const downloadActive = localSendDownloadActive();
    if (pluginRef?.config?.lanTempReceiveEnabled !== true && !downloadActive) return null;
    if (pluginRef?.config?.lanTempLocalSendCompat === false) return null;
    let port = advertisePort;
    let protocol: "http" | "https" = "http";
    let fingerprint = deviceId();
    const httpsEndpoint = getLocalSendHttpsEndpoint();
    if (pluginRef?.config?.lanTempLocalSendHttps !== false && httpsEndpoint.port > 0) {
        const identity = getLocalSendIdentity(pluginRef);
        if (identity) {
            port = httpsEndpoint.port;
            protocol = "https";
            fingerprint = identity.fingerprint;
        }
    }
    return buildLocalSendAnnouncementPayload(pluginRef, {port, protocol, fingerprint, downloadActive});
}

/** 0.6.717：异步读取证书身份的互传发现公告构建；缓存冷/首次启用 HTTPS 时不阻塞发现与广播线程。 */
async function localSendAnnouncementPacketAsync(pluginOverride?: any, deps?: {
    getIdentityAsync?: (plugin?: any) => Promise<{fingerprint?: string} | null>;
    httpsPort?: number;
    advertisePort?: number;
    downloadActive?: boolean;
}): Promise<Uint8Array | null> {
    const pl = pluginOverride !== undefined ? pluginOverride : pluginRef;
    const downloadActive = deps && typeof deps.downloadActive === "boolean" ? deps.downloadActive : localSendDownloadActive();
    if (pl?.config?.lanTempReceiveEnabled !== true && !downloadActive) return null;
    if (pl?.config?.lanTempLocalSendCompat === false) return null;
    let port = deps && typeof deps.advertisePort === "number" ? deps.advertisePort : advertisePort;
    let protocol: "http" | "https" = "http";
    let fingerprint = deviceId();
    const httpsPort = deps && typeof deps.httpsPort === "number" ? deps.httpsPort : getLocalSendHttpsEndpoint().port;
    if (pl?.config?.lanTempLocalSendHttps !== false && httpsPort > 0) {
        let identity: {fingerprint?: string} | null = null;
        try {
            const loader = deps?.getIdentityAsync || getLocalSendIdentityAsync;
            identity = await loader(pl);
        } catch {
            identity = null;
        }
        if (identity) {
            port = httpsPort;
            protocol = "https";
            fingerprint = String(identity.fingerprint || fingerprint);
        }
    }
    return buildLocalSendAnnouncementPayload(pl, {port, protocol, fingerprint, downloadActive});
}

function broadcastMulticast(data: Uint8Array): void {
    if (!discoverySocketsShared.socket6 || !multicastReady || !multicastGroup || multicastPort <= 0) return;
    const epoch = discoveryLifecycleShared.multicastListenEpoch;
    const entries = ipv6InterfaceEntries();
    // 网卡过滤生效且没有任何可用 IPv6 网卡时跳过多播发送，避免回退到系统默认网卡从被排除网卡泄漏
    if (!entries.length && interfaceFilterActive()) return;
    const targets: Array<{name: string; address: string}> = entries.length
        ? entries.map(entry => ({name: entry.name, address: entry.address}))
        : [{name: "default", address: ""}];
    for (const target of targets) {
        const key = `v6:${multicastGroup}@${target.name}`;
        try {
            // 参考 Syncthing lib/beacon/multicast.go：TTL=1、逐网卡发往 IPv6 组播组
            if (target.address) discoverySocketsShared.socket6.setMulticastInterface(target.address);
            discoverySocketsShared.socket6.send(data, 0, data.length, multicastPort, multicastGroup, (err: Error | null) => {
                const plan = lanMulticastListenLifecyclePlan(epoch, discoveryLifecycleShared.multicastListenEpoch, err ? "send-error" : "send-success");
                if (!plan.proceed) return;
                if (!err) {
                    if (plan.clearSendError) discoveryLifecycleShared.reportedErrors.delete(key);
                    return;
                }
                if (plan.recordSendError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                    discoveryLifecycleShared.reportedErrors.add(key);
                    recordLanVerbose("discovery", `IPv6 组播公告发送失败(${target.name}): ${err.message}`);
                }
            });
        } catch (e) {
            const plan = lanMulticastListenLifecyclePlan(epoch, discoveryLifecycleShared.multicastListenEpoch, "send-error");
            if (plan.proceed && plan.recordSendError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                discoveryLifecycleShared.reportedErrors.add(key);
                recordLanVerbose("discovery", `IPv6 组播公告发送异常(${target.name}): ${(e as Error)?.message || e}`);
            }
        }
    }
    recordLanVerbose("discovery", `IPv6 组播广播本机服务到 ${multicastGroup}:${multicastPort}`, {
        interfaces: targets.map(t => t.name),
        joined: multicastJoined,
    });
}

/** 当前生效的第三方局域网互传 IPv4 组播组（参考 LocalSend multicastGroup 设置）。 */
function localSendMulticastGroup(): string {
    return normalizeLocalSendMulticastGroup(pluginRef?.config?.lanTempLocalSendMulticastGroup);
}

/** 向当前 IPv4 组播组发送一份第三方互传公告（按网卡逐地址设置 IP_MULTICAST_IF）。 */
function sendLocalSendAnnouncementV4(data: Uint8Array, group: string): void {
    const sock = discoverySocketsShared.localSendSocket;
    if (!sock || !localSendReady) return;
    const epoch = discoveryLifecycleShared.localSendV4BindEpoch;
    const entries = ipv4Entries();
    if (!entries.length && interfaceFilterActive()) return;
    const targets: Array<{name: string; address: string}> = entries.length
        ? entries.map(entry => ({name: entry.name, address: entry.address}))
        : [{name: "default", address: ""}];
    for (const target of targets) {
        const key = `localsend4:${group}@${target.name}`;
        try {
            if (target.address) sock.setMulticastInterface(target.address);
            sock.send(data, 0, data.length, LOCALSEND_MULTICAST_PORT, group, (err: Error | null) => {
                const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.localSendV4BindEpoch, err ? "send-error" : "send-success");
                if (!plan.proceed) return;
                if (!err) {
                    if (plan.clearReportedError) discoveryLifecycleShared.reportedErrors.delete(key);
                    return;
                }
                if (plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                    discoveryLifecycleShared.reportedErrors.add(key);
                    if (plan.logError) recordLanVerbose("discovery", `局域网互传组播公告发送失败(${target.name}): ${err.message}`);
                }
            });
        } catch (e) {
            const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.localSendV4BindEpoch, "send-error");
            if (plan.proceed && plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                discoveryLifecycleShared.reportedErrors.add(key);
                if (plan.logError) recordLanVerbose("discovery", `局域网互传组播公告发送异常(${target.name}): ${(e as Error)?.message || e}`);
            }
        }
    }
}

/** 向 LocalSend IPv6 组播组 [ff12::fd3a:e420]:53317 发送公告（按 IPv6 网卡逐地址设置组播出口）。 */
function sendLocalSendAnnouncementV6(data: Uint8Array): void {
    const sock = discoverySocketsShared.localSendSocket6;
    if (!sock || !localSendV6Ready) return;
    const epoch = discoveryLifecycleShared.localSendV6BindEpoch;
    const entries = ipv6InterfaceEntries();
    if (!entries.length && interfaceFilterActive()) return;
    const targets: Array<{name: string; address: string}> = entries.length
        ? entries.map(entry => ({name: entry.name, address: entry.address}))
        : [{name: "default", address: ""}];
    for (const target of targets) {
        const key = `localsend6:${LOCALSEND_MULTICAST_GROUP_V6_DEFAULT}@${target.name}`;
        try {
            if (target.address) sock.setMulticastInterface(target.address);
            sock.send(data, 0, data.length, LOCALSEND_MULTICAST_PORT, LOCALSEND_MULTICAST_GROUP_V6_DEFAULT, (err: Error | null) => {
                const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.localSendV6BindEpoch, err ? "send-error" : "send-success");
                if (!plan.proceed) return;
                if (!err) {
                    if (plan.clearReportedError) discoveryLifecycleShared.reportedErrors.delete(key);
                    return;
                }
                if (plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                    discoveryLifecycleShared.reportedErrors.add(key);
                    if (plan.logError) recordLanVerbose("discovery", `局域网互传 IPv6 组播公告发送失败(${target.name}): ${err.message}`);
                }
            });
        } catch (e) {
            const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.localSendV6BindEpoch, "send-error");
            if (plan.proceed && plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(key)) {
                discoveryLifecycleShared.reportedErrors.add(key);
                if (plan.logError) recordLanVerbose("discovery", `局域网互传 IPv6 组播公告发送异常(${target.name}): ${(e as Error)?.message || e}`);
            }
        }
    }
}

/** 0.6.1044：第三方互传异步公告的代际门控。开始与异步取到公告包后都需代次匹配；停止/重启监听会递增代次使旧代公告不再生成或发送。 */
export type LocalSendAnnouncePhase = "start" | "after-packet" | "error";
export interface LocalSendAnnouncePlan {
    proceed: boolean;
    buildPacket: boolean;
    sendV4: boolean;
    sendV6: boolean;
}
export function localSendAnnounceLifecyclePlan(epoch: number, currentEpoch: number, phase: LocalSendAnnouncePhase): LocalSendAnnouncePlan {
    const off: LocalSendAnnouncePlan = {proceed: false, buildPacket: false, sendV4: false, sendV6: false};
    const known: LocalSendAnnouncePhase[] = ["start", "after-packet", "error"];
    if (!known.includes(phase)) return off;
    if (epoch !== currentEpoch) return off;
    if (phase === "start") return {proceed: true, buildPacket: true, sendV4: false, sendV6: false};
    if (phase === "after-packet") return {proceed: true, buildPacket: false, sendV4: true, sendV6: true};
    return {proceed: true, buildPacket: false, sendV4: false, sendV6: false};
}

/** 测试用：0.6.1044 第三方互传公告在停止/重启监听后的旧代异步发送门控（8 项）。 */
export function localSendAnnounceLifecycle1044ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startNow = localSendAnnounceLifecyclePlan(2, 2, "start");
    const startStale = localSendAnnounceLifecyclePlan(1, 2, "start");
    const afterNow = localSendAnnounceLifecyclePlan(2, 2, "after-packet");
    const afterStale = localSendAnnounceLifecyclePlan(1, 2, "after-packet");
    const errNow = localSendAnnounceLifecyclePlan(2, 2, "error");
    const errStale = localSendAnnounceLifecyclePlan(1, 2, "error");
    const unknownNow = localSendAnnounceLifecyclePlan(2, 2, "unknown" as LocalSendAnnouncePhase);
    const unknownStale = localSendAnnounceLifecyclePlan(1, 2, "unknown" as LocalSendAnnouncePhase);
    const off = (p: LocalSendAnnouncePlan): boolean => p.proceed === false && p.buildPacket === false && p.sendV4 === false && p.sendV6 === false;
    const checks = [
        {name: "第三方互传公告当前代开始时允许准备公告包", pass: startNow.proceed === true && startNow.buildPacket === true && startNow.sendV4 === false && startNow.sendV6 === false},
        {name: "第三方互传公告旧代开始时拒绝准备公告包", pass: off(startStale)},
        {name: "第三方互传公告当前代取到公告包后允许 IPv4 与 IPv6 组播发送", pass: afterNow.proceed === true && afterNow.sendV4 === true && afterNow.sendV6 === true && afterNow.buildPacket === false},
        {name: "第三方互传公告旧代取到公告包后拒绝 IPv4 与 IPv6 组播发送", pass: off(afterStale)},
        {name: "第三方互传公告旧代错误路径同样不生成不发送", pass: off(errStale)},
        {name: "第三方互传公告当前代错误路径静默结束不生成不发送", pass: errNow.proceed === true && errNow.buildPacket === false && errNow.sendV4 === false && errNow.sendV6 === false},
        {name: "第三方互传公告未知阶段无论代次一律拒绝", pass: off(unknownNow) && off(unknownStale)},
        {name: "第三方互传公告代次不匹配优先于阶段仅当前代放行动作", pass: afterNow.proceed === true && startNow.proceed === true && errNow.proceed === true && off(startStale) && off(afterStale) && off(errStale)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

async function sendLocalSendAnnouncementOnce(epoch: number = discoveryLifecycleShared.localSendAnnounceEpoch): Promise<void> {
    const startPlan = localSendAnnounceLifecyclePlan(epoch, discoveryLifecycleShared.localSendAnnounceEpoch, "start");
    if (!startPlan.proceed) return;
    try {
        const lsPacket = startPlan.buildPacket ? await localSendAnnouncementPacketAsync() : null;
        const afterPlan = localSendAnnounceLifecyclePlan(epoch, discoveryLifecycleShared.localSendAnnounceEpoch, "after-packet");
        if (!afterPlan.proceed || !lsPacket) return;
        if (afterPlan.sendV4) sendLocalSendAnnouncementV4(lsPacket, localSendMulticastGroup());
        if (afterPlan.sendV6) sendLocalSendAnnouncementV6(lsPacket);
    } catch {
        // 公告发送失败不影响发现主流程；仅代次仍匹配时走错误收尾，不发送不提示
        localSendAnnounceLifecyclePlan(epoch, discoveryLifecycleShared.localSendAnnounceEpoch, "error");
    }
}

function clearLocalSendAnnounceTimers(): void {
    const plan = lanDiscoveryLifecycleSharedPlan(true, false, "announce-clear");
    if (!plan.proceed || !plan.clearAnnounceTimers) return;
    for (const timer of discoveryLifecycleShared.localSendAnnounceTimers) clearTimeout(timer);
    discoveryLifecycleShared.localSendAnnounceTimers.clear();
}

/** 参考 LocalSend ANNOUNCE_DELAYS=[100ms,500ms,2000ms]：启动/刷新发现时突发公告 3 次，降低丢包/网卡切换漏发现。 */
function scheduleLocalSendAnnouncementBurst(): void {
    clearLocalSendAnnounceTimers();
    if (!discoverySocketsShared.localSendSocket) return;
    const addPlan = lanDiscoveryLifecycleSharedPlan(true, false, "announce-add");
    if (!addPlan.proceed || !addPlan.addTimer) return;
    for (const delay of LOCALSEND_ANNOUNCE_DELAYS_MS) {
        const epoch = discoveryLifecycleShared.localSendAnnounceEpoch;
        const timer = setTimeout(() => {
            const current = discoveryLifecycleShared.localSendAnnounceTimers.has(timer);
            const firePlan = lanDiscoveryLifecycleSharedPlan(true, current, current ? "timer-fire-current" : "timer-fire-stale");
            if (firePlan.ignore) return;
            if (firePlan.proceed && firePlan.removeTimer) discoveryLifecycleShared.localSendAnnounceTimers.delete(timer);
            if (firePlan.proceed && firePlan.sendAnnounce) void sendLocalSendAnnouncementOnce(epoch);
        }, delay);
        discoveryLifecycleShared.localSendAnnounceTimers.add(timer);
    }
}

function broadcast(): void {
    if (advertisePort <= 0) return;
    const data = packet();
    const sock = discoverySocketsShared.socket;
    const epoch = discoveryLifecycleShared.discoveryBindEpoch;
    if (sock && started) {
        const targets = broadcastAddresses();
        recordLanVerbose("discovery", `广播本机服务 ${deviceName()} 端口 ${advertisePort}`, {targets, roots: sharedRoots().length});
        for (const address of targets) {
            try {
                sock.send(data, 0, data.length, boundPort, address, (err: Error | null) => {
                    const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.discoveryBindEpoch, err ? "send-error" : "send-success");
                    if (!plan.proceed) return;
                    if (!err) {
                        if (plan.clearReportedError) discoveryLifecycleShared.reportedErrors.delete(address);
                        return;
                    }
                    // 某个网卡(如 VPN/虚拟网卡)发不出去很常见,每个地址只提示一次。
                    if (plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(address)) {
                        discoveryLifecycleShared.reportedErrors.add(address);
                        if (plan.logError) console.warn(`[siyuan-file-editor] 局域网发现广播到 ${address} 失败:`, err.message);
                    }
                });
            } catch (e) {
                const plan = lanDiscoverySendLifecyclePlan(epoch, discoveryLifecycleShared.discoveryBindEpoch, "send-error");
                if (plan.proceed && plan.recordReportedError && !discoveryLifecycleShared.reportedErrors.has(address)) {
                    discoveryLifecycleShared.reportedErrors.add(address);
                    if (plan.logError) console.warn(`[siyuan-file-editor] 局域网发现广播到 ${address} 失败:`, (e as Error)?.message || e);
                }
            }
        }
        void sendLocalSendAnnouncementOnce();
    }
    broadcastMulticast(data);
}

function prune(): void {
    const now = Date.now();
    const ttlMs = normalizeLanDiscoveryTimeoutSec(pluginRef?.config?.lanDiscoveryTimeoutSec) * 1000;
    const expirePlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "expire");
    for (const [id, peer] of peers) {
        if (now - peer.lastSeen > ttlMs && expirePlan.proceed && expirePlan.deletePeer) peers.delete(id);
    }
    for (const [id, peer] of discoveryLifecycleShared.localSendPeers) {
        if (now - peer.lastSeen > ttlMs) {
            discoveryLifecycleShared.localSendPeers.delete(id);
            discoveryLifecycleShared.localSendAnnouncementLogSignatures.delete(id);
        }
    }
}

/** 解析官方 LocalSend v2 组播公告（224.0.0.167:53317，字段 alias/version/fingerprint/port/protocol）。 */
function parseLocalSendAnnouncement(text: string, address: string): LanPeer | null {
    try {
        const data = JSON.parse(String(text || ""));
        if (!data || typeof data !== "object" || Array.isArray(data)) return null;
        const fingerprint = String(data.fingerprint || "").trim().slice(0, 128);
        const port = Math.max(0, Math.round(Number(data.port) || 0));
        const addr = String(address || "").trim();
        if (!fingerprint || !port || !addr) return null;
        if (fingerprint === deviceId()) return null;
        const protocol = String(data.protocol || "http").trim().toLowerCase();
        // 官方客户端默认 HTTPS（mTLS 自签证书），更早客户端为 HTTP；其他协议忽略
        if (protocol !== "http" && protocol !== "https") return null;
        const tls = protocol === "https";
        const ownCertFp = String(pluginRef?.config?.[LS_TLS_FP_KEY] || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
        if (tls && ownCertFp && fingerprint.toUpperCase() === ownCertFp) return null;
        const version = String(data.version || "").trim().slice(0, 24);
        if (version && !/^2(?:\.|$)/.test(version)) return null; // 仅 LocalSend v2 协议
        return {
            deviceId: `localsend:${fingerprint}`,
            name: String(data.alias || "局域网互传设备").trim().slice(0, RECENT_PEER_NAME_MAX) || "局域网互传设备",
            address: addr,
            port,
            roots: [],
            lastSeen: Date.now(),
            tempEnabled: true,
            tempToken: "",
            tempPinRequired: false,
            tempSenderId: fingerprint,
            protocol: "localsend",
            version,
            deviceModel: String(data.deviceModel || "").trim().slice(0, 80),
            tls,
            certFingerprint: tls ? fingerprint.toUpperCase() : undefined,
            hasDownload: data.download === true,
        };
    } catch {
        return null;
    }
}

function recordLocalSendAnnouncementObservation(peer: LanPeer): boolean {
    const observed = recordLanDeviceMulticast({
        deviceId: peer.deviceId,
        fingerprint: peer.certFingerprint || peer.tempSenderId || "",
        alias: peer.name,
        protocol: "localsend",
        address: peer.address,
        port: peer.port,
        tls: peer.tls === true,
        protocolVersion: peer.version,
        deviceModel: peer.deviceModel,
        download: peer.hasDownload === true,
    });
    return observed.ignored !== true;
}

function handleLocalSendAnnouncement(peer: LanPeer, allowProbe = true): boolean {
    // 已验证 HTTPS 指纹的设备忽略未认证 HTTP 公告，保持原 HTTPS 发现记录不被降级
    if (!recordLocalSendAnnouncementObservation(peer)) return false;
    const sig = `${peer.address}|${peer.port}|${peer.tls ? "https" : "http"}|${peer.name}|${peer.deviceModel || ""}|${peer.version || ""}`;
    const signatureChanged = discoveryLifecycleShared.localSendAnnouncementLogSignatures.get(peer.deviceId) !== sig;
    setLanDiscoveryAnnouncementSignatureBounded(discoveryLifecycleShared.localSendAnnouncementLogSignatures, peer.deviceId, sig);
    if (signatureChanged) {
        recordLanDiscoveryDebugLog(`[组播] 收到第三方互传设备公告 ${peer.name} ${peer.address}:${peer.port}`);
        recordLanVerbose("discovery", `收到 互传协议设备公告 ${peer.name} ${peer.address}:${peer.port}`, {
            version: peer.version || "",
            model: peer.deviceModel || "",
        });
    }
    // 参考 LocalSend answer_announcement：公告未经验证，不能直接当作可发送设备；
    // 调用方回发 register 探测，成功后才由 observeLocalSendRegisterPeer 确认并加入在线设备表。
    if (allowProbe) {
        const handler = discoveryLocalSendAnnouncementHandler;
        if (handler) {
            try {
                const out = handler(peer);
                if (out && typeof (out as any).catch === "function") {
                    (out as Promise<void>).catch((e: any) => {
                        recordLanVerbose("discovery", `第三方互传公告应答探测异常：${String(e?.message || e)}`);
                    });
                }
            } catch (e: any) {
                recordLanVerbose("discovery", `第三方互传公告应答探测异常：${String(e?.message || e)}`);
            }
        }
    }
    return true;
}

function onLocalSendMessage(msg: Uint8Array, rinfo: {address?: string}): void {
    const peer = parseLocalSendAnnouncement(new TextDecoder().decode(msg), String(rinfo?.address || ""));
    if (!peer) return;
    handleLocalSendAnnouncement(peer);
}

/** 测试用：注入官方 LocalSend v2 组播公告（不依赖真实组播网卡）；opts.probe=false 时只记录公告观察、不触发应答探测。 */
export function injectLanLocalSendAnnouncementForTest(message: string, address = "192.168.1.50", opts?: {probe?: boolean}): boolean {
    const peer = parseLocalSendAnnouncement(message, address);
    if (!peer) return false;
    return handleLocalSendAnnouncement(peer, opts?.probe !== false);
}

/** 参考 LocalSend discovery::probe：把 /v2/register 探测结果并入 LocalSend 发现表（忽略本机自身与无效响应）。 */
export function observeLocalSendRegisterPeer(probe: {
    name?: string;
    address?: string;
    port?: number;
    tls?: boolean;
    fingerprint?: string;
    version?: string;
    deviceModel?: string;
    download?: boolean;
}): LanPeer | null {
    const address = String(probe?.address || "").trim().slice(0, 128);
    const port = Math.max(0, Math.round(Number(probe?.port) || 0));
    const fingerprint = String(probe?.fingerprint || "").trim().slice(0, 128);
    if (!address || !port || !fingerprint) return null;
    const tls = probe?.tls === true;
    if (fingerprint.toLowerCase() === deviceId().toLowerCase()) return null;
    const ownCertFp = String(pluginRef?.config?.[LS_TLS_FP_KEY] || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (tls && ownCertFp && fingerprint.toUpperCase() === ownCertFp) return null;
    const peerId = `localsend:${fingerprint}`;
    const prev = discoveryLifecycleShared.localSendPeers.get(peerId);
    const version = String(probe?.version || "").trim().slice(0, 24);
    if (version && !/^2(?:\.|$)/.test(version)) return null;
    const peer: LanPeer = {
        deviceId: peerId,
        name: normalizeLanRemoteAlias(probe?.name, "局域网互传设备").slice(0, RECENT_PEER_NAME_MAX) || "局域网互传设备",
        address,
        port,
        roots: [],
        lastSeen: Date.now(),
        tempEnabled: true,
        tempToken: "",
        tempPinRequired: false,
        tempSenderId: fingerprint,
        protocol: "localsend",
        version,
        deviceModel: sanitizeLanRemoteSingleLineText(probe?.deviceModel).trim().slice(0, 80),
        tls,
        certFingerprint: tls ? fingerprint.toUpperCase() : undefined,
        hasDownload: probe?.download === true,
    };
    const reached = recordLanDeviceReached({
        deviceId: peerId,
        fingerprint,
        certFingerprint: tls ? fingerprint : undefined,
        alias: peer.name,
        protocol: "localsend",
        address,
        port,
        tls,
        protocolVersion: version,
        deviceModel: peer.deviceModel,
        download: peer.hasDownload === true,
    });
    if (reached.ignored) {
        // 已验证 HTTPS 设备忽略未认证 HTTP 探测结果，不清除原记录、不降级到 HTTP
        return prev || null;
    }
    setLanDiscoveryPeerBounded(discoveryLifecycleShared.localSendPeers, peerId, peer);
    if (!prev || prev.address !== peer.address || prev.port !== peer.port || prev.name !== peer.name || prev.lastSeen + 5000 < peer.lastSeen) {
        if (!prev || prev.address !== peer.address || prev.port !== peer.port || prev.name !== peer.name) {
            recordLanDiscoveryDebugLog(`[探测] 发现第三方互传设备 ${peer.name} ${peer.address}:${peer.port}`);
        }
        recordLanVerbose("discovery", `HTTP 探测发现 互传协议设备 ${peer.name} ${peer.address}:${peer.port}`, {
            version: peer.version || "",
            model: peer.deviceModel || "",
            tls: tls ? "https" : "http",
        });
    }
    return peer;
}

/** 测试用：返回当前是否会广播 LocalSend 组播公告以及公告正文。 */
export function buildLocalSendAnnouncementForTest(): string {
    try {
        const packet = localSendAnnouncementPacket();
        return packet ? new TextDecoder().decode(packet) : "";
    } catch {
        return "";
    }
}

/** 测试用：构建当前局域网发现公告 JSON（参考 Syncthing Options.AnnounceLANAddresses；不发送数据包）。 */
export function buildLanDiscoveryPacketForTest(plugin?: any, configOverride?: Record<string, any>): string {
    const prevRef = pluginRef;
    try {
        if (plugin) {
            pluginRef = configOverride ? {...plugin, config: {...(plugin.config || {}), ...configOverride}} : plugin;
        }
        return new TextDecoder().decode(packet());
    } finally {
        pluginRef = prevRef;
    }
}

/** 0.6.818：参考 LocalSend 7360699a（packages/core/src/multicast/socket.rs）：Linux 3.9 之前内核没有 SO_REUSEPORT，
 *  SO_REUSEADDR 已能共享 UDP 端口，尝试设置 SO_REUSEPORT 失败不应导致组播发现无法启动。
 *  识别"不支持/无法设置复用端口"错误（仅这些错误触发降级，端口真实占用等错误原样上报）。 */
export function lanMulticastBindErrorAllowsReusePortFallback(err: any): boolean {
    const code = String(err?.code || "").trim().toUpperCase();
    if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOPROTOOPT" || code === "EINVAL" || code === "EACCES" || code === "EPERM") return true;
    const msg = String(err?.message || err || "").toLowerCase();
    return /reuse_?port|protocol not available|operation not supported|not supported/.test(msg);
}

function describeLanMulticastBindError(err: any): string {
    const code = String(err?.code || "").trim();
    const msg = String(err?.message || err || "").trim();
    const text = code && msg && !msg.includes(code) ? `${code}: ${msg}` : (msg || code || "unknown");
    return text.slice(0, 240);
}

export interface LanMulticastBindMeta {
    reusePortAttempted: boolean;
    reusePortUsed: boolean;
    fallbackError: string;
}

/** 0.6.818：创建并绑定组播 UDP 套接字；tryReusePort 时优先带 reusePort:true，
 *  若运行环境/内核不支持则静默改回仅 reuseAddr:true（SO_REUSEADDR），其它绑定错误仍交给 onError。
 *  不依赖 Node 类型，移动端与自检可用假 dgram 运行。 */
export function bindLanMulticastSocketWithReusePort(
    dgram: any,
    options: {type: "udp4" | "udp6"; ipv6Only?: boolean; tryReusePort?: boolean},
    port: number,
    callbacks: {
        onSocket?: (sock: any) => void;
        onMessage?: (msg: any, rinfo: any) => void;
        onBound: (sock: any, meta: LanMulticastBindMeta) => void;
        onError: (sock: any, err: any) => void;
        onClose?: (sock: any) => void;
    },
): void {
    const baseOptions: any = {type: options.type, reuseAddr: true};
    if (options.ipv6Only) baseOptions.ipv6Only = true;
    const attemptReusePort = options.tryReusePort === true;
    let current: any = null;
    let settled = false;
    let fallbackError = "";
    const report = (sock: any, err: any): void => {
        try { callbacks.onError(sock, err); } catch { /* 回调自身异常不影响套接字生命周期 */ }
    };
    const attempt = (useReusePort: boolean): void => {
        let sock: any;
        try {
            sock = dgram.createSocket(useReusePort ? {...baseOptions, reusePort: true} : {...baseOptions});
        } catch (e) {
            if (useReusePort) {
                fallbackError = describeLanMulticastBindError(e);
                attempt(false);
                return;
            }
            report(null, e);
            return;
        }
        current = sock;
        try { callbacks.onSocket?.(sock); } catch { /* 忽略 */ }
        if (callbacks.onMessage) {
            try { sock.on("message", (msg: any, rinfo: any) => callbacks.onMessage!(msg, rinfo)); } catch { /* 忽略 */ }
        }
        if (callbacks.onClose) {
            try {
                sock.on("close", () => {
                    if (sock !== current || !settled) return;
                    try { callbacks.onClose!(sock); } catch { /* 关闭回调异常不影响套接字生命周期 */ }
                });
            } catch { /* 忽略 */ }
        }
        try {
            sock.on("error", (err: any) => {
                if (sock !== current) return;
                if (!settled && useReusePort && lanMulticastBindErrorAllowsReusePortFallback(err)) {
                    fallbackError = describeLanMulticastBindError(err);
                    current = null;
                    try { sock.close(); } catch { /* 忽略 */ }
                    attempt(false);
                    return;
                }
                report(sock, err);
            });
        } catch (e) {
            if (useReusePort) {
                fallbackError = describeLanMulticastBindError(e);
                current = null;
                try { sock.close(); } catch { /* 忽略 */ }
                attempt(false);
                return;
            }
            report(sock, e);
            return;
        }
        const onBindError = (e: any): void => {
            if (sock !== current) return;
            if (!settled && useReusePort) {
                fallbackError = describeLanMulticastBindError(e);
                current = null;
                try { sock.close(); } catch { /* 忽略 */ }
                attempt(false);
                return;
            }
            report(sock, e);
        };
        try {
            sock.bind(port, () => {
                if (sock !== current) return;
                settled = true;
                try {
                    callbacks.onBound(sock, {
                        reusePortAttempted: attemptReusePort,
                        reusePortUsed: useReusePort,
                        fallbackError,
                    });
                } catch (e) {
                    report(sock, e);
                }
            });
        } catch (e) {
            // 某些平台把绑定错误同步抛出；与异步错误同样处理
            if (!settled && useReusePort) {
                onBindError(e);
                return;
            }
            report(sock, e);
            return;
        }
        // bind 同步失败且已降级重试时，旧套接字的错误回调已不再属于 current（onBindError 内已处理）
    };
    attempt(attemptReusePort);
}

/** 测试用：0.6.818 LocalSend 7360699a 组播 SO_REUSEPORT 缺失容忍（支持降级、错误分类与不重复重试）。 */
export function lanMulticastReusePort0818ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const errOf = (code: string): any => { const e: any = new Error(code + " failure"); e.code = code; return e; };
    class FakeSocket {
        options: any;
        listeners: Record<string, Array<(...args: any[]) => void>> = {};
        closed = false;
        bound = false;
        boundPort = -1;
        bindError: any = null;
        bindThrow: any = null;
        constructor(options: any) { this.options = options; }
        on(event: string, fn: (...args: any[]) => void): this {
            (this.listeners[event] = this.listeners[event] || []).push(fn);
            return this;
        }
        emit(event: string, ...args: any[]): void {
            for (const fn of [...(this.listeners[event] || [])]) fn(...args);
        }
        bind(port: number, cb: () => void): void {
            this.boundPort = port;
            if (this.bindThrow) throw this.bindThrow;
            if (this.bindError) { this.emit("error", this.bindError); return; }
            this.bound = true;
            cb();
        }
        close(): void { this.closed = true; }
    }
    const run = (policy: (n: number, opts: any) => {throwErr?: any; bindError?: any; bindThrow?: any} = () => ({}), tryReusePort = true) => {
        const calls: any[] = [];
        const created: FakeSocket[] = [];
        const onSockets: any[] = [];
        const messages: any[] = [];
        const bounds: Array<{sock: any; meta: LanMulticastBindMeta}> = [];
        const errors: Array<{sock: any; err: any}> = [];
        const dgram = {
            createSocket(opts: any) {
                calls.push({...opts});
                const p = policy(calls.length, opts) || {};
                if (p.throwErr) throw p.throwErr;
                const sock = new FakeSocket(opts);
                if (p.bindError) sock.bindError = p.bindError;
                if (p.bindThrow) sock.bindThrow = p.bindThrow;
                created.push(sock);
                return sock;
            },
        };
        bindLanMulticastSocketWithReusePort(dgram, {type: "udp4", tryReusePort}, 53317, {
            onSocket: (sock) => { onSockets.push(sock); },
            onMessage: (msg, rinfo) => { messages.push({msg, rinfo}); },
            onBound: (sock, meta) => { bounds.push({sock, meta}); },
            onError: (sock, err) => { errors.push({sock, err}); },
        });
        return {calls, created, onSockets, messages, bounds, errors};
    };
    try {
        {
            const unsupported = ["ENOTSUP", "EOPNOTSUPP", "ENOPROTOOPT", "EINVAL", "EACCES", "EPERM"].every(code => lanMulticastBindErrorAllowsReusePortFallback(errOf(code)));
            const msgOnly = lanMulticastBindErrorAllowsReusePortFallback(new Error("SO_REUSEPORT unavailable"));
            const other = !lanMulticastBindErrorAllowsReusePortFallback(errOf("EADDRINUSE")) && !lanMulticastBindErrorAllowsReusePortFallback(errOf("ECONNRESET"));
            rec("fallback_error_codes_detected", unsupported && msgOnly && other, {unsupported, msgOnly, other});
        }
        {
            const h = run();
            const m = h.bounds[0]?.meta || {};
            rec("reuseport_bind_success_uses_option", h.calls.length === 1 && h.calls[0].reusePort === true && h.calls[0].reuseAddr === true
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[0] && m.reusePortAttempted === true && m.reusePortUsed === true && m.fallbackError === ""
                && h.created[0].bound && h.created[0].boundPort === 53317 && h.errors.length === 0, h.calls.map(x => x.reusePort));
        }
        {
            const h = run((n, opts) => opts.reusePort ? {throwErr: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            rec("create_throw_enotsup_falls_back", h.calls.length === 2 && h.calls[0].reusePort === true && !h.calls[1].reusePort
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[0] && m.reusePortAttempted === true && m.reusePortUsed === false
                && m.fallbackError.includes("ENOTSUP") && h.errors.length === 0, m);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindError: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            const msg = {text: "hello"};
            h.created[1].emit("message", msg, {address: "192.168.1.9"});
            rec("bind_error_enotsup_falls_back", h.calls.length === 2 && !h.calls[1].reusePort && h.created[0].closed && !h.created[1].closed
                && h.onSockets.length === 2 && h.onSockets[0] === h.created[0] && h.onSockets[1] === h.created[1]
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[1] && m.reusePortUsed === false && m.fallbackError.includes("ENOTSUP")
                && h.errors.length === 0 && h.messages.length === 1 && h.messages[0].msg === msg && h.messages[0].rinfo.address === "192.168.1.9",
                {meta: m, messages: h.messages.length});
        }
        {
            const results = ["ENOPROTOOPT", "EINVAL", "EACCES"].map(code => {
                const h = run((n, opts) => opts.reusePort ? {bindError: errOf(code)} : {});
                return h.calls.length === 2 && h.created[0].closed && h.bounds.length === 1 && h.bounds[0].meta.reusePortUsed === false && h.errors.length === 0;
            });
            rec("bind_error_codes_fall_back", results.every(Boolean), results);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindThrow: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            rec("bind_throw_enotsup_falls_back", h.calls.length === 2 && h.created[0].closed && h.bounds.length === 1
                && h.bounds[0].sock === h.created[1] && m.reusePortUsed === false && m.fallbackError.includes("ENOTSUP") && h.errors.length === 0, m);
        }
        {
            const h = run(() => ({}), false);
            const m = h.bounds[0]?.meta || {};
            rec("try_reuseport_false_skips_option", h.calls.length === 1 && !("reusePort" in h.calls[0]) && h.calls[0].reuseAddr === true
                && m.reusePortAttempted === false && m.reusePortUsed === false && m.fallbackError === "", h.calls[0]);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindError: errOf("EADDRINUSE")} : {});
            rec("nonfallback_bind_error_reported_no_retry", h.calls.length === 1 && h.bounds.length === 0 && h.errors.length === 1
                && h.errors[0].err?.code === "EADDRINUSE" && h.errors[0].sock === h.created[0] && !h.created[0].closed, h.errors.map(x => x.err?.code));
        }
        {
            const h = run((n, opts) => n === 1 && opts.reusePort ? {bindError: errOf("ENOTSUP")} : {bindError: errOf("EADDRINUSE")});
            rec("fallback_bind_error_reported_after_retry", h.calls.length === 2 && h.created[0].closed && h.bounds.length === 0 && h.errors.length === 1
                && h.errors[0].err?.code === "EADDRINUSE" && h.errors[0].sock === h.created[1], h.errors.map(x => x.err?.code));
        }
        {
            const h = run();
            h.created[0].emit("error", errOf("ECONNRESET"));
            rec("post_bind_error_not_retried", h.calls.length === 1 && h.bounds.length === 1 && h.errors.length === 1
                && h.errors[0].err?.code === "ECONNRESET" && h.errors[0].sock === h.created[0], h.errors.map(x => x.err?.code));
        }
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.length === 10 && checks.every(c => c.ok), checks};
}

/** 0.6.829：参考 Syncthing 39229e22（beacon：UDP 广播监听套接字启用 SO_REUSEPORT）：主设备发现 IPv4 UDP 套接字与 LocalSend 组播共用复用端口降级逻辑。 */
export function bindLanDiscoveryIpv4Socket(
    dgram: any,
    port: number,
    callbacks: {
        onSocket?: (sock: any) => void;
        onMessage?: (msg: any, rinfo: any) => void;
        onBound: (sock: any, meta: LanMulticastBindMeta) => void;
        onError: (sock: any, err: any) => void;
    },
    tryReusePort: boolean = shouldTryLanMulticastReusePort(),
): void {
    bindLanMulticastSocketWithReusePort(dgram, {type: "udp4", tryReusePort}, port, callbacks);
}

/** 测试用：0.6.829 Syncthing 39229e22 主设备发现 UDP 广播监听套接字启用 SO_REUSEPORT（不支持时降级 SO_REUSEADDR）。 */
export function lanDiscoveryReusePort0829ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const errOf = (code: string): any => { const e: any = new Error(code + " failure"); e.code = code; return e; };
    class FakeSocket {
        options: any;
        listeners: Record<string, Array<(...args: any[]) => void>> = {};
        closed = false;
        bound = false;
        boundPort = -1;
        bindError: any = null;
        bindThrow: any = null;
        constructor(options: any) { this.options = options; }
        on(event: string, fn: (...args: any[]) => void): this {
            (this.listeners[event] = this.listeners[event] || []).push(fn);
            return this;
        }
        emit(event: string, ...args: any[]): void {
            for (const fn of [...(this.listeners[event] || [])]) fn(...args);
        }
        bind(port: number, cb: () => void): void {
            this.boundPort = port;
            if (this.bindThrow) throw this.bindThrow;
            if (this.bindError) { this.emit("error", this.bindError); return; }
            this.bound = true;
            cb();
        }
        close(): void { this.closed = true; }
    }
    const run = (policy: (n: number, opts: any) => {throwErr?: any; bindError?: any; bindThrow?: any} = () => ({}), tryReusePort: boolean = true, useDefaultGate = false) => {
        const calls: any[] = [];
        const created: FakeSocket[] = [];
        const onSockets: any[] = [];
        const messages: Array<{msg: any; rinfo: any}> = [];
        const bounds: Array<{sock: any; meta: LanMulticastBindMeta}> = [];
        const errors: Array<{sock: any; err: any}> = [];
        const dgram = {
            createSocket(opts: any) {
                calls.push({...opts});
                const p = policy(calls.length, opts) || {};
                if (p.throwErr) throw p.throwErr;
                const sock = new FakeSocket(opts);
                if (p.bindError) sock.bindError = p.bindError;
                if (p.bindThrow) sock.bindThrow = p.bindThrow;
                created.push(sock);
                return sock;
            },
        };
        const callbacks = {
            onSocket: (sock: any) => { onSockets.push(sock); },
            onMessage: (msg: any, rinfo: any) => { messages.push({msg, rinfo}); },
            onBound: (sock: any, meta: LanMulticastBindMeta) => { bounds.push({sock, meta}); },
            onError: (sock: any, err: any) => { errors.push({sock, err}); },
        };
        if (useDefaultGate) bindLanDiscoveryIpv4Socket(dgram, 21027, callbacks);
        else bindLanDiscoveryIpv4Socket(dgram, 21027, callbacks, tryReusePort);
        return {calls, created, onSockets, messages, bounds, errors};
    };
    try {
        {
            const h = run(undefined, undefined, true);
            const gate = shouldTryLanMulticastReusePort();
            const hasReusePort = h.calls.length === 1 && h.calls[0].reusePort === true;
            const pass = gate ? hasReusePort : (h.calls.length === 1 && !("reusePort" in h.calls[0]));
            rec("default_uses_platform_gate", pass, {gate, calls: h.calls});
        }
        {
            const h = run();
            const m = h.bounds[0]?.meta || {};
            const msg = {text: "discovery"};
            h.created[0]?.emit("message", msg, {address: "192.168.1.20"});
            rec("main_success_requests_reuseport",
                h.calls.length === 1 && h.calls[0].reusePort === true && h.calls[0].reuseAddr === true
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[0] && m.reusePortAttempted === true && m.reusePortUsed === true && m.fallbackError === ""
                && h.errors.length === 0 && h.created[0]?.bound && h.created[0]?.boundPort === 21027, h.calls);
            rec("main_success_forwards_messages",
                h.onSockets.length === 1 && h.onSockets[0] === h.created[0] && h.messages.length === 1
                && h.messages[0].msg === msg && h.messages[0].rinfo.address === "192.168.1.20", h.messages);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindError: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            rec("main_bind_error_falls_back",
                h.calls.length === 2 && h.calls[0].reusePort === true && !h.calls[1].reusePort && h.calls[1].reuseAddr === true
                && h.created.length === 2 && h.created[0].closed && !h.created[1].closed
                && h.onSockets.length === 2 && h.onSockets[0] === h.created[0] && h.onSockets[1] === h.created[1]
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[1]
                && m.reusePortAttempted === true && m.reusePortUsed === false && m.fallbackError.includes("ENOTSUP") && h.errors.length === 0,
                {meta: m, closed: h.created.map(s => s.closed)});
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindError: errOf("ENOTSUP")} : {});
            const msg = {text: "after-fallback"};
            h.created[1]?.emit("message", msg, {address: "192.168.1.21"});
            rec("main_fallback_socket_receives_messages",
                h.onSockets.length === 2 && h.messages.length === 1 && h.messages[0].msg === msg
                && h.messages[0].rinfo.address === "192.168.1.21", h.messages);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {throwErr: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            rec("main_create_throw_falls_back",
                h.calls.length === 2 && h.calls[0].reusePort === true && !h.calls[1].reusePort
                && h.created.length === 1 && h.onSockets.length === 1 && h.onSockets[0] === h.created[0]
                && h.bounds.length === 1 && h.bounds[0].sock === h.created[0]
                && m.reusePortAttempted === true && m.reusePortUsed === false && m.fallbackError.includes("ENOTSUP") && h.errors.length === 0,
                {calls: h.calls, meta: m});
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindThrow: errOf("ENOTSUP")} : {});
            const m = h.bounds[0]?.meta || {};
            rec("main_bind_throw_falls_back",
                h.calls.length === 2 && h.created.length === 2 && h.created[0].closed && h.bounds.length === 1
                && h.bounds[0].sock === h.created[1] && m.reusePortUsed === false && m.fallbackError.includes("ENOTSUP") && h.errors.length === 0, m);
        }
        {
            const h = run(() => ({}), false);
            const m = h.bounds[0]?.meta || {};
            rec("main_reuseport_disabled_skips_option",
                h.calls.length === 1 && !("reusePort" in h.calls[0]) && h.calls[0].reuseAddr === true
                && m.reusePortAttempted === false && m.reusePortUsed === false && m.fallbackError === "", h.calls[0]);
        }
        {
            const h = run((n, opts) => opts.reusePort ? {bindError: errOf("EADDRINUSE")} : {});
            rec("main_nonfallback_error_reported",
                h.calls.length === 1 && h.bounds.length === 0 && h.errors.length === 1
                && h.errors[0].err?.code === "EADDRINUSE" && h.errors[0].sock === h.created[0] && !h.created[0].closed, h.errors.map(x => x.err?.code));
        }
        {
            const h = run((n, opts) => n === 1 && opts.reusePort ? {bindError: errOf("ENOTSUP")} : {bindError: errOf("EADDRINUSE")});
            rec("main_fallback_error_reported",
                h.calls.length === 2 && h.created[0].closed && h.bounds.length === 0 && h.errors.length === 1
                && h.errors[0].err?.code === "EADDRINUSE" && h.errors[0].sock === h.created[1], h.errors.map(x => x.err?.code));
        }
        {
            const h = run();
            h.created[0]?.emit("error", errOf("ECONNRESET"));
            rec("main_post_bind_error_not_retried",
                h.calls.length === 1 && h.bounds.length === 1 && h.errors.length === 1
                && h.errors[0].err?.code === "ECONNRESET" && h.errors[0].sock === h.created[0], h.errors.map(x => x.err?.code));
        }
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.length === 11 && checks.every(c => c.ok), checks};
}

/** 测试用：0.6.819 LocalSend 89aacaac IPv4-mapped 与等价 IPv6 主机规范化（纯逻辑跨端）。 */
export function lanDiscoveryHostCanonical0819ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const eq = (name: string, got: string, want: string) => rec(name, got === want, {got, want});
    try {
        eq("mapped_dotted_to_ipv4", canonicalizeLanDiscoveryHost("::ffff:192.168.1.5"), "192.168.1.5");
        eq("mapped_hex_to_ipv4", canonicalizeLanDiscoveryHost("::ffff:c0a8:105"), "192.168.1.5");
        eq("mapped_hex_loopback_to_ipv4", canonicalizeLanDiscoveryHost("::ffff:7f00:1"), "127.0.0.1");
        eq("mapped_uppercase_to_ipv4", canonicalizeLanDiscoveryHost("::FFFF:C0A8:0105"), "192.168.1.5");
        eq("ipv6_compressed_lowercase", canonicalizeLanDiscoveryHost("2001:0DB8:0000:0000:0000:0000:0000:0001"), "2001:db8::1");
        eq("ipv6_brackets_stripped", canonicalizeLanDiscoveryHost("[2001:db8::1]"), "2001:db8::1");
        eq("ipv6_zone_preserved", canonicalizeLanDiscoveryHost("FE80:0:0:0:0:0:0:1%3"), "fe80::1%3");
        eq("hostname_preserved", canonicalizeLanDiscoveryHost("My-Host.local"), "My-Host.local");
        const parsed = parseDiscoveryBaseUrl("https://[::ffff:c0a8:105]:53317");
        rec("base_url_hex_mapped_host", parsed?.protocol === "https" && parsed?.host === "192.168.1.5" && parsed?.port === 53317, parsed);
        const kDotted = discoveryChannelKey({protocol: "https", host: canonicalizeLanDiscoveryHost("::ffff:192.168.1.5"), port: 53317});
        const kHex = discoveryChannelKey({protocol: "https", host: canonicalizeLanDiscoveryHost("::ffff:c0a8:105"), port: 53317});
        rec("mapped_channel_keys_dedupe", kDotted === kHex && kDotted === "https://192.168.1.5:53317", {kDotted, kHex});
        const loopKey = discoveryHostKey("::1") as string;
        const mappedLoopKey = discoveryHostKey("::ffff:7f00:1") as string;
        rec("loopback_distinct_from_mapped", loopKey === "::1" && mappedLoopKey === "127.0.0.1" && String(loopKey) !== String(mappedLoopKey), {loopKey, mappedLoopKey});
        const expandedKey = discoveryHostKey("2001:0DB8:0:0::1");
        const compressedKey = discoveryHostKey("2001:db8::1");
        rec("ipv6_equivalent_keys", expandedKey === compressedKey && expandedKey === "2001:db8::1", {expandedKey, compressedKey});
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.length === 12 && checks.every(c => c.ok), checks};
}

/** 测试用：0.6.820 Syncthing 632209146 绑定监听地址时只公告该绑定地址（通配/非法回退全部、回环不公告）。 */
export function lanDiscoveryBindAdvertise0820ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const check = (name: string, listenHost: unknown, want: string[]) => {
        const got = filterLanDiscoveryAdvertisedAddresses(allAddrs, listenHost);
        rec(name, JSON.stringify(got) === JSON.stringify(want), {got, want});
    };
    const allAddrs = ["192.168.1.9", "10.0.0.2", "2001:db8::9"];
    try {
        check("wildcard_empty_all", "", allAddrs);
        check("wildcard_v4_all", "0.0.0.0", allAddrs);
        check("wildcard_v6_all", "0:0:0:0:0:0:0:0", allAddrs);
        check("default_keyword_all", "default", allAddrs);
        check("specific_ipv4_only", "192.168.1.9", ["192.168.1.9"]);
        check("specific_ipv6_only", "2001:0DB8::1", ["2001:db8::1"]);
        check("mapped_host_to_ipv4", "::ffff:c0a8:109", ["192.168.1.9"]);
        check("zone_stripped_for_bind", "fe80::1%eth0", ["fe80::1"]);
        check("loopback_v4_no_announce", "127.0.0.2", []);
        check("loopback_v6_no_announce", "::1", []);
        check("loopback_mapped_no_announce", "::ffff:7f00:1", []);
        check("invalid_hostname_fallback_all", "myhost.local", allAddrs);
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.length === 12 && checks.every(c => c.ok), checks};
}

function shouldTryLanMulticastReusePort(): boolean {
    try {
        return typeof process !== "undefined" && !!process.versions && !!process.versions.node && process.platform !== "win32";
    } catch {
        return false;
    }
}

/** 0.6.824：参考 LocalSend 89303dcf，组播监听套接字异常关闭后按退避延迟自动重新绑定（1s 起、每次翻倍、上限 30s）。 */
export function nextLanLocalSendListenerRestartDelayMs(prevDelayMs: unknown): number {
    const n = Number(prevDelayMs);
    if (!Number.isFinite(n) || n <= 0) return LOCALSEND_LISTENER_RESTART_BASE_MS;
    return Math.min(LOCALSEND_LISTENER_RESTART_MAX_MS, Math.max(LOCALSEND_LISTENER_RESTART_BASE_MS, Math.round(n * 2)));
}

function armLocalSendListenerRestart(dgram: any, epoch: number = discoveryLifecycleShared.localSendV4BindEpoch, v6: boolean = false): void {
    if (!pluginRef || pluginRef.config?.lanTempLocalSendCompat === false) return;
    const state = sharedLocalSendRestartTimerState();
    const arm = lanLocalSendRestartTimerSharedLifecyclePlan(true, !!state.timer, "arm");
    if (!arm.proceed || !arm.armTimer) return;
    if (arm.advanceDelay) state.delayMs = nextLanLocalSendListenerRestartDelayMs(state.delayMs);
    const ownerToken = localSendRestartTimerOwnerToken;
    state.owner = ownerToken;
    const timerEpoch = ++state.epoch;
    const delayMs = state.delayMs;
    const setter = localSendRestartTimerSet || ((fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        try { (timer as any).unref?.(); } catch { /* 忽略 */ }
        return timer;
    });
    let timer: any;
    timer = setter(() => {
        const live = state.timer === timer && state.owner === ownerToken && state.epoch === timerEpoch;
        const fire = lanLocalSendRestartTimerSharedLifecyclePlan(true, live, live ? "fire-current" : "fire-stale");
        if (!fire.proceed || !fire.runRestart) return;
        if (state.timer === timer) state.timer = null;
        const currentEpoch = v6 ? discoveryLifecycleShared.localSendV6BindEpoch : discoveryLifecycleShared.localSendV4BindEpoch;
        const plan = lanLocalSendBindLifecyclePlan(epoch, currentEpoch, "restart-fire");
        if (!plan.proceed) return;
        if (!pluginRef || pluginRef.config?.lanTempLocalSendCompat === false) return;
        if (!discoverySocketsShared.localSendSocket) startLocalSendListener(dgram);
        else if (!discoverySocketsShared.localSendSocket6) startLocalSendV6Listener(dgram);
    }, delayMs);
    state.timer = timer;
}

function clearLocalSendRestartTimer(): void {
    const state = sharedLocalSendRestartTimerState();
    const ownerCurrent = state.owner === localSendRestartTimerOwnerToken;
    const plan = lanLocalSendRestartTimerSharedLifecyclePlan(true, ownerCurrent, ownerCurrent ? "clear-current" : "clear-stale");
    if (!plan.proceed) return;
    if (plan.clearTimer && state.timer) {
        const clearer = localSendRestartTimerClear || ((timer: any) => clearTimeout(timer));
        try { clearer(state.timer); } catch { /* 忽略 */ }
    }
    state.timer = null;
    if (plan.resetDelay) state.delayMs = 0;
    state.epoch++;
}

function takeoverLocalSendRestartTimer(): void {
    const state = sharedLocalSendRestartTimerState();
    if (state.timer) {
        const clearer = localSendRestartTimerClear || ((timer: any) => clearTimeout(timer));
        try { clearer(state.timer); } catch { /* 忽略 */ }
    }
    state.timer = null;
    state.delayMs = 0;
    state.epoch++;
    state.owner = localSendRestartTimerOwnerToken;
}

function handleLocalSendListenerClosed(sock: any, v6: boolean, epoch: number = v6 ? discoveryLifecycleShared.localSendV6BindEpoch : discoveryLifecycleShared.localSendV4BindEpoch): void {
    const closePlan = lanLocalSendBindLifecyclePlan(epoch, v6 ? discoveryLifecycleShared.localSendV6BindEpoch : discoveryLifecycleShared.localSendV4BindEpoch, "closed");
    if (!closePlan.proceed) return;
    if (v6) {
        const sp = lanDiscoverySocketsSharedPlan(true, discoverySocketsShared.localSendSocket6 === sock ? "localsend-v6-close-current" : "localsend-v6-close-stale");
        if (!sp.proceed || !sp.clearLocalSendSocket6) return;
        discoverySocketsShared.localSendSocket6 = null;
        localSendV6Ready = false;
        localSendV6Joined = 0;
        localSendV6Error = "组播监听套接字已关闭";
    } else {
        const sp = lanDiscoverySocketsSharedPlan(true, discoverySocketsShared.localSendSocket === sock ? "localsend-v4-close-current" : "localsend-v4-close-stale");
        if (!sp.proceed || !sp.clearLocalSendSocket) return;
        discoverySocketsShared.localSendSocket = null;
        localSendReady = false;
        localSendJoined = 0;
        localSendError = "组播监听套接字已关闭";
    }
    recordLanDiscoveryDebugLog(`第三方互传 ${v6 ? "IPv6 " : ""}组播监听套接字已关闭，准备自动重启`);
    if (!closePlan.armRestart) return;
    const dgram = localSendDgram || getNativeRequire()?.("dgram");
    if (dgram) armLocalSendListenerRestart(dgram, epoch, v6);
}

function startLocalSendV6Listener(dgram: any): void {
    if (discoverySocketsShared.localSendSocket6) return;
    takeoverLocalSendRestartTimer();
    const epoch = ++discoveryLifecycleShared.localSendV6BindEpoch;
    localSendV6Ready = false;
    localSendV6Error = "";
    localSendV6Joined = 0;
    try {
        bindLanMulticastSocketWithReusePort(dgram, {
            type: "udp6",
            ipv6Only: true,
            tryReusePort: shouldTryLanMulticastReusePort(),
        }, LOCALSEND_MULTICAST_PORT, {
            onSocket(sock6) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV6BindEpoch, "socket");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock6?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v6-assign");
                    if (sp.proceed && sp.setLocalSendSocket6) discoverySocketsShared.localSendSocket6 = sock6;
                }
            },
            onMessage(msg, rinfo) {
                onLocalSendMessage(msg, rinfo);
            },
            onError(_sock6, err) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV6BindEpoch, "error");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { _sock6?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (!plan.reportError) return;
                localSendV6Error = String(err?.message || err).slice(0, 200);
                recordLanVerbose("discovery", `互传协议 IPv6 组播发现监听错误: ${localSendV6Error}`);
            },
            onClose(sock6) {
                handleLocalSendListenerClosed(sock6, true, epoch);
            },
            onBound(sock6, meta) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV6BindEpoch, "bound");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock6?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v6-assign");
                    if (sp.proceed && sp.setLocalSendSocket6) discoverySocketsShared.localSendSocket6 = sock6;
                }
                if (discoverySocketsShared.localSendSocket6 !== sock6) return;
                localSendRestartShared.delayMs = 0;
                if (meta.reusePortAttempted && !meta.reusePortUsed) {
                    recordLanVerbose("discovery", `互传协议 IPv6 组播 SO_REUSEPORT 不可用，继续仅用 SO_REUSEADDR: ${meta.fallbackError}`);
                }
                try { sock6.setMulticastTTL(1); } catch { /* 忽略 */ }
                try { sock6.setMulticastLoopback(true); } catch { /* 忽略 */ }
                let joined = 0;
                let lastJoinError = "";
                if (plan.joinGroup) {
                    const entries = ipv6InterfaceEntries();
                    for (const entry of entries) {
                        // Windows 对部分网卡只接受带 scope 的地址、部分只接受裸地址，两种都尝试一次（参考实测）
                        const candidates = entry.joinArg && entry.joinArg !== entry.address
                            ? [entry.joinArg, entry.address]
                            : [entry.address];
                        let ok = false;
                        for (const candidate of candidates) {
                            try {
                                sock6.addMembership(LOCALSEND_MULTICAST_GROUP_V6_DEFAULT, candidate);
                                ok = true;
                                break;
                            } catch (e) {
                                lastJoinError = String((e as Error)?.message || e).slice(0, 200);
                            }
                        }
                        if (ok) joined++;
                    }
                    if (!joined && !interfaceFilterActive()) {
                        try {
                            sock6.addMembership(LOCALSEND_MULTICAST_GROUP_V6_DEFAULT);
                            joined = 1;
                        } catch (e) {
                            lastJoinError = String((e as Error)?.message || e).slice(0, 200);
                        }
                    }
                    if (!joined && lastJoinError) localSendV6Error = lastJoinError;
                    if (plan.updateReady) {
                        localSendV6Joined = joined;
                        localSendV6Ready = true;
                    }
                    recordLanVerbose("discovery", `互传协议 IPv6 组播发现已监听 [${LOCALSEND_MULTICAST_GROUP_V6_DEFAULT}]:${LOCALSEND_MULTICAST_PORT}`, {
                        joined,
                        interfaces: entries.map(entry => entry.name),
                        reusePort: meta.reusePortUsed,
                    });
                }
                if (plan.announce) void sendLocalSendAnnouncementOnce();
            },
        });
    } catch (e) {
        discoveryLifecycleShared.localSendV6BindEpoch++;
        localSendV6Error = String((e as Error)?.message || e).slice(0, 200);
        const dead = discoverySocketsShared.localSendSocket6;
        const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v6-close-current");
        if (sp.proceed && sp.clearLocalSendSocket6) discoverySocketsShared.localSendSocket6 = null;
        if (dead) {
            try { dead.close(); } catch { /* 忽略 */ }
        }
        recordLanVerbose("discovery", `互传协议 IPv6 组播发现启动失败: ${localSendV6Error}`);
    }
}

function startLocalSendListener(dgram: any): void {
    if (!pluginRef || pluginRef.config?.lanTempLocalSendCompat === false) return;
    takeoverLocalSendRestartTimer();
    localSendDgram = dgram;
    if (discoverySocketsShared.localSendSocket) {
        if (!discoverySocketsShared.localSendSocket6) startLocalSendV6Listener(dgram);
        return;
    }
    const epoch = ++discoveryLifecycleShared.localSendV4BindEpoch;
    const group = localSendMulticastGroup();
    localSendBoundGroup = group;
    localSendReady = false;
    localSendError = "";
    localSendJoined = 0;
    try {
        bindLanMulticastSocketWithReusePort(dgram, {
            type: "udp4",
            tryReusePort: shouldTryLanMulticastReusePort(),
        }, LOCALSEND_MULTICAST_PORT, {
            onSocket(sock) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV4BindEpoch, "socket");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v4-assign");
                    if (sp.proceed && sp.setLocalSendSocket) discoverySocketsShared.localSendSocket = sock;
                }
            },
            onMessage(msg, rinfo) {
                onLocalSendMessage(msg, rinfo);
            },
            onError(_sock, err) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV4BindEpoch, "error");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { _sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (!plan.reportError) return;
                localSendError = String(err?.message || err).slice(0, 200);
                recordLanVerbose("discovery", `互传协议组播发现监听错误: ${localSendError}`);
            },
            onClose(sock) {
                handleLocalSendListenerClosed(sock, false, epoch);
            },
            onBound(sock, meta) {
                const plan = lanLocalSendBindLifecyclePlan(epoch, discoveryLifecycleShared.localSendV4BindEpoch, "bound");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v4-assign");
                    if (sp.proceed && sp.setLocalSendSocket) discoverySocketsShared.localSendSocket = sock;
                }
                if (discoverySocketsShared.localSendSocket !== sock) return;
                localSendRestartShared.delayMs = 0;
                if (meta.reusePortAttempted && !meta.reusePortUsed) {
                    recordLanVerbose("discovery", `互传协议组播 SO_REUSEPORT 不可用，继续仅用 SO_REUSEADDR: ${meta.fallbackError}`);
                }
                try { sock.setMulticastTTL(1); } catch { /* 忽略 */ }
                try { sock.setMulticastLoopback(true); } catch { /* 忽略 */ }
                let joined = 0;
                if (plan.joinGroup) {
                    for (const entry of ipv4Entries()) {
                        try {
                            sock.addMembership(group, entry.address);
                            joined++;
                        } catch {
                            // 单网卡加入失败不影响其它网卡
                        }
                    }
                    if (!joined && !interfaceFilterActive()) {
                        try {
                            sock.addMembership(group);
                            joined = 1;
                        } catch (e) {
                            localSendError = String((e as Error)?.message || e).slice(0, 200);
                        }
                    }
                    if (plan.updateReady) {
                        localSendJoined = joined;
                        localSendReady = true;
                    }
                    recordLanDiscoveryDebugLog(`第三方互传组播发现已监听 ${group}:${LOCALSEND_MULTICAST_PORT}（加入 ${joined} 个网卡）`);
                    recordLanVerbose("discovery", `互传协议组播发现已监听 ${group}:${LOCALSEND_MULTICAST_PORT}`, {joined, reusePort: meta.reusePortUsed});
                }
                if (plan.announce) scheduleLocalSendAnnouncementBurst();
            },
        });
    } catch (e) {
        discoveryLifecycleShared.localSendV4BindEpoch++;
        localSendError = String((e as Error)?.message || e).slice(0, 200);
        const dead = discoverySocketsShared.localSendSocket;
        const sp = lanDiscoverySocketsSharedPlan(true, "localsend-v4-close-current");
        if (sp.proceed && sp.clearLocalSendSocket) discoverySocketsShared.localSendSocket = null;
        if (dead) {
            try { dead.close(); } catch { /* 忽略 */ }
        }
        recordLanDiscoveryDebugLog(`第三方互传组播发现启动失败：${localSendError}`);
        recordLanVerbose("discovery", `互传协议组播发现启动失败: ${localSendError}`);
    }
    startLocalSendV6Listener(dgram);
}

function stopLocalSendListener(): void {
    const stopPlan = lanDiscoveryLifecycleSharedPlan(true, false, "stop-local-send");
    if (stopPlan.advanceLocalSendEpochs) {
        discoveryLifecycleShared.localSendAnnounceEpoch++;
        discoveryLifecycleShared.localSendV4BindEpoch++;
        discoveryLifecycleShared.localSendV6BindEpoch++;
    }
    clearLocalSendAnnounceTimers();
    clearLocalSendRestartTimer();
    localSendRestartShared.delayMs = 0;
    localSendDgram = null;
    const socketsStop = lanDiscoverySocketsSharedPlan(true, "localsend-stop");
    const s4 = socketsStop.proceed && socketsStop.clearLocalSendSocket ? discoverySocketsShared.localSendSocket : null;
    if (socketsStop.proceed && socketsStop.clearLocalSendSocket) discoverySocketsShared.localSendSocket = null;
    if (s4) {
        try { s4.close(); } catch { /* 忽略 */ }
    }
    const s6 = socketsStop.proceed && socketsStop.clearLocalSendSocket6 ? discoverySocketsShared.localSendSocket6 : null;
    if (socketsStop.proceed && socketsStop.clearLocalSendSocket6) discoverySocketsShared.localSendSocket6 = null;
    if (s6) {
        try { s6.close(); } catch { /* 忽略 */ }
    }
    localSendReady = false;
    localSendError = "";
    localSendJoined = 0;
    localSendV6Ready = false;
    localSendV6Error = "";
    localSendV6Joined = 0;
    localSendBoundGroup = "";
    if (stopPlan.clearLocalSendPeers) discoveryLifecycleShared.localSendPeers.clear();
    if (stopPlan.clearLogSignatures) discoveryLifecycleShared.localSendAnnouncementLogSignatures.clear();
}

function onMessage(msg: Uint8Array, rinfo: {address?: string}): void {
    try {
        const data = JSON.parse(new TextDecoder().decode(msg)) as DiscoveryPacket;
        const incomingId = String(data?.id || "").trim().slice(0, LAN_DISCOVERY_PEER_ID_MAX_LEN);
        if (data?.magic !== MAGIC || !incomingId || incomingId === deviceId()) return;
        // 0.6.846：共享根与转发代理最多取单包前 N 项，防伪造大包放大内存。
        const roots = boundLanDiscoveryPacketList<any>(data.roots, LAN_DISCOVERY_ROOTS_PER_PEER_MAX)
            .filter(root => root && String(root.id || "").trim())
            .map(root => ({
                id: String(root.id).slice(0, LAN_DISCOVERY_ROOT_ID_MAX_LEN),
                name: String(root.name || root.id).slice(0, LAN_DISCOVERY_ROOT_NAME_MAX_LEN),
                chunked: root.chunked !== false,
            }));
        const tempEnabled = data.temp?.enabled === true && !!String(data.temp?.token || "");
        const peerAddress = resolveLanDiscoveryPeerAddress(String(rinfo?.address || ""), data.addrs);
        if (!peerAddress) return;
        const peer: LanPeer = {
            deviceId: incomingId,
            name: String(data.name || "SiYuan").slice(0, LAN_DISCOVERY_PEER_NAME_MAX_LEN),
            // IPv4 广播用来源地址；IPv6 组播来源是链路本地地址，解析为可访问的 IPv4/全局 IPv6
            address: peerAddress,
            port: Math.max(0, Number(data.port) || 0),
            roots,
            lastSeen: Date.now(),
            tempEnabled,
            tempToken: tempEnabled ? String(data.temp?.token || "").slice(0, LAN_DISCOVERY_TEMP_TOKEN_MAX_LEN) : "",
            tempPinRequired: tempEnabled && data.temp?.pinRequired === true,
            tempSenderId: tempEnabled ? String(data.temp?.senderId || incomingId).slice(0, LAN_DISCOVERY_SENDER_ID_MAX_LEN) : "",
        };
        recordLanDeviceMulticast({
            deviceId: peer.deviceId,
            alias: peer.name,
            protocol: "syfe",
            address: peer.address,
            port: peer.port,
        });
        const peerUpsertPlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "upsert");
        const prevPeer = peers.get(peer.deviceId);
        if (peerUpsertPlan.proceed && peerUpsertPlan.mutatePeers) setLanDiscoveryPeerBounded(peers, peer.deviceId, peer);
        rememberRecentPeer(peer);
        if (!prevPeer || prevPeer.address !== peer.address || prevPeer.port !== peer.port || prevPeer.name !== peer.name) {
            recordLanDiscoveryDebugLog(`[组播] 发现设备 ${peer.name} ${peer.address}:${peer.port}`);
        }
        recordLanVerbose("discovery", `发现设备 ${data.name || data.id} ${peerAddress}:${data.port || 0}`, {
            roots: roots.length,
            temp: tempEnabled,
            via: rinfo?.address || "",
        });
        // 电脑端把已登记临时接收的移动端 agent 一起广播出来:发送端看到的是手机名,
        // 地址/端口指向电脑端服务端(由服务端按临时令牌转发给手机 agent)。
        const agentList = boundLanDiscoveryPacketList<any>(data.agents, LAN_DISCOVERY_AGENTS_PER_PACKET_MAX);
        for (const agent of agentList) {
            const agentId = String(agent?.deviceId || "").trim().slice(0, LAN_DISCOVERY_AGENT_ID_MAX_LEN);
            const agentToken = String(agent?.tempToken || "").trim().slice(0, LAN_DISCOVERY_TEMP_TOKEN_MAX_LEN);
            if (!agentId || !agentToken) continue;
            const key = `${incomingId}:${agentId}`;
            const alive = peers.get(key);
            if (peerUpsertPlan.proceed && peerUpsertPlan.mutatePeers) setLanDiscoveryPeerBounded(peers, key, {
                deviceId: key,
                name: String(agent?.name || "移动端").slice(0, LAN_DISCOVERY_AGENT_NAME_MAX_LEN),
                address: peerAddress,
                port: Math.max(0, Number(data.port) || 0),
                roots: alive?.roots || [],
                lastSeen: Date.now(),
                tempEnabled: true,
                tempToken: agentToken,
                tempPinRequired: agent?.pinRequired === true,
                tempSenderId: String(agent?.senderId || "").trim().slice(0, LAN_DISCOVERY_SENDER_ID_MAX_LEN),
                viaAgent: true,
            });
        }
    } catch {
        // 非本协议的 UDP 包直接忽略
    }
}

function startLanMulticastSocket(dgram: any, settings: LanDiscoverySettings): void {
    if (!settings.multicastEnabled) return;
    const epoch = ++discoveryLifecycleShared.multicastListenEpoch;
    let sock6: any = null;
    const closeStaleSocket = (): void => {
        try { sock6?.close?.(); } catch { /* 忽略 */ }
    };
    try {
        sock6 = dgram.createSocket({type: "udp6", reuseAddr: true});
        multicastGroup = settings.multicastGroup;
        multicastPort = settings.multicastPort;
        multicastReady = false;
        multicastJoined = 0;
        multicastError = "";
        const sp = lanDiscoverySocketsSharedPlan(true, "socket6-assign");
        if (sp.proceed && sp.setSocket6) discoverySocketsShared.socket6 = sock6;
        sock6.on("error", (err: Error) => {
            const plan = lanMulticastListenLifecyclePlan(epoch, discoveryLifecycleShared.multicastListenEpoch, "error");
            if (!plan.proceed) {
                if (plan.closeStale) closeStaleSocket();
                return;
            }
            if (!plan.reportSocketError) return;
            multicastError = String(err?.message || err);
            noteLanSystemError("设备发现", `IPv6 组播：${multicastError}`);
            console.warn("[siyuan-file-editor] 局域网发现 IPv6 组播错误:", multicastError);
        });
        sock6.on("message", (msg: Uint8Array, rinfo: {address?: string}) => {
            const plan = lanMulticastListenLifecyclePlan(epoch, discoveryLifecycleShared.multicastListenEpoch, "message");
            if (!plan.proceed) {
                if (plan.closeStale) closeStaleSocket();
                return;
            }
            if (plan.deliverMessage) onMessage(msg, rinfo);
        });
        sock6.bind(settings.multicastPort, () => {
            const plan = lanMulticastListenLifecyclePlan(epoch, discoveryLifecycleShared.multicastListenEpoch, "bound");
            if (!plan.proceed) {
                if (plan.closeStale) closeStaleSocket();
                return;
            }
            if (discoverySocketsShared.socket6 !== sock6) return;
            if (!plan.updateReady) return;
            try {
                sock6.setMulticastTTL(1);
            } catch {
                // 个别平台不支持设置 TTL，仍保留默认值
            }
            try {
                sock6.setMulticastLoopback(true);
            } catch {
                // 忽略
            }
            let joined = 0;
            const entries = ipv6InterfaceEntries();
            if (plan.joinGroup) {
                for (const entry of entries) {
                    try {
                        sock6.addMembership(settings.multicastGroup, entry.joinArg);
                        joined++;
                    } catch (e) {
                        recordLanVerbose("discovery", `IPv6 组播加入失败(${entry.name}/${entry.joinArg}): ${(e as Error)?.message || e}`);
                    }
                }
                if (!joined && !interfaceFilterActive()) {
                    try {
                        sock6.addMembership(settings.multicastGroup);
                        joined = 1;
                    } catch (e) {
                        multicastError = `加入 IPv6 组播组失败: ${(e as Error)?.message || e}`;
                        noteLanSystemError("设备发现", `IPv6 组播：${multicastError}`);
                        recordLanVerbose("discovery", multicastError);
                    }
                }
            }
            multicastJoined = joined;
            multicastReady = true;
            recordLanDiscoveryDebugLog(`IPv6 组播发现已监听 ${settings.multicastGroup}:${settings.multicastPort}（加入 ${joined} 个网卡）`);
            recordLanVerbose("discovery", `IPv6 组播发现已监听 ${settings.multicastGroup}:${settings.multicastPort}`, {
                joined,
                interfaces: entries.map(entry => entry.name),
            });
            if (plan.broadcast && discoverySocketsShared.socket) broadcast();
        });
    } catch (e) {
        discoveryLifecycleShared.multicastListenEpoch++;
        multicastError = String((e as Error)?.message || e);
        multicastReady = false;
        multicastJoined = 0;
        if (discoverySocketsShared.socket6 === sock6) {
            const sp = lanDiscoverySocketsSharedPlan(true, "socket6-close-current");
            if (sp.proceed && sp.clearSocket6) discoverySocketsShared.socket6 = null;
        }
        closeStaleSocket();
        noteLanSystemError("设备发现", `IPv6 组播：${multicastError}`);
        recordLanDiscoveryDebugLog(`IPv6 组播发现启动失败：${multicastError}`);
        console.warn("[siyuan-file-editor] 局域网发现 IPv6 组播启动失败:", multicastError);
    }
}

/** 启动 UDP 监听。幂等;移动端没有 Node dgram,直接返回 false。
 *  设备发现开关/端口/广播间隔/IPv6 组播从插件配置读取（参考 Syncthing LocalAnnPort/LocalAnnInterval/LocalAnnMCAddr）；
 *  配置变化后调用 restartLanDiscovery 重新绑定端口。 */
export function startLanDiscovery(plugin: any): boolean {
    pluginRef = plugin;
    const settings = getLanDiscoverySettings(plugin);
    if (!settings.enabled) {
        if (started || starting || discoverySocketsShared.socket || discoverySocketsShared.socket6) stopLanDiscovery();
        const clearStartPlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "clear-start");
        if (clearStartPlan.proceed && clearStartPlan.clearPeers) peers.clear();
        return false;
    }
    const multicastKey = settings.multicastEnabled ? `${settings.multicastGroup}:${settings.multicastPort}` : "off";
    const localSendKey = settings.localSendMulticastGroup;
    const interfaceKey = `${settings.interfaceWhitelist.join(",")}|${settings.interfaceBlacklist.join(",")}`;
    if ((started || starting) && boundPort === settings.port && boundIntervalMs === settings.intervalMs && boundMulticastKey === multicastKey && boundLocalSendKey === localSendKey && boundInterfaceKey === interfaceKey) return true;
    if (started || starting || discoverySocketsShared.socket || discoverySocketsShared.socket6) {
        stopLanDiscovery();
        pluginRef = plugin;
    }
    if (isMobileFrontend()) return false;
    const req = getNativeRequire();
    if (!req) return false;
    const bindEpoch = ++discoveryLifecycleShared.discoveryBindEpoch;
    starting = true;
    boundPort = settings.port;
    boundIntervalMs = settings.intervalMs;
    boundMulticastKey = multicastKey;
    boundLocalSendKey = localSendKey;
    boundInterfaceKey = interfaceKey;
    try {
        const dgram = req("dgram");
        ipv4Error = "";
        ipv4ReusePortAttempted = false;
        ipv4ReusePortUsed = false;
        ipv4ReusePortFallbackError = "";
        bindLanDiscoveryIpv4Socket(dgram, settings.port, {
            onSocket: (sock: any) => {
                const plan = lanDiscoveryBindLifecyclePlan(bindEpoch, discoveryLifecycleShared.discoveryBindEpoch, "socket");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "socket-assign");
                    if (sp.proceed && sp.setSocket) discoverySocketsShared.socket = sock;
                }
            },
            onMessage: (msg: any, rinfo: any) => onMessage(msg, rinfo),
            onBound: (sock: any, meta: LanMulticastBindMeta) => {
                const plan = lanDiscoveryBindLifecyclePlan(bindEpoch, discoveryLifecycleShared.discoveryBindEpoch, "bound");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (plan.updateBoundFlags) {
                    starting = false;
                    started = true;
                    ipv4Error = "";
                    ipv4ReusePortAttempted = meta.reusePortAttempted;
                    ipv4ReusePortUsed = meta.reusePortUsed;
                    ipv4ReusePortFallbackError = meta.fallbackError || "";
                }
                if (plan.assignSocket) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "socket-assign");
                    if (sp.proceed && sp.setSocket) discoverySocketsShared.socket = sock;
                }
                if (meta.reusePortAttempted && !meta.reusePortUsed) {
                    recordLanVerbose("discovery", `局域网发现 UDP SO_REUSEPORT 不可用，继续仅用 SO_REUSEADDR: ${meta.fallbackError || "unsupported"}`);
                }
                recordLanDiscoveryDebugLog(`发现服务已启动（UDP ${settings.port}，广播间隔 ${settings.intervalSec} 秒${meta.reusePortUsed ? "，已启用 SO_REUSEPORT" : ""}）`);
                try {
                    sock.setBroadcast(true);
                } catch {
                    // 个别网卡不支持广播,仍保留监听
                }
                if (plan.startTimer) {
                    const timerPlan = lanDiscoverySocketsSharedPlan(true, "timer-arm");
                    if (timerPlan.proceed && timerPlan.setTimer) {
                        if (discoverySocketsShared.broadcastTimer) clearInterval(discoverySocketsShared.broadcastTimer);
                        discoverySocketsShared.broadcastTimer = setInterval(() => {
                            prune();
                            broadcast();
                        }, boundIntervalMs);
                    }
                }
                if (plan.broadcast) broadcast();
            },
            onError: (sock: any, err: Error) => {
                const plan = lanDiscoveryBindLifecyclePlan(bindEpoch, discoveryLifecycleShared.discoveryBindEpoch, "error");
                if (!plan.proceed) {
                    if (plan.closeStale) {
                        try { sock?.close?.(); } catch { /* 忽略 */ }
                    }
                    return;
                }
                if (!plan.reportError) return;
                ipv4Error = String(err?.message || err).replace(/\s+/g, " ").slice(0, 240);
                noteLanSystemError("设备发现", `IPv4 广播：${ipv4Error}`);
                if (!started) {
                    starting = false;
                    try {
                        sock?.close();
                    } catch {
                        // 忽略
                    }
                    if (discoverySocketsShared.socket === sock) {
                    const sp = lanDiscoverySocketsSharedPlan(true, "socket-close-current");
                    if (sp.proceed && sp.clearSocket) discoverySocketsShared.socket = null;
                }
                }
                console.warn("[siyuan-file-editor] 局域网发现 UDP 错误:", err?.message || err);
            },
        });
        if (!starting && !started) return false;
        startLanMulticastSocket(dgram, settings);
        startLocalSendListener(dgram);
        return true;
    } catch (e) {
        discoveryLifecycleShared.discoveryBindEpoch++;
        starting = false;
        const failedSocket = discoverySocketsShared.socket;
        const sp = lanDiscoverySocketsSharedPlan(true, "socket-close-current");
        if (sp.proceed && sp.clearSocket) discoverySocketsShared.socket = null;
        if (failedSocket) {
            try { failedSocket.close?.(); } catch { /* 忽略 */ }
        }
        const message = String((e as Error)?.message || e).replace(/\s+/g, " ").slice(0, 240);
        ipv4Error = message;
        noteLanSystemError("设备发现", `IPv4 广播：${ipv4Error}`);
        recordLanDiscoveryDebugLog(`发现服务启动失败：${ipv4Error}`);
        console.warn("[siyuan-file-editor] 局域网发现启动失败:", (e as Error)?.message || e);
        return false;
    }
}

/** 设备发现配置变更后重新读取配置并重启 UDP 监听（关闭时停掉监听与广播）。 */
export function restartLanDiscovery(plugin: any): boolean {
    // 重启发现服务不应丢掉同步服务端刚设置的广播端口（否则保存设置后 0.0.0.0 也不再广播）
    const prevAdvertisePort = advertisePort;
    stopLanDiscovery();
    if (getLanDiscoverySettings(plugin).enabled) advertisePort = prevAdvertisePort;
    return startLanDiscovery(plugin);
}

export function getLanDiscoveryDebug(): Record<string, any> {
    const settings = getLanDiscoverySettings();
    return {
        enabled: settings.enabled,
        port: settings.port,
        intervalSec: settings.intervalSec,
        timeoutSec: settings.timeoutSec,
        interfaceWhitelist: settings.interfaceWhitelist,
        interfaceBlacklist: settings.interfaceBlacklist,
        localAddresses: localIPv4(),
        supported: lanDiscoverySupported(),
        active: started,
        starting,
        ipv4Error,
        ipv4ReusePortAttempted,
        ipv4ReusePortUsed,
        ipv4ReusePortFallbackError,
        boundPort,
        advertisePort,
        boundIntervalMs,
        multicastEnabled: settings.multicastEnabled,
        multicastAddr: settings.multicastAddr,
        multicastGroup: settings.multicastGroup,
        multicastPort: settings.multicastPort,
        multicastActive: !!discoverySocketsShared.socket6 && multicastReady,
        multicastJoined,
        multicastError,
        localSendActive: !!discoverySocketsShared.localSendSocket && localSendReady,
        localSendJoined,
        localSendError,
        localSendMulticastGroup: settings.localSendMulticastGroup,
        localSendMulticastGroupV6: LOCALSEND_MULTICAST_GROUP_V6_DEFAULT,
        localSendV6Active: !!discoverySocketsShared.localSendSocket6 && localSendV6Ready,
        localSendV6Joined,
        localSendV6Error,
        localSendAnnounceBurstPending: discoveryLifecycleShared.localSendAnnounceTimers.size,
        localSendPeerCount: discoveryLifecycleShared.localSendPeers.size,
        localSendHttpsActive: getLocalSendHttpsEndpoint().port > 0,
        localSendHttpsPort: getLocalSendHttpsEndpoint().port,
        localSendHttpsError: getLocalSendHttpsEndpoint().error,
        localSendCertificateFingerprint: String(pluginRef?.config?.[LS_TLS_FP_KEY] || ""),
        deviceType: lanDeviceType(),
        deviceModel: lanDeviceModel(),
        boundMulticastKey,
        boundInterfaceKey,
        peerCount: peers.size,
    };
}

// ===== 发现通道状态（参考 Android StatusFragment mAnnounceServer 的 connected/total 语义） =====

export interface LanDiscoveryChannelStatus {
    /** 当前真正在对外广播的通道数 */
    active: number;
    /** 已启用且受支持的本机发现通道总数（IPv4 广播 1 + IPv6 组播开关 0/1） */
    total: number;
    ipv4Active: boolean;
    ipv6Enabled: boolean;
    ipv6Active: boolean;
    /** IPv4 广播监听/发送错误（参考 Syncthing discoveryErrors） */
    ipv4Error: string;
    /** IPv6 组播监听/加组/发送错误 */
    ipv6Error: string;
}

export function resolveLanDiscoveryChannelStatus(
    settings: {enabled?: boolean; multicastEnabled?: boolean},
    debug: {supported?: boolean; active?: boolean; advertisePort?: number; multicastActive?: boolean; ipv4Error?: string; multicastError?: string},
): LanDiscoveryChannelStatus {
    const supported = debug?.supported === true;
    const enabled = settings?.enabled !== false && supported;
    const ipv6Enabled = settings?.multicastEnabled !== false;
    const ipv4Active = enabled && debug?.active === true && Number(debug?.advertisePort) > 0;
    const ipv6Active = enabled && ipv6Enabled && debug?.active === true && debug?.multicastActive === true;
    const total = enabled ? 1 + (ipv6Enabled ? 1 : 0) : 0;
    return {
        active: (ipv4Active ? 1 : 0) + (ipv6Active ? 1 : 0),
        total,
        ipv4Active,
        ipv6Enabled,
        ipv6Active,
        ipv4Error: String(debug?.ipv4Error || "").trim(),
        ipv6Error: ipv6Enabled ? String(debug?.multicastError || "").trim() : "",
    };
}

export function getLanDiscoveryChannelStatus(): LanDiscoveryChannelStatus {
    return resolveLanDiscoveryChannelStatus(getLanDiscoverySettings(), getLanDiscoveryDebug());
}

/** 紧凑文本：2/2、1/2、未启用。 */
export function formatLanDiscoveryChannelCount(st: LanDiscoveryChannelStatus): string {
    const total = Math.max(0, Math.floor(Number(st?.total) || 0));
    if (total <= 0) return "未启用";
    const active = Math.min(total, Math.max(0, Math.floor(Number(st?.active) || 0)));
    return `${active}/${total}`;
}

/** 诊断详情：2/2（IPv4 广播 活跃 · IPv6 组播 活跃）；有错误时追加截断后的错误摘要。 */
export function describeLanDiscoveryChannels(st: LanDiscoveryChannelStatus): string {
    const total = Math.max(0, Math.floor(Number(st?.total) || 0));
    if (total <= 0) return "未启用";
    const parts = [`IPv4 广播 ${st.ipv4Active ? "活跃" : "未广播"}`];
    if (st.ipv6Enabled) parts.push(`IPv6 组播 ${st.ipv6Active ? "活跃" : "未就绪"}`);
    const errors: string[] = [];
    if (st.ipv4Error) errors.push(`IPv4 错误 ${st.ipv4Error.slice(0, 80)}`);
    if (st.ipv6Error) errors.push(`IPv6 错误 ${st.ipv6Error.slice(0, 80)}`);
    const suffix = errors.length ? ` · ${errors.join(" · ")}` : "";
    return `${formatLanDiscoveryChannelCount(st)}（${parts.join(" · ")}）${suffix}`;
}

/** 发现通道错误详情（参考 Syncthing /rest/system/status discoveryErrors）；无错误返回空串。 */
export function formatLanDiscoveryErrors(st: LanDiscoveryChannelStatus): string {
    const errors: string[] = [];
    if (st?.ipv4Error) errors.push(`IPv4 广播: ${st.ipv4Error}`);
    if (st?.ipv6Error) errors.push(`IPv6 组播: ${st.ipv6Error}`);
    return errors.join("；");
}

/** 服务端启动/停止时更新广播端口:0 表示本机未开同步服务,只监听不广播。 */
export function setLanDiscoveryAdvertise(port: number, listenHost = ""): void {
    advertisePort = Math.max(0, Number(port) || 0);
    advertiseListenHost = advertisePort > 0 ? String(listenHost || "").trim() : "";
    if (advertisePort > 0) broadcast();
}

export function stopLanDiscovery(): void {
    const sharedStopPlan = lanDiscoveryLifecycleSharedPlan(true, false, "stop-discovery");
    if (sharedStopPlan.advanceDiscoveryEpochs) {
        discoveryLifecycleShared.discoveryBindEpoch++;
        discoveryLifecycleShared.multicastListenEpoch++;
    }
    const stopBindPlan = lanDiscoveryBindLifecyclePlan(discoveryLifecycleShared.discoveryBindEpoch, discoveryLifecycleShared.discoveryBindEpoch, "stop");
    const stopMulticastPlan = lanMulticastListenLifecyclePlan(discoveryLifecycleShared.multicastListenEpoch, discoveryLifecycleShared.multicastListenEpoch, "stop");
    if (!stopBindPlan.stopCleanup) return;
    const wasActive = started || starting || !!discoverySocketsShared.socket || !!discoverySocketsShared.socket6 || !!discoverySocketsShared.localSendSocket;
    const prevPort = boundPort;
    const timerClearPlan = lanDiscoverySocketsSharedPlan(true, "timer-clear");
    if (timerClearPlan.proceed && timerClearPlan.clearTimer && discoverySocketsShared.broadcastTimer) {
        clearInterval(discoverySocketsShared.broadcastTimer);
        discoverySocketsShared.broadcastTimer = null;
    }
    if (discoverySocketsShared.socket6 && stopMulticastPlan.stopCleanup) {
        const s6 = discoverySocketsShared.socket6;
        const sp = lanDiscoverySocketsSharedPlan(true, "socket6-close-current");
        if (sp.proceed && sp.clearSocket6) discoverySocketsShared.socket6 = null;
        try {
            s6.close();
        } catch {
            // 忽略
        }
    }
    if (discoverySocketsShared.socket) {
        const s4 = discoverySocketsShared.socket;
        const sp = lanDiscoverySocketsSharedPlan(true, "socket-close-current");
        if (sp.proceed && sp.clearSocket) discoverySocketsShared.socket = null;
        try {
            s4.close();
        } catch {
            // 忽略
        }
    }
    started = false;
    starting = false;
    boundPort = DISCOVERY_PORT;
    boundIntervalMs = BROADCAST_INTERVAL_MS;
    boundMulticastKey = "off";
    boundLocalSendKey = "off";
    boundInterfaceKey = "";
    multicastReady = false;
    multicastJoined = 0;
    multicastError = "";
    ipv4Error = "";
    ipv4ReusePortAttempted = false;
    ipv4ReusePortUsed = false;
    ipv4ReusePortFallbackError = "";
    multicastGroup = "";
    multicastPort = 0;
    advertisePort = 0;
    const clearStopPlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "clear-stop");
    if (clearStopPlan.proceed && clearStopPlan.clearPeers) peers.clear();
    stopLocalSendListener();
    discoveryLifecycleShared.reportedErrors.clear();
    pluginRef = null;
    if (wasActive) recordLanDiscoveryDebugLog(`发现服务已停止（UDP ${prevPort}）`);
}

/** 本机服务端当前已接入的移动端临时接收者：本机 UDP 广播不会回环给自己，直接合成进附近设备。 */
function localAgentPeers(): LanPeer[] {
    if (isMobileFrontend() || advertisePort <= 0) return [];
    const ips = localIPv4();
    const host = ips.find(ip => ip.startsWith("192.168.137.")) || ips[0] || "127.0.0.1";
    const now = Date.now();
    return agentTempReceivers().map(a => ({
        deviceId: `localagent:${a.deviceId}`,
        name: a.name || "移动端",
        address: host,
        port: advertisePort,
        roots: [],
        lastSeen: now,
        tempEnabled: true,
        tempToken: a.tempToken,
        tempPinRequired: a.pinRequired === true,
        tempSenderId: String(a.senderId || ""),
        viaAgent: true,
    }));
}

/** 当前在线的同网段设备（超时时间内收到过广播，默认 20 秒，可配置 5~300 秒），以及经本机服务端接入的移动端。 */
export function listLanPeers(): LanPeer[] {
    prune();
    const readPlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "read");
    const discovered = readPlan.proceed && readPlan.readPeers ? Array.from(peers.values()) : [];
    return [...discovered, ...Array.from(discoveryLifecycleShared.localSendPeers.values()), ...localAgentPeers()].sort((a, b) => b.lastSeen - a.lastSeen);
}

export function clearLanPeers(): void {
    const clearManualPlan = lanDiscoveryPeersSharedPlan(peers instanceof Map, "clear-manual");
    if (clearManualPlan.proceed && clearManualPlan.clearPeers) peers.clear();
    discoveryLifecycleShared.localSendPeers.clear();
    discoveryLifecycleShared.localSendAnnouncementLogSignatures.clear();
}

// ===== 发现缓存快照（参考 Syncthing /rest/system/discovery） =====
// 将当前在线设备（UDP 广播 / 第三方互传组播 / 探测）与结构化发现记录按设备 ID 合并成
// {deviceId, addresses[], lastSeen} 形态的只读缓存，用于调试窗口、诊断报告与支持包；不落盘、不放令牌。

export interface LanDiscoveryCacheEntry {
    deviceId: string;
    name: string;
    protocol: "syfe" | "thirdparty";
    addresses: string[];
    lastSeen: number;
}

export function buildLanDiscoveryCacheSnapshot(): LanDiscoveryCacheEntry[] {
    const map = new Map<string, LanDiscoveryCacheEntry>();
    // 对外快照采用中性协议名与设备 ID 前缀，避免界面/支持包出现第三方客户端品牌字样。
    const neutralDeviceId = (raw: string): string => {
        const id = String(raw || "").trim();
        return /^localsend:/i.test(id) ? `thirdparty:${id.slice(10)}` : id;
    };
    const ensure = (deviceId: string, name: string, protocol: "syfe" | "thirdparty", lastSeen: number): LanDiscoveryCacheEntry => {
        const id = neutralDeviceId(deviceId);
        let entry = map.get(id);
        if (!entry) {
            entry = {
                deviceId: id,
                name: String(name || "未知设备").slice(0, 120),
                protocol,
                addresses: [],
                lastSeen: Math.max(0, Number(lastSeen) || 0),
            };
            map.set(id, entry);
        } else {
            if ((!entry.name || entry.name === "未知设备") && name) entry.name = String(name).slice(0, 120);
            if (entry.protocol !== "thirdparty" && protocol === "thirdparty") entry.protocol = "thirdparty";
            entry.lastSeen = Math.max(entry.lastSeen, Math.max(0, Number(lastSeen) || 0));
        }
        return entry;
    };
    const addAddress = (entry: LanDiscoveryCacheEntry, address: string): void => {
        const clean = String(address || "").trim();
        if (!clean) return;
        if (!entry.addresses.includes(clean)) entry.addresses.push(clean);
    };
    for (const peer of listLanPeers()) {
        const id = String(peer.deviceId || "").trim();
        // localAgent 为服务端内存合成的本机移动端接收者，不是网络发现缓存；经转发 agent 的 deviceId 含冒号但来自 UDP 公告，保留。
        if (!id || id.startsWith("localagent:")) continue;
        const protocol: "syfe" | "thirdparty" = peer.protocol === "localsend" ? "thirdparty" : "syfe";
        const entry = ensure(id, peer.name, protocol, peer.lastSeen);
        if (peer.port > 0 && peer.address) {
            const scheme = protocol === "thirdparty" ? (peer.tls ? "https" : "http") : "http";
            addAddress(entry, `${scheme}://${formatLanHostForUrl(peer.address)}:${peer.port}`);
        }
    }
    for (const record of discoveryRecords.values()) {
        const lastSeen = Math.max(
            Number(record.lastUpdatedAt) || 0,
            Number(record.firstSeenAt) || 0,
            ...record.channels.map(c => Math.max(Number(c.lastConfirmedAt) || 0, Number(c.outboundAt) || 0, Number(c.inboundAt) || 0)),
        );
        if (!record.deviceId || lastSeen <= 0) continue;
        const protocol: "syfe" | "thirdparty" = record.protocol === "localsend" ? "thirdparty" : "syfe";
        const entry = ensure(record.deviceId, record.alias, protocol, lastSeen);
        for (const channel of record.channels) {
            addAddress(entry, discoveryChannelKey(channel));
        }
    }
    return Array.from(map.values()).sort((a, b) => b.lastSeen - a.lastSeen);
}

export function lanDiscoverySupported(): boolean {
    return !isMobileFrontend() && !!getNativeRequire();
}

export function lanLocalIPv4(plugin?: any): string[] {
    return localIPv4(plugin?.config);
}

/** 当前设备展示名（局域网发现与临时传送共用）。 */
export function lanDeviceDisplayName(plugin?: any): string {
    return deviceName(plugin);
}

/** 当前设备在局域网发现中使用的稳定 ID。 */
export function lanLocalDeviceId(): string {
    return deviceId();
}

/** 临时接收开关/名称/第三方互传兼容/组播组变更后立即重播一次 UDP 广播与互传公告突发，无需等下一个周期。 */
export function refreshLanDiscovery(): void {
    const wantLocalSend = !!pluginRef && pluginRef.config?.lanTempLocalSendCompat !== false;
    const group = localSendMulticastGroup();
    if (!wantLocalSend && (discoverySocketsShared.localSendSocket || discoverySocketsShared.localSendSocket6)) {
        stopLocalSendListener();
    } else if (wantLocalSend && (!discoverySocketsShared.localSendSocket || localSendBoundGroup !== group)) {
        try {
            const dgram = getNativeRequire()?.("dgram");
            if (dgram) {
                stopLocalSendListener();
                startLocalSendListener(dgram);
            }
        } catch { /* 忽略 */ }
    }
    broadcast();
    if (discoverySocketsShared.localSendSocket && wantLocalSend) scheduleLocalSendAnnouncementBurst();
}

export interface LanDiscoveryAnnounceResult {
    ok: boolean;
    ipv4: boolean;
    ipv6: boolean;
    localSend: boolean;
    message: string;
}

/**
 * 立即主动公告（参考 LocalSend DiscoveryDebugPage 的 Announce 按钮）：
 * 不等广播周期/公告突发定时器，立即发送一次 IPv4 广播、IPv6 组播与第三方互传组播公告，
 * 并把结果写入发现调试日志。移动端/无发现端口/发现未启动时返回原因且不抛错。
 */
export function announceLanDiscoveryNow(): LanDiscoveryAnnounceResult {
    if (isMobileFrontend() || !getNativeRequire()) {
        const message = "当前环境不支持主动公告（需要思源桌面端）";
        recordLanDiscoveryDebugLog(`主动公告跳过：${message}`);
        return {ok: false, ipv4: false, ipv6: false, localSend: false, message};
    }
    if (advertisePort <= 0) {
        const message = "当前没有可公告的服务端口，请先启动局域网同步或临时接收";
        recordLanDiscoveryDebugLog(`主动公告跳过：${message}`);
        return {ok: false, ipv4: false, ipv6: false, localSend: false, message};
    }
    const ipv4 = !!(discoverySocketsShared.socket && started);
    const ipv6 = !!(discoverySocketsShared.socket6 && multicastReady);
    const localSend = !!(discoverySocketsShared.localSendSocket && localSendReady);
    if (!ipv4 && !ipv6 && !localSend) {
        const message = "设备发现尚未启动，请先在设置中开启设备发现";
        recordLanDiscoveryDebugLog(`主动公告跳过：${message}`);
        return {ok: false, ipv4: false, ipv6: false, localSend: false, message};
    }
    clearLocalSendAnnounceTimers();
    broadcast();
    // broadcast() 仅在 IPv4 监听可用时顺带发送第三方互传公告；若 IPv4 不可用但互传监听就绪，这里单独补发一次。
    if (!ipv4 && localSend) void sendLocalSendAnnouncementOnce();
    const parts: string[] = [];
    if (ipv4) parts.push("IPv4 广播");
    if (ipv6) parts.push(`IPv6 组播 ${multicastGroup}`);
    if (localSend) parts.push("第三方互传组播");
    const message = `已主动公告：${parts.join("、")}`;
    recordLanDiscoveryDebugLog(message);
    return {ok: true, ipv4, ipv6, localSend, message};
}

/**
 * 连接串:syfe-lan://IP:端口?token=...
 * 只在本机设置页生成,复制到另一台设备后由对话框解析;令牌不参与 UDP 广播。
 */
export function buildLanConnectionString(port: number, token: string, ip?: string, plugin?: any): string {
    const host = String(ip || localIPv4(plugin?.config)[0] || "").trim();
    if (!host || !port) return "";
    return `syfe-lan://${host}:${Number(port)}?token=${encodeURIComponent(String(token || ""))}`;
}

export interface ParsedLanConnection {
    url: string;
    token: string;
    rootId?: string;
}

/** 接受 syfe-lan://、http(s):// 或裸 IP:端口;返回可直接写入任务表单的字段。 */
export function parseLanConnectionString(text: string): ParsedLanConnection | null {
    let value = String(text || "").trim();
    if (!value) return null;
    if (/^syfe-lan:\/\//i.test(value)) value = value.replace(/^syfe-lan:\/\//i, "http://");
    if (!/^https?:\/\//i.test(value)) {
        // 允许直接粘贴 192.168.1.5:39099
        if (!/^[^\s/]+:\d+/.test(value)) return null;
        value = "http://" + value;
    }
    try {
        const url = new URL(value);
        const host = url.hostname;
        const port = url.port || "39099";
        if (!host) return null;
        const token = url.searchParams.get("token") || "";
        const rootId = url.searchParams.get("root") || undefined;
        return {url: `http://${host}:${port}`, token, rootId};
    } catch {
        return null;
    }
}

/** 0.6.717 自检：互传发现公告异步读取证书身份（不阻塞、无身份回退 HTTP、禁用时不调用加载器）。 */
export async function localSendAnnouncementAsync0717ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const runTimed = async <T>(fn: () => Promise<T>): Promise<{value: T; ticks: number; elapsed: number}> => {
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 2);
        const start = Date.now();
        try {
            const value = await fn();
            return {value, ticks, elapsed: Date.now() - start};
        } finally {
            clearInterval(timer);
        }
    };
    try {
        rec("announcement_async_api_ready",
            typeof localSendAnnouncementPacketAsync === "function"
            && typeof localSendAnnouncementPacket === "function"
            && typeof sendLocalSendAnnouncementOnce === "function",
            {asyncReady: typeof localSendAnnouncementPacketAsync === "function"});
        const fake: any = {config: {
            lanTempReceiveEnabled: true,
            lanTempLocalSendCompat: true,
            lanTempLocalSendHttps: true,
            lanSyncDeviceName: "测试公告0717",
        }};
        const fp = "C".repeat(64);
        let calls = 0;
        const timed = await runTimed(() => localSendAnnouncementPacketAsync(fake, {
            httpsPort: 53317,
            advertisePort: 39099,
            downloadActive: false,
            getIdentityAsync: async () => {
                calls++;
                await delay(24);
                return {fingerprint: fp};
            },
        }));
        const parsed = timed.value ? JSON.parse(new TextDecoder().decode(timed.value)) : null;
        rec("announcement_async_nonblocking",
            !!parsed
            && parsed.protocol === "https"
            && parsed.port === 53317
            && parsed.fingerprint === fp
            && parsed.alias === "测试公告0717"
            && parsed.announce === true
            && calls === 1
            && timed.ticks >= 2
            && timed.elapsed >= 18,
            {parsed, calls, ticks: timed.ticks, elapsed: timed.elapsed});

        let nullCalls = 0;
        const timedFallback = await runTimed(() => localSendAnnouncementPacketAsync(fake, {
            httpsPort: 53318,
            advertisePort: 39099,
            downloadActive: false,
            getIdentityAsync: async () => {
                nullCalls++;
                await delay(24);
                return null;
            },
        }));
        const fallback = timedFallback.value ? JSON.parse(new TextDecoder().decode(timedFallback.value)) : null;
        rec("announcement_async_null_identity_fallback",
            !!fallback
            && fallback.protocol === "http"
            && fallback.port === 39099
            && typeof fallback.fingerprint === "string"
            && fallback.fingerprint.length > 0
            && fallback.fingerprint !== fp
            && nullCalls === 1
            && timedFallback.ticks >= 2,
            {fallback, nullCalls, ticks: timedFallback.ticks, elapsed: timedFallback.elapsed});
    } catch (e: any) {
        rec("announcement_async_0717_exception", false, String(e?.stack || e));
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: getNativeRequire() ? "desktop" : "mobile", checks};
}


/** 测试用：0.6.824 参考 LocalSend 89303dcf 组播监听套接字关闭后自动重启与退避。 */
export function lanDiscoveryLocalSendRestart0824ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const savedPluginRef = pluginRef;
    const savedTimerSet = localSendRestartTimerSet;
    const savedTimerClear = localSendRestartTimerClear;
    class FakeSock {
        options: any;
        listeners: Record<string, Array<(...args: any[]) => void>> = {};
        closed = false;
        constructor(options: any) { this.options = options; }
        on(event: string, fn: (...args: any[]) => void): this {
            (this.listeners[event] = this.listeners[event] || []).push(fn);
            return this;
        }
        emit(event: string, ...args: any[]): void {
            for (const fn of [...(this.listeners[event] || [])]) fn(...args);
        }
        bind(_port: number, cb: () => void): void { cb(); }
        close(): void {
            if (this.closed) return;
            this.closed = true;
            this.emit("close");
        }
        setMulticastTTL(): void {}
        setMulticastLoopback(): void {}
        setMulticastInterface(): void {}
        setBroadcast(): void {}
        addMembership(): void {}
        dropMembership(): void {}
        send(_data: any, _offset: number, _length: number, _port: number, _address: string, cb?: (err: Error | null) => void): void {
            if (typeof cb === "function") try { cb(null); } catch { /* 忽略 */ }
        }
        address(): any { return {address: "127.0.0.1"}; }
    }
    try {
        rec("initial_delay_1000", nextLanLocalSendListenerRestartDelayMs(0) === 1000 && nextLanLocalSendListenerRestartDelayMs(undefined) === 1000,
            {zero: nextLanLocalSendListenerRestartDelayMs(0), undef: nextLanLocalSendListenerRestartDelayMs(undefined)});
        const invalid = [NaN, -5, "abc", null].map(v => nextLanLocalSendListenerRestartDelayMs(v));
        rec("invalid_delay_falls_back_1000", invalid.every(v => v === 1000), invalid);
        const doubles = [nextLanLocalSendListenerRestartDelayMs(1000), nextLanLocalSendListenerRestartDelayMs(2000), nextLanLocalSendListenerRestartDelayMs(1750)];
        rec("delays_double_and_round", doubles[0] === 2000 && doubles[1] === 4000 && doubles[2] === 3500, doubles);
        const caps = [nextLanLocalSendListenerRestartDelayMs(20000), nextLanLocalSendListenerRestartDelayMs(30000), nextLanLocalSendListenerRestartDelayMs(60000)];
        rec("delay_caps_at_30s", caps.every(v => v === 30000), caps);

        const scheduled: Array<{fn: () => void; ms: number; cancelled: boolean}> = [];
        localSendRestartTimerSet = (fn: () => void, ms: number) => {
            const handle = {fn, ms, cancelled: false};
            scheduled.push(handle);
            return handle;
        };
        localSendRestartTimerClear = (handle: any) => { if (handle) handle.cancelled = true; };
        pluginRef = {config: {lanTempLocalSendCompat: true, lanSyncDeviceName: "测试0824"}};
        localSendRestartShared.delayMs = 0;
        discoverySocketsShared.localSendSocket = null;
        discoverySocketsShared.localSendSocket6 = null;
        localSendReady = false;
        localSendV6Ready = false;
        const created: FakeSock[] = [];
        const dgram = {
            createSocket(opts: any) {
                const sock = new FakeSock(opts);
                created.push(sock);
                return sock;
            },
        };
        startLocalSendListener(dgram);
        const v4 = created[0];
        const v6 = created[1];
        handleLocalSendListenerClosed({fake: true}, false);
        rec("stale_close_ignored", created.length === 2 && scheduled.length === 0 && discoverySocketsShared.localSendSocket === v4 && discoverySocketsShared.localSendSocket6 === v6,
            {created: created.length, scheduled: scheduled.length});
        v4.emit("close");
        rec("v4_close_clears_and_schedules",
            discoverySocketsShared.localSendSocket === null && discoverySocketsShared.localSendSocket6 === v6 && scheduled.length === 1 && scheduled[0].ms === 1000
            && !localSendReady && localSendError.includes("已关闭"),
            {scheduled: scheduled.map(s => s.ms), err: localSendError, localSend6: !!discoverySocketsShared.localSendSocket6});
        v6.emit("close");
        rec("second_close_reuses_pending_timer",
            scheduled.length === 1 && cancelledCount(scheduled) === 0 && discoverySocketsShared.localSendSocket6 === null,
            {scheduled: scheduled.map(s => s.ms), cancelled: cancelledCount(scheduled)});
        scheduled[0].fn();
        const v4b = created[2];
        const v6b = created[3];
        rec("timer_rebinds_both_sockets",
            created.length === 4 && v4b !== v4 && v6b !== v6 && discoverySocketsShared.localSendSocket === v4b && discoverySocketsShared.localSendSocket6 === v6b
            && localSendReady && localSendV6Ready && scheduled.length === 1,
            {created: created.length, ready: localSendReady, ready6: localSendV6Ready});
        if (v4b) v4b.emit("close");
        rec("bound_resets_backoff_to_base",
            scheduled.length === 2 && scheduled[1].ms === 1000 && discoverySocketsShared.localSendSocket === null,
            {scheduled: scheduled.map(s => s.ms)});
        stopLocalSendListener();
        rec("stop_cancels_pending_timer", scheduled.length === 2 && scheduled[1].cancelled === true && localSendRestartShared.timer === null && discoverySocketsShared.localSendSocket6 === null,
            {scheduled: scheduled.map(s => ({ms: s.ms, cancelled: s.cancelled}))});
        created.length = 0;
        scheduled.length = 0;
        startLocalSendListener(dgram);
        const v4c = created[0];
        pluginRef.config.lanTempLocalSendCompat = false;
        if (v4c) v4c.emit("close");
        rec("compat_disabled_no_restart", scheduled.length === 0 && localSendRestartShared.timer === null && discoverySocketsShared.localSendSocket === null,
            {scheduled: scheduled.length, timer: !!localSendRestartShared.timer});
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    } finally {
        try { stopLocalSendListener(); } catch { /* 忽略 */ }
        localSendRestartTimerSet = savedTimerSet;
        localSendRestartTimerClear = savedTimerClear;
        pluginRef = savedPluginRef;
        localSendRestartShared.delayMs = 0;
        localSendDgram = null;
    }
    return {ok: checks.length === 11 && checks.every(c => c.ok), checks};
}

function cancelledCount(list: Array<{cancelled: boolean}>): number {
    return list.filter(x => x.cancelled).length;
}


/** 测试用（0.6.826）：参考 Syncthing Android 8d70d046，持久化配置中的设备身份缺失时清除内存身份缓存并重新生成持久化。 */
export async function lanSyncIdentityStorage0826ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const desktop = !!getNativeRequire()?.("crypto");
    const savedCache = lsIdentityShared.cache;
    const savedCustom = lsIdentityShared.custom;
    const savedCustomError = lsIdentityShared.customError;
    const savedPending = lsIdentityShared.pending;
    const savedRollback = lsIdentityShared.rollback;
    const stale = {certPem: "STALE-CERT", keyPem: "STALE-KEY", fingerprint: "A".repeat(64), custom: false};
    try {
        lsIdentityShared.cache = {...stale};
        lsIdentityShared.pending = null;
        lsIdentityShared.custom = false;
        lsIdentityShared.customError = "";
        const p1: any = {config: {}};
        const r1 = resolveExistingLocalSendIdentity(p1);
        rec("empty_config_clears_stale_cache", r1 === null && lsIdentityShared.cache === null,
            {returned: r1?.fingerprint || null, cache: lsIdentityShared.cache?.fingerprint || null});

        lsIdentityShared.cache = {...stale};
        const p2: any = {config: null};
        const r2 = resolveExistingLocalSendIdentity(p2);
        rec("missing_storage_context_keeps_cache",
            r2 === lsIdentityShared.cache && !!lsIdentityShared.cache && lsIdentityShared.cache.fingerprint === stale.fingerprint,
            {returned: r2?.fingerprint || null, cache: lsIdentityShared.cache?.fingerprint || null});

        lsIdentityShared.cache = {...stale};
        const p3: any = {config: {[LS_CUSTOM_CERT_KEY]: "FAKE-CERT", [LS_CUSTOM_KEY_KEY]: "FAKE-KEY"}};
        try { resolveExistingLocalSendIdentity(p3); } catch { /* 校验失败不影响缓存断言 */ }
        rec("persisted_custom_not_treated_as_missing",
            lsIdentityShared.cache?.fingerprint === stale.fingerprint,
            {cache: lsIdentityShared.cache?.fingerprint || null});

        if (desktop) {
            lsIdentityShared.cache = {...stale};
            lsIdentityShared.pending = null;
            const p4: any = {config: {}};
            const a = await getLocalSendIdentityAsync(p4);
            rec("desktop_async_regenerates_and_persists",
                !!a && a.fingerprint !== stale.fingerprint && a.fingerprint.length === 64
                && p4.config[LS_TLS_CERT_KEY] === a.certPem && p4.config[LS_TLS_KEY_KEY] === a.keyPem
                && p4.config[LS_TLS_FP_KEY] === a.fingerprint,
                {fp: a?.fingerprint?.slice(0, 16), persisted: !!p4.config[LS_TLS_FP_KEY]});

            lsIdentityShared.cache = {...stale};
            lsIdentityShared.pending = null;
            const p5: any = {config: {}};
            const b = getLocalSendIdentity(p5);
            rec("desktop_sync_regenerates_and_persists",
                !!b && b.fingerprint !== stale.fingerprint && b.fingerprint !== a?.fingerprint
                && p5.config[LS_TLS_CERT_KEY] === b.certPem && p5.config[LS_TLS_KEY_KEY] === b.keyPem
                && p5.config[LS_TLS_FP_KEY] === b.fingerprint,
                {fp: b?.fingerprint?.slice(0, 16), persisted: !!p5.config[LS_TLS_FP_KEY]});

            lsIdentityShared.cache = null;
            const p6: any = {config: {[LS_TLS_CERT_KEY]: b?.certPem, [LS_TLS_KEY_KEY]: b?.keyPem, [LS_TLS_FP_KEY]: b?.fingerprint}};
            const c = resolveExistingLocalSendIdentity(p6);
            rec("desktop_persisted_identity_restored_after_cache_clear",
                !!c && c.fingerprint === b?.fingerprint && c.custom !== true && (lsIdentityShared.cache as any)?.fingerprint === b?.fingerprint,
                {fp: c?.fingerprint?.slice(0, 16)});
        } else {
            lsIdentityShared.cache = {...stale};
            lsIdentityShared.pending = null;
            const p4: any = {config: {}};
            const a = await getLocalSendIdentityAsync(p4);
            rec("desktop_async_regenerates_and_persists", a === null && Object.keys(p4.config).length === 0, {desktop: false});
            rec("desktop_sync_regenerates_and_persists", true, {desktop: false, skipped: true});
            rec("desktop_persisted_identity_restored_after_cache_clear", true, {desktop: false, skipped: true});
        }
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    } finally {
        lsIdentityShared.epoch++;
        lsIdentityShared.pending = savedPending;
        lsIdentityShared.cache = savedCache;
        lsIdentityShared.custom = savedCustom;
        lsIdentityShared.customError = savedCustomError;
        lsIdentityShared.rollback = savedRollback;
    }
    return {ok: checks.length === 6 && checks.every(c => c.ok), checks};
}

/**
 * 0.6.846 自检：设备发现在线表、公告签名表与单包共享根/转发代理条目有界清理
 * （参考 Syncthing 合理上限与内存清理思路，避免未认证局域网组播输入无限占用内存）。
 */
export function lanDiscoveryBounds0846ForTest(): any {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, ok: boolean, detail?: any) => checks.push({name, ok: !!ok, detail});
    const savedPeers = new Map(peers);
    let savedRecent: string | null = null;
    try { savedRecent = globalThis.localStorage?.getItem(RECENT_PEERS_KEY) ?? null; } catch { /* 忽略 */ }
    try {
        // 1) 在线 peer 表：超过 512 时按最旧 lastSeen 淘汰最早插入项
        const table = new Map<string, {lastSeen: number}>();
        for (let i = 0; i < LAN_DISCOVERY_ONLINE_PEER_MAX + 8; i++) {
            setLanDiscoveryPeerBounded(table, `p${i}`, {lastSeen: 1_000 + i});
        }
        rec("peer_table_enforces_max_evict_oldest",
            table.size === LAN_DISCOVERY_ONLINE_PEER_MAX && !table.has("p0") && !table.has("p7") && table.has("p8") && table.has(`p${LAN_DISCOVERY_ONLINE_PEER_MAX + 7}`),
            {size: table.size, has0: table.has("p0"), has8: table.has("p8")});

        // 2) 已存在 key 刷新 lastSeen 不增容、不误逐出其他在线设备
        setLanDiscoveryPeerBounded(table, "p8", {lastSeen: 999_999});
        rec("peer_table_refresh_does_not_evict",
            table.size === LAN_DISCOVERY_ONLINE_PEER_MAX && table.has("p8") && table.has("p9") && table.get("p8")?.lastSeen === 999_999,
            {size: table.size, has8: table.has("p8"), has9: table.has("p9")});

        // 3) 公告签名表按 LRU 有界；重复签名刷新最近使用位置，不重复占容量
        const sigs = new Map<string, string>();
        for (let i = 0; i < LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX + 8; i++) {
            setLanDiscoveryAnnouncementSignatureBounded(sigs, `s${i}`, `v${i}`);
        }
        const firstFillOk = sigs.size === LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX && !sigs.has("s0") && !sigs.has("s7") && sigs.has("s8");
        setLanDiscoveryAnnouncementSignatureBounded(sigs, "s8", "v8");
        setLanDiscoveryAnnouncementSignatureBounded(sigs, "s8", "v8-changed");
        setLanDiscoveryAnnouncementSignatureBounded(sigs, "snew", "vnew");
        rec("signature_table_lru_bounded",
            firstFillOk && sigs.size === LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX && sigs.get("s8") === "v8-changed"
            && sigs.has("snew") && !sigs.has("s9") && sigs.has("s10"),
            {firstFillOk, size: sigs.size, has8: sigs.has("s8"), has9: sigs.has("s9"), hasNew: sigs.has("snew")});

        // 4) 单包共享根与转发代理列表只保留前 N 项；非数组安全返回空
        const roots = boundLanDiscoveryPacketList<{id: string}>(Array.from({length: LAN_DISCOVERY_ROOTS_PER_PEER_MAX + 50}, (_, i) => ({id: `r${i}`})), LAN_DISCOVERY_ROOTS_PER_PEER_MAX);
        const agents = boundLanDiscoveryPacketList<{deviceId: string}>(Array.from({length: LAN_DISCOVERY_AGENTS_PER_PACKET_MAX + 50}, (_, i) => ({deviceId: `a${i}`})), LAN_DISCOVERY_AGENTS_PER_PACKET_MAX);
        rec("packet_lists_bounded",
            roots.length === LAN_DISCOVERY_ROOTS_PER_PEER_MAX && roots[0]?.id === "r0" && roots[roots.length - 1]?.id === `r${LAN_DISCOVERY_ROOTS_PER_PEER_MAX - 1}`
            && agents.length === LAN_DISCOVERY_AGENTS_PER_PACKET_MAX && agents[agents.length - 1]?.deviceId === `a${LAN_DISCOVERY_AGENTS_PER_PACKET_MAX - 1}`
            && boundLanDiscoveryPacketList<any>(null, 10).length === 0,
            {roots: roots.length, agents: agents.length});

        // 5) 真实 UDP 发现入口：伪造 peer 洪水只保留 512 项，且单包共享根/代理与长名称被截断
        peers.clear();
        for (let i = 0; i < LAN_DISCOVERY_ONLINE_PEER_MAX + 8; i++) {
            const packet = JSON.stringify({magic: MAGIC, id: `flood-${i}`, name: "Flood", port: 19500, roots: [], agents: []});
            onMessage(new TextEncoder().encode(packet), {address: "192.168.77.9"});
        }
        const floodSize = peers.size;
        const bigRoots = Array.from({length: LAN_DISCOVERY_ROOTS_PER_PEER_MAX + 100}, (_, i) => ({id: `r${i}`, name: i === 0 ? "R".repeat(1000) : `Root ${i}`, chunked: true}));
        const bigAgents = Array.from({length: LAN_DISCOVERY_AGENTS_PER_PACKET_MAX + 30}, (_, i) => ({deviceId: `a${i}`, name: `Agent ${i}`, tempToken: `tok-${i}`, senderId: `s${i}`}));
        onMessage(new TextEncoder().encode(JSON.stringify({
            magic: MAGIC, id: "root-agent-overflow", name: "N".repeat(2000), port: 19500, roots: bigRoots, agents: bigAgents,
        })), {address: "192.168.77.9"});
        const mainPeer = peers.get("root-agent-overflow");
        const agentCount = Array.from(peers.keys()).filter(key => key.startsWith("root-agent-overflow:")).length;
        rec("udp_discovery_peer_and_packet_bounded",
            floodSize === LAN_DISCOVERY_ONLINE_PEER_MAX && peers.size === LAN_DISCOVERY_ONLINE_PEER_MAX
            && mainPeer?.roots?.length === LAN_DISCOVERY_ROOTS_PER_PEER_MAX && agentCount === LAN_DISCOVERY_AGENTS_PER_PACKET_MAX
            && mainPeer?.name?.length === LAN_DISCOVERY_PEER_NAME_MAX_LEN
            && mainPeer?.roots?.[0]?.name?.length === LAN_DISCOVERY_ROOT_NAME_MAX_LEN,
            {floodSize, size: peers.size, roots: mainPeer?.roots?.length, agentCount, nameLen: mainPeer?.name?.length});

        // 6) 真实 LocalSend 公告入口：随机指纹公告洪水下签名表仍不超过上限
        resetLanDiscoveryStoreForTest();
        for (let i = 0; i < LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX + 8; i++) {
            injectLanLocalSendAnnouncementForTest(JSON.stringify({
                alias: `Flood ${i}`, version: "2.1", fingerprint: `flood-${i}`, port: 53317, protocol: "http", deviceModel: "test",
            }), "192.168.77.9", {probe: false});
        }
        const sigSize = discoveryLifecycleShared.localSendAnnouncementLogSignatures.size;
        rec("localsend_announcement_signatures_bounded",
            sigSize === LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX
            && !discoveryLifecycleShared.localSendAnnouncementLogSignatures.has("localsend:flood-0")
            && discoveryLifecycleShared.localSendAnnouncementLogSignatures.has(`localsend:flood-${LAN_LOCALSEND_ANNOUNCEMENT_SIGNATURE_MAX + 7}`),
            {sigSize, hasFirst: discoveryLifecycleShared.localSendAnnouncementLogSignatures.has("localsend:flood-0")});
    } catch (e: any) {
        rec("unexpected_error", false, String(e?.stack || e));
    } finally {
        peers.clear();
        for (const [key, value] of savedPeers) peers.set(key, value);
        resetLanDiscoveryStoreForTest();
        resetLanDiscoveryDebugLogsForTest();
        try {
            if (savedRecent === null) globalThis.localStorage?.removeItem(RECENT_PEERS_KEY);
            else globalThis.localStorage?.setItem(RECENT_PEERS_KEY, savedRecent);
        } catch { /* 忽略 */ }
    }
    return {ok: checks.length === 6 && checks.every(c => c.ok), checks};
}
