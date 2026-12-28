// 局域网临时文件传送
//
// 与「局域网同步 / 主动发送到共享根」不同：临时传送不需要配对共享根、不写同步基线，
// 接收端显式开启「允许临时接收」后，在 UDP 发现包里广播一个独立的临时令牌；
// 发送端提交文件清单（offer），接收端在面板里接受/拒绝（可选自动接收），
// 接受后按 4MB 分片上传到接收目录，按原相对路径落盘并做同名冲突改名。
// 传输状态全部只存在内存中，服务端重启即清空；文件本身保存在接收目录里。
import type {Plugin} from "siyuan";
import {showMessage} from "siyuan";
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {lanSyncDataFolderPath} from "../utils/external-storage";
import {isMobileFrontend} from "../utils/platform";
import {isSharedStoragePath, sharedStorageParent} from "../utils/shared-storage-path";
import {decodeBase64} from "../utils/base64";
import {formatLanFileSize, withLanOutgoingHeaders} from "../utils/lan-links";
import {isSharedStorageBridgeAvailable, sharedListDir, sharedMkdir, sharedReadRange, sharedRemove, sharedRename, sharedStat, sharedWriteRange} from "./shared-storage";
import {localHttp, localHttpProxyForTest, resetLocalHttpProxyModeForTest, sanitizeLocalHttpUrlForError} from "./search-service";
import {type LanPeer, lanDeviceDisplayName, lanLocalDeviceId, lanLocalIPv4, isLanOrLocalHost, formatLanHostForUrl, decodeLanScopedIpv6Host, getLocalSendIdentity, getLocalSendHttpsEndpoint, verifyLocalSendSelfSignedCert, lanDeviceType, lanDeviceModel, observeLocalSendRegisterPeer, recordLanDeviceInbound, recordLanDeviceOutbound, getLanDeviceChannel, getLanDeviceDiscoveryRecord, recordLanDiscoveryDebugLog, announceLanDiscoveryNow, getLanDiscoveryConfirmationCount, resetLanDiscoveryStoreForTest, clearLanPeers, listLanPeers, setLanDiscoveryFavoriteAliasUpdater, setLanDiscoveryLocalSendAnnouncementHandler, injectLanLocalSendAnnouncementForTest, sanitizeLanRemoteSingleLineText, sanitizeLanRemoteMultiLineText, normalizeLanRemoteAlias} from "./lan-sync-discovery";
import {recordLanHttpLog, recordLanVerbose} from "./lan-sync-events";
import {getScreenAwakeMode, holdScreenAwake, screenAwakeHoldCount} from "../utils/screen-awake";

export const LAN_TEMP_DEFAULT_DESKTOP_DIR = "Downloads";
export const LAN_TEMP_DEFAULT_MOBILE_DIR = "shared://Download";
export const LAN_TEMP_CHUNK_BYTES = 4 * 1024 * 1024;
export const LAN_TEMP_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
export const LAN_TEMP_MAX_TOTAL_BYTES = 16 * 1024 * 1024 * 1024;
export const LAN_TEMP_MAX_FILES = 2000;
// 参考 Syncthing 604b5e166 / 2d2ffc160 与 LocalSend d73532df：客户端读取对端响应同样要有上限，
// 防止异常/恶意对端通过超大响应体或截断响应耗尽内存或卡死发送任务。
export const LAN_TEMP_PRIVATE_JSON_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const LAN_LOCALSEND_JSON_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const LAN_LOCALSEND_UPLOAD_MAX_RESPONSE_BYTES = 1024 * 1024;
export const LOCALSEND_DEFAULT_PORT = 53317;
// 参考 LocalSend 61cf06be：第三方互传 v2 上传阶段并发 2 个文件，小文件混合发送更接近官方吞吐；
// 文件名/完成清单仍按原扫描顺序回填，取消、失败与 422 校验重试由同一上传取消信号汇总。
export const LOCALSEND_UPLOAD_CONCURRENCY = 2;
const LOCALSEND_PROTOCOL_VERSION = "2.2";
// 参考 LocalSend server/v2（d73532df）：小 JSON 请求体限制 64 KiB，上传清单限制 64 MiB，超限返回 413。
const LOCALSEND_SMALL_JSON_BODY_LIMIT = 64 * 1024;
const LOCALSEND_PREPARE_UPLOAD_BODY_LIMIT = 64 * 1024 * 1024;
// 参考 LocalSend v3/server（packages/core/src/http/server/v3.rs + crypto/nonce.rs）：
// 每个客户端保留收到的随机数与服务端生成的随机数（LRU 200 条）；随机数解码后 16~128 字节。
const LOCALSEND_V3_NONCE_CACHE_LIMIT = 200;
const LOCALSEND_V3_NONCE_MIN_BYTES = 16;
const LOCALSEND_V3_NONCE_MAX_BYTES = 128;
const LOCALSEND_V3_NONCE_GENERATE_BYTES = 32;
// 参考 Syncthing KeepTemporariesH 默认 24 小时：准备启动/开启接收时清理崩溃遗留的暂存目录与下载临时文件。
const LAN_TEMP_STALE_ARTIFACT_MS = 24 * 60 * 60 * 1000;
// 参考 LocalSend 541689d1 PINNED_CONNECT_TIMEOUT：已固定指纹/目标的连接建立（TCP + TLS 握手）最多 5 秒，请求本身不缩短。
const LOCALSEND_PINNED_CONNECT_TIMEOUT_MS = 5000;
// 参考 LocalSend HTTP 客户端超时设置与 Syncthing 短生命周期 HTTP 请求：上传阶段同样需要有界等待，
// 对端接受连接后不响应或停止读取时不能永久挂起；这是 socket 空闲超时，正常持续传输的大文件不会触发。
export const LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS = 120000;
// 参考 LocalSend e05d12a9：取消时若 prepare-upload 响应即将到达，短暂等待拿到 sessionId 并通知对端取消，避免对端留下孤立会话。
const LOCALSEND_CANCEL_RESPONSE_GRACE_MS = 500;
// 参考 LocalSend deab2010：网页互传自定义 HTML 模板（目录下 upload.html / download.html / error-403.html），单页最大 2 MiB。
const LOCALSEND_WEB_CUSTOM_PAGE_MAX_BYTES = 2 * 1024 * 1024;
// 参考 LocalSend 02e478ec / 22d6f2b7：传输进度最多每 20ms（50 次/秒）刷新一次界面，完成帧不受限。
export const LAN_TEMP_PROGRESS_INTERVAL_MS = 20;
const localSendRegisterDialBackInFlight = new Set<string>();
const TEMP_BODY_LIMIT = 12 * 1024 * 1024;
const TEMP_PENDING_TTL_MS = 10 * 60 * 1000;
const TEMP_STATUS_WAIT_MS = 3 * 60 * 1000;
const TEMP_TERMINAL_HISTORY_MS = 2 * 60 * 60 * 1000;
const TEMP_WEB_DOWNLOAD_PENDING_TTL_MS = 5 * 60 * 1000;
// 参考 LocalSend message_preview.dart / cli sending.rs：单条文本消息内联预览上限 16 KiB。
export const LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES = 16 * 1024;
// 参考 LocalSend message_preview.dart createMessageLabel：发送清单文本消息单行标签只解码前 256 字节。
export const LAN_TEMP_MESSAGE_LABEL_MAX_BYTES = 256;
// 网页互传浏览器端分片大小：大文件按 8 MiB 分片上传，网络抖动时可从服务端已确认偏移续传。
export const LAN_TEMP_WEB_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
// 参考 LocalSend pin.rs：同一 IP 连续 3 次 PIN 错误后暂时拒绝（429），成功一次即清零；
// 额外加 5 分钟窗口避免永久锁死。
const TEMP_PIN_MAX_ATTEMPTS = 3;
// 参考 Syncthing 987e63117：网页互传 PIN 验证通过后建立 HttpOnly 会话 Cookie，路径/有效期可配置；
// 默认 7 天，0/空恢复默认，负数永不过期（Max-Age=2147483647），同时最多保留 25 个活跃会话。
export const LAN_TEMP_WEB_SESSION_COOKIE = "syfe_web_session";
export const LAN_TEMP_WEB_SESSION_MAX_ACTIVE = 25;
export const LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC = 7 * 24 * 60 * 60;
export const LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY = 2147483647;
const LAN_TEMP_WEB_SESSION_PATH_MAX = 512;
// 参考 Syncthing 9da9c11ef magic token：网页互传「在浏览器打开」签发一次性免 PIN 登录令牌，
// 有效期 10 秒、同时最多 5 个，消费后立即失效并签发网页互传会话 Cookie，再 307 重定向去掉 URL 中的 token。
export const LAN_TEMP_WEB_LOGIN_TOKEN_TTL_MS = 10_000;
export const LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE = 5;

/** 纯 JS UTF-8 字节数（移动端 WebView 没有 Buffer，文件名截断与文本消息体积都依赖它）。 */
function tempUtf8ByteLength(value: string): number {
    let bytes = 0;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (c < 0x80) bytes += 1;
        else if (c < 0x800) bytes += 2;
        else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length) {
            const c2 = value.charCodeAt(i + 1);
            if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                bytes += 4;
                i++;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}
const TEMP_PIN_FAILURE_WINDOW_MS = 5 * 60 * 1000;
const TEMP_HISTORY_KEY = "syfe.lanTemp.history.v1";
const TEMP_HISTORY_MAX = 500;
const TEMP_FAVORITES_KEY = "syfe.lanTemp.favorites.v1";
const TEMP_FAVORITES_MAX = 100;
const TEMP_SHA256_EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export type LanTempTransferStatus =
    | "pending"
    | "accepted"
    | "receiving"
    | "completed"
    | "rejected"
    | "cancelled"
    | "expired"
    | "failed";

export interface LanTempFileEntry {
    rel: string;
    /** 接收方确认前修改/快捷重命名后仍保留的原始相对路径（参考 LocalSend 重置接收选项） */
    originalRel?: string;
    size: number;
    mtimeMs?: number;
    /** 修改时间的纳秒级 UTC 时间戳（epoch 纳秒十进制字符串；参考 LocalSend ff2995c9 保真 metadata.modified） */
    mtimeNs?: string;
    /** 发送方提供的访问时间（LocalSend metadata.accessed，严格 RFC3339；缺省/非法时不回写访问时间） */
    atimeMs?: number;
    /** 访问时间的纳秒级 UTC 时间戳（epoch 纳秒十进制字符串；参考 LocalSend ff2995c9 保真 metadata.accessed） */
    atimeNs?: string;
    /** 可选 SHA-256 校验和（小写十六进制；参考 LocalSend createChecksums/verifyChecksums） */
    sha256?: string;
    /** 接收方确认前跳过该文件（参考 LocalSend receive options 跳过文件） */
    skipped?: boolean;
}

export interface LanTempSavedFile {
    rel: string;
    path: string;
    size: number;
    sha256?: string;
    /** 是否已按发送端提供的 SHA-256 校验通过 */
    verified?: boolean;
}

export interface LanTempTransferView {
    id: string;
    senderId: string;
    senderName: string;
    senderAddress: string;
    message: string;
    /** LocalSend v2 文本消息请求的内联预览（单文件 text/* + preview，≤16 KiB；参考 LocalSend ReceivePage message） */
    messagePreview?: string;
    /** HTTPS 已验证的发送方证书指纹（SHA-256 DER 大写十六进制；供接收页「验证发送方」使用） */
    senderFingerprint?: string;
    /** 是否为文本消息请求（即使旧版客户端附带的 preview 超过 16 KiB、已按普通文件接收，也不自动接收） */
    messageRequest?: boolean;
    files: LanTempFileEntry[];
    totalBytes: number;
    receivedBytes: number;
    createdAt: number;
    updatedAt: number;
    status: LanTempTransferStatus;
    autoAccepted: boolean;
    /** 自动接收命中「仅自动接收收藏设备」（参考 LocalSend QuickSaveMode.paired） */
    autoAcceptedFromFavorite?: boolean;
    /** 自动接收命中「网页互传上传自动接收」（参考 LocalSend receiveViaLinkAutoAccept） */
    autoAcceptedFromWebShare?: boolean;
    /** 本次接收自定义目标目录（参考 LocalSend ReceiveOptionsPage destination 编辑；留空使用全局接收目录） */
    destDir?: string;
    savedDir: string;
    /** 逐文件已接收字节与完成状态（供接收进度明细展示；与 files 下标对应） */
    fileReceivedBytes?: number[];
    fileDone?: boolean[];
    savedFiles: LanTempSavedFile[];
    error: string;
}

interface LanTempIncomingState extends LanTempTransferView {
    stagingDir: string;
    fileWritten: number[];
    doneFiles: boolean[];
    /** 接收过程中逐文件累计 SHA-256（不序列化；断线重传幂等跳过不会重复 update） */
    hashes?: Array<{update(data: Uint8Array): void; hex(): string} | null>;
    /** 每个文件是否带校验并通过（或未启用校验） */
    fileVerified?: boolean[];
    verifyChecksums?: boolean;
    /** LocalSend v2 协议会话：文件 ID 列表与上传令牌（文件 ID 与 files 下标一一对应） */
    v2FileIds?: string[];
    v2Tokens?: Record<string, string>;
    v2Mode?: boolean;
    /** LocalSend v2 发送端 info.port / protocol（接收端取消时回 POST /v2/cancel 通知发送端） */
    v2SenderPort?: number;
    v2SenderProtocol?: string;
    /** HTTPS 模式下发送端证书指纹（取消通知时固定对端证书） */
    v2SenderFingerprint?: string;
    /** LocalSend v2 每个文件已开始上传次数（最多 3 次；校验失败 422 后同 token 可重试，参考 MAX_UPLOAD_ATTEMPTS） */
    v2UploadAttempts?: number[];
    /** LocalSend v2 已完成文件的原保存目标：同一会话同一文件重复上传（响应丢失等）时按原路径覆盖，不再生成 (1) 副本（参考 LocalSend c493a4fa） */
    v2SavedTargets?: Array<{path: string; rel: string} | undefined>;
    /** 插件私有临时协议每个文件已开始上传次数（最多 3 次；校验失败 422 后重置暂存分片等待重发，参考 MAX_UPLOAD_ATTEMPTS） */
    uploadAttempts?: number[];
}

export interface LanTempConnection {
    baseUrl: string;
    token: string;
    /** 协议：syfe 为插件私有临时传送（默认），localsend 为官方 LocalSend v2 协议 */
    protocol?: "syfe" | "localsend";
    /** 设备发现记录标识（用于把出站结果记入设备发现通道状态；手工连接可缺省） */
    peerId?: string;
    /** 对端开启接收 PIN 时携带（参考 LocalSend pin 查询参数） */
    pin?: string;
    pinRequired?: boolean;
    /** LocalSend HTTPS 对端证书指纹（SHA-256 DER 大写十六进制；发现或 ping 获得后固定） */
    fingerprint?: string;
    /** 是否以 HTTPS（mTLS）访问对端；缺省按 baseUrl 协议判断 */
    tls?: boolean;
    /** 对端公告支持第三方互传 v2.2 下载接口（download: true） */
    download?: boolean;
}

export type LanTempOutgoingJobFileStatus = "pending" | "sending" | "done" | "skipped" | "failed";

/** 后台发送任务中的逐文件状态（参考 LocalSend ProgressPage 逐文件发送结果与单文件重试）。 */
export interface LanTempOutgoingJobFile {
    rel: string;
    size: number;
    status: LanTempOutgoingJobFileStatus;
    bytesDone: number;
    error?: string;
}

export interface LanTempSendFileProgress {
    index: number;
    rel: string;
    size: number;
    status: LanTempOutgoingJobFileStatus;
    bytesDone: number;
    error?: string;
}

export interface LanTempSendScanFile {
    rel: string;
    absPath: string;
    size: number;
    mtimeMs?: number;
    mtimeNs?: string;
    atimeMs?: number;
    atimeNs?: string;
    sha256?: string;
    bytes?: Uint8Array;
}

export interface LanTempSendProgress {
    stage: "scanning" | "hashing" | "waiting" | "uploading" | "done";
    message: string;
    current: number;
    total: number;
    bytesDone: number;
    bytesTotal: number;
    transferId?: string;
}

export interface LanTempSendResult {
    transferId: string;
    sentFiles: string[];
    /** 与 sentFiles 一一对应的本地文件系统绝对路径（用于侧栏记录每个文件是否发送过） */
    sentPaths?: string[];
    /** 接收方在确认前跳过的文件（参考 LocalSend 接收选项） */
    skippedFiles?: string[];
    totalBytes: number;
    /** 文本消息以 v2 preview 内联送达（对端返回 204、未上传文件） */
    inlineMessage?: boolean;
}

export interface LanTempSendOptions {
    message?: string;
    signal?: AbortSignal;
    onProgress?: (p: LanTempSendProgress) => void;
    /** 等待对方接受的超时，默认 3 分钟 */
    waitTimeoutMs?: number;
    /** 发送选项附带文本消息内联预览（仅单文本文件 v2 请求生效） */
    messagePreview?: string;
    /** 覆盖连接上的 PIN（发送对话框输入后传入） */
    pin?: string;
    /** 内存文件源（移动端快发文本/无 Node 文件系统时使用，不读取本地路径） */
    virtualFiles?: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>;
    /** 追加到已选文件清单后的内存文件（参考 LocalSend SelectedFilesPage：文本消息可与文件一起发送） */
    extraVirtualFiles?: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>;
    /** 内部：扫描完成后回传扫描条目（用于失败文件重试时保留相对路径与内存文件内容） */
    onScanEntries?: (entries: LanTempSendScanFile[]) => void;
    /** 内部：逐文件发送状态变化（开始/进度/完成/跳过/失败） */
    onFileProgress?: (progress: LanTempSendFileProgress) => void;
    /** 内部：失败文件重试直接发送指定扫描条目，忽略 paths/virtualFiles/extraVirtualFiles */
    presetEntries?: LanTempSendScanFile[];
}

/** 最近手动连接的局域网互传设备（参考 LocalSend LastDevicesService，仅用于快速重连，最多 5 条）。 */
export interface LanTempRecentDevice {
    name: string;
    baseUrl: string;
    protocol: "syfe" | "localsend";
    tls?: boolean;
    fingerprint?: string;
    pinRequired?: boolean;
    lastUsed: number;
}

const TEMP_RECENT_DEVICES_KEY = "syfe.lanTemp.recentDevices.v1";
const TEMP_RECENT_DEVICES_MAX = 5;

export function listLanTempRecentDevices(): LanTempRecentDevice[] {
    try {
        const raw = localStorage.getItem(TEMP_RECENT_DEVICES_KEY) || "";
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const out: LanTempRecentDevice[] = [];
        for (const item of parsed) {
            const baseUrl = String(item?.baseUrl || "").trim();
            if (!baseUrl) continue;
            const protocol = item?.protocol === "localsend" ? "localsend" : "syfe";
            out.push({
                name: String(item?.name || baseUrl.replace(/^https?:\/\//, "")).slice(0, 120),
                baseUrl,
                protocol,
                ...(item?.tls === true ? {tls: true} : {}),
                fingerprint: String(item?.fingerprint || "").trim() || undefined,
                pinRequired: item?.pinRequired === true || undefined,
                lastUsed: Math.max(0, Number(item?.lastUsed) || 0),
            });
            if (out.length >= TEMP_RECENT_DEVICES_MAX) break;
        }
        return out;
    } catch {
        return [];
    }
}

export function recordLanTempRecentDevice(input: Omit<LanTempRecentDevice, "lastUsed"> & {lastUsed?: number}): LanTempRecentDevice[] {
    const baseUrl = String(input?.baseUrl || "").trim();
    if (!baseUrl) return listLanTempRecentDevices();
    const item: LanTempRecentDevice = {
        name: String(input?.name || baseUrl.replace(/^https?:\/\//, "")).slice(0, 120),
        baseUrl,
        protocol: input.protocol === "localsend" ? "localsend" : "syfe",
        ...(input.tls === true ? {tls: true} : {}),
        fingerprint: String(input?.fingerprint || "").trim() || undefined,
        pinRequired: input?.pinRequired === true || undefined,
        lastUsed: Math.max(0, Number(input?.lastUsed) || Date.now()),
    };
    const next = [item, ...listLanTempRecentDevices().filter(x => x.baseUrl !== baseUrl)].slice(0, TEMP_RECENT_DEVICES_MAX);
    try { localStorage.setItem(TEMP_RECENT_DEVICES_KEY, JSON.stringify(next)); } catch { /* 忽略 */ }
    return next;
}

export function clearLanTempRecentDevices(): void {
    try { localStorage.removeItem(TEMP_RECENT_DEVICES_KEY); } catch { /* 忽略 */ }
}

// ===== 多设备/后台发送会话（参考 LocalSend SendMode.multiple 1:n 与 SendProvider background session） =====

export type LanTempSendMode = "single" | "multiple";

export function normalizeLanTempSendMode(raw: any): LanTempSendMode {
    return raw === "multiple" ? "multiple" : "single";
}

/** 当前配置的发送模式（LocalSend SendMode 持久化 single/multiple；link 为一次性动作不持久化）。 */
export function lanTempSendModeOf(plugin: any): LanTempSendMode {
    try { return normalizeLanTempSendMode(configOf(plugin)?.lanTempSendMode); } catch { return "single"; }
}

export interface LanTempOutgoingJob {
    id: string;
    targetName: string;
    targetBaseUrl: string;
    protocol: "syfe" | "localsend";
    tls: boolean;
    kind: "files" | "text" | "batch";
    status: "running" | "done" | "error" | "cancelled";
    startedAt: number;
    endedAt?: number;
    progress: LanTempSendProgress;
    resultText?: string;
    error?: string;
    sentFiles: number;
    skippedFiles: number;
    totalBytes: number;
    /** 逐文件状态列表（参考 LocalSend ProgressPage 逐文件结果展示） */
    files: LanTempOutgoingJobFile[];
    /** 失败任务中可按失败文件单独重试的文件数（整批重试或失败文件重试后归零） */
    retryableFailedFiles: number;
    /** 发送失败后可用原目标与清单重新创建后台任务（参考 LocalSend 109cb4f0 失败重试） */
    retryable: boolean;
}

export interface LanTempOutgoingJobInput {
    target: LanTempConnection & {name?: string};
    paths?: string[];
    /** 发送清单中的文本消息（与文件一起发送，单条文本无文件时仍保留 v2 内联 preview） */
    texts?: string[];
    /** 内存二进制文件（例如剪贴板图片，参考 LocalSend _pickClipboard），与文件/文本一起发送，不写本地磁盘 */
    binaryFiles?: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>;
    /** 快速发送单条文本（走 lanTempSendText） */
    singleText?: string;
    /** 内部：失败文件单独重试时直接发送的扫描条目（保留相对路径） */
    presetEntries?: LanTempSendScanFile[];
    message?: string;
    pin?: string;
}

interface LanTempOutgoingJobInternal {
    view: LanTempOutgoingJob;
    controller: AbortController;
    targetSignature: string;
    /** 首次启动时快照的发送参数，仅内存保存，用于失败后重试 */
    retryInput: LanTempOutgoingJobInput;
    /** 已发起过重试的旧任务不再重复触发，避免重复发送 */
    retryConsumed?: boolean;
    /** 扫描得到的发送条目快照，用于按失败文件精确重试 */
    scannedEntries?: TempSendScanEntry[];
    /** 已发起过失败文件重试的旧任务不再重复触发 */
    failedRetryConsumed?: boolean;
}

interface LanTempOutgoingJobRuntime {
    jobs: Map<string, LanTempOutgoingJobInternal>;
    seq: number;
}

const LAN_TEMP_OUTGOING_MAX_RUNNING = 8;
const LAN_TEMP_OUTGOING_MAX_JOBS = 30;
let lanTempOutgoingJobTestMode: "" | "success" | "error" | "slow" | "partial" = "";

function outgoingJobRuntime(): LanTempOutgoingJobRuntime {
    try {
        const w = globalThis as any;
        if (!w.__syfeLanTempOutgoingJobs || typeof w.__syfeLanTempOutgoingJobs !== "object") {
            w.__syfeLanTempOutgoingJobs = {jobs: new Map(), seq: 0};
        }
        if (!(w.__syfeLanTempOutgoingJobs.jobs instanceof Map)) w.__syfeLanTempOutgoingJobs.jobs = new Map();
        return w.__syfeLanTempOutgoingJobs as LanTempOutgoingJobRuntime;
    } catch {
        return {jobs: new Map(), seq: 0};
    }
}

function snapshotOutgoingJob(job: LanTempOutgoingJobInternal): LanTempOutgoingJob {
    return {
        ...job.view,
        files: Array.isArray(job.view.files) ? job.view.files.map(f => ({...f})) : [],
        progress: {...(job.view.progress || {stage: "scanning", message: "", current: 0, total: 0, bytesDone: 0, bytesTotal: 0})},
    };
}

function cloneTempSendScanFile(entry: TempSendScanEntry | LanTempSendScanFile): LanTempSendScanFile {
    const mtimeNs = normalizeTempTimestampNs(entry.mtimeNs);
    const atimeNs = normalizeTempTimestampNs(entry.atimeNs);
    return {
        rel: String(entry.rel || ""),
        absPath: String(entry.absPath || entry.rel || ""),
        size: Math.max(0, Number(entry.size) || 0),
        mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Number(entry.mtimeMs) : Date.now(),
        ...(mtimeNs ? {mtimeNs} : {}),
        ...(Number.isFinite(Number(entry.atimeMs)) ? {atimeMs: Number(entry.atimeMs)} : {}),
        ...(atimeNs ? {atimeNs} : {}),
        ...(String(entry.sha256 || "").trim() ? {sha256: String(entry.sha256)} : {}),
        ...(entry.bytes ? {bytes: new Uint8Array(entry.bytes)} : {}),
    };
}

function normalizeTempPresetEntries(list: LanTempSendScanFile[] | undefined): TempSendScanEntry[] {
    const out: TempSendScanEntry[] = [];
    for (const raw of Array.isArray(list) ? list : []) {
        if (!raw) continue;
        const rel = cleanTempRel(String(raw.rel || raw.absPath || ""));
        if (!rel) continue;
        const bytes = raw.bytes ? new Uint8Array(raw.bytes) : undefined;
        const mtimeNs = normalizeTempTimestampNs(raw.mtimeNs);
        const atimeNs = normalizeTempTimestampNs(raw.atimeNs);
        const entry: TempSendScanEntry = {
            rel,
            absPath: String(raw.absPath || rel),
            size: bytes ? bytes.length : Math.max(0, Number(raw.size) || 0),
            mtimeMs: mtimeNs
                ? Number(BigInt(mtimeNs) / BigInt(1_000_000))
                : (Number.isFinite(Number(raw.mtimeMs)) ? Number(raw.mtimeMs) : Date.now()),
            ...(mtimeNs ? {mtimeNs} : {}),
            ...(Number.isFinite(Number(raw.atimeMs)) ? {atimeMs: Number(raw.atimeMs)} : {}),
            ...(atimeNs ? {atimeNs} : {}),
            ...(String(raw.sha256 || "").trim() ? {sha256: String(raw.sha256)} : {}),
            ...(bytes ? {bytes} : {}),
        };
        out.push(entry);
    }
    return out;
}

function buildInitialOutgoingJobFiles(
    singleText: string | undefined,
    paths: string[],
    texts: string[],
    binaryFiles: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>,
    presetEntries: TempSendScanEntry[],
): LanTempOutgoingJobFile[] {
    const make = (rel: string, size: number): LanTempOutgoingJobFile => ({
        rel,
        size: Math.max(0, Number(size) || 0),
        status: "pending",
        bytesDone: 0,
    });
    if (presetEntries.length) return presetEntries.map(e => make(e.rel, e.size));
    if (singleText !== undefined) {
        return [make("message.txt", new TextEncoder().encode(singleText).length)];
    }
    const out: LanTempOutgoingJobFile[] = [];
    for (const p of paths) {
        const base = String(p).split(/[\\/]/).filter(Boolean).pop() || "file";
        out.push(make(base, 0));
    }
    if (texts.length) {
        try {
            for (const v of buildLanTempMessageVirtualFiles(texts)) out.push(make(v.rel, v.bytes.length));
        } catch {
            for (let i = 0; i < texts.length; i++) out.push(make(`message-${i + 1}.txt`, 0));
        }
    }
    for (const f of binaryFiles) out.push(make(String(f.rel || "clipboard.png"), f.bytes?.length || 0));
    return out;
}

function buildOutgoingTestScanEntries(
    singleText: string | undefined,
    paths: string[],
    texts: string[],
    binaryFiles: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>,
    presetEntries: TempSendScanEntry[],
): TempSendScanEntry[] {
    if (presetEntries.length) return presetEntries.map(e => cloneTempSendScanFile(e) as TempSendScanEntry);
    if (singleText !== undefined) {
        const bytes = new TextEncoder().encode(singleText);
        return [{rel: "message.txt", absPath: "message.txt", size: bytes.length, mtimeMs: Date.now(), bytes}];
    }
    const out: TempSendScanEntry[] = [];
    for (const p of paths) {
        const raw = String(p);
        const rel = raw.split(/[\\/]/).filter(Boolean).pop() || "file";
        out.push({rel, absPath: raw, size: 1024, mtimeMs: Date.now()});
    }
    for (let i = 0; i < texts.length; i++) {
        const bytes = new TextEncoder().encode(texts[i]);
        out.push({rel: `message-${i + 1}.txt`, absPath: `message-${i + 1}.txt`, size: bytes.length, mtimeMs: Date.now(), bytes});
    }
    for (const f of binaryFiles) {
        out.push({
            rel: String(f.rel || "clipboard.png"),
            absPath: String(f.rel || "clipboard.png"),
            size: f.bytes?.length || 0,
            mtimeMs: Number(f.mtimeMs) || Date.now(),
            bytes: f.bytes,
        });
    }
    return out;
}

function reportLanTempScanEntries(opts: LanTempSendOptions, entries: TempSendScanEntry[]): void {
    try { opts.onScanEntries?.(entries.map(e => cloneTempSendScanFile(e))); } catch { /* 忽略界面回调异常 */ }
}

function reportLanTempFileProgress(
    opts: LanTempSendOptions,
    index: number,
    rel: string,
    size: number,
    status: LanTempOutgoingJobFileStatus,
    bytesDone = 0,
    error?: string,
): void {
    try {
        opts.onFileProgress?.({
            index,
            rel,
            size: Math.max(0, Number(size) || 0),
            status,
            bytesDone: Math.max(0, Number(bytesDone) || 0),
            ...(error ? {error} : {}),
        });
    } catch { /* 忽略界面回调异常 */ }
}

function notifyLanTempOutgoingJobsChanged(id: string, status?: string): void {
    try { window.dispatchEvent(new CustomEvent("syfe:lan-temp-changed", {detail: {id, kind: "send-job", status}})); } catch { /* 忽略 */ }
}

function formatOutgoingJobSize(n: number): string {
    // 参考 LocalSend 1.18.0 asReadableFileSize：十进制单位（1 KB = 1000 B），KB/MB/GB 固定一位小数。
    return formatLanFileSize(n);
}

/** 临时接收/共享下载磁盘余量保护（参考 Syncthing MinDiskFree 与目标同步侧 ensureDiskSpace）：至少保留 256MB 兜底。 */
const LAN_TEMP_MIN_DISK_RESERVE_BYTES = 256 * 1024 * 1024;

function formatTempDiskBytes(n: number): string {
    if (!Number.isFinite(n) || n < 0) return "未知";
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
    if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)}MB`;
    return `${Math.round(n / 1024)}KB`;
}

/** 规范化临时收发沿用的最小磁盘余量配置（MB 或百分比；空/0/非法 = 未配置，仅保留 256MB 兜底）。 */
export function normalizeLanTempMinDiskFree(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    if (/%$/.test(text)) {
        const pct = Number(text.replace(/%\s*$/, "").trim());
        if (!Number.isFinite(pct) || pct <= 0) return "";
        return `${Number(Math.min(100, pct).toFixed(2))}%`;
    }
    const n = Number(text);
    if (!Number.isFinite(n) || n <= 0) return "";
    return String(Math.round(n * 100) / 100);
}

export interface LanTempDiskSpaceDecision {
    ok: boolean;
    needBytes: number;
    marginBytes: number;
    requiredBytes: number;
    freeBytes: number | null;
    totalBytes: number | null;
    configuredSpec: string;
    message: string;
}

/** 纯逻辑：按可用/总容量、本次需要字节数与最小余量配置判断是否允许写入。 */
export function lanTempDiskSpaceDecision(
    freeBytes: number | null,
    totalBytes: number | null,
    needBytes: number,
    spec?: unknown,
    dir = "",
): LanTempDiskSpaceDecision {
    const need = Math.max(0, Number.isFinite(Number(needBytes)) ? Number(needBytes) : 0);
    const normalized = normalizeLanTempMinDiskFree(spec);
    let configuredMargin = 0;
    if (normalized.endsWith("%")) {
        const pct = Number(normalized.slice(0, -1));
        const total = Number(totalBytes) || 0;
        configuredMargin = total > 0 && Number.isFinite(pct) && pct > 0 ? Math.floor(total * pct / 100) : 0;
    } else if (normalized) {
        const mb = Number(normalized);
        configuredMargin = Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1024 * 1024) : 0;
    }
    const marginBytes = Math.max(LAN_TEMP_MIN_DISK_RESERVE_BYTES, configuredMargin);
    const requiredBytes = need + marginBytes;
    const free = freeBytes === null || freeBytes === undefined || !Number.isFinite(Number(freeBytes)) ? null : Math.max(0, Number(freeBytes));
    const ok = free === null || free >= requiredBytes;
    const message = ok ? "" : `接收目录磁盘空间不足：需要 ${formatTempDiskBytes(requiredBytes)}（其中需保留 ${formatTempDiskBytes(marginBytes)}），当前可用 ${formatTempDiskBytes(free)}${dir ? `（${dir}）` : ""}`;
    return {
        ok,
        needBytes: need,
        marginBytes,
        requiredBytes,
        freeBytes: free,
        totalBytes: totalBytes === null || totalBytes === undefined || !Number.isFinite(Number(totalBytes)) ? null : Number(totalBytes),
        configuredSpec: normalized,
        message,
    };
}

/** 读取目录所在磁盘可用/总字节（移动端、共享目录或旧 Node 返回 null，不阻断接收）。 */
function lanTempDiskSpaceBytes(dir: string): {free: number; total: number} | null {
    try {
        if (!dir || isSharedStoragePath(dir)) return null;
        const req = getNativeRequire();
        if (!req) return null;
        const fs = req("fs");
        const pathMod = req("path");
        if (!fs || typeof fs.statfsSync !== "function" || !pathMod) return null;
        let probe = pathMod.resolve(dir);
        let guard = 0;
        while (!fs.existsSync(probe) && guard++ < 64) {
            const parent = pathMod.dirname(probe);
            if (!parent || parent === probe) break;
            probe = parent;
        }
        if (!fs.existsSync(probe)) return null;
        const st = fs.statfsSync(probe);
        const free = Number(st.bavail) * Number(st.bsize);
        const total = Number(st.blocks) * Number(st.bsize);
        if (!Number.isFinite(free) || free < 0) return null;
        return {free, total: Number.isFinite(total) && total > 0 ? total : 0};
    } catch {
        return null;
    }
}

export interface LanTempReceiveDiskSpaceResult extends LanTempDiskSpaceDecision {
    dir: string;
    skipped: boolean;
}

/** 接收目录（或暂存目录所在磁盘）写入前空间校验；无法获取容量时跳过，不阻断移动端/共享目录接收。 */
export function lanTempReceiveDiskSpaceCheck(plugin: any, dir: string, needBytes: number): LanTempReceiveDiskSpaceResult {
    const target = String(dir || "").trim();
    const info = lanTempDiskSpaceBytes(target);
    if (!info) {
        const decision = lanTempDiskSpaceDecision(null, null, needBytes, configOf(plugin).lanSyncMinHomeDiskFree, target);
        return {...decision, dir: target, skipped: true, ok: true, message: ""};
    }
    const decision = lanTempDiskSpaceDecision(info.free, info.total, needBytes, configOf(plugin).lanSyncMinHomeDiskFree, target);
    return {...decision, dir: target, skipped: false};
}

function lanTempIncomingRemainingBytes(state: LanTempIncomingState): number {
    let total = 0;
    const files = Array.isArray(state.files) ? state.files : [];
    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!f || f.skipped === true || state.doneFiles?.[i] === true) continue;
        const written = Math.max(0, Number(state.fileWritten?.[i]) || 0);
        total += Math.max(0, (Number(f.size) || 0) - written);
    }
    return total;
}

/** 接收会话当前未完成文件剩余总量校验（发送端分片/整文件上传前调用，空间不足返回 507）。 */
function lanTempCheckIncomingDiskSpace(plugin: any, state: LanTempIncomingState): LanTempReceiveDiskSpaceResult {
    const dir = state.savedDir || state.destDir || resolveLanTempReceiveDir(plugin);
    return lanTempReceiveDiskSpaceCheck(plugin, dir, lanTempIncomingRemainingBytes(state));
}

/** 参考 LocalSend fe1bc539：校验和计算按已处理字节显示进度（含当前文件与总字节百分比）。 */
export function formatLanTempChecksumProgress(index: number, total: number, rel: string, doneBytes: number, totalBytes: number): string {
    const safeTotal = Math.max(0, Number(totalBytes) || 0);
    const safeDone = Math.max(0, Math.min(safeTotal, Number(doneBytes) || 0));
    const pct = safeTotal > 0 ? Math.min(100, Math.floor((safeDone * 100) / safeTotal)) : 100;
    return `计算校验和 ${Math.max(1, Math.floor(Number(index) || 0) + 1)}/${Math.max(1, Math.floor(Number(total) || 0))}: ${String(rel || "")}（${formatOutgoingJobSize(safeDone)} / ${formatOutgoingJobSize(safeTotal)}，${pct}%）`;
}

function formatOutgoingJobResult(
    plugin: any,
    conn: LanTempConnection,
    singleText: string | undefined,
    paths: string[],
    virtualFiles: Array<{rel: string}>,
    res: any,
    binaryCount = 0,
): string {
    const skipped = Array.isArray(res?.skippedFiles) ? res.skippedFiles.length : 0;
    const via = conn.protocol === "localsend" ? ` · 第三方互传 v2${conn.tls ? "（HTTPS）" : ""}` : "";
    const checksum = plugin?.config?.lanTempCreateChecksums === true;
    const totalBytes = Number(res?.totalBytes) || 0;
    if (singleText !== undefined || (!paths.length && virtualFiles.length === 1 && binaryCount === 0)) {
        const fileName = singleText !== undefined ? String(res?.tempFileName || "message.txt") : virtualFiles[0].rel;
        if (res?.inlineMessage === true) return `文本消息发送完成（${formatOutgoingJobSize(totalBytes)}，已内联送达，接收端不保存为文件）${via}`;
        return `文本消息发送完成（${formatOutgoingJobSize(totalBytes)}，接收端保存为 ${fileName}${skipped ? `，对方跳过 ${skipped} 个文件` : ""}）${via}${checksum ? "，已发送 SHA-256 校验和" : ""}`;
    }
    const sentCount = Array.isArray(res?.sentFiles) ? res.sentFiles.length : 0;
    if (virtualFiles.length || binaryCount > 0) {
        const parts: string[] = [];
        if (virtualFiles.length) parts.push(`${virtualFiles.length} 条文本消息`);
        if (binaryCount > 0) parts.push(`${binaryCount} 张剪贴板图片`);
        return `发送完成：${sentCount} 个文件（${formatOutgoingJobSize(totalBytes)}，含 ${parts.join("、")}）${skipped ? `，对方跳过 ${skipped} 个文件` : ""}${via}${checksum ? "，已发送 SHA-256 校验和" : ""}`;
    }
    return `发送完成：${sentCount} 个文件（${formatOutgoingJobSize(totalBytes)}）${skipped ? `，对方跳过 ${skipped} 个文件` : ""}${via}${checksum ? "，已随文件发送 SHA-256 校验和" : ""}`;
}

function waitOutgoingJobTestDelay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(localSendAbortError());
            return;
        }
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(localSendAbortError());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, {once: true});
    });
}

async function runOutgoingJobTestMode(
    mode: string,
    paths: string[],
    texts: string[],
    singleText: string | undefined,
    opts: LanTempSendOptions,
    binaryFiles: Array<{rel: string; bytes?: Uint8Array; mtimeMs?: number}> = [],
    presetEntries: TempSendScanEntry[] = [],
): Promise<any> {
    const signal = opts.signal || new AbortController().signal;
    const entries = buildOutgoingTestScanEntries(singleText, paths, texts, binaryFiles.map(f => ({
        rel: String(f.rel || "clipboard.png"),
        bytes: f.bytes || new Uint8Array(0),
        mtimeMs: f.mtimeMs,
    })), presetEntries);
    reportLanTempScanEntries(opts, entries);
    const names = entries.map(e => e.rel);
    if (mode === "slow") {
        await waitOutgoingJobTestDelay(30000, signal);
    } else if (mode === "error") {
        await waitOutgoingJobTestDelay(30, signal);
        throw new Error("模拟发送失败");
    } else if (mode === "partial") {
        await waitOutgoingJobTestDelay(30, signal);
        if (entries.length) {
            const first = entries[0];
            reportLanTempFileProgress(opts, 0, first.rel, first.size, "sending", 0);
            await waitOutgoingJobTestDelay(20, signal);
            reportLanTempFileProgress(opts, 0, first.rel, first.size, "done", first.size);
        }
        await waitOutgoingJobTestDelay(20, signal);
        const failIndex = Math.min(1, Math.max(0, entries.length - 1));
        const failed = entries[failIndex];
        const err = new Error("模拟部分文件发送失败");
        if (failed) {
            reportLanTempFileProgress(opts, failIndex, failed.rel, failed.size, "sending", 0);
            reportLanTempFileProgress(opts, failIndex, failed.rel, failed.size, "failed", 0, err.message);
        }
        throw err;
    } else {
        await waitOutgoingJobTestDelay(120, signal);
    }
    if (mode === "success") {
        for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            reportLanTempFileProgress(opts, i, e.rel, e.size, "sending", 0);
            reportLanTempFileProgress(opts, i, e.rel, e.size, "done", e.size);
        }
    }
    return {
        transferId: `test-job-${Date.now().toString(36)}`,
        sentFiles: names,
        skippedFiles: [],
        totalBytes: names.length * 1024,
        ...(singleText !== undefined ? {text: singleText, tempFileName: "message.txt"} : {}),
    };
}

export function listLanTempOutgoingJobs(): LanTempOutgoingJob[] {
    return Array.from(outgoingJobRuntime().jobs.values())
        .map(snapshotOutgoingJob)
        .sort((a, b) => b.startedAt - a.startedAt);
}

export function getLanTempOutgoingJob(id: string): LanTempOutgoingJob | undefined {
    const job = outgoingJobRuntime().jobs.get(String(id || ""));
    return job ? snapshotOutgoingJob(job) : undefined;
}

/** 取消一个后台发送任务（参考 LocalSend closeSession / cancel session）：立即标记取消并中止底层请求。 */
export function cancelLanTempOutgoingJob(id: string): boolean {
    const job = outgoingJobRuntime().jobs.get(String(id || ""));
    if (!job || job.view.status !== "running") return false;
    job.controller.abort();
    job.view.status = "cancelled";
    job.view.error = "已取消发送";
    job.view.retryable = false;
    job.view.retryableFailedFiles = 0;
    job.view.endedAt = Date.now();
    job.view.progress = {...job.view.progress, message: "已取消发送"};
    notifyLanTempOutgoingJobsChanged(job.view.id, "cancelled");
    return true;
}

/** 重试一个失败的后台发送任务（参考 LocalSend 109cb4f0 retry failed transfers）：沿用原目标与清单创建新任务。 */
export function retryLanTempOutgoingJob(plugin: any, id: string): LanTempOutgoingJob | null {
    const job = outgoingJobRuntime().jobs.get(String(id || ""));
    if (!job || job.view.status !== "error" || !job.view.retryable || job.retryConsumed) return null;
    const snapshot = job.retryInput;
    const target = snapshot?.target;
    const paths = Array.isArray(snapshot?.paths) ? snapshot.paths.slice() : [];
    const texts = Array.isArray(snapshot?.texts) ? snapshot.texts.slice() : [];
    const binaryFiles = Array.isArray(snapshot?.binaryFiles)
        ? snapshot.binaryFiles.map(f => ({...f, bytes: new Uint8Array(f.bytes)}))
        : [];
    const presetEntries = Array.isArray(snapshot?.presetEntries)
        ? snapshot.presetEntries.map(e => cloneTempSendScanFile(e))
        : [];
    // 先标记旧任务已重试，避免新任务启动失败（例如达到并发上限）后旧任务仍可被重复点击
    job.retryConsumed = true;
    job.view.retryable = false;
    job.view.retryableFailedFiles = 0;
    notifyLanTempOutgoingJobsChanged(job.view.id, "retrying");
    try {
        return startLanTempOutgoingJob(plugin, {
            target: {
                ...(target || {}),
                baseUrl: String(target?.baseUrl || job.view.targetBaseUrl || ""),
            },
            ...(paths.length ? {paths} : {}),
            ...(texts.length ? {texts} : {}),
            ...(binaryFiles.length ? {binaryFiles} : {}),
            ...(presetEntries.length ? {presetEntries} : {}),
            ...(snapshot?.singleText !== undefined ? {singleText: snapshot.singleText} : {}),
            ...(snapshot?.message !== undefined ? {message: snapshot.message} : {}),
            ...(snapshot?.pin !== undefined ? {pin: snapshot.pin} : {}),
        });
    } catch (e) {
        job.retryConsumed = false;
        job.view.retryable = true;
        job.view.retryableFailedFiles = Array.isArray(job.view.files)
            ? job.view.files.filter(f => f.status === "failed").length
            : 0;
        notifyLanTempOutgoingJobsChanged(job.view.id, "error");
        throw e;
    }
}

/** 仅重试失败任务中未送达的文件（参考 LocalSend ProgressPage 逐文件失败重试）：保留原目标、相对路径与内存文件源。 */
export function retryLanTempOutgoingFailedFiles(plugin: any, id: string): LanTempOutgoingJob | null {
    const job = outgoingJobRuntime().jobs.get(String(id || ""));
    if (!job || job.view.status !== "error" || job.failedRetryConsumed) return null;
    const files = Array.isArray(job.view.files) ? job.view.files : [];
    const failedIdx: number[] = [];
    for (let i = 0; i < files.length; i++) {
        if (files[i]?.status === "failed") failedIdx.push(i);
    }
    if (!failedIdx.length) return null;
    const snapshot = job.retryInput || {} as LanTempOutgoingJobInput;
    const target = snapshot.target;
    const scanned = Array.isArray(job.scannedEntries) && job.scannedEntries.length === files.length
        ? job.scannedEntries
        : undefined;
    let retryInput: LanTempOutgoingJobInput;
    if (scanned) {
        const picked = failedIdx
            .map(i => scanned[i])
            .filter(Boolean)
            .map(e => cloneTempSendScanFile(e));
        if (!picked.length) return null;
        retryInput = {
            target: {...(target || {}), baseUrl: String(target?.baseUrl || job.view.targetBaseUrl || "")},
            presetEntries: picked,
            ...(snapshot.message !== undefined ? {message: snapshot.message} : {}),
            ...(snapshot.pin !== undefined ? {pin: snapshot.pin} : {}),
        };
    } else {
        const preset = Array.isArray(snapshot.presetEntries) ? snapshot.presetEntries : [];
        if (preset.length) {
            const picked = failedIdx
                .filter(i => i >= 0 && i < preset.length)
                .map(i => cloneTempSendScanFile(preset[i]));
            if (!picked.length) return null;
            retryInput = {
                target: {...(target || {}), baseUrl: String(target?.baseUrl || job.view.targetBaseUrl || "")},
                presetEntries: picked,
                ...(snapshot.message !== undefined ? {message: snapshot.message} : {}),
                ...(snapshot.pin !== undefined ? {pin: snapshot.pin} : {}),
            };
        } else if (snapshot.singleText !== undefined) {
            if (!failedIdx.includes(0)) return null;
            retryInput = {
                target: {...(target || {}), baseUrl: String(target?.baseUrl || job.view.targetBaseUrl || "")},
                singleText: snapshot.singleText,
                ...(snapshot.message !== undefined ? {message: snapshot.message} : {}),
                ...(snapshot.pin !== undefined ? {pin: snapshot.pin} : {}),
            };
        } else {
            const paths = Array.isArray(snapshot.paths) ? snapshot.paths : [];
            const texts = Array.isArray(snapshot.texts) ? snapshot.texts : [];
            const binaries = Array.isArray(snapshot.binaryFiles) ? snapshot.binaryFiles : [];
            let textVirtualCount = texts.length;
            try {
                textVirtualCount = texts.length ? buildLanTempMessageVirtualFiles(texts).length : 0;
            } catch { /* 保持原始条数 */ }
            const pathsOffset = 0;
            const textsOffset = paths.length;
            const binariesOffset = paths.length + textVirtualCount;
            const pickedPaths: string[] = [];
            const pickedTexts: string[] = [];
            const pickedBinaries: LanTempOutgoingJobInput["binaryFiles"] = [];
            for (const idx of failedIdx) {
                if (idx < textsOffset) {
                    const p = paths[idx - pathsOffset];
                    if (p) pickedPaths.push(p);
                } else if (idx < binariesOffset) {
                    const t = texts[idx - textsOffset];
                    if (t !== undefined) pickedTexts.push(t);
                } else {
                    const b = binaries[idx - binariesOffset];
                    if (b) pickedBinaries.push({...b, bytes: new Uint8Array(b.bytes)});
                }
            }
            if (!pickedPaths.length && !pickedTexts.length && !pickedBinaries.length) return null;
            retryInput = {
                target: {...(target || {}), baseUrl: String(target?.baseUrl || job.view.targetBaseUrl || "")},
                ...(pickedPaths.length ? {paths: pickedPaths} : {}),
                ...(pickedTexts.length ? {texts: pickedTexts} : {}),
                ...(pickedBinaries.length ? {binaryFiles: pickedBinaries} : {}),
                ...(snapshot.message !== undefined ? {message: snapshot.message} : {}),
                ...(snapshot.pin !== undefined ? {pin: snapshot.pin} : {}),
            };
        }
    }
    job.failedRetryConsumed = true;
    job.retryConsumed = true;
    job.view.retryable = false;
    job.view.retryableFailedFiles = 0;
    notifyLanTempOutgoingJobsChanged(job.view.id, "retrying-failed");
    try {
        return startLanTempOutgoingJob(plugin, retryInput);
    } catch (e) {
        job.failedRetryConsumed = false;
        job.retryConsumed = false;
        job.view.retryable = true;
        job.view.retryableFailedFiles = failedIdx.length;
        notifyLanTempOutgoingJobsChanged(job.view.id, "error");
        throw e;
    }
}

/** 移除一条已结束的后台发送任务（运行中的任务需先取消）。 */
export function dismissLanTempOutgoingJob(id: string): boolean {
    const rt = outgoingJobRuntime();
    const job = rt.jobs.get(String(id || ""));
    if (!job || job.view.status === "running") return false;
    rt.jobs.delete(job.view.id);
    notifyLanTempOutgoingJobsChanged(job.view.id, "dismissed");
    return true;
}

export function clearFinishedLanTempOutgoingJobs(): number {
    const rt = outgoingJobRuntime();
    let count = 0;
    for (const [id, job] of Array.from(rt.jobs.entries())) {
        if (job.view.status !== "running") {
            rt.jobs.delete(id);
            count++;
        }
    }
    if (count) notifyLanTempOutgoingJobsChanged("", "cleared-finished");
    return count;
}

/** 切换回单设备模式或测试清理：取消所有运行中的后台任务并清空任务列表（参考 LocalSend clearAllSessions）。 */
export function clearLanTempOutgoingJobs(): number {
    const rt = outgoingJobRuntime();
    const count = rt.jobs.size;
    for (const job of Array.from(rt.jobs.values())) {
        if (job.view.status === "running") {
            try { job.controller.abort(); } catch { /* 忽略 */ }
            job.view.status = "cancelled";
            job.view.error = "已取消发送";
            job.view.endedAt = Date.now();
        }
    }
    rt.jobs.clear();
    if (count) notifyLanTempOutgoingJobsChanged("", "cleared");
    return count;
}

/** 测试用：控制后台任务执行器（不触碰网络，验证并发、取消、失败与界面状态）；空串恢复真实发送。 */
export function setLanTempOutgoingJobTestModeForTest(mode: string): void {
    lanTempOutgoingJobTestMode = mode === "success" || mode === "error" || mode === "slow" || mode === "partial" ? mode : "";
}

export function resetLanTempOutgoingJobsForTest(): void {
    clearLanTempOutgoingJobs();
    lanTempOutgoingJobTestMode = "";
}

/**
 * 启动一个后台发送任务（参考 LocalSend startSession(..., background: true)）：
 * 快照目标与发送清单后在模块级任务表并发执行，关闭对话框不会中断；同一目标再次发送会取消旧任务。
 */
export function startLanTempOutgoingJob(plugin: any, input: LanTempOutgoingJobInput): LanTempOutgoingJob {
    const target = input?.target;
    const baseUrl = String(target?.baseUrl || "").trim();
    if (!baseUrl) throw new Error("缺少发送目标地址");
    const paths = (Array.isArray(input?.paths) ? input.paths : []).map(p => String(p || "").trim()).filter(Boolean);
    const texts = (Array.isArray(input?.texts) ? input.texts : []).map(t => String(t ?? "")).filter(t => t.trim());
    const binaryFiles = (Array.isArray(input?.binaryFiles) ? input.binaryFiles : [])
        .filter(f => f && String(f.rel || "").trim() && (f.bytes as any)?.byteLength > 0)
        .map(f => ({rel: String(f.rel).trim(), bytes: f.bytes, ...(Number.isFinite(Number(f.mtimeMs)) ? {mtimeMs: Number(f.mtimeMs)} : {})}));
    const presetEntries = normalizeTempPresetEntries(input?.presetEntries);
    const singleText = input?.singleText !== undefined ? String(input.singleText) : undefined;
    if (singleText !== undefined && !singleText.trim()) throw new Error("请输入要发送的文本消息");
    if (singleText === undefined && !paths.length && !texts.length && !binaryFiles.length && !presetEntries.length) throw new Error("请先选择要发送的文件或把文本加入发送清单");
    if (singleText !== undefined && singleText.length > 200000) throw new Error("文本消息过长（最多 20 万字）");
    for (const t of texts) {
        if (t.length > 200000) throw new Error("文本消息过长（最多 20 万字）");
    }
    const rt = outgoingJobRuntime();
    const running = Array.from(rt.jobs.values()).filter(j => j.view.status === "running");
    if (running.length >= LAN_TEMP_OUTGOING_MAX_RUNNING) {
        throw new Error(`同时进行的后台发送任务过多（最多 ${LAN_TEMP_OUTGOING_MAX_RUNNING} 个）`);
    }
    const protocol: "syfe" | "localsend" = target.protocol === "localsend" ? "localsend" : "syfe";
    const signature = `${protocol}|${baseUrl}`;
    // 参考 LocalSend onTapDeviceMultiSend：对同一设备再次发送时先关闭旧会话。
    for (const old of running) {
        if (old.targetSignature === signature) cancelLanTempOutgoingJob(old.view.id);
    }
    const finished = Array.from(rt.jobs.values())
        .filter(j => j.view.status !== "running")
        .sort((a, b) => a.view.startedAt - b.view.startedAt);
    while (rt.jobs.size >= LAN_TEMP_OUTGOING_MAX_JOBS && finished.length) {
        const old = finished.shift()!;
        rt.jobs.delete(old.view.id);
    }
    const id = `job${Date.now().toString(36)}-${(++rt.seq).toString(36)}`;
    const tls = target.tls === true || /^https:\/\//i.test(baseUrl);
    const extras = texts.length + binaryFiles.length;
    const kind: LanTempOutgoingJob["kind"] = presetEntries.length
        ? "files"
        : (singleText !== undefined ? "text" : (extras ? ((paths.length || binaryFiles.length) ? "batch" : "text") : "files"));
    const targetName = String(target.name || baseUrl.replace(/^https?:\/\//, "")).slice(0, 120);
    const view: LanTempOutgoingJob = {
        id,
        targetName,
        targetBaseUrl: baseUrl,
        protocol,
        tls,
        kind,
        status: "running",
        startedAt: Date.now(),
        progress: {
            stage: "scanning",
            message: singleText !== undefined ? "准备发送文本消息…" : "准备发送…",
            current: 0,
            total: 0,
            bytesDone: 0,
            bytesTotal: 0,
        },
        sentFiles: 0,
        skippedFiles: 0,
        totalBytes: 0,
        files: buildInitialOutgoingJobFiles(singleText, paths, texts, binaryFiles, presetEntries),
        retryableFailedFiles: 0,
        retryable: false,
    };
    const controller = new AbortController();
    const retryInput: LanTempOutgoingJobInput = {
        target: {...target},
        ...(paths.length ? {paths: paths.slice()} : {}),
        ...(texts.length ? {texts: texts.slice()} : {}),
        ...(binaryFiles.length ? {binaryFiles: binaryFiles.map(f => ({...f, bytes: new Uint8Array(f.bytes)}))} : {}),
        ...(presetEntries.length ? {presetEntries: presetEntries.map(e => cloneTempSendScanFile(e))} : {}),
        ...(singleText !== undefined ? {singleText} : {}),
        ...(input?.message !== undefined ? {message: String(input.message || "")} : {}),
        ...(input?.pin !== undefined ? {pin: String(input.pin || "")} : {}),
    };
    const internal: LanTempOutgoingJobInternal = {view, controller, targetSignature: signature, retryInput};
    rt.jobs.set(id, internal);
    notifyLanTempOutgoingJobsChanged(id, "running");
    const conn: LanTempConnection = {
        baseUrl,
        token: String(target.token || ""),
        ...(target.protocol ? {protocol: target.protocol} : {}),
        ...(target.peerId ? {peerId: target.peerId} : {}),
        ...(target.pin ? {pin: target.pin} : {}),
        ...(target.pinRequired ? {pinRequired: target.pinRequired} : {}),
        ...(target.fingerprint ? {fingerprint: target.fingerprint} : {}),
        ...(target.tls !== undefined ? {tls: target.tls} : {}),
        ...(target.download !== undefined ? {download: target.download} : {}),
    };
    void (async () => {
        const onProgress = (p: LanTempSendProgress): void => {
            if (internal.view.status !== "running") return;
            internal.view.progress = {...p};
        };
        const onScanEntries = (entries: LanTempSendScanFile[]): void => {
            if (internal.view.status !== "running") return;
            const cloned = entries.map(e => cloneTempSendScanFile(e));
            internal.scannedEntries = cloned.map(e => normalizeTempPresetEntries([e])[0]).filter(Boolean);
            internal.view.files = cloned.map(e => ({rel: e.rel, size: e.size, status: "pending", bytesDone: 0}));
        };
        const onFileProgress = (u: LanTempSendFileProgress): void => {
            if (internal.view.status !== "running") return;
            if (!Array.isArray(internal.view.files)) internal.view.files = [];
            const idx = Math.max(0, Math.floor(Number(u.index) || 0));
            const current = internal.view.files[idx];
            if (!current) return;
            if (u.rel) current.rel = String(u.rel);
            if (Number.isFinite(Number(u.size))) current.size = Math.max(0, Number(u.size) || 0);
            current.status = u.status;
            current.bytesDone = Math.max(0, Math.min(current.size || Number.MAX_SAFE_INTEGER, Number(u.bytesDone) || 0));
            if (u.error) current.error = String(u.error);
            else delete current.error;
        };
        try {
            const pin = normalizeLanTempPin(input?.pin ?? target.pin);
            const opts: LanTempSendOptions = {
                message: String(input?.message || ""),
                signal: controller.signal,
                onProgress,
                onScanEntries,
                onFileProgress,
                ...(pin ? {pin} : {}),
            };
            let res: any;
            let virtualFiles: Array<{rel: string}> = [];
            if (lanTempOutgoingJobTestMode) {
                if (singleText === undefined && texts.length) virtualFiles = buildLanTempMessageVirtualFiles(texts);
                res = await runOutgoingJobTestMode(lanTempOutgoingJobTestMode, paths, texts, singleText, opts, binaryFiles, presetEntries);
            } else if (singleText !== undefined) {
                res = await lanTempSendText(conn, singleText, opts);
            } else if (presetEntries.length) {
                res = await lanTempSendPaths(conn, [], {...opts, presetEntries: presetEntries.map(e => cloneTempSendScanFile(e))});
            } else if (texts.length || binaryFiles.length) {
                virtualFiles = texts.length ? buildLanTempMessageVirtualFiles(texts) : [];
                const extraVirtualFiles = [
                    ...virtualFiles.map(v => ({rel: v.rel, bytes: (v as any).bytes, mtimeMs: (v as any).mtimeMs})),
                    ...binaryFiles.map(v => ({rel: v.rel, bytes: v.bytes, mtimeMs: v.mtimeMs})),
                ];
                const preview = lanTempBatchMessagePreview(virtualFiles as any, paths.length + binaryFiles.length);
                res = await lanTempSendPaths(conn, paths, {
                    ...opts,
                    ...(preview !== undefined ? {messagePreview: preview} : {}),
                    extraVirtualFiles,
                });
            } else {
                res = await lanTempSendPaths(conn, paths, opts);
            }
            if (internal.view.status !== "running") return;
            internal.view.status = "done";
            internal.view.retryable = false;
            internal.view.retryableFailedFiles = 0;
            for (const f of internal.view.files || []) {
                if (f.status === "pending" || f.status === "sending") {
                    f.status = "done";
                    f.bytesDone = f.size;
                    delete f.error;
                }
            }
            internal.view.endedAt = Date.now();
            internal.view.sentFiles = Array.isArray(res?.sentFiles) ? res.sentFiles.length : 0;
            internal.view.skippedFiles = Array.isArray(res?.skippedFiles) ? res.skippedFiles.length : 0;
            internal.view.totalBytes = Math.max(0, Number(res?.totalBytes) || 0);
            internal.view.progress = {
                stage: "done",
                message: "发送完成",
                current: internal.view.sentFiles + internal.view.skippedFiles,
                total: internal.view.sentFiles + internal.view.skippedFiles,
                bytesDone: internal.view.totalBytes,
                bytesTotal: internal.view.totalBytes,
                ...(res?.transferId ? {transferId: String(res.transferId)} : {}),
            };
            internal.view.resultText = formatOutgoingJobResult(plugin, conn, singleText, paths, virtualFiles, res, binaryFiles.length);
            notifyLanTempOutgoingJobsChanged(id, "done");
            try { showMessage(`后台发送完成：${targetName}`, 3500, "info"); } catch { /* 忽略 */ }
        } catch (e) {
            if (internal.view.status !== "running") return;
            const aborted = (e as any)?.name === "AbortError" || controller.signal.aborted;
            internal.view.status = aborted ? "cancelled" : "error";
            internal.view.retryable = !aborted && !!internal.retryInput && !internal.retryConsumed;
            internal.view.endedAt = Date.now();
            const rawReason = String((e as Error)?.message || e || "");
            internal.view.error = aborted ? "已取消发送" : `发送失败：${rawReason}`;
            if (!aborted) {
                for (const f of internal.view.files || []) {
                    if (f.status === "done" || f.status === "skipped") continue;
                    f.status = "failed";
                    if (!f.error) f.error = rawReason;
                }
                internal.view.retryableFailedFiles = (internal.view.files || []).filter(f => f.status === "failed").length;
            } else {
                internal.view.retryableFailedFiles = 0;
            }
            internal.view.progress = {...internal.view.progress, message: internal.view.error};
            notifyLanTempOutgoingJobsChanged(id, internal.view.status);
            if (!aborted) {
                try { showMessage(`后台发送失败：${targetName} · ${(e as Error)?.message || e}`, 5000, "error"); } catch { /* 忽略 */ }
            }
        }
    })();
    return snapshotOutgoingJob(internal);
}

/** 解析 LocalSend 风格末位数字连接（# 1–254）；返回 null 表示不是末位数字输入。 */
export function parseLanTempHashtagCode(raw: string): number | null {
    const text = String(raw ?? "").trim().replace(/^#\s*/, "");
    if (!/^\d{1,3}$/.test(text)) return null;
    const n = Number(text);
    return Number.isInteger(n) && n >= 1 && n <= 254 ? n : null;
}

/** 按本机各 IPv4 网卡的 /24 前缀拼出末位数字候选地址（去重）。 */
export function buildLanTempHashtagHosts(code: number, localIps?: string[]): string[] {
    if (!Number.isInteger(code) || code < 1 || code > 254) return [];
    const ips = Array.isArray(localIps) ? localIps : lanLocalIPv4();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of ips) {
        const ip = String(raw || "").trim();
        const parts = ip.split(".");
        if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) continue;
        const host = `${parts[0]}.${parts[1]}.${parts[2]}.${code}`;
        if (!seen.has(host)) {
            seen.add(host);
            out.push(host);
        }
    }
    return out;
}

/** 参考 LocalSend 25b3019c visualId：把本机各 IPv4 的末位段整理为 `#N` 互传识别码（去重、保持网卡顺序，忽略非法地址）。 */
export function buildLanTempVisualHashtags(localIps?: string[]): string[] {
    const ips = Array.isArray(localIps) ? localIps : lanLocalIPv4();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of ips) {
        const parts = String(raw || "").trim().split(".");
        if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) continue;
        const octets = parts.map(p => Number(p));
        if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) continue;
        const tag = `#${octets[3]}`;
        if (seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
    }
    return out;
}

/** 为待发送文本清单生成内存 .txt 文件（参考 LocalSend SelectedFilesPage 文本消息条目）；同名时追加序号。 */
export function buildLanTempMessageVirtualFiles(texts: string[], now = Date.now()): Array<{rel: string; bytes: Uint8Array; mtimeMs: number; preview: string}> {
    const list = (Array.isArray(texts) ? texts : []).map(t => String(t ?? ""));
    const out: Array<{rel: string; bytes: Uint8Array; mtimeMs: number; preview: string}> = [];
    if (!list.length) return out;
    const stamp = new Date(now);
    const pad = (n: number) => String(n).padStart(2, "0");
    const base = `message-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
    const encoder = new TextEncoder();
    let seq = 0;
    for (const text of list) {
        if (!text.trim()) continue;
        if (text.length > 200000) throw new Error("文本消息过长（最多 20 万字）");
        seq++;
        out.push({
            rel: seq === 1 ? `${base}.txt` : `${base}-${seq}.txt`,
            bytes: encoder.encode(text),
            mtimeMs: now,
            preview: text,
        });
    }
    return out;
}

/** 仅当整批发送项只有一条文本消息时返回内联 preview（参考 LocalSend message preview 限制）。 */
export function lanTempBatchMessagePreview(files: Array<{preview?: string}>, pickedPathCount: number): string | undefined {
    if (pickedPathCount > 0 || files.length !== 1) return undefined;
    const preview = String(files[0]?.preview || "");
    if (!preview || preview.includes("\0")) return undefined;
    return tempUtf8ByteLength(preview) <= LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES ? preview : undefined;
}

/** 发送清单文本消息的单行标签（参考 LocalSend message_preview.dart createMessageLabel）：按 UTF-8 截取前 256 字节，截断处不留下半个字符。 */
export function buildLanTempMessageLabel(text: unknown, maxBytes = LAN_TEMP_MESSAGE_LABEL_MAX_BYTES): string {
    const raw = String(text ?? "");
    const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
    if (!raw || tempUtf8ByteLength(raw) <= limit) return raw;
    const bytes = new TextEncoder().encode(raw);
    let label = new TextDecoder("utf-8", {fatal: false}).decode(bytes.subarray(0, limit));
    if (label.endsWith("\ufffd")) label = label.slice(0, -1);
    return `${label}…`;
}

/** LocalSend FileDtoMapper.decode / cli message_of：既接受 MIME（text/*），也兼容旧版枚举值 fileType="text"。 */
export function isLocalSendTextFileType(raw: unknown): boolean {
    const type = String(raw ?? "").trim().toLowerCase();
    return type === "text" || type.startsWith("text/");
}

/** 识别 LocalSend v2 prepare-upload 的单文本消息请求与可内联预览（参考 LocalSend message_preview.dart isMessageRequestOf / extractMessagePreview）。 */
export function inspectLocalSendMessageRequest(
    fileIds: string[],
    rawFiles: Record<string, any> | null | undefined,
): {messageRequest: boolean; messagePreview?: string} {
    if (!Array.isArray(fileIds) || fileIds.length !== 1) return {messageRequest: false};
    const onlyId = fileIds[0];
    const dto: any = rawFiles?.[onlyId] || {};
    if (!isLocalSendTextFileType(dto?.fileType ?? dto?.file_type)) return {messageRequest: false};
    const rawPreview = dto?.preview;
    if (typeof rawPreview !== "string") return {messageRequest: false};
    const size = Math.max(0, Number(dto?.size) || 0);
    if (!rawPreview.includes("\0")
        && size <= LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES
        && tempUtf8ByteLength(rawPreview) <= LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES) {
        return {messageRequest: true, messagePreview: rawPreview};
    }
    // 旧版客户端可能内联超长预览：仍按消息请求人工确认，不自动接收，也不内联展示。
    return {messageRequest: true};
}

/** 第三方互传 HTTPS 最低 TLS 版本（参考 Syncthing 718c411a5 默认只接受 TLS 1.3；这里做成可选开关，默认保持 TLS 1.2 兼容旧客户端）。 */
export function lanTempTlsMinVersion(pluginOrConfig?: any): "TLSv1.2" | "TLSv1.3" {
    const cfg = pluginOrConfig && typeof pluginOrConfig === "object" && "config" in pluginOrConfig
        ? (pluginOrConfig as any).config
        : pluginOrConfig;
    return cfg?.lanTempRequireTls13 === true ? "TLSv1.3" : "TLSv1.2";
}

/** 剪贴板图片发送文件名（参考 LocalSend file_picker.dart _pickClipboard：clipboard_YYYY-MM-DD_HH-mm.ext）。 */
export function buildLanTempClipboardFileName(date: Date = new Date(), mime = "image/png"): string {
    const m = String(mime || "").toLowerCase().split(";")[0].trim();
    const ext = m === "image/jpeg" || m === "image/jpg" ? "jpg"
        : m === "image/webp" ? "webp"
            : m === "image/gif" ? "gif"
                : m === "image/bmp" ? "bmp"
                    : "png";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `clipboard_${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}.${ext}`;
}

/** 持久化接收历史条目（参考 LocalSend ReceiveHistoryEntry，脱敏保存到本机 localStorage）。 */
export interface LanTempHistoryEntry {
    id: string;
    transferId: string;
    fileName: string;
    fileSize: number;
    senderId: string;
    senderName: string;
    message: string;
    path: string;
    savedDir: string;
    timestamp: number;
    sha256?: string;
    verified?: boolean;
    /** 文本消息记录（参考 LocalSend ReceiveHistoryEntry.isMessage）：fileName 保存消息正文，path 为空 */
    isMessage?: boolean;
}

/** 收藏设备（参考 LocalSend FavoriteDevice；保存令牌以便离线也可一键发送）。 */
export interface LanTempFavoriteDevice {
    deviceId: string;
    /** 对端临时传送 senderId（移动端 agent 的本地设备 ID 与服务端 peer key 不同） */
    senderId?: string;
    name: string;
    address: string;
    port: number;
    tempToken?: string;
    pinRequired?: boolean;
    /** 收藏的第三方互传 v2 设备协议与指纹（参考 LocalSend 179ac170：发送到收藏设备时校验保存的指纹） */
    protocol?: "syfe" | "localsend";
    tls?: boolean;
    fingerprint?: string;
    version?: string;
    /** 用户手动改过名称（LocalSend FavoriteDevice.customAlias）：自动发现刷新时保留自定义别名 */
    customAlias?: boolean;
    lastSeen: number;
    addedAt: number;
}

export interface LanTempFavoriteInput {
    deviceId: string;
    senderId?: string;
    name?: string;
    address?: string;
    port?: number;
    tempToken?: string;
    pinRequired?: boolean;
    protocol?: "syfe" | "localsend";
    tls?: boolean;
    fingerprint?: string;
    version?: string;
    customAlias?: boolean;
    lastSeen?: number;
}

/** 从在线设备或发现记录打开「添加收藏设备」弹窗时的预填信息（参考 LocalSend f39ee29b FavoriteEditDialog(prefilledDevice)）。 */
export interface LanTempFavoritePrefill {
    deviceId: string;
    senderId?: string;
    name?: string;
    address?: string;
    port?: number;
    tempToken?: string;
    pinRequired?: boolean;
    protocol?: "syfe" | "localsend";
    tls?: boolean;
    fingerprint?: string;
    version?: string;
    lastSeen?: number;
}

export interface LanTempMessageLinkInfo {
    /** 原始链接（去掉首尾空白） */
    url: string;
    /** 小写协议名（不含冒号） */
    scheme: string;
    /** 是否为 http/https 网页链接（可直接在浏览器打开；其余需确认后交系统处理） */
    isWeb: boolean;
}

/** 不允许作为可点击消息链接的主动/脚本/内部协议（避免误触发脚本执行或浏览器内部页）。 */
const LAN_TEMP_BLOCKED_LINK_SCHEMES = new Set([
    "javascript", "data", "vbscript", "blob", "about", "chrome", "devtools", "view-source", "resource",
]);

/**
 * 解析接收文本消息中的可点击链接（参考 LocalSend ReceivePage.isLink / 1.15.4 任意 URI 规则）：
 * 去掉首尾空白后不含空白字符，支持 http/https 绝对地址以及 obsidian://、file://、mailto: 等任意 URI；
 * 过滤 javascript:/data:/blob: 等主动协议与单字母协议（避免把 Windows 盘符路径误当 URI），
 * 任意外部协议在打开前由界面二次确认，http/https 保持原浏览器直接打开行为。
 */
export function parseLanTempMessageLink(text: unknown): LanTempMessageLinkInfo | null {
    const raw = String(text ?? "").trim();
    if (!raw || raw.length > 4096 || /\s/.test(raw) || hasLanTempControlChar(raw)) return null;
    const m = /^([a-z][a-z0-9+.-]*):([\s\S]*)$/i.exec(raw);
    if (!m) return null;
    const scheme = m[1].toLowerCase();
    if (scheme.length < 2 || LAN_TEMP_BLOCKED_LINK_SCHEMES.has(scheme)) return null;
    const rest = m[2];
    if (!rest) return null;
    if (scheme === "http" || scheme === "https") {
        if (!/^https?:\/\//i.test(raw)) return null;
        try {
            const u = new URL(raw);
            if (!u.hostname) return null;
        } catch {
            return null;
        }
        return {url: raw, scheme, isWeb: true};
    }
    // 外部协议至少要有协议后的内容（如 obsidian://open?... / file:///... / mailto:a@b），
    // 且不能是 "scheme://" 这种空地址。
    if (!rest.replace(/^\/+/, "")) return null;
    return {url: raw, scheme, isWeb: false};
}

/** 接收文本消息是否为可打开的链接（兼容旧调用方；需要区分网页/外部协议时用 parseLanTempMessageLink）。 */
export function isLanTempMessageLink(text: unknown): boolean {
    return parseLanTempMessageLink(text) !== null;
}

export type LanTempFileCategory = "dir" | "image" | "video" | "audio" | "pdf" | "text" | "archive" | "office" | "other";

export interface LanTempFileKindInfo {
    category: LanTempFileCategory;
    /** 文件清单里的短徽标（参考 LocalSend SmartFileThumbnail 的类型图标） */
    label: string;
    /** 完整类别说明（用于 title/无障碍提示） */
    title: string;
    mime: string;
}

/** 发送文件清单徽标：按 LocalSend v2 的 MIME 映射（lookupMimeType）归类图片/视频/音频/PDF/文本/压缩包/办公文档。 */
export function getLanTempFileKindInfo(rel: string, isDir = false): LanTempFileKindInfo {
    if (isDir) return {category: "dir", label: "夹", title: "文件夹", mime: ""};
    const mime = guessLocalSendFileType(rel);
    const major = mime.split("/")[0];
    const base = String(rel || "").split(/[\\/]/).pop() || "";
    const ext = (() => {
        const dot = base.lastIndexOf(".");
        return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    })();
    if (mime === "application/pdf") return {category: "pdf", label: "PDF", title: "PDF 文档", mime};
    if (major === "image") return {category: "image", label: "图", title: "图片", mime};
    if (major === "video") return {category: "video", label: "视", title: "视频", mime};
    if (major === "audio") return {category: "audio", label: "音", title: "音频", mime};
    if (major === "text") return {category: "text", label: "文", title: "文本", mime};
    if (mime === "application/zip" || mime === "application/x-7z-compressed" || mime === "application/x-rar-compressed"
        || mime === "application/vnd.rar" || mime === "application/x-tar" || mime === "application/gzip" || mime === "application/x-gzip"
        || mime === "application/x-bzip2" || mime === "application/x-xz" || /^(zip|rar|7z|tar|gz|bz2|xz)$/.test(ext)) {
        return {category: "archive", label: "压", title: "压缩包", mime};
    }
    if (/word|excel|powerpoint|spreadsheet|presentation|opendocument|msword|ms-excel|ms-powerpoint/.test(mime)) {
        return {category: "office", label: "办", title: "办公文档", mime};
    }
    return {category: "other", label: "件", title: "文件", mime};
}

export interface LanTempPickSummary {
    pathCount: number;
    fileCount: number;
    dirCount: number;
    missingCount: number;
    fileBytes: number;
}

/** 发送文件清单摘要（参考 LocalSend SelectedFilesPage 的总数量/总大小）：仅统计可即时读取到的本地文件，文件夹在发送前扫描。 */
export function summarizeLanTempPickItems(items: Array<{isDir?: boolean; missing?: boolean; size?: number}>): LanTempPickSummary {
    const out: LanTempPickSummary = {pathCount: 0, fileCount: 0, dirCount: 0, missingCount: 0, fileBytes: 0};
    for (const item of items || []) {
        out.pathCount++;
        if (item?.missing) {
            out.missingCount++;
            continue;
        }
        if (item?.isDir) {
            out.dirCount++;
            continue;
        }
        out.fileCount++;
        out.fileBytes += Math.max(0, Number(item?.size) || 0);
    }
    return out;
}

// 插件热更新(一键局域网更新)会重新求值 bundle,模块级 Map 会分裂成新旧两份:
// 旧 agent WebSocket 仍存活时,offer/status 可能落到旧 Map 而 UI 读新 Map。
// 挂到 window 共享,保证同一页面内所有 bundle 副本看到同一份接收状态。
function sharedIncomingTransfers(): Map<string, LanTempIncomingState> {
    try {
        const w = window as any;
        if (!(w.__syfeLanTempIncoming instanceof Map)) w.__syfeLanTempIncoming = new Map<string, LanTempIncomingState>();
        return w.__syfeLanTempIncoming as Map<string, LanTempIncomingState>;
    } catch {
        return new Map<string, LanTempIncomingState>();
    }
}

function sharedTempUiActive(): {count: number} {
    try {
        const w = window as any;
        if (!w.__syfeLanTempUiActive || typeof w.__syfeLanTempUiActive !== "object") w.__syfeLanTempUiActive = {count: 0};
        return w.__syfeLanTempUiActive as {count: number};
    } catch {
        return {count: 0};
    }
}

const incomingTransfers = sharedIncomingTransfers();

function sharedTempRuntimeMap<T>(key: string): Map<string, T> {
    try {
        const w = window as any;
        if (!(w[key] instanceof Map)) w[key] = new Map<string, T>();
        return w[key] as Map<string, T>;
    } catch {
        return new Map<string, T>();
    }
}

// 挂载到 window 的原因同 incomingTransfers：热更新时旧 bundle 发起的上传/常亮持有也要能被新 bundle 取消。
const activeTempUploads = sharedTempRuntimeMap<Set<any>>("__syfeLanTempActiveUploads");
const incomingAwakeHolds = sharedTempRuntimeMap<() => void>("__syfeLanTempIncomingAwakeHolds");

interface IncomingPendingTimerEntry {
    timer: any;
    plugin: any;
}

// 参考 LocalSend server 的单槽 pending 独立超时定时器：等待确认超时后主动把会话标为 expired 并通知界面，
// 而不是等下一次请求进入时才由 pruneTempIncoming 惰性清理。
const incomingPendingTimers = sharedTempRuntimeMap<IncomingPendingTimerEntry>("__syfeLanTempPendingExpireTimers");

function clearIncomingPendingTimer(id: string): void {
    const key = String(id || "");
    if (!key) return;
    const entry = incomingPendingTimers.get(key);
    if (!entry) return;
    incomingPendingTimers.delete(key);
    try { clearTimeout(entry.timer); } catch { /* 忽略 */ }
}

function expireIncomingPendingTransfer(plugin: any, id: string): boolean {
    const key = String(id || "");
    if (!key) return false;
    const state = incomingTransfers.get(key);
    if (!state || state.status !== "pending") return false;
    clearIncomingPendingTimer(key);
    state.status = "expired";
    state.error = "等待确认超时";
    state.updatedAt = Date.now();
    abortTempIncomingUploads(key);
    removeDirQuiet(state.stagingDir);
    emitTempChanged((typeof window !== "undefined" ? (window as any)?.syfePlugin : null) || plugin, key, "expired", state);
    return true;
}

function scheduleIncomingPendingExpiry(plugin: any, state: LanTempIncomingState | undefined): void {
    const id = String(state?.id || "");
    if (!id) return;
    clearIncomingPendingTimer(id);
    if (!state || state.status !== "pending") return;
    const delay = Math.max(0, (Number(state.createdAt) || Date.now()) + TEMP_PENDING_TTL_MS - Date.now());
    const timer = setTimeout(() => {
        const current = incomingPendingTimers.get(id);
        if (!current || current.timer !== timer) return;
        incomingPendingTimers.delete(id);
        expireIncomingPendingTransfer(current.plugin, id);
    }, delay);
    try { timer.unref?.(); } catch { /* 忽略 */ }
    incomingPendingTimers.set(id, {timer, plugin});
}

function releaseAllIncomingPendingTimers(): void {
    for (const id of Array.from(incomingPendingTimers.keys())) clearIncomingPendingTimer(id);
}

function sharedOutgoingAwakeState(): {count: number} {
    try {
        const w = window as any;
        if (!w.__syfeLanTempOutgoingAwake || typeof w.__syfeLanTempOutgoingAwake !== "object") w.__syfeLanTempOutgoingAwake = {count: 0};
        return w.__syfeLanTempOutgoingAwake as {count: number};
    } catch {
        return {count: 0};
    }
}

const outgoingAwakeState = sharedOutgoingAwakeState();
const ACTIVE_TEMP_AWAKE_STATUSES: ReadonlySet<LanTempTransferStatus> = new Set(["accepted", "receiving"]);

/** 参考 LocalSend ProgressPage wakelock：临时接收/发送期间持有屏幕常亮，完成/取消/失败/超时即释放。 */
function releaseIncomingAwakeHold(id: string): void {
    const release = incomingAwakeHolds.get(id);
    if (!release) return;
    incomingAwakeHolds.delete(id);
    try { release(); } catch { /* 忽略 */ }
}

function syncIncomingAwakeHold(state: LanTempIncomingState | undefined): void {
    const id = String(state?.id || "");
    if (!id) return;
    if (state && ACTIVE_TEMP_AWAKE_STATUSES.has(state.status)) {
        if (!incomingAwakeHolds.has(id)) {
            try { incomingAwakeHolds.set(id, holdScreenAwake()); } catch { /* 忽略 */ }
        }
    } else {
        releaseIncomingAwakeHold(id);
    }
}

function releaseAllIncomingAwakeHolds(): void {
    for (const id of Array.from(incomingAwakeHolds.keys())) releaseIncomingAwakeHold(id);
}

/** 中止并清理某个接收会话正在进行的 v2 上传请求（参考 LocalSend 0b4639ad：取消后不得继续写盘或落盘）。 */
function abortTempIncomingUploads(id: string): void {
    const set = activeTempUploads.get(id);
    if (!set) return;
    activeTempUploads.delete(id);
    for (const req of Array.from(set)) {
        try { req.destroy?.(); } catch { /* 忽略 */ }
    }
    set.clear();
}

function registerTempIncomingUpload(id: string, req: any): () => void {
    let set = activeTempUploads.get(id);
    if (!set) {
        set = new Set<any>();
        activeTempUploads.set(id, set);
    }
    set.add(req);
    return () => {
        const cur = activeTempUploads.get(id);
        if (!cur) return;
        cur.delete(req);
        if (!cur.size) activeTempUploads.delete(id);
    };
}

function isTempIncomingSessionLive(state: LanTempIncomingState): boolean {
    return incomingTransfers.get(state.id) === state
        && (state.status === "accepted" || state.status === "receiving");
}

interface LocalSendOutboundSession {
    sessionId: string;
    host: string;
    abort: () => void;
    remoteCancelled: boolean;
}

function sharedOutboundLocalSendSessions(): Map<string, LocalSendOutboundSession> {
    try {
        const w = window as any;
        if (!(w.__syfeLanTempOutbound instanceof Map)) w.__syfeLanTempOutbound = new Map<string, LocalSendOutboundSession>();
        return w.__syfeLanTempOutbound as Map<string, LocalSendOutboundSession>;
    } catch {
        return new Map<string, LocalSendOutboundSession>();
    }
}

const outboundLocalSendSessions = sharedOutboundLocalSendSessions();

interface LocalSendV3NonceEntry {
    nonce: string;
    bytes: number;
    at: number;
}

interface LocalSendV3NonceState {
    received: Map<string, LocalSendV3NonceEntry>;
    generated: Map<string, LocalSendV3NonceEntry>;
    lastReceivedBytes: number;
    lastGeneratedBytes: number;
}

function sharedLocalSendV3NonceState(): LocalSendV3NonceState {
    try {
        const w = window as any;
        if (!(w.__syfeLocalSendV3Nonces && w.__syfeLocalSendV3Nonces.received instanceof Map
            && w.__syfeLocalSendV3Nonces.generated instanceof Map)) {
            w.__syfeLocalSendV3Nonces = {
                received: new Map<string, LocalSendV3NonceEntry>(),
                generated: new Map<string, LocalSendV3NonceEntry>(),
                lastReceivedBytes: 0,
                lastGeneratedBytes: 0,
            };
        }
        return w.__syfeLocalSendV3Nonces as LocalSendV3NonceState;
    } catch {
        return {
            received: new Map<string, LocalSendV3NonceEntry>(),
            generated: new Map<string, LocalSendV3NonceEntry>(),
            lastReceivedBytes: 0,
            lastGeneratedBytes: 0,
        };
    }
}

const localSendV3NonceState = sharedLocalSendV3NonceState();
const tempUiState = sharedTempUiActive();
let tempSeq = 0;

function configOf(plugin: any): any {
    return plugin?.config || {};
}

export function ensureLanTempToken(plugin: any): string {
    if (!plugin.config) plugin.config = {};
    const cfg = plugin.config;
    let token = String(cfg.lanTempToken || "").trim();
    if (!token) {
        token = "ltt" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
        cfg.lanTempToken = token;
    }
    return token;
}

export function lanTempReceiveEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempReceiveEnabled === true;
}

/** 参考 Syncthing Android「允许覆盖已有文件」(allow overwrite files)：接收同名文件时直接覆盖，而不是自动改名 (1)。 */
export function lanTempOverwriteEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempOverwrite === true;
}

/** 规范化接收 PIN（参考 LocalSend receivePin，允许特殊字符，去首尾空白，最长 32 字符）。 */
export function normalizeLanTempPin(raw: unknown): string {
    return String(raw ?? "").trim().slice(0, 32);
}

/** 不含易混淆字符的 PIN 字母表（去掉 0/O、1/I/L；参考 LocalSend PinDialog 的 noDoppelganger 字母表）。 */
const LAN_TEMP_PIN_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** 生成随机接收 PIN（参考 LocalSend PinDialog generateRandom：默认 6 位，可输入 4~32 位）。 */
export function generateLanTempPin(length = 6): string {
    const n = Math.max(4, Math.min(32, Math.floor(Number(length) || 6)));
    let buf: Uint8Array | null = null;
    try {
        const c: any = (globalThis as any).crypto;
        if (c?.getRandomValues) {
            buf = new Uint8Array(n);
            c.getRandomValues(buf);
        }
    } catch {
        buf = null;
    }
    let out = "";
    for (let i = 0; i < n; i++) {
        const r = buf ? buf[i] : Math.floor(Math.random() * 256);
        out += LAN_TEMP_PIN_ALPHABET[r % LAN_TEMP_PIN_ALPHABET.length];
    }
    return out;
}

export function lanTempReceivePin(plugin: any): string {
    return normalizeLanTempPin(configOf(plugin).lanTempReceivePin);
}

export function lanTempPinRequired(plugin: any): boolean {
    return !!lanTempReceivePin(plugin);
}

/**
 * 网页互传 / LocalSend v2 独立 PIN（参考 LocalSend WebShareDownload.pin 与 setWebPin）：
 * 仅在网页互传开启且 lanTempWebSharePin 非空时生效；否则沿用接收 PIN，保持旧配置与第三方客户端兼容。
 * 私有临时接收（/api/lan-sync/temp/*）、发现公告与连接码仍使用 lanTempReceivePin，不受此独立 PIN 影响。
 */
export function lanTempWebSharePin(plugin: any): string {
    if (lanTempWebShareEnabled(plugin)) {
        const custom = normalizeLanTempPin(configOf(plugin).lanTempWebSharePin);
        if (custom) return custom;
    }
    return lanTempReceivePin(plugin);
}

export function lanTempWebSharePinRequired(plugin: any): boolean {
    return !!lanTempWebSharePin(plugin);
}

/** 网页互传是否配置了有效的独立 PIN（仅开关开启且填写了 lanTempWebSharePin 时为 true）。 */
export function lanTempWebShareHasIndependentPin(plugin: any): boolean {
    return lanTempWebShareEnabled(plugin) && !!normalizeLanTempPin(configOf(plugin).lanTempWebSharePin);
}

/** 接收时校验 SHA-256（参考 LocalSend verifyChecksums，默认开启）。 */
export function lanTempVerifyChecksumsEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempVerifyChecksums !== false;
}

/** 发送时生成 SHA-256（参考 LocalSend createChecksums，默认关闭）。 */
export function lanTempCreateChecksumsEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempCreateChecksums === true;
}

/** 保存接收历史（参考 LocalSend saveToHistory，默认开启）。 */
export function lanTempSaveHistoryEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempSaveHistory !== false;
}

/** 兼容 LocalSend v2 客户端（参考 LocalSend /api/localsend/v2/*，默认开启）。 */
export function lanTempLocalSendCompatEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempLocalSendCompat !== false;
}

/**
 * 网页互传（参考 LocalSend Web Share）：
 * 开启后浏览器可直接访问本机局域网服务根路径（GET /）上传/下载文件，并读取 /i18n.json。
 * 默认关闭；开启后即使关闭第三方客户端兼容，也允许浏览器页面依赖的本地 v2 接口。
 */
export function lanTempWebShareEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempWebShareEnabled === true;
}

/** 共享下载自动接受（参考 LocalSend shareViaLinkAutoAccept，默认关闭；开启后浏览器/客户端 prepare-download 无需本机确认）。 */
export function lanTempWebShareDownloadAutoAcceptEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempWebShareDownloadAutoAccept === true;
}

/** 网页互传上传自动接收（参考 LocalSend receiveViaLinkAutoAccept，默认关闭；仅对带网页上传标识且通过 PIN 校验的清单生效）。 */
export function lanTempWebShareAutoAcceptEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempWebShareAutoAccept === true;
}

/** 判断本次 prepare-upload 是否命中「网页互传上传自动接收」：需网页互传开启、自动接收开启且请求带 X-Syfe-WebShare: upload。 */
export function lanTempWebShareUploadShouldAutoAccept(plugin: any, headers: any): boolean {
    if (!lanTempWebShareEnabled(plugin) || !lanTempWebShareAutoAcceptEnabled(plugin)) return false;
    const raw = headers?.["x-syfe-webshare"] ?? headers?.["X-Syfe-WebShare"];
    return String(Array.isArray(raw) ? raw[0] : (raw || "")).trim().toLowerCase() === "upload";
}

/** 网页互传可用本机 IP 列表：去重并保持网卡排序，无可用网卡时回退 127.0.0.1（参考 LocalSend WebSharePage 逐 IP 列表）。 */
function lanTempWebShareHostIps(plugin: any): string[] {
    const out: string[] = [];
    for (const raw of lanLocalIPv4(plugin)) {
        const ip = String(raw || "").trim();
        if (ip && !out.includes(ip)) out.push(ip);
    }
    if (!out.length) out.push("127.0.0.1");
    return out;
}

/** 网页互传全部 HTTP 入口地址（每个可用本机 IP 一条）；未开启返回空数组。mode 指定 ?mode=upload / ?mode=download。 */
export function lanTempWebShareUrls(plugin: any, mode: "auto" | "upload" | "download" = "auto"): string[] {
    if (!lanTempWebShareEnabled(plugin)) return [];
    const port = Number(configOf(plugin).lanSyncPort) || 39099;
    return lanTempWebShareHostIps(plugin).map(ip => {
        const base = `http://${formatLanHostForUrl(ip)}:${port}`;
        if (mode === "upload") return `${base}/?mode=upload`;
        if (mode === "download") return `${base}/?mode=download`;
        return `${base}/`;
    });
}

/** 网页互传全部 HTTPS 旁路入口地址（每个可用本机 IP 一条，可用时）；未开启或旁路未启动返回空数组。 */
export function lanTempWebShareHttpsUrls(plugin: any): string[] {
    if (!lanTempWebShareEnabled(plugin)) return [];
    const port = Number(getLocalSendHttpsEndpoint()?.port) || 0;
    if (port <= 0) return [];
    return lanTempWebShareHostIps(plugin).map(ip => `https://${formatLanHostForUrl(ip)}:${port}/`);
}

/** 网页互传入口地址（HTTP 主服务端口，优先首个可用 IP）；未开启返回空串。mode 指定 ?mode=upload / ?mode=download。 */
export function lanTempWebShareUrl(plugin: any, mode: "auto" | "upload" | "download" = "auto"): string {
    return lanTempWebShareUrls(plugin, mode)[0] || "";
}

/** 网页互传入口地址（HTTPS 旁路端口，可用时）；未开启或旁路未启动返回空串。 */
export function lanTempWebShareHttpsUrl(plugin: any): string {
    return lanTempWebShareHttpsUrls(plugin)[0] || "";
}

/** 传送完成（发送/接收）后显示 3 秒倒计时并自动关闭临时传送窗口（参考 LocalSend ProgressPage autoFinish，默认关闭）。 */
export function lanTempAutoFinishEnabled(plugin: any): boolean {
    return configOf(plugin).lanTempAutoFinish === true;
}

/**
 * 归一化自动接收双开关（参考 LocalSend Quick Save 与 Quick Save Favorites 互斥）：
 * 「自动接收所有设备」与「仅自动接收收藏设备」不能同时为 true；
 * 旧配置若同时为 true，保留当前实际生效的收藏模式并关闭总开关。
 */
export function normalizeLanTempAutoAcceptSettings(input: any): {lanTempAutoAccept: boolean; lanTempAutoAcceptFavoritesOnly: boolean} {
    const cfg = input && typeof input === "object" ? input : {};
    if (cfg.lanTempAutoAcceptFavoritesOnly === true) return {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true};
    if (cfg.lanTempAutoAccept === true) return {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false};
    return {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: false};
}

/** 自动接收模式（参考 LocalSend QuickSaveMode：off / on / paired=仅收藏设备）。 */
export function lanTempAutoAcceptMode(plugin: any): "off" | "on" | "favorites" {
    const normalized = normalizeLanTempAutoAcceptSettings(configOf(plugin));
    if (normalized.lanTempAutoAcceptFavoritesOnly) return "favorites";
    if (normalized.lanTempAutoAccept) return "on";
    return "off";
}

export function lanTempShouldAutoAccept(plugin: any, senderId: string): boolean {
    const mode = lanTempAutoAcceptMode(plugin);
    if (mode === "on") return true;
    if (mode === "favorites") return isLanTempFavorite(senderId);
    return false;
}

/**
 * 测试用：0.6.608 自动接收双开关互斥归一（参考 LocalSend afd76634 Quick Save / Quick Save Favorites）。
 * 覆盖旧配置 both=true、设置页保存、临时传送对话框与侧栏面板显示/切换。
 */
export function lanTempAutoAccept0608ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    const pair = (p: {lanTempAutoAccept: boolean; lanTempAutoAcceptFavoritesOnly: boolean}): string =>
        `${p.lanTempAutoAccept ? 1 : 0}/${p.lanTempAutoAcceptFavoritesOnly ? 1 : 0}`;
    const norm = normalizeLanTempAutoAcceptSettings;
    const mode = (cfg: any): string => lanTempAutoAcceptMode({config: cfg});
    try {
        const off = norm({lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: false});
        const on = norm({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false});
        const fav = norm({lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true});
        const both = norm({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: true});
        const empty = norm(undefined);
        const loose = norm({lanTempAutoAccept: 1, lanTempAutoAcceptFavoritesOnly: "yes"});
        rec("normalize_all_modes",
            pair(off) === "0/0" && pair(on) === "1/0" && pair(fav) === "0/1" && pair(both) === "0/1"
            && pair(empty) === "0/0" && pair(loose) === "0/0",
            {off: pair(off), on: pair(on), fav: pair(fav), both: pair(both), empty: pair(empty), loose: pair(loose)});
    } catch (e: any) {
        rec("normalize_all_modes", false, String(e?.stack || e));
    }
    try {
        const mOff = mode({lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: false});
        const mOn = mode({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false});
        const mFav = mode({lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true});
        const mBoth = mode({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: true});
        const mEmpty = mode({});
        rec("mode_precedence_legacy_both",
            mOff === "off" && mOn === "on" && mFav === "favorites" && mBoth === "favorites" && mEmpty === "off",
            {mOff, mOn, mFav, mBoth, mEmpty});
    } catch (e: any) {
        rec("mode_precedence_legacy_both", false, String(e?.stack || e));
    }
    try {
        // 临时传送对话框：开启快速保存会清掉收藏模式，开启仅收藏会清掉快速保存
        const fromFavToOn = norm({...{lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true}, lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false});
        const fromOnToFav = norm({lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true});
        const onOff = norm({...{lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false}, lanTempAutoAccept: false});
        // 侧栏面板：收藏模式下勾选总开关会清除收藏；取消勾选则是关闭
        const dockLegacyFav = norm({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: true});
        const dockCheck = norm({lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false});
        const dockUncheck = norm({...{lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false}, lanTempAutoAccept: false});
        rec("toggle_quick_save_and_favorites_exclusive",
            pair(fromFavToOn) === "1/0" && pair(fromOnToFav) === "0/1" && pair(onOff) === "0/0"
            && pair(dockLegacyFav) === "0/1" && pair(dockCheck) === "1/0" && pair(dockUncheck) === "0/0",
            {fromFavToOn: pair(fromFavToOn), fromOnToFav: pair(fromOnToFav), onOff: pair(onOff), dockLegacyFav: pair(dockLegacyFav), dockCheck: pair(dockCheck), dockUncheck: pair(dockUncheck)});
    } catch (e: any) {
        rec("toggle_quick_save_and_favorites_exclusive", false, String(e?.stack || e));
    }
    try {
        // 设置页没有总开关控件：保存时以当前实际模式保留总开关，再与收藏复选框一起归一
        const rawBoth = {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: true};
        const effectiveAuto = mode(rawBoth) === "on";
        const saveFavOn = norm({lanTempAutoAccept: effectiveAuto, lanTempAutoAcceptFavoritesOnly: true});
        const saveFavOff = norm({lanTempAutoAccept: effectiveAuto, lanTempAutoAcceptFavoritesOnly: false});
        const rawOn = {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false};
        const saveOnPreserved = norm({lanTempAutoAccept: mode(rawOn) === "on", lanTempAutoAcceptFavoritesOnly: false});
        // 任一输入组合归一后不可能同时为 true，且显示勾选与生效模式严格对应
        const combos = [
            [false, false], [true, false], [false, true], [true, true],
        ];
        const allConsistent = combos.every(([a, f]) => {
            const raw = {lanTempAutoAccept: a, lanTempAutoAcceptFavoritesOnly: f};
            const n = norm(raw);
            const m = mode(raw);
            const autoChecked = m === "on";
            const favChecked = m === "favorites";
            return !(n.lanTempAutoAccept && n.lanTempAutoAcceptFavoritesOnly)
                && autoChecked === n.lanTempAutoAccept && favChecked === n.lanTempAutoAcceptFavoritesOnly;
        });
        rec("settings_save_and_display_consistent",
            pair(saveFavOn) === "0/1" && pair(saveFavOff) === "0/0" && pair(saveOnPreserved) === "1/0" && allConsistent,
            {saveFavOn: pair(saveFavOn), saveFavOff: pair(saveFavOff), saveOnPreserved: pair(saveOnPreserved), allConsistent});
    } catch (e: any) {
        rec("settings_save_and_display_consistent", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 校验接收 PIN：返回 null 表示通过；否则返回 {status, error, pinRequired}。 */
export type LanTempPinScope = "receive" | "web";

/**
 * 校验 PIN：返回 null 表示通过；否则返回 {status, error, pinRequired}。
 * scope="receive"（默认）校验临时接收 PIN；scope="web" 校验网页互传/第三方 v2 上传下载 PIN
 * （参考 LocalSend web.pin：启用网页互传且配置独立 PIN 时使用独立 PIN，否则回退接收 PIN）。
 * 两种作用域的失败计数分开，避免浏览器错误尝试锁住附近设备正常发送。
 */
export function verifyLanTempPin(plugin: any, providedRaw: unknown, remoteAddr: string, scope: LanTempPinScope = "receive"): {status: number; error: string; pinRequired?: boolean} | null {
    const webScope = scope === "web";
    const required = webScope ? lanTempWebSharePin(plugin) : lanTempReceivePin(plugin);
    if (!required) return null;
    const ip = String(remoteAddr || "").replace(/^::ffff:/, "") || "unknown";
    const failureKey = `${webScope ? "web" : "receive"}:${ip}`;
    const now = Date.now();
    const entry = tempPinFailures.get(failureKey);
    if (entry && now - entry.firstAt > TEMP_PIN_FAILURE_WINDOW_MS) tempPinFailures.delete(failureKey);
    const cur = tempPinFailures.get(failureKey);
    const pinLabel = webScope ? "网页互传 PIN" : "接收 PIN";
    if (cur && cur.count >= TEMP_PIN_MAX_ATTEMPTS) {
        return {status: 429, error: `${pinLabel}尝试次数过多，请稍后再试`, pinRequired: true};
    }
    const provided = normalizeLanTempPin(providedRaw);
    if (!provided) return {status: 401, error: webScope ? "需要网页互传 PIN" : "需要接收 PIN", pinRequired: true};
    if (provided === required) {
        tempPinFailures.delete(failureKey);
        return null;
    }
    const next = cur ? {count: cur.count + 1, firstAt: cur.firstAt} : {count: 1, firstAt: now};
    tempPinFailures.set(failureKey, next);
    return {status: 401, error: webScope ? "网页互传 PIN 错误" : "接收 PIN 错误", pinRequired: true};
}

const tempPinFailures = new Map<string, {count: number; firstAt: number}>();

/** 测试/清理用：清空 PIN 失败计数。 */
export function resetLanTempPinFailures(): void {
    tempPinFailures.clear();
}

// ===== 网页互传 PIN 会话 Cookie（参考 Syncthing 987e63117：SessionCookiePath / SessionCookieDuration） =====

type LanTempWebSessionEntry = {
    expiresAt: number;
    pinTag: string;
};

const tempWebSessions = new Map<string, LanTempWebSessionEntry>();
const tempWebLoginTokens = new Map<string, {expiresAt: number; pinTag: string}>();
let tempWebSessionNowForTest: number | null = null;

function tempWebSessionNow(): number {
    return tempWebSessionNowForTest === null ? Date.now() : tempWebSessionNowForTest;
}

/** 规范化网页互传会话 Cookie 路径：留空/非法回退 "/"，允许相对形式自动补前导斜杠，最多 512 字符。 */
export function normalizeLanTempWebSessionCookiePath(raw: any): string {
    const value = String(raw ?? "").trim();
    if (!value) return "/";
    if (value.length > LAN_TEMP_WEB_SESSION_PATH_MAX) return "/";
    if (!/^[\x21-\x7e]+$/.test(value) || /[;?#"\\]/.test(value)) return "/";
    return value.startsWith("/") ? value : `/${value}`;
}

/** 规范化网页互传会话有效期（秒）：默认 7 天；0/空/非法回退默认；负数永不过期（保存为 -1）；上限 2147483647。 */
export function normalizeLanTempWebSessionDurationSec(raw: any): number {
    if (raw === undefined || raw === null || raw === "") return LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC;
    const n = Number(raw);
    if (!Number.isFinite(n)) return LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC;
    if (n < 0) return -1;
    if (n === 0) return LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC;
    const i = Math.floor(n);
    if (i < 1) return LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC;
    return Math.min(LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY, i);
}

export function lanTempWebSessionCookiePath(plugin: any): string {
    return normalizeLanTempWebSessionCookiePath(configOf(plugin).lanTempWebSessionCookiePath);
}

export function lanTempWebSessionDurationSec(plugin: any): number {
    return normalizeLanTempWebSessionDurationSec(configOf(plugin).lanTempWebSessionDurationSec);
}

function tempWebSessionPinTag(pin: string): string {
    let hash = 2166136261;
    for (let i = 0; i < pin.length; i++) {
        hash ^= pin.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${(hash >>> 0).toString(16)}:${pin.length}`;
}

function randomLanTempWebSessionToken(): string {
    const bytes = new Uint8Array(32);
    let filled = false;
    try {
        const cryptoObj = (globalThis as any)?.crypto;
        if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
            cryptoObj.getRandomValues(bytes);
            filled = true;
        }
    } catch { /* 回退到 Math.random 组合 */ }
    if (!filled) {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256) & 0xff;
    }
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
}

function parseLanTempCookieHeader(header: any): Record<string, string> {
    const out: Record<string, string> = {};
    const raw = Array.isArray(header) ? header.join("; ") : String(header ?? "");
    for (const part of raw.split(";")) {
        const index = part.indexOf("=");
        if (index <= 0) continue;
        const name = part.slice(0, index).trim();
        if (!name) continue;
        let value = part.slice(index + 1).trim();
        if (value.length >= 2 && value.startsWith("\"") && value.endsWith("\"")) value = value.slice(1, -1);
        out[name] = value;
    }
    return out;
}

function appendLanTempSetCookieHeader(res: any, cookie: string): void {
    if (!res || typeof res.setHeader !== "function") return;
    try {
        if (res.headersSent === true) return;
        const prev = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : undefined;
        if (prev === undefined || prev === null || prev === "") {
            res.setHeader("Set-Cookie", cookie);
        } else if (Array.isArray(prev)) {
            res.setHeader("Set-Cookie", [...prev, cookie]);
        } else {
            res.setHeader("Set-Cookie", [String(prev), cookie]);
        }
    } catch { /* 无法写入响应头时不影响当前请求本身 */ }
}

function buildLanTempWebSessionCookieHeader(token: string, path: string, durationSec: number, secure: boolean): string {
    const maxAge = durationSec < 0 ? LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY : durationSec;
    return `${LAN_TEMP_WEB_SESSION_COOKIE}=${token}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function tempRequestIsSecure(req: any): boolean {
    return req?.socket?.__syfeTlsVerified === true || req?.socket?.encrypted === true;
}

function pruneLanTempWebSessions(now: number): void {
    for (const [token, entry] of Array.from(tempWebSessions.entries())) {
        if (entry.expiresAt !== 0 && entry.expiresAt <= now) tempWebSessions.delete(token);
    }
    while (tempWebSessions.size > LAN_TEMP_WEB_SESSION_MAX_ACTIVE) {
        const first = tempWebSessions.keys().next().value;
        if (!first) break;
        tempWebSessions.delete(first);
    }
}

function createLanTempWebSession(plugin: any, now: number = tempWebSessionNow()): {token: string; durationSec: number} {
    pruneLanTempWebSessions(now);
    while (tempWebSessions.size >= LAN_TEMP_WEB_SESSION_MAX_ACTIVE) {
        const first = tempWebSessions.keys().next().value;
        if (!first) break;
        tempWebSessions.delete(first);
    }
    const durationSec = lanTempWebSessionDurationSec(plugin);
    const token = randomLanTempWebSessionToken();
    tempWebSessions.set(token, {
        pinTag: tempWebSessionPinTag(lanTempWebSharePin(plugin)),
        expiresAt: durationSec < 0 ? 0 : now + durationSec * 1000,
    });
    return {token, durationSec};
}

function validateLanTempWebSession(plugin: any, req: any, now: number = tempWebSessionNow()): {ok: boolean; token?: string} {
    const token = parseLanTempCookieHeader(req?.headers?.cookie)[LAN_TEMP_WEB_SESSION_COOKIE];
    if (!lanTempWebShareEnabled(plugin) || !lanTempWebSharePin(plugin)) {
        if (token) tempWebSessions.delete(token);
        return {ok: false};
    }
    if (!token) return {ok: false};
    const entry = tempWebSessions.get(token);
    if (!entry) return {ok: false};
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) {
        tempWebSessions.delete(token);
        return {ok: false};
    }
    if (entry.pinTag !== tempWebSessionPinTag(lanTempWebSharePin(plugin))) {
        tempWebSessions.delete(token);
        return {ok: false};
    }
    const durationSec = lanTempWebSessionDurationSec(plugin);
    entry.expiresAt = durationSec < 0 ? 0 : now + durationSec * 1000;
    return {ok: true, token};
}

function issueLanTempWebSessionCookie(plugin: any, req: any, res: any, created: {token: string; durationSec: number}): void {
    const path = lanTempWebSessionCookiePath(plugin);
    const cookie = buildLanTempWebSessionCookieHeader(created.token, path, created.durationSec, tempRequestIsSecure(req));
    appendLanTempSetCookieHeader(res, cookie);
}

/**
 * 网页互传 PIN / 会话鉴权：返回 null 表示通过；否则返回与 verifyLanTempPin 一致的错误对象。
 * - 显式提供 PIN 时仍按 verifyLanTempPin 校验（错误 PIN 不会因已有会话被放行）；
 * - 未提供 PIN 时，只有网页互传开启、当前 PIN 仍有效且 Cookie 会话未过期/未因改 PIN 失效才放行；
 * - 通过显式 PIN 且尚无有效会话时签发会话 Cookie（HttpOnly; SameSite=Lax；HTTPS 时加 Secure）。
 */
export function authorizeLanTempWebSharePin(plugin: any, req: any, res: any, providedRaw: unknown, remoteAddr: string): {status: number; error: string; pinRequired?: boolean} | null {
    const required = lanTempWebSharePin(plugin);
    if (!required) return null;
    const existing = validateLanTempWebSession(plugin, req);
    const provided = normalizeLanTempPin(providedRaw);
    if (!provided) {
        if (existing.ok) return null;
        return verifyLanTempPin(plugin, providedRaw, remoteAddr, "web");
    }
    const pinError = verifyLanTempPin(plugin, providedRaw, remoteAddr, "web");
    if (pinError) return pinError;
    if (existing.ok || !lanTempWebShareEnabled(plugin)) return null;
    issueLanTempWebSessionCookie(plugin, req, res, createLanTempWebSession(plugin));
    return null;
}

/** 清除全部网页互传浏览器会话与一次性登录令牌（设置页按钮 / 测试钩子）。 */
export function clearLanTempWebSessions(): void {
    tempWebSessions.clear();
    tempWebLoginTokens.clear();
}

function pruneLanTempWebLoginTokens(now: number): void {
    for (const [token, entry] of Array.from(tempWebLoginTokens.entries())) {
        if (entry.expiresAt <= now) tempWebLoginTokens.delete(token);
    }
    while (tempWebLoginTokens.size > LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE) {
        const first = tempWebLoginTokens.keys().next().value;
        if (!first) break;
        tempWebLoginTokens.delete(first);
    }
}

/**
 * 签发网页互传一次性登录令牌（参考 Syncthing tokenManager("logintokens", nil, 10s, 5)）：
 * 仅网页互传开启且需要 PIN 时签发；10 秒有效、最多 5 个、超出淘汰最早项；令牌不落盘、不写日志。
 */
export function issueLanTempWebLoginToken(plugin: any): string {
    if (!lanTempWebShareEnabled(plugin)) return "";
    const pin = lanTempWebSharePin(plugin);
    if (!pin) return "";
    const now = tempWebSessionNow();
    pruneLanTempWebLoginTokens(now);
    while (tempWebLoginTokens.size >= LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE) {
        const first = tempWebLoginTokens.keys().next().value;
        if (!first) break;
        tempWebLoginTokens.delete(first);
    }
    const token = randomLanTempWebSessionToken();
    tempWebLoginTokens.set(token, {expiresAt: now + LAN_TEMP_WEB_LOGIN_TOKEN_TTL_MS, pinTag: tempWebSessionPinTag(pin)});
    return token;
}

/**
 * 消费一次性登录令牌：无论后续校验是否通过都先删除（防重放）；需网页互传开启、PIN 未改且未过期。
 * 改 PIN/关闭网页互传后旧令牌因 pinTag/开关校验失败而无效。
 */
export function consumeLanTempWebLoginToken(plugin: any, rawToken: unknown): boolean {
    const token = String(rawToken ?? "").trim();
    if (!token) return false;
    const now = tempWebSessionNow();
    pruneLanTempWebLoginTokens(now);
    const entry = tempWebLoginTokens.get(token);
    if (!entry) return false;
    tempWebLoginTokens.delete(token);
    if (!lanTempWebShareEnabled(plugin)) return false;
    const pin = lanTempWebSharePin(plugin);
    if (!pin) return false;
    if (entry.expiresAt <= now) return false;
    return entry.pinTag === tempWebSessionPinTag(pin);
}

/** 把一次性登录令牌拼到网页互传地址上（保留其它查询参数与 hash，先移除旧 token）。 */
export function buildLanTempWebLoginUrl(baseUrl: string, token: string): string {
    const base = String(baseUrl || "").trim();
    const value = String(token || "").trim();
    if (!base || !value) return "";
    try {
        const u = new URL(base);
        u.searchParams.delete("token");
        u.searchParams.set("token", value);
        return u.toString();
    } catch {
        return "";
    }
}

/**
 * 网页互传「在浏览器打开」使用的地址：需要 PIN 时签发一次性免 PIN 登录令牌并拼到地址上；
 * 未开启、未设置 PIN 或令牌签发失败时回退普通地址（仍按原逻辑进入 PIN 页面）。
 */
export function createLanTempWebShareLoginUrl(plugin: any, baseUrl?: string): string {
    const base = String(baseUrl || lanTempWebShareUrl(plugin) || "").trim();
    if (!base || !lanTempWebShareEnabled(plugin) || !lanTempWebSharePin(plugin)) return base;
    const token = issueLanTempWebLoginToken(plugin);
    if (!token) return base;
    return buildLanTempWebLoginUrl(base, token) || base;
}

/**
 * 服务端处理 `?token=`：有效令牌消费后若尚无有效会话 Cookie 则签发会话；无效/重复/过期令牌仅返回 false，
 * 由调用方统一 307 重定向去掉地址栏 token（行为对齐 Syncthing magic token 中间件）。
 */
export function applyLanTempWebLoginToken(plugin: any, req: any, res: any, rawToken: unknown): boolean {
    if (!consumeLanTempWebLoginToken(plugin, rawToken)) return false;
    if (!lanTempWebShareEnabled(plugin) || !lanTempWebSharePin(plugin)) return false;
    const existing = validateLanTempWebSession(plugin, req);
    if (!existing.ok) issueLanTempWebSessionCookie(plugin, req, res, createLanTempWebSession(plugin));
    return true;
}

/** 诊断与设置页展示用的网页互传会话统计（不含 Cookie 值）。 */
export function getLanTempWebSessionStats(plugin?: any): {
    cookieName: string;
    path: string;
    durationSec: number;
    defaultDurationSec: number;
    noExpiry: boolean;
    activeSessions: number;
    maxActiveSessions: number;
    activeLoginTokens: number;
    maxLoginTokens: number;
    loginTokenTtlMs: number;
    webShareEnabled: boolean;
    pinRequired: boolean;
} {
    const now = tempWebSessionNow();
    pruneLanTempWebSessions(now);
    pruneLanTempWebLoginTokens(now);
    const durationSec = normalizeLanTempWebSessionDurationSec(configOf(plugin).lanTempWebSessionDurationSec);
    const webShareEnabled = lanTempWebShareEnabled(plugin);
    const pinRequired = !!lanTempWebSharePin(plugin);
    if (!webShareEnabled || !pinRequired) {
        tempWebSessions.clear();
        tempWebLoginTokens.clear();
    }
    return {
        cookieName: LAN_TEMP_WEB_SESSION_COOKIE,
        path: normalizeLanTempWebSessionCookiePath(configOf(plugin).lanTempWebSessionCookiePath),
        durationSec,
        defaultDurationSec: LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC,
        noExpiry: durationSec < 0,
        activeSessions: tempWebSessions.size,
        maxActiveSessions: LAN_TEMP_WEB_SESSION_MAX_ACTIVE,
        activeLoginTokens: tempWebLoginTokens.size,
        maxLoginTokens: LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE,
        loginTokenTtlMs: LAN_TEMP_WEB_LOGIN_TOKEN_TTL_MS,
        webShareEnabled,
        pinRequired,
    };
}

// ===== 接收历史（参考 LocalSend ReceiveHistoryEntry，持久化 localStorage） =====

const TEMP_HISTORY_MAX_LIMIT = 5000;

/** 规范化接收历史保留条数（参考 LocalSend c95a1893 调整历史上限；默认保持 500，范围 1~5000；0/非法/负数回退默认，避免意外清空历史）。 */
export function normalizeLanTempHistoryMax(raw: any): number {
    if (raw === undefined || raw === null || raw === "") return TEMP_HISTORY_MAX;
    const n = Number(raw);
    if (!Number.isFinite(n)) return TEMP_HISTORY_MAX;
    const i = Math.floor(n);
    if (i < 1) return TEMP_HISTORY_MAX;
    return Math.min(TEMP_HISTORY_MAX_LIMIT, i);
}

/** 按配置上限裁剪接收历史列表（纯函数，供读写与自检复用）。 */
export function sliceLanTempHistory<T>(list: T[], maxRaw?: any): T[] {
    if (!Array.isArray(list)) return [];
    return list.slice(0, normalizeLanTempHistoryMax(maxRaw));
}

function tempHistoryMaxFor(plugin?: any): number {
    return normalizeLanTempHistoryMax(plugin?.config?.lanTempHistoryMax);
}

function readTempHistory(plugin?: any): LanTempHistoryEntry[] {
    try {
        const raw = localStorage.getItem(TEMP_HISTORY_KEY) || "";
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return sliceLanTempHistory(parsed.filter(item => item && typeof item === "object" && String(item.id || "")).map(item => ({
            id: String(item.id),
            transferId: String(item.transferId || ""),
            fileName: String(item.fileName || ""),
            fileSize: Math.max(0, Number(item.fileSize) || 0),
            senderId: String(item.senderId || ""),
            senderName: normalizeLanRemoteAlias(item.senderName, "局域网设备"),
            message: sanitizeLanRemoteSingleLineText(item.message),
            path: String(item.path || ""),
            savedDir: String(item.savedDir || ""),
            timestamp: Math.max(0, Number(item.timestamp) || 0),
            sha256: item.sha256 ? String(item.sha256) : undefined,
            verified: item.verified === true,
            ...(item.isMessage === true ? {isMessage: true} : {}),
        })), tempHistoryMaxFor(plugin));
    } catch {
        return [];
    }
}

function writeTempHistory(list: LanTempHistoryEntry[], plugin?: any): void {
    try {
        localStorage.setItem(TEMP_HISTORY_KEY, JSON.stringify(sliceLanTempHistory(list, tempHistoryMaxFor(plugin))));
    } catch { /* 隐私模式/存储超限时忽略 */ }
}

export function listLanTempHistory(limit = 100, plugin?: any): LanTempHistoryEntry[] {
    const max = Math.max(0, Math.floor(Number(limit) || 0));
    return readTempHistory(plugin).slice(0, max || tempHistoryMaxFor(plugin));
}

export function removeLanTempHistoryEntry(id: string, plugin?: any): void {
    const key = String(id || "");
    if (!key) return;
    writeTempHistory(readTempHistory(plugin).filter(item => item.id !== key), plugin);
}

export function clearLanTempHistory(): void {
    try {
        localStorage.removeItem(TEMP_HISTORY_KEY);
    } catch { /* 忽略 */ }
}

function pushTempHistory(plugin: any, entry: Omit<LanTempHistoryEntry, "id">): void {
    if (!lanTempSaveHistoryEnabled(plugin)) return;
    const full: LanTempHistoryEntry = {
        id: "th" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        ...entry,
    };
    const list = readTempHistory(plugin);
    list.unshift(full);
    writeTempHistory(list, plugin);
}

/** 自检用：向接收历史追加一条最小记录并应用当前配置上限。 */
export function pushLanTempHistoryForTest(plugin: any, fileName: string): void {
    pushTempHistory(plugin, {
        transferId: "test-transfer",
        fileName: String(fileName || ""),
        fileSize: 1,
        senderId: "test-peer",
        senderName: "测试设备",
        message: "",
        path: `/tmp/${String(fileName || "")}`,
        savedDir: "/tmp",
        timestamp: Date.now(),
        verified: true,
    });
}

function recordTempHistory(plugin: any, state: LanTempIncomingState, file: LanTempSavedFile): void {
    pushTempHistory(plugin, {
        transferId: state.id,
        fileName: file.rel,
        fileSize: Math.max(0, Number(file.size) || 0),
        senderId: state.senderId,
        senderName: state.senderName || "局域网设备",
        message: state.message || "",
        path: file.path,
        savedDir: state.savedDir,
        timestamp: Date.now(),
        sha256: file.sha256,
        verified: file.verified === true,
    });
}

// ===== 收藏设备（参考 LocalSend FavoriteDevice + QuickSaveMode.paired） =====

function readTempFavorites(): LanTempFavoriteDevice[] {
    try {
        const raw = localStorage.getItem(TEMP_FAVORITES_KEY) || "";
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const seen = new Set<string>();
        const out: LanTempFavoriteDevice[] = [];
        for (const item of parsed) {
            const deviceId = String(item?.deviceId || "").trim();
            if (!deviceId || seen.has(deviceId)) continue;
            seen.add(deviceId);
            out.push({
                deviceId,
                senderId: String(item?.senderId || "").trim() || undefined,
                name: String(item?.name || "局域网设备").slice(0, 120),
                address: String(item?.address || ""),
                port: Math.max(0, Number(item?.port) || 0),
                tempToken: String(item?.tempToken || "").trim() || undefined,
                pinRequired: item?.pinRequired === true,
                protocol: item?.protocol === "localsend" ? "localsend" : undefined,
                tls: item?.tls === true || undefined,
                fingerprint: String(item?.fingerprint || "").trim() || undefined,
                version: String(item?.version || "").trim() || undefined,
                customAlias: item?.customAlias === true || undefined,
                lastSeen: Math.max(0, Number(item?.lastSeen) || 0),
                addedAt: Math.max(0, Number(item?.addedAt) || 0),
            });
            if (out.length >= TEMP_FAVORITES_MAX) break;
        }
        return out;
    } catch {
        return [];
    }
}

function writeTempFavorites(list: LanTempFavoriteDevice[]): void {
    try {
        localStorage.setItem(TEMP_FAVORITES_KEY, JSON.stringify(list.slice(0, TEMP_FAVORITES_MAX)));
    } catch { /* 忽略 */ }
}

export function listLanTempFavorites(): LanTempFavoriteDevice[] {
    return readTempFavorites();
}

/**
 * 发现确认设备后刷新收藏别名（参考 LocalSend RegisterDeviceAction + UpdateFavoriteAction）：
 * 仅更新已存在且未标记 customAlias 的收藏；按 deviceId 精确匹配，或按指纹兼容历史收藏记录；
 * 空别名、自定义别名、未收藏设备及同名别名均不写入。
 */
export function syncLanTempFavoriteAlias(deviceId: string, alias: string, fingerprint?: string): {updated: boolean; favorite?: LanTempFavoriteDevice} {
    const key = String(deviceId || "").trim();
    const fp = String(fingerprint || "").trim().toUpperCase();
    const name = normalizeLanRemoteAlias(alias);
    if ((!key && !fp) || !name) return {updated: false};
    const list = readTempFavorites();
    let changed = false;
    let matched: LanTempFavoriteDevice | undefined;
    const next = list.map(item => {
        const itemFp = String(item.fingerprint || "").trim().toUpperCase();
        const isMatch = (!!key && item.deviceId === key) || (!!fp && !!itemFp && itemFp === fp);
        if (!isMatch) return item;
        if (item.customAlias === true || item.name === name) {
            if (!matched) matched = item;
            return item;
        }
        changed = true;
        const updated = {...item, name};
        if (!matched) matched = updated;
        return updated;
    });
    if (!changed) return {updated: false, favorite: matched};
    writeTempFavorites(next);
    return {updated: true, favorite: matched};
}

setLanDiscoveryFavoriteAliasUpdater((deviceId, alias, fingerprint) => {
    syncLanTempFavoriteAlias(deviceId, alias, fingerprint);
});

export function isLanTempFavorite(id: string): boolean {
    const key = String(id || "").trim();
    if (!key) return false;
    return readTempFavorites().some(item => item.deviceId === key || (!!item.senderId && item.senderId === key));
}

export function addLanTempFavorite(input: LanTempFavoriteInput): LanTempFavoriteDevice[] {
    const deviceId = String(input?.deviceId || "").trim();
    const list = readTempFavorites();
    if (!deviceId) return list;
    const prev = list.find(item => item.deviceId === deviceId);
    const requestedCustom = input.customAlias === true;
    const keepCustomName = prev?.customAlias === true && !requestedCustom;
    const requestedName = String(input.name || "").trim().slice(0, 120);
    const name = keepCustomName ? prev!.name : (requestedName || prev?.name || "局域网设备");
    const item: LanTempFavoriteDevice = {
        deviceId,
        senderId: (input.senderId !== undefined ? String(input.senderId || "").trim() : "") || prev?.senderId || undefined,
        name,
        address: String(input.address || prev?.address || ""),
        port: Math.max(0, Number(input.port) || prev?.port || 0),
        tempToken: (input.tempToken !== undefined ? String(input.tempToken || "").trim() : "") || prev?.tempToken || undefined,
        pinRequired: input.pinRequired !== undefined ? input.pinRequired === true : prev?.pinRequired === true,
        protocol: input.protocol !== undefined ? (input.protocol === "localsend" ? "localsend" : undefined) : prev?.protocol,
        tls: input.tls !== undefined ? (input.tls === true || undefined) : prev?.tls,
        fingerprint: (input.fingerprint !== undefined ? String(input.fingerprint || "").trim() : "") || prev?.fingerprint || undefined,
        version: (input.version !== undefined ? String(input.version || "").trim() : "") || prev?.version || undefined,
        customAlias: (input.customAlias !== undefined ? requestedCustom : prev?.customAlias === true) || undefined,
        lastSeen: Math.max(0, Number(input.lastSeen) || prev?.lastSeen || 0) || Date.now(),
        addedAt: prev?.addedAt || Date.now(),
    };
    const next = [item, ...list.filter(f => f.deviceId !== deviceId)].slice(0, TEMP_FAVORITES_MAX);
    writeTempFavorites(next);
    return next;
}

export function removeLanTempFavorite(deviceId: string): LanTempFavoriteDevice[] {
    const key = String(deviceId || "").trim();
    const next = readTempFavorites().filter(item => item.deviceId !== key);
    writeTempFavorites(next);
    return next;
}

export function clearLanTempFavorites(): void {
    try {
        localStorage.removeItem(TEMP_FAVORITES_KEY);
    } catch { /* 忽略 */ }
}

export interface LanTempFavoriteDraftValidation {
    ok: boolean;
    error?: string;
    field?: "name" | "address" | "port" | "token";
    name?: string;
    address?: string;
    port?: number;
    token?: string;
}

/** 校验收藏设备编辑草稿（参考 LocalSend FavoriteEditDialog 校验：名称/地址/端口）。 */
export function validateLanTempFavoriteDraft(raw: {name?: string; address?: string; port?: number | string; token?: string}, opts?: {requireName?: boolean}): LanTempFavoriteDraftValidation {
    const name = String(raw?.name ?? "").trim();
    if (opts?.requireName && !name) return {ok: false, error: "名称不能为空", field: "name"};
    if (name.length > 120) return {ok: false, error: "名称不能超过 120 个字符", field: "name"};
    const address = String(raw?.address ?? "").trim();
    if (!address) return {ok: false, error: "地址不能为空", field: "address"};
    if (address.length > 255 || /[\s/?#@]/.test(address)) return {ok: false, error: "地址格式无效：只填写 IP 或主机名，不要包含协议、路径或空格", field: "address"};
    const portText = String(raw?.port ?? "").trim();
    if (!/^\d{1,5}$/.test(portText)) return {ok: false, error: "端口需为 1–65535 的整数", field: "port"};
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return {ok: false, error: "端口需为 1–65535 的整数", field: "port"};
    const token = String(raw?.token ?? "").trim();
    if (token.length > 200 || /[\r\n]/.test(token)) return {ok: false, error: "临时令牌格式无效", field: "token"};
    return {ok: true, name, address, port, token};
}

/**
 * 解析收藏设备新增时输入的地址/端口/令牌，兼容：
 * - syfe-temp://host:port?token=… / syfe-lan://…
 * - http(s)://host[:port][?token=…]（LocalSend 地址）
 * - host:port（方括号 IPv6 亦可）
 * - 裸 IP/主机名（使用端口输入框）
 */
export function normalizeLanTempFavoriteTarget(rawAddress: string, rawPort?: number | string, rawToken?: string): {ok: boolean; error?: string; field?: "address" | "port" | "token"; address?: string; port?: number; token?: string; scheme?: "" | "http" | "https"} {
    const raw = String(rawAddress ?? "").trim();
    const tokenInput = String(rawToken ?? "").trim();
    if (!raw) return {ok: false, error: "地址或连接码不能为空", field: "address"};
    const stripBrackets = (host: string): string => String(host || "").replace(/^\[(.*)\]$/, "$1");
    let address = "";
    let portText = String(rawPort ?? "").trim();
    let token = tokenInput;
    let scheme: "" | "http" | "https" = "";
    try {
        if (/^syfe-(?:temp|lan):\/\//i.test(raw)) {
            const conn = parseLanTempConnectionString(raw, tokenInput);
            if (!conn) return {ok: false, error: "连接码格式无效", field: "address"};
            const url = new URL(conn.baseUrl);
            address = stripBrackets(url.hostname);
            portText = url.port || "39099";
            token = String(conn.token || "").trim();
            if (!token) return {ok: false, error: "连接码缺少临时令牌，请复制完整连接码", field: "token"};
            scheme = "http";
        } else if (/^https?:\/\//i.test(raw)) {
            const url = new URL(raw);
            if (!url.hostname) return {ok: false, error: "地址格式无效", field: "address"};
            address = stripBrackets(url.hostname);
            portText = url.port || (portText || String(LOCALSEND_DEFAULT_PORT));
            token = token || String(url.searchParams.get("token") || url.searchParams.get("tempToken") || "").trim();
            scheme = url.protocol === "https:" ? "https" : "http";
        } else if (/^(?:\[[0-9a-fA-F:.]+\]|[^:\s/?#]+):\d{1,5}$/.test(raw)) {
            const url = new URL("http://" + raw);
            address = stripBrackets(url.hostname);
            portText = url.port;
            scheme = "";
        } else {
            address = raw;
            if (!portText) portText = "39099";
            scheme = "";
        }
    } catch {
        return {ok: false, error: "地址或连接码格式无效", field: "address"};
    }
    const checked = validateLanTempFavoriteDraft({name: "", address, port: portText, token});
    if (!checked.ok) return {ok: false, error: checked.error, field: (checked.field === "name" ? "address" : checked.field)};
    return {ok: true, address: checked.address, port: checked.port, token: checked.token || "", scheme};
}

/** 编辑已收藏设备（参考 LocalSend FavoriteEditDialog：改过名称后标记 customAlias，后续自动发现不再覆盖别名）。 */
export function editLanTempFavorite(deviceId: string, draft: {name?: string; address?: string; port?: number | string}): {ok: boolean; error?: string; favorite?: LanTempFavoriteDevice; customAlias?: boolean} {
    const key = String(deviceId || "").trim();
    const list = readTempFavorites();
    const prev = list.find(item => item.deviceId === key);
    if (!prev) return {ok: false, error: "收藏设备不存在"};
    const checked = validateLanTempFavoriteDraft({
        name: draft?.name,
        address: draft?.address ?? prev.address,
        port: draft?.port ?? prev.port,
        token: prev.tempToken,
    }, {requireName: true});
    if (!checked.ok) return {ok: false, error: checked.error || "收藏信息无效"};
    const name = String(checked.name || "");
    const customAlias = prev.customAlias === true || name !== prev.name;
    const next = addLanTempFavorite({
        ...prev,
        name,
        address: String(checked.address || ""),
        port: Number(checked.port) || 0,
        customAlias,
        lastSeen: prev.lastSeen || Date.now(),
    });
    return {ok: true, favorite: next.find(item => item.deviceId === key), customAlias};
}

/** 把网页/浏览器 User-Agent 解析为可读设备信息（对齐 LocalSend UserAgentAnalyzer + parseDeviceInfoFromUserAgent）。 */
export function parseLanTempUserAgentDeviceInfo(ua: string | null | undefined): string {
    if (ua == null) return "Unknown";
    const raw = String(ua);
    let browser: string | null = null;
    if (raw.includes("Firefox")) browser = "Firefox";
    else if (raw.includes("Chrome")) browser = "Chrome";
    else if (raw.includes("Safari")) browser = "Safari";
    else if (raw.includes("Opera") || raw.includes("OPR")) browser = "Opera";
    else if (raw.includes("Edg")) browser = "Edge";
    else if (raw.includes("MSIE") || raw.includes("Trident")) browser = "Internet Explorer";
    else if (raw.includes("insomnia")) browser = "Insomnia";
    let os: string | null = null;
    if (raw.includes("Win")) os = "Windows";
    else if (raw.includes("Android")) os = "Android";
    else if (raw.includes("Macintosh")) os = "macOS";
    else if (/iPhone|iPad|iPod/.test(raw)) os = "iOS";
    else if (raw.includes("X11")) os = "Linux";
    if (browser && os) return `${browser} (${os})`;
    if (browser) return browser;
    if (os) return os;
    return "Unknown";
}

// ===== 共享下载（参考 LocalSend v2.2 Download API：prepare-download / download） =====
// 用户在临时传送对话框显式「开始共享下载」后才在 /v2/info 中声明 download:true 并广播；
// 会话按客户端 IP 绑定，未共享或会话不匹配时返回 403；关窗/停止共享/修改文件列表即失效。

export interface LanTempDownloadFileView {
    id: string;
    fileName: string;
    size: number;
    fileType: string;
    sha256?: string;
    mtimeMs?: number;
    mtimeNs?: string;
    /** 共享文件的访问时间（仅桌面端本机路径扫描可得；LocalSend metadata.accessed） */
    atimeMs?: number;
    atimeNs?: string;
    /** 单文本文件共享时内联的文本预览（参考 LocalSend buildWebDownloadState / createMessagePreview，≤16 KiB） */
    preview?: string;
}

export interface LanTempWebDownloadRequestView {
    id: string;
    ip: string;
    deviceInfo: string;
    createdAt: number;
    acceptedAt: number;
    status: "pending" | "accepted" | "declined" | "expired";
}

export interface LanTempDownloadShareSnapshot {
    startedAt: number;
    fileCount: number;
    totalBytes: number;
    pinRequired: boolean;
    /** 等待本机确认的共享下载请求数（参考 LocalSend WebDownloadState pending） */
    pendingDownloads?: number;
    acceptedDownloads?: number;
    autoAcceptDownloads?: boolean;
}

interface LanTempWebDownloadRequestInternal extends LanTempWebDownloadRequestView {
    waiters: Set<(accepted: boolean) => void>;
}

interface LanTempDownloadShareInternal {
    startedAt: number;
    totalBytes: number;
    pinRequired: boolean;
    files: Array<LanTempDownloadFileView & {absPath: string; mtimeMs: number; atimeMs?: number; mtimeNs?: string; atimeNs?: string}>;
    /** 开始共享时每个选中桌面路径的真实根；读取分块前复核，移动端共享存储为空（参考 Syncthing os.Root 根约束） */
    allowedRoots: string[];
}

interface LanTempDownloadSession {
    ip: string;
    acceptedAt: number;
}

interface LanTempDownloadRuntime {
    share: LanTempDownloadShareInternal | null;
    sessions: Map<string, LanTempDownloadSession>;
    requests: Map<string, LanTempWebDownloadRequestInternal>;
    seq: number;
    autoAccept?: boolean;
}

function sharedDownloadRuntime(): LanTempDownloadRuntime {
    try {
        const w = globalThis as any;
        if (!w.__syfeLanTempDownloadShare || typeof w.__syfeLanTempDownloadShare !== "object") {
            w.__syfeLanTempDownloadShare = {share: null, sessions: new Map(), requests: new Map(), seq: 0, autoAccept: false};
        }
        if (!(w.__syfeLanTempDownloadShare.sessions instanceof Map)) w.__syfeLanTempDownloadShare.sessions = new Map();
        if (!(w.__syfeLanTempDownloadShare.requests instanceof Map)) w.__syfeLanTempDownloadShare.requests = new Map();
        return w.__syfeLanTempDownloadShare as LanTempDownloadRuntime;
    } catch {
        return {share: null, sessions: new Map(), requests: new Map(), seq: 0, autoAccept: false};
    }
}

function settleWebDownloadRequest(rt: LanTempDownloadRuntime, id: string, accepted: boolean, remove = false): boolean {
    const req = rt.requests.get(String(id || ""));
    if (!req) return false;
    if (req.status !== "pending") return req.status === "accepted";
    req.status = accepted ? "accepted" : "declined";
    req.acceptedAt = accepted ? Date.now() : 0;
    if (accepted) {
        rt.sessions.set(req.id, {ip: req.ip, acceptedAt: req.acceptedAt});
    } else {
        rt.sessions.delete(req.id);
    }
    for (const waiter of [...req.waiters]) {
        try { waiter(accepted); } catch { /* 忽略等待方异常 */ }
    }
    req.waiters.clear();
    if (!accepted && remove) rt.requests.delete(req.id);
    return true;
}

function clearWebDownloadRequests(rt: LanTempDownloadRuntime): void {
    for (const id of [...rt.requests.keys()]) settleWebDownloadRequest(rt, id, false, true);
    rt.requests.clear();
    rt.sessions.clear();
}

function downloadShareSnapshot(rt: LanTempDownloadRuntime): LanTempDownloadShareSnapshot | null {
    const share = rt.share;
    if (!share) return null;
    let pendingDownloads = 0;
    let acceptedDownloads = 0;
    for (const req of rt.requests.values()) {
        if (req.status === "pending") pendingDownloads++;
        else if (req.status === "accepted") acceptedDownloads++;
    }
    return {
        startedAt: share.startedAt,
        fileCount: share.files.length,
        totalBytes: share.totalBytes,
        pinRequired: share.pinRequired,
        pendingDownloads,
        acceptedDownloads,
        autoAcceptDownloads: rt.autoAccept === true,
    };
}

export function isLanTempDownloadShareActive(): boolean {
    return !!sharedDownloadRuntime().share;
}

export function getLanTempDownloadShareSnapshot(plugin?: any): LanTempDownloadShareSnapshot | null {
    const rt = sharedDownloadRuntime();
    const snap = downloadShareSnapshot(rt);
    if (snap && plugin) {
        snap.autoAcceptDownloads = lanTempWebShareDownloadAutoAcceptEnabled(plugin);
        snap.pinRequired = lanTempWebSharePinRequired(plugin);
    }
    return snap;
}

/** 当前共享下载的浏览器/客户端请求列表（含已接受；参考 LocalSend webDownloadState.sessions）。 */
export function listLanTempWebDownloadRequests(): LanTempWebDownloadRequestView[] {
    const rt = sharedDownloadRuntime();
    pruneLocalSendDownloadSessions(rt);
    return [...rt.requests.values()]
        .map(({waiters: _w, ...view}) => ({...view}))
        .sort((a, b) => b.createdAt - a.createdAt);
}

/** 接受共享下载请求（参考 LocalSend acceptWebDownloadRequest）；返回该请求视图。 */
export function acceptLanTempWebDownloadRequest(id: string, plugin?: any): LanTempWebDownloadRequestView | null {
    const rt = sharedDownloadRuntime();
    const req = rt.requests.get(String(id || ""));
    if (!req) return null;
    if (req.status === "pending") {
        settleWebDownloadRequest(rt, req.id, true);
        recordLanVerbose("server", `已接受共享下载请求：${req.deviceInfo || req.ip}`, {from: req.ip, sessionId: req.id});
        try { plugin?.emit?.("syfe:lan-temp-changed", {id: req.id, status: "accepted"}); } catch { /* 忽略 */ }
        try { window.dispatchEvent(new CustomEvent("syfe:lan-temp-changed", {detail: {id: req.id, status: "accepted"}})); } catch { /* 忽略 */ }
    }
    const {waiters: _w, ...view} = req;
    return {...view};
}

/** 拒绝共享下载请求（参考 LocalSend declineWebDownloadRequest）；返回是否命中待确认请求。 */
export function declineLanTempWebDownloadRequest(id: string, plugin?: any): boolean {
    const rt = sharedDownloadRuntime();
    const req = rt.requests.get(String(id || ""));
    if (!req || req.status !== "pending") return false;
    settleWebDownloadRequest(rt, req.id, false, true);
    recordLanVerbose("server", `已拒绝共享下载请求：${req.deviceInfo || req.ip}`, {from: req.ip, sessionId: req.id});
    try { plugin?.emit?.("syfe:lan-temp-changed", {id: req.id, status: "declined"}); } catch { /* 忽略 */ }
    try { window.dispatchEvent(new CustomEvent("syfe:lan-temp-changed", {detail: {id: req.id, status: "declined"}})); } catch { /* 忽略 */ }
    return true;
}

/** LocalSend createMessagePreview：单文本文件 ≤16 KiB 严格 UTF-8 解码为内联预览；超限、非法 UTF-8 或含 NUL 返回 null（参考 web_download_preview_test）。 */
export function buildLanTempDownloadTextPreview(bytes: Uint8Array | ArrayBuffer | null | undefined): string | null {
    if (!bytes) return null;
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (view.byteLength > LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES) return null;
    if (view.byteLength === 0) return "";
    try {
        const text = new TextDecoder("utf-8", {fatal: true}).decode(view);
        return text.includes("\0") ? null : text;
    } catch {
        return null;
    }
}

/** 仅当整次共享只有一个文本文件时附带内联预览（多文件共享不带 preview；参考 LocalSend buildWebDownloadState）。 */
export function shouldLanTempEmbedDownloadPreview(fileCount: number, fileType: string): boolean {
    return fileCount === 1 && /^text\//i.test(String(fileType || ""));
}

/** 读取单文本共享文件前 ≤16 KiB 作为预览；不可读、非桌面端或读取失败时静默省略预览，不影响共享/下载。 */
async function readLanTempDownloadSharePreview(absPath: string, size: number): Promise<string | null> {
    if (!Number.isFinite(size) || size < 0 || size > LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES) return null;
    try {
        const {fs} = readNodeFs();
        const fh = await fs.promises.open(absPath, "r");
        try {
            const buf = new Uint8Array(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES + 1);
            const res = await fh.read(buf, 0, buf.byteLength, 0);
            const n = Math.max(0, Number(res?.bytesRead) || 0);
            if (n > LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES) return null;
            return buildLanTempDownloadTextPreview(buf.subarray(0, n));
        } finally {
            try { await fh.close(); } catch { /* 忽略关闭失败 */ }
        }
    } catch {
        return null;
    }
}

export interface LanTempDownloadShareScanOptions {
    onProgress?: (p: LanTempSendProgress) => void;
    signal?: AbortSignal;
}

/** 开始共享下载：扫描选中的文件/文件夹并快照文件清单，清空旧下载会话。0.6.677 支持扫描进度与取消（取消时保留旧共享状态）。 */
export async function startLanTempDownloadShare(plugin: any, paths: string[], opts?: LanTempDownloadShareScanOptions): Promise<LanTempDownloadShareSnapshot> {
    const cleanPaths = (Array.isArray(paths) ? paths : []).map(p => String(p || "").trim()).filter(Boolean);
    if (!cleanPaths.length) throw new Error("请先选择要共享下载的文件或文件夹");
    checkAbort(opts?.signal);
    const allowedRoots = lanTempBuildShareAllowedRoots(cleanPaths);
    const scanned = await scanTempSendPaths(cleanPaths, opts?.onProgress, opts?.signal);
    checkAbort(opts?.signal);
    const files: Array<LanTempDownloadFileView & {absPath: string; mtimeMs: number; atimeMs?: number; mtimeNs?: string; atimeNs?: string}> = scanned.map((item, i) => ({
        id: `d${i}`,
        fileName: item.rel,
        size: Math.max(0, Number(item.size) || 0),
        fileType: guessLocalSendFileType(item.rel),
        absPath: item.absPath,
        mtimeMs: Math.max(0, Number(item.mtimeMs) || Date.now()),
        ...(item.mtimeNs ? {mtimeNs: item.mtimeNs} : {}),
        ...(Number.isFinite(Number(item.atimeMs)) && Number(item.atimeMs) > 0 ? {atimeMs: Number(item.atimeMs)} : {}),
        ...(item.atimeNs ? {atimeNs: item.atimeNs} : {}),
    }));
    if (!files.length) throw new Error("选中的路径中没有可共享的文件");
    if (files.length > LAN_TEMP_MAX_FILES) throw new Error(`共享文件数超过上限（最多 ${LAN_TEMP_MAX_FILES} 个）`);
    const totalBytes = files.reduce((sum, item) => sum + item.size, 0);
    if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) throw new Error("共享文件总量超过 16GB 上限");
    if (allowedRoots.length) {
        for (const file of files) {
            try {
                lanTempAssertShareFileReadable(allowedRoots, file.absPath, file.fileName);
            } catch (e: any) {
                if (e?.code === "ENOENT") throw new Error(`共享文件不存在: ${file.fileName}`);
                throw new Error(`共享文件路径越出共享根或已变为符号链接: ${file.fileName}`);
            }
        }
    }
    if (files.length === 1 && shouldLanTempEmbedDownloadPreview(files.length, files[0].fileType)) {
        let previewSafe = true;
        if (allowedRoots.length) {
            try { lanTempAssertShareFileReadable(allowedRoots, files[0].absPath, files[0].fileName); } catch { previewSafe = false; }
        }
        const preview = previewSafe ? await readLanTempDownloadSharePreview(files[0].absPath, files[0].size) : null;
        if (preview !== null) files[0].preview = preview;
    }
    // 扫描/预览期间可能已取消：取消后不得改写当前共享状态，返回中止错误让调用方提示已取消。
    checkAbort(opts?.signal);
    const rt = sharedDownloadRuntime();
    clearWebDownloadRequests(rt);
    rt.autoAccept = lanTempWebShareDownloadAutoAcceptEnabled(plugin);
    rt.share = {
        startedAt: Date.now(),
        totalBytes,
        pinRequired: lanTempWebSharePinRequired(plugin),
        files,
        allowedRoots,
    };
    recordLanVerbose("server", `开始共享下载：${files.length} 个文件`, {totalBytes, pinRequired: rt.share.pinRequired, autoAcceptDownloads: rt.autoAccept});
    return downloadShareSnapshot(rt)!;
}

export function stopLanTempDownloadShare(): void {
    const rt = sharedDownloadRuntime();
    if (!rt.share) {
        clearWebDownloadRequests(rt);
        return;
    }
    rt.share = null;
    rt.autoAccept = false;
    clearWebDownloadRequests(rt);
    recordLanVerbose("server", "已停止共享下载");
}

/** 测试/清理用：清空共享下载状态与会话。 */
export function resetLanTempDownloadShareForTest(): void {
    const rt = sharedDownloadRuntime();
    rt.share = null;
    rt.autoAccept = false;
    clearWebDownloadRequests(rt);
    rt.seq = 0;
}

/** 规范化 SHA-256 文本：合法 64 位十六进制返回小写；空值返回 ""；非法返回 null。 */
export function normalizeLanTempSha256(raw: unknown): string | null {
    const s = String(raw ?? "").trim().toLowerCase();
    if (!s) return "";
    return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

// ===== 增量 SHA-256（参考 LocalSend 校验和 opt-in：桌面端用 Node crypto，移动端无 Node 时用纯 JS 实现） =====

const TEMP_SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function tempRotr(x: number, n: number): number {
    return ((x >>> n) | (x << (32 - n))) >>> 0;
}

class TempPureSha256 {
    private h = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    private w = new Uint32Array(64);
    private buf = new Uint8Array(64);
    private bufLen = 0;
    private total = 0;

    update(data: Uint8Array): void {
        if (!data || !data.length) return;
        this.total += data.length;
        let pos = 0;
        if (this.bufLen > 0) {
            const need = 64 - this.bufLen;
            if (data.length < need) {
                this.buf.set(data, this.bufLen);
                this.bufLen += data.length;
                return;
            }
            this.buf.set(data.subarray(0, need), this.bufLen);
            this.compress(this.buf, 0);
            this.bufLen = 0;
            pos = need;
        }
        while (pos + 64 <= data.length) {
            this.compress(data, pos);
            pos += 64;
        }
        if (pos < data.length) {
            this.buf.set(data.subarray(pos), 0);
            this.bufLen = data.length - pos;
        }
    }

    private compress(block: Uint8Array, off: number): void {
        const w = this.w;
        for (let i = 0; i < 16; i++) {
            const j = off + i * 4;
            w[i] = (((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0);
        }
        for (let i = 16; i < 64; i++) {
            const x = w[i - 15];
            const y = w[i - 2];
            const s0 = (tempRotr(x, 7) ^ tempRotr(x, 18) ^ (x >>> 3)) >>> 0;
            const s1 = (tempRotr(y, 17) ^ tempRotr(y, 19) ^ (y >>> 10)) >>> 0;
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = this.h[0], b = this.h[1], c = this.h[2], d = this.h[3];
        let e = this.h[4], f = this.h[5], g = this.h[6], h = this.h[7];
        for (let i = 0; i < 64; i++) {
            const s1 = (tempRotr(e, 6) ^ tempRotr(e, 11) ^ tempRotr(e, 25)) >>> 0;
            const ch = ((e & f) ^ (~e & g)) >>> 0;
            const t1 = (h + s1 + ch + TEMP_SHA256_K[i] + w[i]) >>> 0;
            const s0 = (tempRotr(a, 2) ^ tempRotr(a, 13) ^ tempRotr(a, 22)) >>> 0;
            const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
            const t2 = (s0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        this.h[0] = (this.h[0] + a) >>> 0;
        this.h[1] = (this.h[1] + b) >>> 0;
        this.h[2] = (this.h[2] + c) >>> 0;
        this.h[3] = (this.h[3] + d) >>> 0;
        this.h[4] = (this.h[4] + e) >>> 0;
        this.h[5] = (this.h[5] + f) >>> 0;
        this.h[6] = (this.h[6] + g) >>> 0;
        this.h[7] = (this.h[7] + h) >>> 0;
    }

    hex(): string {
        const totalBits = this.total * 8;
        const hi = Math.floor(totalBits / 0x100000000) >>> 0;
        const lo = (totalBits % 0x100000000) >>> 0;
        const padLen = this.bufLen < 56 ? 64 : 128;
        const pad = new Uint8Array(padLen);
        pad.set(this.buf.subarray(0, this.bufLen), 0);
        pad[this.bufLen] = 0x80;
        const view = new DataView(pad.buffer);
        view.setUint32(padLen - 8, hi, false);
        view.setUint32(padLen - 4, lo, false);
        for (let off = 0; off < padLen; off += 64) this.compress(pad, off);
        return Array.from(this.h).map(x => x.toString(16).padStart(8, "0")).join("");
    }
}

function createTempSha256(): {update(data: Uint8Array): void; hex(): string} {
    const req = getNativeRequire();
    if (req) {
        try {
            const crypto = req("crypto");
            const h = crypto.createHash("sha256");
            let done = "";
            return {
                update(data: Uint8Array) {
                    if (!done && data && data.length) h.update(Buffer.from(data));
                },
                hex() {
                    if (!done) done = h.digest("hex");
                    return done;
                },
            };
        } catch { /* 回退纯 JS */ }
    }
    return new TempPureSha256();
}

/** 测试/诊断：计算字节串 SHA-256（pure=true 强制使用移动端同款纯 JS 实现）。 */
export function lanTempSha256HexForTest(input: string | Uint8Array, pure = false): string {
    const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
    const h = pure ? new TempPureSha256() : createTempSha256();
    h.update(bytes);
    return h.hex();
}

/**
 * 把目录路径解析为实际落盘位置（参考 LocalSend 1e15f5cd：Downloads 可能是符号链接，例如 macOS 沙盒下载目录）。
 * 路径尚不存在、无权限或没有 Node fs 时保持原路径；shared:// 共享目录不解析。
 */
function resolveLanTempActualPathWithFs(raw: string, fsMod: any): string {
    const p = String(raw || "");
    if (!p || isSharedStoragePath(p) || !fsMod) return p;
    try {
        if (typeof fsMod.realpathSync?.native === "function") {
            const actual = fsMod.realpathSync.native(p);
            return actual ? String(actual) : p;
        }
        if (typeof fsMod.realpathSync === "function") {
            const actual = fsMod.realpathSync(p);
            return actual ? String(actual) : p;
        }
    } catch { /* 路径不存在/权限不足时保持平台给出的路径 */ }
    return p;
}

/** 解析接收目录的实际路径（供界面“实际接收目录”与保存历史展示；可注入 fs 用于跨端纯逻辑测试）。 */
export function resolveLanTempReceiveActualPath(raw: string, fsOverride?: any): string {
    const p = String(raw || "");
    if (!p || isSharedStoragePath(p)) return p;
    if (fsOverride !== undefined) return resolveLanTempActualPathWithFs(p, fsOverride);
    const req = getNativeRequire();
    if (!req) return p;
    let fsMod: any = null;
    try { fsMod = req("fs"); } catch { /* 忽略 */ }
    return resolveLanTempActualPathWithFs(p, fsMod);
}

/** 默认接收目录：电脑端系统下载目录，移动端共享目录的下载目录（shared://Download）。 */
export function defaultLanTempReceiveDir(): string {
    if (isMobileFrontend()) return LAN_TEMP_DEFAULT_MOBILE_DIR;
    const req = getNativeRequire();
    if (req) {
        try {
            const electron = req("electron");
            const downloads = electron?.app?.getPath?.("downloads");
            if (downloads) return resolveLanTempReceiveActualPath(String(downloads));
        } catch { /* 回退到 os.homedir()/Downloads */ }
        try {
            const os = req("os");
            const pathMod = req("path");
            const home = String(os?.homedir?.() || "");
            if (home) return resolveLanTempReceiveActualPath(pathMod.join(home, LAN_TEMP_DEFAULT_DESKTOP_DIR));
        } catch { /* 回退到工作空间 */ }
    }
    const ws = getWorkspacePath();
    if (ws) return resolveLanTempReceiveActualPath(ws.replace(/[\\/]+$/, "") + "/Downloads");
    return LAN_TEMP_DEFAULT_MOBILE_DIR;
}

/** 解析后的接收目录：留空用系统默认；可填 /data/...、系统绝对路径或移动端 shared://...。 */
export function resolveLanTempReceiveDir(plugin: any): string {
    const raw = String(configOf(plugin).lanTempReceiveDir || "").trim();
    if (!raw) return defaultLanTempReceiveDir();
    if (isSharedStoragePath(raw)) return raw;
    if (isMobileFrontend()) return raw;
    let abs = raw;
    if (/^\/data(\/|$)/i.test(raw)) abs = toSystemPath(raw, getWorkspacePath());
    const req = getNativeRequire();
    if (req) {
        try {
            const pathMod = req("path");
            if (!pathMod.isAbsolute(abs)) abs = pathMod.join(getWorkspacePath(), abs);
            abs = pathMod.normalize(abs);
        } catch { /* 保持原样 */ }
    }
    return resolveLanTempReceiveActualPath(abs);
}

export function lanTempReceiveSupported(): boolean {
    // 桌面端由本机 Node HTTP 服务接收；移动端没有 Node,通过已配对的设备隧道
    // (agent WebSocket)把对端的临时传送请求转过来,文件落到共享文件夹下载目录。
    return !!getNativeRequire() || (isMobileFrontend() && isSharedStorageBridgeAvailable());
}

/** 当前设备可展示给附近发送端的临时传送连接码。 */
export function lanTempConnectionString(plugin: any): string {
    if (!getNativeRequire() && isMobileFrontend()) {
        // 移动端不直接监听端口,由电脑端服务端转发;没有可粘贴的 IP 连接码
        return "";
    }
    const port = Number(configOf(plugin).lanSyncPort) || 39099;
    const token = String(configOf(plugin).lanTempToken || "").trim();
    const ip = lanLocalIPv4(plugin)[0] || "";
    if (!port || !token || !ip) return "";
    return `syfe-temp://${ip}:${port}?token=${encodeURIComponent(token)}`;
}

export function parseLanTempConnectionString(text: string, fallbackToken = ""): LanTempConnection | null {
    let value = String(text || "").trim();
    if (!value) return null;
    value = value.replace(/^syfe-(?:temp|lan):\/\//i, "http://");
    if (!/^https?:\/\//i.test(value)) {
        if (!/^[^\s/]+:\d+/.test(value)) return null;
        value = "http://" + value;
    }
    try {
        const url = new URL(value);
        const host = url.hostname;
        const port = url.port || "39099";
        if (!host) return null;
        const token = url.searchParams.get("token") || url.searchParams.get("tempToken") || fallbackToken.trim();
        return {baseUrl: `http://${host}:${port}`, token};
    } catch {
        return null;
    }
}

function readNodeFs(): {fs: any; path: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("临时文件传送需要思源桌面端");
    return {fs: req("fs"), path: req("path")};
}

// 参考 LocalSend util/filename.rs：Windows/FAT 通用非法字符、尾部 . / 空格折叠为 "_"、
// Windows 保留设备名前缀加 "_"、按 UTF-8 字节 255 截断、空名/相对名回退 "untitled"。
// 控制字符按 Unicode Cc 处理（C0 U+0000–001F、DEL U+007F、C1 U+0080–009F），与 Rust char::is_control() 一致。
const LAN_TEMP_MAX_NAME_BYTES = 255;
const LAN_TEMP_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const LAN_TEMP_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** 是否包含 Unicode Cc 控制字符（含 C1 U+0080–009F，参考 LocalSend filename.rs is_control）。 */
export function hasLanTempControlChar(raw: unknown): boolean {
    return LAN_TEMP_CONTROL_CHAR_RE.test(String(raw ?? ""));
}

function truncateTempUtf8Bytes(value: string, maxBytes: number): string {
    if (tempUtf8ByteLength(value) <= maxBytes) return value;
    let out = "";
    let bytes = 0;
    for (const ch of value) {
        const b = tempUtf8ByteLength(ch);
        if (bytes + b > maxBytes) break;
        out += ch;
        bytes += b;
    }
    return out;
}

/** 单段文件名清理（保留多级目录结构；路径穿越由 cleanTempRel 先行拒绝）。 */
export function sanitizeLanTempRelSegment(raw: string): string {
    let name = String(raw ?? "").normalize("NFC")
        .replace(/[<>:"|?*\u0000-\u001f\u007f-\u009f]/g, "_")
        .trim();
    if (!name) return "untitled";
    name = name.replace(/[. ]+$/g, "_");
    const stem = name.split(".")[0] || name;
    if (LAN_TEMP_RESERVED_DEVICE_RE.test(stem)) name = "_" + name;
    name = truncateTempUtf8Bytes(name, LAN_TEMP_MAX_NAME_BYTES);
    // 截断可能恰好切在 . 或空格之后，再折叠一次
    name = name.replace(/[. ]+$/g, "_");
    name = truncateTempUtf8Bytes(name, LAN_TEMP_MAX_NAME_BYTES);
    if (!name || name === "." || name === "..") return "untitled";
    return name;
}

export function sanitizeLanTempRelPath(input: string): string {
    const raw = String(input || "").trim();
    if (!raw || raw.length > 1024) throw new Error("文件名无效");
    // 参考 LocalSend adc7e51a：绝对路径、盘符与 UNC 名直接拒绝，不再静默去掉前导分隔符。
    if (/^[\\/]/.test(raw) || /^[A-Za-z]:/.test(raw)) throw new Error(`路径非法: ${raw}`);
    let rel = raw.replace(/\\/g, "/");
    while (rel.startsWith("./")) rel = rel.slice(2);
    if (!rel || rel.length > 1024) throw new Error("文件名无效");
    const parts = rel.split("/");
    for (const p of parts) {
        if (!p || p === "." || p === "..") throw new Error(`路径非法: ${rel}`);
    }
    return parts.map(sanitizeLanTempRelSegment).join("/");
}

/** 参考 LocalSend 58955fd5：协议与界面使用的远端文件名先归一为 NFC，再按字符数限制长度，避免分解字符在 Windows 上显示为拆开的字母。 */
export function normalizeLanTempWireFileName(raw: string, maxLen = 1024): string {
    const cap = Math.max(1, Math.floor(Number(maxLen) || 1024));
    return String(raw ?? "").normalize("NFC").slice(0, cap);
}

export type LanTempReceiveShortcutAction = "accept" | "reject" | null;

export interface LanTempReceiveShortcutInput {
    key?: string;
    defaultPrevented?: boolean;
    isComposing?: boolean;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    activeTab?: string;
    confirmDialogOpen?: boolean;
    hasPending?: boolean;
    targetTag?: string;
    targetEditable?: boolean;
    targetInteractive?: boolean;
}

/**
 * 接收页待确认快捷键判定（参考 LocalSend c72d1b63）：
 * Enter 仅在焦点不在按钮/链接等交互控件上时接受（让 Enter 继续激活当前聚焦按钮），
 * Escape 仍拒绝；输入控件、输入法组合、带修饰键、非接收页、确认弹窗打开或无待确认项时不处理。
 */
export function resolveLanTempReceiveShortcut(input: LanTempReceiveShortcutInput): LanTempReceiveShortcutAction {
    if (!input || (input.key !== "Enter" && input.key !== "Escape")) return null;
    if (input.defaultPrevented || input.isComposing || input.altKey || input.ctrlKey || input.metaKey || input.shiftKey) return null;
    if (input.activeTab !== "receive" || input.confirmDialogOpen || !input.hasPending) return null;
    const tag = String(input.targetTag || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || input.targetEditable) return null;
    if (input.key === "Enter" && input.targetInteractive) return null;
    return input.key === "Enter" ? "accept" : "reject";
}

export function lanTempReceiveShortcut0606ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    const base = {key: "Enter", activeTab: "receive", hasPending: true, targetTag: "DIV"};
    try {
        rec("enter_without_focus_accepts_pending",
            resolveLanTempReceiveShortcut(base) === "accept"
            && resolveLanTempReceiveShortcut({...base, key: "Escape"}) === "reject",
            {enter: resolveLanTempReceiveShortcut(base), esc: resolveLanTempReceiveShortcut({...base, key: "Escape"})});
    } catch (e: any) {
        rec("enter_without_focus_accepts_pending", false, String(e?.stack || e));
    }
    try {
        const onButton = resolveLanTempReceiveShortcut({...base, targetTag: "BUTTON", targetInteractive: true});
        const onLink = resolveLanTempReceiveShortcut({...base, targetTag: "A", targetInteractive: true});
        const onRoleButton = resolveLanTempReceiveShortcut({...base, targetTag: "SPAN", targetInteractive: true});
        rec("enter_on_button_or_link_ignored", onButton === null && onLink === null && onRoleButton === null, {onButton, onLink, onRoleButton});
    } catch (e: any) {
        rec("enter_on_button_or_link_ignored", false, String(e?.stack || e));
    }
    try {
        const onInput = resolveLanTempReceiveShortcut({...base, targetTag: "INPUT"});
        const onTextarea = resolveLanTempReceiveShortcut({...base, targetTag: "TEXTAREA"});
        const editable = resolveLanTempReceiveShortcut({...base, targetTag: "DIV", targetEditable: true});
        const composing = resolveLanTempReceiveShortcut({...base, isComposing: true});
        rec("enter_in_input_or_ime_ignored", onInput === null && onTextarea === null && editable === null && composing === null, {onInput, onTextarea, editable, composing});
    } catch (e: any) {
        rec("enter_in_input_or_ime_ignored", false, String(e?.stack || e));
    }
    try {
        const escOnButton = resolveLanTempReceiveShortcut({...base, key: "Escape", targetTag: "BUTTON", targetInteractive: true});
        rec("escape_rejects_even_from_button", escOnButton === "reject", {escOnButton});
    } catch (e: any) {
        rec("escape_rejects_even_from_button", false, String(e?.stack || e));
    }
    try {
        const ctrl = resolveLanTempReceiveShortcut({...base, ctrlKey: true});
        const shift = resolveLanTempReceiveShortcut({...base, shiftKey: true});
        const otherTab = resolveLanTempReceiveShortcut({...base, activeTab: "send"});
        const confirmOpen = resolveLanTempReceiveShortcut({...base, confirmDialogOpen: true});
        const noPending = resolveLanTempReceiveShortcut({...base, hasPending: false});
        const prevented = resolveLanTempReceiveShortcut({...base, defaultPrevented: true});
        rec("modifiers_inactive_tab_and_confirm_ignored",
            ctrl === null && shift === null && otherTab === null && confirmOpen === null && noPending === null && prevented === null,
            {ctrl, shift, otherTab, confirmOpen, noPending, prevented});
    } catch (e: any) {
        rec("modifiers_inactive_tab_and_confirm_ignored", false, String(e?.stack || e));
    }
    try {
        const rejects = ["../escaped.txt", "sub/../sub2/file.txt", "/etc/passwd", "//server/share/a.txt", "\\\\server\\share\\a.txt", "C:\\temp\\a.txt", "c:relative.txt"];
        const results = rejects.map(p => {
            try { return {p, accepted: sanitizeLanTempRelPath(p)}; } catch (e: any) { return {p, error: String(e?.message || e)}; }
        });
        rec("relative_path_rejects_absolute_and_traversal", results.every(r => !r.accepted && !!r.error), results);
    } catch (e: any) {
        rec("relative_path_rejects_absolute_and_traversal", false, String(e?.stack || e));
    }
    try {
        const dotPrefix = sanitizeLanTempRelPath("./sub/a.txt");
        const sanitized = sanitizeLanTempRelPath("dir/CON.txt");
        const badChars = sanitizeLanTempRelPath("dir/bad\u0001name?.txt");
        rec("relative_path_sanitizes_nested_components",
            dotPrefix === "sub/a.txt" && sanitized === "dir/_CON.txt" && badChars === "dir/bad_name_.txt",
            {dotPrefix, sanitized, badChars});
    } catch (e: any) {
        rec("relative_path_sanitizes_nested_components", false, String(e?.stack || e));
    }
    try {
        const nfd: string = ["\u1112\u1161\u11ab\u1100\u1173\u11af.txt"].join("");
        const nfc: string = nfd.normalize("NFC");
        const normalized = normalizeLanTempWireFileName(nfd);
        const nfdDiffers = nfd !== nfc;
        const capped = normalizeLanTempWireFileName("a".repeat(1200));
        rec("wire_file_name_normalizes_nfc_and_caps",
            nfc === "\ud55c\uae00.txt" && normalized === nfc && nfdDiffers
            && normalizeLanTempWireFileName("报告.pdf") === "报告.pdf"
            && capped.length === 1024 && normalizeLanTempWireFileName("x.txt", 3) === "x.t",
            {normalized, sameAsNfc: normalized === nfc, cappedLen: capped.length});
    } catch (e: any) {
        rec("wire_file_name_normalizes_nfc_and_caps", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

export interface LanTempPrepareUploadFileInput {
    rel: string;
    size: number;
    mtimeMs?: number;
    mtimeNs?: string;
    atimeMs?: number;
    atimeNs?: string;
    sha256?: string;
}

/**
 * 构造第三方互传 v2 prepare-upload 的 files 字典（参考 LocalSend send_controller/dto_v2）：
 * - 单文本文件且 ≤16 KiB 时附带 preview，官方客户端会内联展示为文本消息；
 * - 发送端 DTO 文件名先归一为 NFC，避免源磁盘上的分解字符（如 macOS 文件名）让对端在 Windows 上显示异常。
 */
export function buildLocalSendPrepareUploadPayload(
    scan: LanTempPrepareUploadFileInput[],
    opts?: {messagePreview?: string},
): {fileIds: string[]; filesDto: Record<string, any>; messagePreview: string} {
    const list = Array.isArray(scan) ? scan : [];
    const previewInput = opts?.messagePreview;
    const messagePreview = list.length === 1
        && guessLocalSendFileType(String(list[0].rel || "")).toLowerCase().startsWith("text/")
        && typeof previewInput === "string"
        && !!previewInput
        && !previewInput.includes("\0")
        && tempUtf8ByteLength(previewInput) <= LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES
        ? previewInput
        : "";
    const fileIds: string[] = [];
    const filesDto: Record<string, any> = {};
    for (let i = 0; i < list.length; i++) {
        const f = list[i];
        const fid = `f${i}`;
        fileIds.push(fid);
        const modifiedMs = Number.isFinite(f.mtimeMs) && Number(f.mtimeMs) > 0 ? Number(f.mtimeMs) : Date.now();
        filesDto[fid] = {
            id: fid,
            fileName: normalizeLanTempWireFileName(String(f.rel ?? "")),
            size: f.size,
            fileType: guessLocalSendFileType(String(f.rel || "")),
            ...(messagePreview ? {preview: messagePreview} : {}),
            ...(f.sha256 ? {sha256: f.sha256} : {}),
            metadata: buildLocalSendFileMetadata(modifiedMs, f.atimeMs, f.mtimeNs, f.atimeNs),
        };
    }
    return {fileIds, filesDto, messagePreview};
}

/** 测试用：0.6.607 发送端 prepare-upload DTO 文件名 NFC 归一、截断顺序与预览/元数据边界（参考 LocalSend 58955fd5 / send_controller dto_v2）。 */
export function lanTempWireNames0607ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    const hasOwn = (obj: any, key: string): boolean => !!obj && Object.prototype.hasOwnProperty.call(obj, key);
    try {
        const nfd = "cafe\u0301/docs/\u1112\u1161\u11ab\u1100\u1173\u11af \u1102\u1161\u11af.txt";
        const nfc = nfd.normalize("NFC");
        const hash = "ab".repeat(32);
        const input = {rel: nfd, size: 12, mtimeMs: 1700000000000, atimeMs: 1700000001000, sha256: hash};
        const built = buildLocalSendPrepareUploadPayload([input], {messagePreview: "hello"});
        const dto = built.filesDto.f0;
        rec("upload_dto_file_name_normalized_nfc",
            nfd !== nfc && built.fileIds.length === 1 && built.fileIds[0] === "f0"
            && dto?.fileName === nfc && input.rel === nfd
            && dto?.size === 12 && dto?.sha256 === hash && dto?.preview === "hello"
            && dto?.metadata?.modified === new Date(1700000000000).toISOString()
            && dto?.metadata?.accessed === new Date(1700000001000).toISOString(),
            {wire: dto?.fileName, expected: nfc, sameAsNfc: dto?.fileName === nfc, originalKept: input.rel === nfd});
    } catch (e: any) {
        rec("upload_dto_file_name_normalized_nfc", false, String(e?.stack || e));
    }
    try {
        const nfdStem = "a".repeat(1023) + "e\u0301";
        const nfcStem = nfdStem.normalize("NFC");
        const built = buildLocalSendPrepareUploadPayload([{rel: nfdStem, size: 1}], {});
        const wire = String(built.filesDto.f0?.fileName || "");
        rec("upload_dto_normalizes_before_cap",
            nfdStem.length === 1025 && nfcStem.length === 1024
            && wire.length === 1024 && wire === nfcStem && wire.endsWith("\u00e9"),
            {rawLen: nfdStem.length, nfcLen: nfcStem.length, wireLen: wire.length, tail: wire.slice(-4)});
    } catch (e: any) {
        rec("upload_dto_normalizes_before_cap", false, String(e?.stack || e));
    }
    try {
        const single = buildLocalSendPrepareUploadPayload([{rel: "note.txt", size: 5}], {messagePreview: "短文"});
        const multi = buildLocalSendPrepareUploadPayload([{rel: "a.txt", size: 1}, {rel: "b.txt", size: 2}], {messagePreview: "hello"});
        const binary = buildLocalSendPrepareUploadPayload([{rel: "photo.bin", size: 3}], {messagePreview: "hello"});
        const oversize = buildLocalSendPrepareUploadPayload([{rel: "note.txt", size: 5}], {messagePreview: "x".repeat(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES + 1)});
        const nul = buildLocalSendPrepareUploadPayload([{rel: "note.txt", size: 5}], {messagePreview: "a\u0000b"});
        const empty = buildLocalSendPrepareUploadPayload([{rel: "note.txt", size: 5}], {messagePreview: ""});
        const ok = single.messagePreview === "短文" && single.filesDto.f0?.preview === "短文"
            && multi.messagePreview === "" && !hasOwn(multi.filesDto.f0, "preview") && !hasOwn(multi.filesDto.f1, "preview")
            && binary.messagePreview === "" && !hasOwn(binary.filesDto.f0, "preview")
            && oversize.messagePreview === "" && !hasOwn(oversize.filesDto.f0, "preview")
            && nul.messagePreview === "" && !hasOwn(nul.filesDto.f0, "preview")
            && empty.messagePreview === "" && !hasOwn(empty.filesDto.f0, "preview");
        rec("upload_dto_preview_only_single_short_text", ok, {
            single: single.filesDto.f0?.preview,
            multi: hasOwn(multi.filesDto.f0, "preview"),
            binary: hasOwn(binary.filesDto.f0, "preview"),
            oversize: hasOwn(oversize.filesDto.f0, "preview"),
            nul: hasOwn(nul.filesDto.f0, "preview"),
            empty: hasOwn(empty.filesDto.f0, "preview"),
        });
    } catch (e: any) {
        rec("upload_dto_preview_only_single_short_text", false, String(e?.stack || e));
    }
    try {
        const built = buildLocalSendPrepareUploadPayload([
            {rel: "nfd/dir/e\u0301.md", size: 7, mtimeMs: 0, atimeMs: 0},
            {rel: "plain/\u1112\u1161\u11ab\u1100\u1173\u11af.txt", size: 9, mtimeMs: 1700000005000},
        ], {});
        const f0 = built.filesDto.f0;
        const f1 = built.filesDto.f1;
        const f0Modified = new Date(f0?.metadata?.modified || "").getTime();
        rec("upload_dto_multiple_ids_order_and_defaults",
            JSON.stringify(built.fileIds) === JSON.stringify(["f0", "f1"])
            && Object.keys(built.filesDto).join(",") === "f0,f1"
            && f0?.id === "f0" && f1?.id === "f1"
            && f0?.fileName === "nfd/dir/\u00e9.md" && f1?.fileName === "plain/\ud55c\uae00.txt"
            && f0?.size === 7 && f1?.size === 9
            && Number.isFinite(f0Modified) && f0Modified > 0
            && !hasOwn(f0?.metadata, "accessed")
            && f1?.metadata?.modified === new Date(1700000005000).toISOString(),
            {fileIds: built.fileIds, names: [f0?.fileName, f1?.fileName], f0ModifiedOk: Number.isFinite(f0Modified)});
    } catch (e: any) {
        rec("upload_dto_multiple_ids_order_and_defaults", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

function cleanTempRel(input: string): string {
    return sanitizeLanTempRelPath(input);
}

/** 参考 LocalSend FilePathStringExt.withCount + file_saver.dart：同名自动改名时把已有 ` (N)` 序号替换为递增计数（保留扩展名大小写，隐藏文件前导点属于文件名）。 */
export function lanTempNameWithCount(name: string, count: number): string {
    const {stem, ext} = splitLanTempCollisionName(String(name || ""));
    const n = Math.max(1, Math.floor(Number(count) || 1));
    const match = /^(.*) \(\d+\)$/.exec(stem);
    const base = match ? match[1] : stem;
    return `${base} (${n})${ext}`;
}

function dedupeTempRel(rel: string, used: Set<string>): string {
    if (!used.has(rel)) {
        used.add(rel);
        return rel;
    }
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    for (let n = 1; n < 100000; n++) {
        const candidate = `${dir}${lanTempNameWithCount(name, n)}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    throw new Error("同名文件过多，无法生成副本名");
}

function splitLanTempCollisionName(name: string): {stem: string; ext: string} {
    const dot = name.lastIndexOf(".");
    return dot > 0 ? {stem: name.slice(0, dot), ext: name.slice(dot)} : {stem: name, ext: ""};
}

/** 纯路径判断：相对路径是否逃出根目录（兼容 / 与 Windows 反斜杠分隔）。 */
export function lanTempRelativeEscapesRoot(rel: string, sep: string): boolean {
    const text = String(rel || "");
    if (!text) return false;
    if (text.startsWith("/") || text.startsWith("\\") || /^[A-Za-z]:/.test(text)) return true;
    if (text === "..") return true;
    if (text.startsWith("../") || text.startsWith("..\\")) return true;
    return !!sep && text.startsWith(".." + sep);
}

function lanTempRootGuardError(label: string, targetAbs: string, kind: "escape" | "symlink" = "escape"): Error {
    const err: any = new Error(kind === "symlink"
        ? `路径是符号链接，已拒绝访问: ${label}`
        : `路径越出临时传送根目录，已拒绝访问: ${label}`);
    err.code = "LAN_TEMP_SYMLINK_TRAVERSAL";
    err.link = targetAbs;
    return err;
}

function lanTempCallRealpathSync(fs: any, absPath: string): string {
    const fn = fs?.realpathSync;
    const native = fn?.native;
    if (typeof native === "function") return String(native(absPath));
    if (typeof fn === "function") return String(fn(absPath));
    throw new Error("realpathSync unavailable");
}

function lanTempLstatExists(fs: any, absPath: string): boolean {
    try {
        fs.lstatSync(absPath);
        return true;
    } catch (e: any) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return false;
        throw e;
    }
}

/**
 * 临时传送根目录真实路径边界（参考 Syncthing 738262989 的 os.Root 沙箱，与同步侧 lanSyncAssertNativePathWithinRoot 同口径）：
 * - 词法上不得逃出根目录；
 * - 祖先路径逐级 lstat：链接失效的父级符号链接直接拒绝；父级链接/junction 的真实路径必须在根内；
 * - 最终目标为符号链接时：写入/覆盖默认拒绝；读取需显式 allowFinalSymlink，且链接真实目标仍必须在根内。
 * 缺目标时向上找最近已存在祖先做真实路径核对，避免检查后被链接/别名绕出根外。
 */
export function lanTempAssertNativePathWithinRoot(
    rootAbs: string,
    targetAbs: string,
    label: string,
    fsArg?: any,
    pathModArg?: any,
    opts?: {allowFinalSymlink?: boolean},
): string {
    const req = getNativeRequire();
    const fs = fsArg || req?.("fs");
    const pathMod = pathModArg || req?.("path");
    const rawTarget = String(targetAbs || "");
    if (!fs || !pathMod) return rawTarget;
    const absRoot = pathMod.resolve(String(rootAbs || ""));
    const absTarget = pathMod.resolve(rawTarget);
    const lexRel = String(pathMod.relative(absRoot, absTarget) || "");
    if (lanTempRelativeEscapesRoot(lexRel, pathMod.sep)) throw lanTempRootGuardError(label, absTarget, "escape");
    if (typeof fs.realpathSync !== "function") return absTarget;
    const realRoot = lanTempCallRealpathSync(fs, absRoot);
    // 祖先逐级检查：父级为失效（dangling）符号链接时 realpath 会返回 ENOENT，必须在这里显式拦截。
    const segs = lexRel.split(pathMod.sep).filter(Boolean);
    let walk = absRoot;
    for (let i = 0; i < segs.length - 1; i++) {
        walk = pathMod.join(walk, segs[i]);
        let st: any = null;
        try {
            st = fs.lstatSync(walk);
        } catch (e: any) {
            if (e?.code === "ENOENT" || e?.code === "ENOTDIR") break;
            throw e;
        }
        if (st?.isSymbolicLink?.()) {
            let rp = "";
            try {
                rp = lanTempCallRealpathSync(fs, walk);
            } catch {
                throw lanTempRootGuardError(label, walk, "symlink");
            }
            if (lanTempRelativeEscapesRoot(String(pathMod.relative(realRoot, rp) || ""), pathMod.sep)) {
                throw lanTempRootGuardError(label, walk, "escape");
            }
        }
    }
    let finalLstat: any = null;
    try {
        finalLstat = fs.lstatSync(absTarget);
    } catch (e: any) {
        if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
    }
    if (finalLstat?.isSymbolicLink?.()) {
        if (opts?.allowFinalSymlink !== true) throw lanTempRootGuardError(label, absTarget, "symlink");
        let realTarget = "";
        try {
            realTarget = lanTempCallRealpathSync(fs, absTarget);
        } catch {
            throw lanTempRootGuardError(label, absTarget, "symlink");
        }
        if (lanTempRelativeEscapesRoot(String(pathMod.relative(realRoot, realTarget) || ""), pathMod.sep)) {
            throw lanTempRootGuardError(label, absTarget, "escape");
        }
        return absTarget;
    }
    const resolveNearest = (target: string): string => {
        try {
            return lanTempCallRealpathSync(fs, target);
        } catch (e: any) {
            if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
        }
        const tail: string[] = [];
        let cur = target;
        while (true) {
            const parent = pathMod.dirname(cur);
            if (!parent || parent === cur) return pathMod.resolve(target);
            tail.unshift(pathMod.basename(cur));
            cur = parent;
            try {
                const rp = lanTempCallRealpathSync(fs, cur);
                return pathMod.join(rp, ...tail);
            } catch (e: any) {
                if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
            }
        }
    };
    const realTarget = resolveNearest(absTarget);
    if (lanTempRelativeEscapesRoot(String(pathMod.relative(realRoot, realTarget) || ""), pathMod.sep)) {
        throw lanTempRootGuardError(label, absTarget, "escape");
    }
    return absTarget;
}

/** 共享下载开始时的只读边界：对每个选中的桌面路径记录真实路径，作为后续分块读取允许的根。 */
function lanTempBuildShareAllowedRoots(paths: string[]): string[] {
    const req = getNativeRequire();
    if (!req) return [];
    const fs = req("fs");
    const pathMod = req("path");
    const roots: string[] = [];
    for (const raw of Array.isArray(paths) ? paths : []) {
        const src = String(raw || "").trim();
        if (!src || isSharedStoragePath(src)) continue;
        try {
            const rp = lanTempCallRealpathSync(fs, pathMod.resolve(src));
            if (rp && !roots.includes(rp)) roots.push(rp);
        } catch { /* 启动扫描阶段会给出路径不存在/不可读错误 */ }
    }
    return roots;
}

/** 共享文件读取前核对真实路径仍在开始共享时的根内，防止文件被替换成指向根外的符号链接后泄露内容。 */
export function lanTempAssertShareFileReadable(
    allowedRoots: string[] | undefined,
    absPath: string,
    label: string,
    fsArg?: any,
    pathModArg?: any,
): void {
    const roots = Array.isArray(allowedRoots) ? allowedRoots.filter(Boolean) : [];
    if (!roots.length) return;
    const req = getNativeRequire();
    const fs = fsArg || req?.("fs");
    const pathMod = pathModArg || req?.("path");
    if (!fs || !pathMod) return;
    const raw = String(absPath || "");
    // 直接共享单个文件时根是文件本身：替换成同目录其他文件 / 根外链接都必须拒绝，因此先取目标真实路径再区分文件根与目录根。
    const realTarget = lanTempCallRealpathSync(fs, pathMod.resolve(raw));
    for (const root of roots) {
        let st: any = null;
        try {
            st = fs.statSync(root);
        } catch (e: any) {
            if (e?.code === "ENOENT") continue;
            throw e;
        }
        const rel = String(pathMod.relative(root, realTarget) || "");
        if (st?.isDirectory?.()) {
            if (!lanTempRelativeEscapesRoot(rel, pathMod.sep)) return;
        } else if (rel === "") {
            return;
        }
    }
    throw lanTempRootGuardError(label, raw, "escape");
}

/**
 * 父级路径段同名文件冲突防护（扩展 LocalSend 1.18 最终路径防覆盖思路）：
 * 例如发送 `docs/a.txt` 时本机接收目录已存在同名普通文件 `docs`，目录段会被改写为 `docs (1)`、`docs (2)`…
 * 已存在的同名目录直接复用；已存在的非目录（普通文件/符号链接）绝不复用也不覆盖，保证原有文件不丢且 mkdir 不失败。
 */
function resolveParentRelAbs(receiveDir: string, rel: string, fs: any, pathMod: any): {abs: string; rel: string} {
    const segs = rel.split("/");
    const fileName = segs.pop() as string;
    const resolved: string[] = [];
    let prefix = receiveDir;
    for (const seg of segs) {
        let chosen = seg;
        let exists: any = null;
        try { exists = fs.lstatSync(pathMod.join(prefix, seg)); } catch { /* 不存在 */ }
        if (exists && !exists.isDirectory()) {
            let picked = false;
            for (let n = 1; n < 100000; n++) {
                const candidate = lanTempNameWithCount(seg, n);
                let st: any = null;
                try { st = fs.lstatSync(pathMod.join(prefix, candidate)); } catch { /* 不存在，可用 */ }
                if (!st) {
                    chosen = candidate;
                    picked = true;
                    break;
                }
                if (st.isDirectory()) {
                    chosen = candidate;
                    picked = true;
                    break;
                }
            }
            if (!picked) throw new Error("同名目录过多，无法保存");
        }
        resolved.push(chosen);
        prefix = pathMod.join(prefix, chosen);
    }
    resolved.push(fileName);
    return {rel: resolved.join("/"), abs: pathMod.join(receiveDir, ...resolved)};
}

function uniqueDestinationAbs(receiveDir: string, rel: string, fs: any, pathMod: any): {abs: string; rel: string} {
    const parentResolved = resolveParentRelAbs(receiveDir, rel, fs, pathMod);
    let candidateRel = parentResolved.rel;
    let candidate = parentResolved.abs;
    if (!lanTempLstatExists(fs, candidate)) {
        lanTempAssertNativePathWithinRoot(receiveDir, candidate, candidateRel, fs, pathMod);
        return {abs: candidate, rel: candidateRel};
    }
    const slash = candidateRel.lastIndexOf("/");
    const dir = slash >= 0 ? candidateRel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? candidateRel.slice(slash + 1) : candidateRel;
    for (let n = 1; n < 100000; n++) {
        candidateRel = `${dir}${lanTempNameWithCount(name, n)}`;
        candidate = pathMod.join(receiveDir, ...candidateRel.split("/"));
        if (!lanTempLstatExists(fs, candidate)) {
            lanTempAssertNativePathWithinRoot(receiveDir, candidate, candidateRel, fs, pathMod);
            return {abs: candidate, rel: candidateRel};
        }
    }
    throw new Error("同名文件过多，无法保存");
}

/**
 * 同名覆盖（参考 Syncthing Android allow overwrite files）：
 * overwrite=true 且目标已存在的是普通文件时沿用原名覆盖；目标是目录、符号链接/junction 或 overwrite=false 时退回 uniqueDestinationAbs 自动改名。
 * 父级目录段被同名普通文件占用时先改写父级目录，再做最终文件覆盖/改名判断。
 */
function pickDestinationAbs(receiveDir: string, rel: string, fs: any, pathMod: any, overwrite: boolean): {abs: string; rel: string; overwrite: boolean} {
    const parentResolved = resolveParentRelAbs(receiveDir, rel, fs, pathMod);
    const candidate = parentResolved.abs;
    if (overwrite) {
        try {
            const st = fs.lstatSync(candidate);
            if (st?.isFile?.()) {
                lanTempAssertNativePathWithinRoot(receiveDir, candidate, parentResolved.rel, fs, pathMod);
                return {abs: candidate, rel: parentResolved.rel, overwrite: true};
            }
        } catch (e: any) {
            if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
        }
    }
    return {...uniqueDestinationAbs(receiveDir, parentResolved.rel, fs, pathMod), overwrite: false};
}

/** 供自检/自动化测试：解析桌面端接收落盘目标（含嵌套父目录同名文件冲突处理）。 */
export function resolveLanTempDestinationForTest(receiveDir: string, rel: string, overwrite = false): {abs: string; rel: string; overwrite: boolean} {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境无原生文件系统");
    const fs = req("fs");
    const pathMod = req("path");
    return pickDestinationAbs(receiveDir, sanitizeLanTempRelPath(rel), fs, pathMod, overwrite);
}

/** 覆盖写收尾：先尝试原子 rename；Windows 目标占用/权限导致覆盖失败时删除目标再重试一次。 */
function moveIntoPlaceAbs(partAbs: string, destAbs: string, overwrite: boolean, fs: any): void {
    if (!overwrite) {
        fs.renameSync(partAbs, destAbs);
        return;
    }
    try {
        fs.renameSync(partAbs, destAbs);
    } catch {
        try {
            // Windows 只读目标直接 rm 会失败：先清只读属性再删除（参考 Syncthing BasicFilesystem.Remove）
            const st = fs.statSync(destAbs);
            const mode = Number(st?.mode) || 0;
            if ((mode & 0o200) === 0) fs.chmodSync(destAbs, (mode & 0o7777) | 0o600);
        } catch { /* 目标不存在或无法读取属性 */ }
        try { fs.rmSync(destAbs, {force: true}); } catch { /* 忽略 */ }
        fs.renameSync(partAbs, destAbs);
    }
}

// ===== LocalSend 文件时间戳元数据（参考 LocalSend b13bbeb3 fix: timestamp handling on Android / ff2995c9 nanosec metadata） =====
// 发送端 metadata 同时携带 modified / accessed（RFC3339，保留至纳秒的原始精度）；
// 接收端严格按 RFC3339 解析，非法或缺时区的时间戳忽略，文件写完后再按纳秒级时间回写（失败不影响落盘）。
const LOCAL_SEND_RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):(\d{2}))$/;

function parseLocalSendTimestampNsValue(raw: unknown): bigint | null {
    if (typeof raw !== "string") return null;
    const m = LOCAL_SEND_RFC3339_RE.exec(raw);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    const frac = String(m[7] || "");
    const zulu = m[8];
    const offSign = m[9];
    const offHour = Number(m[10] || 0);
    const offMinute = Number(m[11] || 0);
    if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (day < 1 || day > monthDays[month - 1]) return null;
    if (!zulu && (offHour > 23 || offMinute > 59)) return null;
    const ms = frac ? Number((frac + "000").slice(0, 3)) : 0;
    const d = new Date(0);
    d.setUTCFullYear(year, month - 1, day);
    d.setUTCHours(hour, minute, second, ms);
    let epoch = d.getTime();
    if (!Number.isFinite(epoch)) return null;
    if (!zulu) {
        const offsetMs = (offHour * 60 + offMinute) * 60000 * (offSign === "-" ? -1 : 1);
        epoch -= offsetMs;
    }
    const extraFrac = BigInt((frac + "000000").slice(3, 9));
    return BigInt(epoch) * BigInt(1_000_000) + extraFrac;
}

/** 严格解析 RFC3339 时间戳为毫秒；缺时区、非法日期/偏移或非字符串返回 null。 */
export function parseLocalSendTimestamp(raw: unknown): number | null {
    const ns = parseLocalSendTimestampNsValue(raw);
    if (ns === null) return null;
    const ms = Number(ns / BigInt(1_000_000));
    return Number.isFinite(ms) ? ms : null;
}

/** 严格解析 RFC3339 时间戳为 epoch 纳秒十进制字符串（保留完整小数秒精度；非法返回 null）。 */
export function parseLocalSendTimestampNs(raw: unknown): string | null {
    const ns = parseLocalSendTimestampNsValue(raw);
    return ns === null ? null : ns.toString();
}

/** 将 epoch 纳秒十进制字符串格式化为 LocalSend 使用的 UTC RFC3339 字符串（保留最多 9 位小数并去掉末尾零）。 */
export function formatLocalSendTimestampNs(raw: string | bigint): string {
    let ns: bigint;
    try {
        if (typeof raw === "bigint") {
            ns = raw;
        } else {
            const s = String(raw ?? "").trim();
            if (!/^\d+$/.test(s)) return "";
            ns = BigInt(s);
        }
    } catch {
        return "";
    }
    if (ns <= BigInt(0)) return "";
    const sec = ns / BigInt(1_000_000_000);
    const sub = ns % BigInt(1_000_000_000);
    if (sec > BigInt(253402300799)) return "";
    const d = new Date(Number(sec) * 1000);
    if (!Number.isFinite(d.getTime()) || d.getUTCFullYear() < 1) return "";
    const base = d.toISOString().slice(0, 19);
    if (sub === BigInt(0)) return `${base}Z`;
    const frac = sub.toString().padStart(9, "0").replace(/0+$/, "");
    return `${base}.${frac}Z`;
}

/** 校验并归一化协议/状态中的纳秒时间戳十进制字符串（仅接受 1~30 位正整数且需为有效 UTC 时间）。 */
function normalizeTempTimestampNs(raw: unknown): string | undefined {
    const s = typeof raw === "bigint" ? raw.toString() : (typeof raw === "string" ? raw.trim() : "");
    if (!/^\d{1,30}$/.test(s)) return undefined;
    try {
        const ns = BigInt(s);
        if (ns <= BigInt(0)) return undefined;
        return formatLocalSendTimestampNs(ns) ? ns.toString() : undefined;
    } catch {
        return undefined;
    }
}

/** 格式化为 LocalSend 协议使用的 UTC RFC3339 字符串（毫秒精度；非法值返回空串）。 */
export function formatLocalSendTimestamp(ms: number): string {
    const n = Number(ms);
    if (!Number.isFinite(n)) return "";
    const d = new Date(n);
    if (!Number.isFinite(d.getTime())) return "";
    return d.toISOString();
}

/** 解析 LocalSend FileDto.metadata 中的 modified / accessed（保留旧字段 lastModified 兼容；同时返回纳秒级原始精度）。 */
export function normalizeLocalSendFileTimestamps(metadata: any): {modifiedMs?: number; accessedMs?: number; modifiedNs?: string; accessedNs?: string} {
    const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
    const firstString = (...values: any[]): string | undefined => {
        for (const v of values) {
            if (typeof v === "string" && v.length > 0) return v;
        }
        return undefined;
    };
    const modified = parseLocalSendTimestampNsValue(firstString(meta.modified, meta.lastModified, meta.last_modified));
    const accessed = parseLocalSendTimestampNsValue(firstString(meta.accessed, meta.lastAccessed, meta.last_accessed));
    const out: {modifiedMs?: number; accessedMs?: number; modifiedNs?: string; accessedNs?: string} = {};
    if (modified !== null && modified > BigInt(0)) {
        out.modifiedMs = Number(modified / BigInt(1_000_000));
        out.modifiedNs = modified.toString();
    }
    if (accessed !== null && accessed > BigInt(0)) {
        out.accessedMs = Number(accessed / BigInt(1_000_000));
        out.accessedNs = accessed.toString();
    }
    return out;
}

/** 构造发送端 LocalSend metadata：modified 始终给出（非法时用当前时间），accessed 有效时一并携带；优先使用纳秒级时间。 */
export function buildLocalSendFileMetadata(
    modifiedMs?: number,
    accessedMs?: number,
    modifiedNs?: string | bigint,
    accessedNs?: string | bigint,
): {modified: string; accessed?: string} {
    const mt = Number(modifiedMs);
    const at = Number(accessedMs);
    const modifiedNsText = modifiedNs === undefined || modifiedNs === null ? "" : formatLocalSendTimestampNs(modifiedNs);
    const modified = modifiedNsText || formatLocalSendTimestamp(Number.isFinite(mt) && mt > 0 ? mt : Date.now()) || new Date().toISOString();
    const accessedNsText = accessedNs === undefined || accessedNs === null ? "" : formatLocalSendTimestampNs(accessedNs);
    const accessed = accessedNsText || formatLocalSendTimestamp(Number.isFinite(at) && at > 0 ? at : 0);
    return (accessedNsText || (Number.isFinite(at) && at > 0)) && accessed
        ? {modified, accessed}
        : {modified};
}

function tempUtcTimeArg(ms?: number, ns?: string): Date | number | undefined {
    const nsNorm = normalizeTempTimestampNs(ns);
    if (nsNorm) {
        const seconds = Number(BigInt(nsNorm)) / 1_000_000_000;
        if (Number.isFinite(seconds) && seconds > 0) return seconds;
    }
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 ? new Date(n) : undefined;
}

/** 临时接收保留发送端 mtime/atime（与同步传输一致；优先纳秒级时间，写盘/改名后再回写，失败不影响文件落盘）。 */
function applyTempMtimeAbs(fs: any, abs: string, mtimeMs?: number, atimeMs?: number, mtimeNs?: string, atimeNs?: string): void {
    const mtArg = tempUtcTimeArg(mtimeMs, mtimeNs);
    const atArg = tempUtcTimeArg(atimeMs, atimeNs);
    if (mtArg === undefined && atArg === undefined) return;
    try {
        const asDate = (v: Date | number): Date => v instanceof Date ? new Date(v.getTime()) : new Date(v * 1000);
        const mtFallback = mtArg !== undefined ? mtArg : atArg!;
        const atFallback = atArg !== undefined ? atArg : mtArg!;
        let keepAtime: Date | number = asDate(mtFallback);
        let keepMtime: Date | number = asDate(atFallback);
        try {
            const bst = fs.statSync(abs, {bigint: true});
            if (typeof bst?.atimeNs === "bigint" && bst.atimeNs > BigInt(0)) keepAtime = Number(bst.atimeNs) / 1_000_000_000;
            else if (bst?.atime instanceof Date && Number.isFinite(bst.atime.getTime())) keepAtime = bst.atime;
            if (typeof bst?.mtimeNs === "bigint" && bst.mtimeNs > BigInt(0)) keepMtime = Number(bst.mtimeNs) / 1_000_000_000;
            else if (bst?.mtime instanceof Date && Number.isFinite(bst.mtime.getTime())) keepMtime = bst.mtime;
        } catch { /* bigint stat 不可用时回退普通 stat 保留已有时间 */ }
        if (keepAtime instanceof Date || keepMtime instanceof Date) {
            try {
                const st = fs.statSync(abs);
                if (st?.atime instanceof Date && Number.isFinite(st.atime.getTime())) keepAtime = st.atime;
                if (st?.mtime instanceof Date && Number.isFinite(st.mtime.getTime())) keepMtime = st.mtime;
            } catch { /* 目标属性读取失败时退回只设置可用时间 */ }
        }
        fs.utimesSync(abs, atArg !== undefined ? atArg : keepAtime, mtArg !== undefined ? mtArg : keepMtime);
    } catch { /* 忽略 */ }
}

/** 读取文件元数据并尽量保留纳秒级 mtime/atime（参考 LocalSend ff2995c9 read_file_metadata/stat in ns）。 */
function statTempPathWithNs(fs: any, abs: string): {st: any; size: number; mtimeMs: number; atimeMs?: number; mtimeNs?: string; atimeNs?: string} {
    try {
        const bst = fs.statSync(abs, {bigint: true});
        if (bst && typeof bst.mtimeNs === "bigint") {
            const mtimeMs = Number(bst.mtimeNs) / 1_000_000;
            const atimeMs = typeof bst.atimeNs === "bigint" ? Number(bst.atimeNs) / 1_000_000 : 0;
            const mtimeNs = bst.mtimeNs > BigInt(0) ? normalizeTempTimestampNs(bst.mtimeNs) : undefined;
            const atimeNs = typeof bst.atimeNs === "bigint" && bst.atimeNs > BigInt(0) ? normalizeTempTimestampNs(bst.atimeNs) : undefined;
            return {
                st: bst,
                size: Number(bst.size) || 0,
                mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
                ...(Number.isFinite(atimeMs) && atimeMs > 0 ? {atimeMs} : {}),
                ...(mtimeNs ? {mtimeNs} : {}),
                ...(atimeNs ? {atimeNs} : {}),
            };
        }
    } catch { /* 文件系统/mock 不支持 bigint stat 时回退普通 stat */ }
    const st = fs.statSync(abs);
    const mtimeMs = Number(st?.mtimeMs);
    const atimeMs = Number(st?.atimeMs);
    return {
        st,
        size: Number(st?.size) || 0,
        mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
        ...(Number.isFinite(atimeMs) && atimeMs > 0 ? {atimeMs} : {}),
    };
}

/** 0.6.677：异步 stat 版本（同样优先纳秒时间），扫描大目录时不阻塞事件循环；不支持 fs.promises 时回退同步实现。 */
async function statTempPathWithNsAsync(fs: any, abs: string): Promise<{st: any; size: number; mtimeMs: number; atimeMs?: number; mtimeNs?: string; atimeNs?: string}> {
    const promises = fs?.promises;
    if (promises && typeof promises.stat === "function") {
        try {
            const bst = await promises.stat(abs, {bigint: true});
            if (bst && typeof bst.mtimeNs === "bigint") {
                const mtimeMs = Number(bst.mtimeNs) / 1_000_000;
                const atimeMs = typeof bst.atimeNs === "bigint" ? Number(bst.atimeNs) / 1_000_000 : 0;
                const mtimeNs = bst.mtimeNs > BigInt(0) ? normalizeTempTimestampNs(bst.mtimeNs) : undefined;
                const atimeNs = typeof bst.atimeNs === "bigint" && bst.atimeNs > BigInt(0) ? normalizeTempTimestampNs(bst.atimeNs) : undefined;
                return {
                    st: bst,
                    size: Number(bst.size) || 0,
                    mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
                    ...(Number.isFinite(atimeMs) && atimeMs > 0 ? {atimeMs} : {}),
                    ...(mtimeNs ? {mtimeNs} : {}),
                    ...(atimeNs ? {atimeNs} : {}),
                };
            }
        } catch { /* bigint stat 不可用时继续尝试普通异步 stat */ }
        try {
            const st = await promises.stat(abs);
            const mtimeMs = Number(st?.mtimeMs);
            const atimeMs = Number(st?.atimeMs);
            return {
                st,
                size: Number(st?.size) || 0,
                mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
                ...(Number.isFinite(atimeMs) && atimeMs > 0 ? {atimeMs} : {}),
            };
        } catch { /* 回退同步路径保持原有错误语义 */ }
    }
    return statTempPathWithNs(fs, abs);
}

async function readTempDirEntriesAsync(fs: any, dir: string): Promise<any[]> {
    const promises = fs?.promises;
    if (promises && typeof promises.readdir === "function") {
        return await promises.readdir(dir, {withFileTypes: true});
    }
    return fs.readdirSync(dir, {withFileTypes: true});
}

async function applyTempMtimeShared(vpath: string, size: number, mtimeMs?: number): Promise<void> {
    const mt = Number(mtimeMs);
    if (!Number.isFinite(mt) || mt <= 0) return;
    try {
        // 零字节区间写只更新 mtime/长度声明，不改变已落盘内容；失败时保持原 mtime
        await sharedWriteRange(vpath, Math.max(0, Math.floor(size)), new Uint8Array(0), mt);
    } catch { /* 忽略 */ }
}

// 临时传送也受全局发送/接收限速约束（参考 Syncthing MaxSendKbps/MaxRecvKbps 对全部流量的语义）。
// 令牌桶按完成时间预约：首个分片就等待，避免 4MB 大分片首片绕过限速。
interface TempRateBucket {
    kbps: number;
    nextAt: number;
}

const tempFallbackRateBuckets: Record<"send" | "recv", TempRateBucket> = {
    send: {kbps: 0, nextAt: 0},
    recv: {kbps: 0, nextAt: 0},
};
const tempPluginRateBuckets = new WeakMap<object, Record<"send" | "recv", TempRateBucket>>();

function tempRateBucketOf(plugin: any, dir: "send" | "recv"): TempRateBucket {
    if (!plugin || (typeof plugin !== "object" && typeof plugin !== "function")) return tempFallbackRateBuckets[dir];
    let pair = tempPluginRateBuckets.get(plugin);
    if (!pair) {
        pair = {send: {kbps: 0, nextAt: 0}, recv: {kbps: 0, nextAt: 0}};
        tempPluginRateBuckets.set(plugin, pair);
    }
    return pair[dir];
}

async function throttleTempBytes(plugin: any, dir: "send" | "recv", bytes: number, signal?: AbortSignal, peer?: string): Promise<void> {
    // 参考 Syncthing LimitBandwidthInLan：关闭后对端为局域网/本机地址时跳过临时传送限速
    if (plugin?.config?.lanSyncLimitBandwidthInLan === false && peer && isLanOrLocalHost(peer, plugin?.config?.lanSyncAlwaysLocalNets)) return;
    const raw = dir === "send" ? plugin?.config?.lanSyncMaxSendKbps : plugin?.config?.lanSyncMaxRecvKbps;
    const kbps = Number(raw);
    if (!(bytes > 0) || !Number.isFinite(kbps) || kbps <= 0) return;
    const bucket = tempRateBucketOf(plugin, dir);
    if (bucket.kbps !== kbps) {
        bucket.kbps = kbps;
        bucket.nextAt = 0;
    }
    const now = Date.now();
    const finish = Math.max(now, bucket.nextAt) + (bytes / (kbps * 1024)) * 1000;
    bucket.nextAt = finish;
    while (Date.now() < finish) {
        if (signal?.aborted) {
            const err = new Error("已取消");
            err.name = "AbortError";
            throw err;
        }
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(250, Math.max(1, finish - Date.now()))));
    }
}

function tempView(state: LanTempIncomingState): LanTempTransferView {
    return {
        id: state.id,
        senderId: state.senderId,
        senderName: normalizeLanRemoteAlias(state.senderName, "局域网设备"),
        senderAddress: state.senderAddress,
        message: sanitizeLanRemoteSingleLineText(state.message),
        ...(typeof state.messagePreview === "string" ? {messagePreview: sanitizeLanRemoteMultiLineText(state.messagePreview)} : {}),
        ...(state.messageRequest === true ? {messageRequest: true} : {}),
        ...(/^[0-9A-F]{64}$/.test(String(state.v2SenderFingerprint || "").toUpperCase()) ? {senderFingerprint: String(state.v2SenderFingerprint).toUpperCase()} : {}),
        files: state.files.map(f => ({...f})),
        totalBytes: state.totalBytes,
        receivedBytes: state.receivedBytes,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        status: state.status,
        autoAccepted: state.autoAccepted,
        autoAcceptedFromFavorite: state.autoAcceptedFromFavorite === true,
        autoAcceptedFromWebShare: state.autoAcceptedFromWebShare === true,
        ...(state.destDir ? {destDir: state.destDir} : {}),
        savedDir: state.savedDir,
        fileReceivedBytes: state.fileWritten.map(n => Math.max(0, Number(n) || 0)),
        fileDone: state.doneFiles.map(Boolean),
        savedFiles: state.savedFiles.map(f => ({...f})),
        error: state.error,
    };
}

/** 进度速率统计样本（参考 LocalSend ProgressPage measureSpeed / getRemainingTime）。 */
export interface LanTempProgressStats {
    percent: number;
    speedBps: number;
    etaSec: number | null;
    finishedFiles: number;
    totalFiles: number;
    activeFileIndex: number;
}

/** 传输速度起步阈值（参考 LocalSend 8e999736 _minBytesForSpeed）：首包样本太少不具代表性，不显示瞬时速度。 */
export const LAN_TEMP_SPEED_MIN_BYTES = 500 * 1024;

/**
 * 计算传输速度（字节/秒），暂不可测时返回 null（参考 LocalSend 8e999736 measureSpeed）：
 * - startTime 缺失（会话尚未开始）或累计字节不足 500 KiB 时返回 null；
 * - endTime 为 null 表示传输进行中，取当前时间；
 * - 结束时间不晚于开始时间（同一毫秒内失败/结束）时返回 null，避免除零或异常大速率；
 * - 否则向下取整为 bytes * 1000 / 耗时毫秒。
 */
export function measureLanTempSpeed(
    startTime: number | null | undefined,
    endTime: number | null | undefined,
    bytes: number,
    now = Date.now(),
): number | null {
    if (startTime === null || startTime === undefined) return null;
    const start = Number(startTime);
    const total = Math.max(0, Number(bytes) || 0);
    if (!Number.isFinite(start) || total < LAN_TEMP_SPEED_MIN_BYTES) return null;
    const endRaw = endTime === null || endTime === undefined ? now : Number(endTime);
    if (!Number.isFinite(endRaw) || endRaw <= start) return null;
    return Math.floor(total * 1000 / (endRaw - start));
}

export function lanTempSpeed0611ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    const minBytes = LAN_TEMP_SPEED_MIN_BYTES;
    safe("measure_reference_values", () => {
        const a = measureLanTempSpeed(0, 1000, 1000000);
        const b = measureLanTempSpeed(0, 2000, 4000000);
        const c = measureLanTempSpeed(1000, 3000, 10000000);
        rec("measure_reference_values", minBytes === 512000 && a === 1000000 && b === 2000000 && c === 5000000, {minBytes, a, b, c});
    });
    safe("measure_min_threshold_500kib", () => {
        const below = measureLanTempSpeed(0, 1000, minBytes - 1);
        const exact = measureLanTempSpeed(0, 1000, minBytes);
        rec("measure_min_threshold_500kib", below === null && exact === 512000, {below, exact});
    });
    safe("measure_missing_start_or_same_ms", () => {
        const noStart = measureLanTempSpeed(null, null, 1000000);
        const undefStart = measureLanTempSpeed(undefined, 1000, 1000000);
        const sameMs = measureLanTempSpeed(1000, 1000, 20000000);
        const reversed = measureLanTempSpeed(2000, 1000, 20000000);
        rec("measure_missing_start_or_same_ms", noStart === null && undefStart === null && sameMs === null && reversed === null,
            {noStart, undefStart, sameMs, reversed});
    });
    safe("measure_running_uses_now", () => {
        const start = 1700000000000;
        const speed = measureLanTempSpeed(start, null, 10000000, start + 10000);
        rec("measure_running_uses_now", speed === 1000000, {speed});
    });
    safe("progress_stats_wait_min_bytes", () => {
        const view = {status: "receiving", totalBytes: 2 * 1024 * 1024, files: [{size: 2 * 1024 * 1024}],
            fileReceivedBytes: [300 * 1024], fileDone: [false]};
        const first = computeLanTempProgressStats(view as any, {t: 1000, bytes: 0, speedBps: 0}, 1100);
        const low = computeLanTempProgressStats({...view, receivedBytes: 300 * 1024} as any, {t: 1000, bytes: 0, speedBps: 0}, 1100);
        const ready = computeLanTempProgressStats({...view, receivedBytes: 600 * 1024} as any, {t: 1000, bytes: 0, speedBps: 0}, 1100);
        rec("progress_stats_wait_min_bytes",
            first.speedBps === 0 && first.etaSec === null
            && low.speedBps === 0 && low.etaSec === null
            && ready.speedBps > 0 && typeof ready.etaSec === "number",
            {first, low, ready});
    });
    safe("progress_stats_same_ms_guard", () => {
        const view = {status: "receiving", receivedBytes: 800 * 1024, totalBytes: 2 * 1024 * 1024,
            files: [{size: 2 * 1024 * 1024}], fileReceivedBytes: [800 * 1024], fileDone: [false]};
        const same = computeLanTempProgressStats(view as any, {t: 5000, bytes: 0, speedBps: 0}, 5000);
        const earlier = computeLanTempProgressStats(view as any, {t: 5000, bytes: 0, speedBps: 0}, 4900);
        rec("progress_stats_same_ms_guard", same.speedBps === 0 && same.etaSec === null && earlier.speedBps === 0 && earlier.etaSec === null,
            {same, earlier});
    });
    safe("inline_rename_key_rule", () => {
        const shouldHandle = (key: string, isComposing: boolean, keyCode: number): boolean => key === "Enter" && !isComposing && keyCode !== 229;
        rec("inline_rename_key_rule",
            shouldHandle("Enter", false, 13) === true
            && shouldHandle("Enter", true, 229) === false
            && shouldHandle("Enter", true, 13) === false
            && shouldHandle("Enter", false, 229) === false
            && shouldHandle("Escape", false, 27) === false,
            {normal: shouldHandle("Enter", false, 13), composing: shouldHandle("Enter", true, 229)});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        minBytes,
        checks,
    };
}

/** 0.6.613 自检：本机 IPv4 末位互传识别码（去重保持顺序、忽略非法地址、与连接输入解析一致；参考 LocalSend 25b3019c visualId）。 */
export function lanTempVisualHashtags0613ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    safe("visual_id_dedupe_order", () => {
        const got = buildLanTempVisualHashtags(["192.168.1.23", "10.0.0.23", "172.16.0.7"]);
        rec("visual_id_dedupe_order", JSON.stringify(got) === JSON.stringify(["#23", "#7"]), {got});
    });
    safe("visual_id_ignores_invalid", () => {
        const got = buildLanTempVisualHashtags(["bad", "1.2.3", "1.2.3.999", "192.168.1.abc", " 10.1.2.9 ", "10.1.2.9"]);
        rec("visual_id_ignores_invalid", JSON.stringify(got) === JSON.stringify(["#9"]), {got});
    });
    safe("visual_id_matches_hashtag_input", () => {
        const tags = buildLanTempVisualHashtags(["192.168.1.23", "172.16.0.45"]);
        const parsed = tags.map(tag => parseLanTempHashtagCode(tag));
        rec("visual_id_matches_hashtag_input", JSON.stringify(tags) === JSON.stringify(["#23", "#45"])
            && JSON.stringify(parsed) === JSON.stringify([23, 45]) && parseLanTempHashtagCode("# 7") === 7, {tags, parsed});
    });
    safe("visual_id_empty_and_live", () => {
        const empty = buildLanTempVisualHashtags([]);
        const live = buildLanTempVisualHashtags();
        rec("visual_id_empty_and_live", Array.isArray(empty) && empty.length === 0 && Array.isArray(live)
            && live.every(tag => /^#\d{1,3}$/.test(tag)) && new Set(live).size === live.length, {empty, live});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        actual: buildLanTempVisualHashtags(),
        localIps: lanLocalIPv4(),
        checks,
    };
}

/** 0.6.614 自检：超长剩余时间按天/小时/分展示（参考 LocalSend 07650f46，保留不足一天的既有中文格式与非法输入保护）。 */
export function lanTempDuration0614ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    safe("duration_days_reference", () => {
        const got = [86400, 90000, 93660, 172800, 183780].map(formatLanTempDuration);
        const expected = ["1 天 0 小时 0 分", "1 天 1 小时 0 分", "1 天 2 小时 1 分", "2 天 0 小时 0 分", "2 天 3 小时 3 分"];
        rec("duration_days_reference", JSON.stringify(got) === JSON.stringify(expected), {got, expected});
    });
    safe("duration_under_day_unchanged", () => {
        const got = [0, 30, 60, 90, 3600, 3660, 86340, 86399].map(formatLanTempDuration);
        const expected = ["0 秒", "30 秒", "1 分", "1 分 30 秒", "1 小时", "1 小时 1 分", "23 小时 59 分", "23 小时 59 分"];
        rec("duration_under_day_unchanged", JSON.stringify(got) === JSON.stringify(expected), {got, expected});
    });
    safe("duration_invalid_values", () => {
        const got = [-5, NaN, Infinity, -Infinity].map(formatLanTempDuration);
        rec("duration_invalid_values", JSON.stringify(got) === JSON.stringify(["0 秒", "0 秒", "0 秒", "0 秒"]), {got});
    });
    safe("duration_eta_from_progress_stats", () => {
        const total = 200 * 1024 * 1024 * 1024;
        const received = 600 * 1024;
        const view = {status: "receiving", totalBytes: total, receivedBytes: received, files: [{size: total}], fileReceivedBytes: [received], fileDone: [false]};
        const stats = computeLanTempProgressStats(view as any, {t: 1000, bytes: 0, speedBps: 0}, 2000);
        const text = stats.etaSec === null ? "" : formatLanTempDuration(stats.etaSec);
        rec("duration_eta_from_progress_stats", stats.speedBps === 614400 && stats.etaSec === 349525 && text === "4 天 1 小时 5 分",
            {speedBps: stats.speedBps, etaSec: stats.etaSec, text});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.619 自检：DNG 作为图片识别（参考 LocalSend 8bd9a1d8），以及快捷重命名示例扩展名保留大小写、
 * 隐藏文件前导点不作为扩展名（与 LocalSend 89881acb 的 withCount 语义一致）。
 */
export function lanTempDngRenamePreview0619ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    safe("dng_classified_as_image", () => {
        const info = getLanTempFileKindInfo("photo.dng");
        rec("dng_classified_as_image", info.category === "image" && info.label === "图" && info.title === "图片" && info.mime === "image/x-adobe-dng", info);
    });
    safe("dng_nested_uppercase_extension", () => {
        const info = getLanTempFileKindInfo("DCIM/RAW/IMG_0001.DNG");
        rec("dng_nested_uppercase_extension", info.category === "image" && info.mime === "image/x-adobe-dng", info);
    });
    safe("existing_image_and_text_unchanged", () => {
        const jpg = getLanTempFileKindInfo("photo.jpg");
        const txt = getLanTempFileKindInfo("notes.txt");
        rec("existing_image_and_text_unchanged", jpg.category === "image" && jpg.mime === "image/jpeg" && txt.category === "text", {jpg, txt});
    });
    safe("preview_ext_preserves_case", () => {
        const got = lanTempRenameExtSuffix("Photo.JPG");
        rec("preview_ext_preserves_case", got === ".JPG", {got});
    });
    safe("preview_ext_hidden_leading_dot", () => {
        const bashrc = lanTempRenameExtSuffix(".bashrc");
        const config = lanTempRenameExtSuffix(".config.json");
        rec("preview_ext_hidden_leading_dot", bashrc === "" && config === ".json", {bashrc, config});
    });
    safe("preview_ext_without_extension", () => {
        const got = lanTempRenameExtSuffix("README");
        rec("preview_ext_without_extension", got === "", {got});
    });
    safe("preview_ext_nested_path", () => {
        const got = lanTempRenameExtSuffix("dir/a/Photo.JPEG");
        rec("preview_ext_nested_path", got === ".JPEG", {got});
    });
    safe("quick_rename_matches_preview", () => {
        const rel = "dir/Photo.JPG";
        const example = lanTempRenameExtSuffix(rel);
        const res = computeLanTempQuickRenameMap([{rel}], {mode: "counter", prefix: "IMG_"});
        const got = res.rels[0];
        rec("quick_rename_matches_preview", res.ok && example === ".JPG" && got === "dir/IMG_1.JPG" && got.endsWith(example), {example, got});
    });
    safe("quick_rename_hidden_and_no_extension", () => {
        const files = [{rel: "dir/Photo.JPG"}, {rel: "README"}, {rel: ".bashrc"}, {rel: "dir/.config.json"}];
        const res = computeLanTempQuickRenameMap(files, {mode: "counter", prefix: "IMG_"});
        const got = [0, 1, 2, 3].map(i => res.rels[i]);
        const expected = ["dir/IMG_1.JPG", "IMG_2", "IMG_3", "dir/IMG_4.json"];
        rec("quick_rename_hidden_and_no_extension", res.ok && JSON.stringify(got) === JSON.stringify(expected), {got, expected});
    });
    safe("quick_rename_pad_zero_width", () => {
        const files = Array.from({length: 12}, (_, i) => ({rel: `f${i}.TXT`}));
        const res = computeLanTempQuickRenameMap(files, {mode: "counter", prefix: "file-", padZero: true});
        const got = [res.rels[0], res.rels[11]];
        rec("quick_rename_pad_zero_width", res.ok && got[0] === "file-01.TXT" && got[1] === "file-12.TXT", {got});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.620 无已选文件时点击设备/手动连接/链接分享/发送，桌面端先弹出文件选择器（参考 LocalSend
 * fba682ff 与 6192d439）；已有文件/文本/剪贴板图片、移动端或选择器已打开时不重复弹出的判定。
 */
export function shouldLanTempAutoPickBeforeAction0620(hasSelection: boolean, mobile: boolean, busy: boolean): boolean {
    return !hasSelection && !mobile && !busy;
}

export function lanTempAutoPick0620ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    safe("desktop_empty_selection_opens_picker", () => {
        const got = shouldLanTempAutoPickBeforeAction0620(false, false, false);
        rec("desktop_empty_selection_opens_picker", got === true, {got});
    });
    safe("existing_selection_skips_picker", () => {
        const got = shouldLanTempAutoPickBeforeAction0620(true, false, false);
        rec("existing_selection_skips_picker", got === false, {got});
    });
    safe("mobile_skips_picker", () => {
        const got = shouldLanTempAutoPickBeforeAction0620(false, true, false);
        rec("mobile_skips_picker", got === false, {got});
    });
    safe("busy_guard_skips_duplicate_picker", () => {
        const got = shouldLanTempAutoPickBeforeAction0620(false, false, true);
        rec("busy_guard_skips_duplicate_picker", got === false, {got});
    });
    safe("desktop_with_selection_and_idle_never_reopens", () => {
        const a = shouldLanTempAutoPickBeforeAction0620(false, false, false);
        const b = shouldLanTempAutoPickBeforeAction0620(true, false, true);
        rec("desktop_with_selection_and_idle_never_reopens", a === true && b === false, {a, b});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.621 传输进度关键帧判定（参考 LocalSend 02e478ec / 22d6f2b7 的 is_final 直通）：
 * 非 uploading 阶段（扫描/校验/等待/完成）与整体字节已达总量时立即刷新，不受 20ms 采样间隔限制。
 */
export function isLanTempSendProgressKeyFrame(
    p: Pick<LanTempSendProgress, "stage" | "bytesDone" | "bytesTotal"> | null | undefined,
): boolean {
    if (!p) return false;
    if (p.stage !== "uploading") return true;
    const total = Math.max(0, Number(p.bytesTotal) || 0);
    const done = Math.max(0, Number(p.bytesDone) || 0);
    return total > 0 && done >= total;
}

export interface LanTempProgressSampler<T> {
    /** 推入最新进度；在采样间隔内被合并时返回 false，完成帧/关键帧与首个样本始终返回 true。 */
    push(value: T): boolean;
}

/**
 * 0.6.621 临时传送高频进度采样器（参考 LocalSend 02e478ec 50ms 与 22d6f2b7 20ms 两次收紧）：
 * 非关键帧两次界面刷新至少间隔 20ms（最多 50 次/秒），直接丢弃间隔内中间帧，不做定时器兜底；
 * 首个样本与关键帧立即回调，保证完成状态不会被节流吞掉，回调异常也不会打断传输。
 */
export function createLanTempProgressSampler<T>(
    emit: (value: T) => void,
    opts: {intervalMs?: number; now?: () => number; immediate?: (value: T) => boolean} = {},
): LanTempProgressSampler<T> {
    const interval = Math.max(0, Number(opts.intervalMs ?? LAN_TEMP_PROGRESS_INTERVAL_MS) || 0);
    const now = opts.now || (() => Date.now());
    let lastEmitAt: number | null = null;
    return {
        push(value: T): boolean {
            const raw = Number(now());
            const at = Number.isFinite(raw) ? raw : 0;
            const immediate = opts.immediate ? !!opts.immediate(value) : false;
            if (!immediate && lastEmitAt !== null && at - lastEmitAt < interval) return false;
            lastEmitAt = at;
            try {
                emit(value);
            } catch { /* 忽略界面进度回调异常，避免打断传输 */ }
            return true;
        },
    };
}

export function lanTempProgress0621ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const safe = (name: string, fn: () => void): void => {
        try { fn(); } catch (e: any) { rec(name, false, String(e?.stack || e)); }
    };
    const frame = (
        bytesDone: number,
        bytesTotal: number,
        stage: LanTempSendProgress["stage"] = "uploading",
    ): LanTempSendProgress => ({
        stage, message: "", current: 1, total: 1, bytesDone, bytesTotal,
    });

    safe("first_uploading_frame_emits", () => {
        let clock = 1000;
        const seen: number[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.bytesDone), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        const hit = s.push(frame(10, 100));
        rec("first_uploading_frame_emits", hit === true && seen.length === 1 && seen[0] === 10, {hit, seen});
    });
    safe("burst_coalesced_within_20ms", () => {
        let clock = 1000;
        const seen: number[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.bytesDone), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        const r1 = s.push(frame(10, 200));
        clock = 1000;
        const r2 = s.push(frame(20, 200));
        clock = 1019;
        const r3 = s.push(frame(30, 200));
        clock = 1020;
        const r4 = s.push(frame(40, 200));
        clock = 1039;
        const r5 = s.push(frame(50, 200));
        clock = 1040;
        const r6 = s.push(frame(60, 200));
        const pass = r1 && !r2 && !r3 && r4 && !r5 && r6
            && seen.length === 3 && seen.join(",") === "10,40,60";
        rec("burst_coalesced_within_20ms", pass, {r1, r2, r3, r4, r5, r6, seen});
    });
    safe("final_byte_frame_bypasses_interval", () => {
        let clock = 1050;
        const seen: number[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.bytesDone), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        s.push(frame(90, 100));
        clock = 1055;
        const finalHit = s.push(frame(100, 100));
        clock = 1060;
        const afterFinal = s.push(frame(99, 100));
        clock = 1074;
        const tooEarly = s.push(frame(99, 100));
        clock = 1075;
        const emitted = s.push(frame(99, 100));
        const pass = finalHit === true && afterFinal === false && tooEarly === false && emitted === true
            && seen.join(",") === "90,100,99";
        rec("final_byte_frame_bypasses_interval", pass, {finalHit, afterFinal, tooEarly, emitted, seen});
    });
    safe("stage_change_keyframes_emit_immediately", () => {
        let clock = 2000;
        const seen: string[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.stage), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        const a = s.push(frame(0, 0, "scanning"));
        const b = s.push(frame(0, 0, "waiting"));
        const c = s.push(frame(0, 0, "done"));
        rec("stage_change_keyframes_emit_immediately",
            a && b && c && seen.join(",") === "scanning,waiting,done", {a, b, c, seen});
    });
    safe("unknown_total_uploading_not_final", () => {
        const key = isLanTempSendProgressKeyFrame(frame(0, 0));
        let clock = 3000;
        const seen: number[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.bytesDone), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        const a = s.push(frame(0, 0));
        const b = s.push(frame(5, 0));
        rec("unknown_total_uploading_not_final", key === false && a && !b && seen.length === 1, {key, a, b, seen});
    });
    safe("zero_total_and_null_are_not_keyframes", () => {
        const a = isLanTempSendProgressKeyFrame(frame(0, 0));
        const b = isLanTempSendProgressKeyFrame({stage: "uploading", bytesDone: 5, bytesTotal: 0});
        const c = isLanTempSendProgressKeyFrame(null);
        const d = isLanTempSendProgressKeyFrame(frame(5, 5));
        rec("zero_total_and_null_are_not_keyframes",
            a === false && b === false && c === false && d === true, {a, b, c, d});
    });
    safe("emit_exception_isolated", () => {
        let clock = 4000;
        let calls = 0;
        const s = createLanTempProgressSampler<number>(() => {
            calls++;
            if (calls === 1) throw new Error("dom detached");
        }, {now: () => clock});
        const a = s.push(1);
        clock = 4020;
        const b = s.push(2);
        rec("emit_exception_isolated", a === true && b === true && calls === 2, {a, b, calls});
    });
    safe("custom_interval_and_clock_rollback", () => {
        let clock = 5000;
        const s = createLanTempProgressSampler<number>(() => {}, {intervalMs: 50, now: () => clock});
        const a = s.push(1);
        clock = 5049;
        const b = s.push(2);
        clock = 5050;
        const c = s.push(3);
        clock = 5040;
        const d = s.push(4);
        clock = 5100;
        const e = s.push(5);
        const pass = a && !b && c && !d && e;
        rec("custom_interval_and_clock_rollback", pass, {a, b, c, d, e});
    });
    safe("throughput_capped_at_50_per_second", () => {
        let clock = 0;
        const seen: number[] = [];
        const s = createLanTempProgressSampler<LanTempSendProgress>(v => seen.push(v.bytesDone), {
            now: () => clock,
            immediate: isLanTempSendProgressKeyFrame,
        });
        for (let i = 1; i <= 1000; i++) {
            clock = i - 1;
            s.push(frame(i, 1001));
        }
        const pass = seen.length === 50 && seen[0] === 1 && seen[seen.length - 1] === 981;
        rec("throughput_capped_at_50_per_second", pass, {count: seen.length, first: seen[0], last: seen[seen.length - 1]});
    });
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.622 自检：私有临时传送取消（参考 LocalSend e05d12a9 / 84b17d4b / 0b4639ad）。
 * 使用真实本地 HTTP 桩验证：offer 响应宽限期内拿到会话号立即通知取消、等待/上传中途取消立即中断请求并通知取消、
 * 取消请求无响应时按宽限期中断、已取消信号立即拒绝、普通上传失败仍通知取消并保留原始错误。
 */
export async function lanTempCancel0622ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const req = getNativeRequire();
    if (!req) {
        return {
            ok: true,
            skipped: true,
            platform: "mobile",
            checks,
            skippedReason: "移动端无 Node http 模块，私有临时传送取消本地桩在桌面端实测",
        };
    }
    const http = req("http");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    let tmpDir = "";
    let server: any = null;
    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    let currentMode = "";
    const events: string[] = [];
    const sendJson = (res: any, status: number, obj: any): void => {
        if (!res || res.writableEnded || res.destroyed) return;
        try {
            res.statusCode = status;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(obj));
        } catch { /* 连接可能已断开 */ }
    };
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-cancel0622-"));
        const fileAbs = pathMod.join(tmpDir, "a.bin");
        fs.writeFileSync(fileAbs, Buffer.from("hello"));
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            const chunks: Buffer[] = [];
            request.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            request.on("end", () => {
                const pathName = u.pathname;
                let body: any = null;
                try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null; } catch { /* 非 JSON */ }
                if (pathName.endsWith("/offer")) {
                    events.push("offer-started");
                    if (currentMode === "offer-hang") return;
                    if (currentMode === "offer-delay") {
                        setTimeout(() => {
                            events.push("offer-responded");
                            sendJson(res, 200, {id: "s-offer", status: "accepted", files: [{rel: "a.bin", size: 5}]});
                        }, 140);
                        return;
                    }
                    if (currentMode === "wait-pending") {
                        events.push("offer-responded");
                        sendJson(res, 200, {id: "s-wait", status: "pending", files: [{rel: "a.bin", size: 5}]});
                        return;
                    }
                    events.push("offer-responded");
                    sendJson(res, 200, {id: "s-upload", status: "accepted", files: [{rel: "a.bin", size: 5}]});
                    return;
                }
                if (pathName.endsWith("/status")) {
                    events.push("status-called");
                    sendJson(res, 200, {status: "pending", files: [{rel: "a.bin", size: 5}]});
                    return;
                }
                if (pathName.endsWith("/upload")) {
                    if (currentMode === "upload-reject") {
                        events.push("upload-rejected");
                        sendJson(res, 400, {error: "boom-0622"});
                        return;
                    }
                    events.push("upload-started");
                    return; // 故意挂起响应，等待客户端取消中断
                }
                if (pathName.endsWith("/cancel")) {
                    events.push(`cancel:${body?.id}:${body?.reason}`);
                    sendJson(res, 200, {ok: true});
                    return;
                }
                sendJson(res, 200, {ok: true});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const addr = server.address?.();
        const baseUrl = `http://127.0.0.1:${Number(addr?.port) || 0}`;
        const conn: LanTempConnection = {baseUrl, token: "tok-0622", peerId: "peer-0622"};
        const waitEvent = async (marker: string, timeoutMs = 1800): Promise<boolean> => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                if (events.some(e => e === marker || e.startsWith(marker))) return true;
                await delay(5);
            }
            return false;
        };
        const runCase = async (
            modeName: string,
            opts: {waitMarker?: string; abortDelayMs?: number; preAbort?: boolean} = {},
        ): Promise<{result: any; events: string[]; elapsed: number}> => {
            currentMode = modeName;
            events.length = 0;
            const controller = new AbortController();
            if (opts.preAbort) controller.abort();
            const startedAt = Date.now();
            let abortedAt = startedAt;
            const promise = lanTempSendPaths(conn, [fileAbs], {signal: controller.signal, waitTimeoutMs: 5000})
                .then(res => ({ok: true, res}), err => ({ok: false, err}));
            if (opts.waitMarker) {
                const seen = await waitEvent(opts.waitMarker, 1800);
                if (opts.abortDelayMs) await delay(opts.abortDelayMs);
                abortedAt = Date.now();
                controller.abort();
                if (!seen) events.push("missing-marker:" + opts.waitMarker);
            }
            const timeout = delay(2500).then(() => ({ok: false, err: {name: "TestTimeout", message: "case timeout"}}));
            const result: any = await Promise.race([promise, timeout]);
            await delay(70);
            return {result, events: [...events], elapsed: Date.now() - abortedAt};
        };

        try {
            const offerAbort = await runCase("offer-delay", {waitMarker: "offer-started", abortDelayMs: 20});
            rec("offer_abort_cancels_remote_session",
                offerAbort.result?.ok === false
                && offerAbort.result?.err?.name === "AbortError"
                && offerAbort.events.includes("cancel:s-offer:已取消")
                && offerAbort.elapsed < 1200,
                {name: offerAbort.result?.err?.name, events: offerAbort.events, elapsed: offerAbort.elapsed});

            const uploadAbort = await runCase("upload-hang", {waitMarker: "upload-started", abortDelayMs: 20});
            rec("upload_abort_interrupts_request_and_cancels",
                uploadAbort.result?.ok === false
                && uploadAbort.result?.err?.name === "AbortError"
                && uploadAbort.events.includes("cancel:s-upload:已取消")
                && uploadAbort.elapsed < 1200,
                {name: uploadAbort.result?.err?.name, events: uploadAbort.events, elapsed: uploadAbort.elapsed});

            const pendingAbort = await runCase("wait-pending", {waitMarker: "offer-responded", abortDelayMs: 60});
            rec("pending_wait_abort_cancels_and_stops_sleep",
                pendingAbort.result?.ok === false
                && pendingAbort.result?.err?.name === "AbortError"
                && pendingAbort.events.includes("cancel:s-wait:已取消")
                && pendingAbort.elapsed < 450,
                {name: pendingAbort.result?.err?.name, events: pendingAbort.events, elapsed: pendingAbort.elapsed});

            const offerHang = await runCase("offer-hang", {waitMarker: "offer-started"});
            rec("offer_hang_aborts_after_grace",
                offerHang.result?.ok === false
                && offerHang.result?.err?.name === "AbortError"
                && offerHang.elapsed >= 400 && offerHang.elapsed < 1600
                && !offerHang.events.some(e => e.startsWith("cancel:")),
                {name: offerHang.result?.err?.name, events: offerHang.events, elapsed: offerHang.elapsed});

            const preAbort = await runCase("offer-delay", {preAbort: true});
            rec("pre_aborted_signal_rejects_immediately",
                preAbort.result?.ok === false
                && preAbort.result?.err?.name === "AbortError"
                && preAbort.events.length === 0
                && preAbort.elapsed < 300,
                {name: preAbort.result?.err?.name, events: preAbort.events, elapsed: preAbort.elapsed});

            const uploadReject = await runCase("upload-reject");
            rec("upload_failure_preserves_error_and_cancels",
                uploadReject.result?.ok === false
                && uploadReject.result?.err?.name !== "AbortError"
                && /boom-0622/.test(String(uploadReject.result?.err?.message || ""))
                && uploadReject.events.includes("cancel:s-upload:发送失败或已取消")
                && uploadReject.elapsed < 1000,
                {name: uploadReject.result?.err?.name, message: uploadReject.result?.err?.message, events: uploadReject.events, elapsed: uploadReject.elapsed});
        } catch (e: any) {
            rec("test_harness", false, String(e?.stack || e));
        }
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.length > 0 && checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.623 自检：LocalSend v2 已完成文件幂等重传（参考 LocalSend c493a4fa「重新打开原目标而非删除/新建」）。
 * 真实本地 HTTP 服务直接挂接 handleLocalSendRequest：同一会话同一 fileId 完成后重复上传按原保存路径覆盖，
 * 不生成 (1)/(2) 副本；重传失败或校验不匹配保留首次已保存文件与会话完成态；未完成会话中已完成文件也可幂等重传。
 */
export async function lanTempDuplicateUpload0623ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const req = getNativeRequire();
    if (!req) {
        return {
            ok: true,
            skipped: true,
            platform: "mobile",
            checks,
            skippedReason: "移动端无 Node http 模块，LocalSend v2 接收幂等重传自检在桌面端实测",
        };
    }
    const http = req("http");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    const cryptoMod = req("crypto");
    let tmpDir = "";
    let server: any = null;
    const sessions: string[] = [];
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-dup0623-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        fs.writeFileSync(pathMod.join(recvDir, "same.txt"), "origin");
        const plugin: any = {
            config: {
                lanTempReceiveEnabled: true,
                lanTempLocalSendCompat: true,
                lanTempAutoAccept: true,
                lanTempAutoAcceptMode: "on",
                lanTempReceiveDir: recvDir,
                lanTempSaveHistory: false,
                lanTempOverwrite: false,
                lanTempVerifyChecksums: true,
                lanTempWebShareEnabled: false,
                lanTempReceivePin: "",
                lanSyncDeviceName: "重复上传自检",
            },
        };
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try {
                res.statusCode = status;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(obj));
            } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(plugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (method: string, pathName: string, body: string | Buffer = "", contentType = ""): Promise<{status: number; json: any}> => new Promise((resolve, reject) => {
            const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
            const headers: Record<string, string> = {};
            if (contentType) headers["Content-Type"] = contentType;
            if (buf.length || method === "POST" || method === "PUT") headers["Content-Length"] = String(buf.length);
            const r = http.request({host: "127.0.0.1", port, path: pathName, method, headers}, (resp: any) => {
                const chunks: Buffer[] = [];
                resp.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let parsed: any = null;
                    try { parsed = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
                    resolve({status: Number(resp.statusCode) || 0, json: parsed});
                });
            });
            r.on("error", reject);
            if (buf.length) r.write(buf);
            r.end();
        });
        const prepare = async (files: Record<string, any>): Promise<{status: number; sessionId: string; files: Record<string, string>}> => {
            const payload = {
                info: {alias: "幂等重传自检端", version: "2.2", deviceModel: "Test", deviceType: "desktop", protocol: "http", port: 53317},
                files,
            };
            const out = await call("POST", "/api/localsend/v2/prepare-upload", JSON.stringify(payload), "application/json");
            const sessionId = String(out.json?.sessionId || "");
            if (sessionId) sessions.push(sessionId);
            return {status: out.status, sessionId, files: out.json?.files || {}};
        };
        const uploadPath = (sid: string, fileId: string, token: string): string =>
            `/api/localsend/v2/upload?sessionId=${encodeURIComponent(sid)}&fileId=${encodeURIComponent(fileId)}&token=${encodeURIComponent(token)}`;
        const upload = (sid: string, fileId: string, token: string, data: string): Promise<{status: number; json: any}> =>
            call("POST", uploadPath(sid, fileId, token), Buffer.from(data, "utf8"), "application/octet-stream");
        const readText = (name: string): string => {
            try { return fs.readFileSync(pathMod.join(recvDir, name), "utf8"); } catch { return ""; }
        };
        const listNames = (): string[] => {
            try { return fs.readdirSync(recvDir).filter((n: string) => n !== "staging").sort(); } catch { return []; }
        };

        try {
            // A：同名文件已存在——首次保存为 (1)，完成后重复上传仍覆盖 (1)，不生成 (2)。
            const prepA = await prepare({f1: {id: "f1", fileName: "same.txt", size: 5, fileType: "text/plain"}});
            const tokA = String(prepA.files?.f1 || "");
            const firstA = await upload(prepA.sessionId, "f1", tokA, "alpha");
            const stateA1: any = incomingTransfers.get(prepA.sessionId);
            rec("prepare_and_first_upload",
                prepA.status === 200 && !!prepA.sessionId && !!tokA && firstA.status === 200
                && readText("same.txt") === "origin" && readText("same (1).txt") === "alpha"
                && stateA1?.status === "completed" && stateA1?.savedFiles?.length === 1,
                {prep: prepA.status, first: firstA.status, names: listNames()});

            const dupA = await upload(prepA.sessionId, "f1", tokA, "bravo");
            const stateA2: any = incomingTransfers.get(prepA.sessionId);
            rec("completed_retry_reuses_numbered_target",
                dupA.status === 200 && readText("same.txt") === "origin" && readText("same (1).txt") === "bravo"
                && !fs.existsSync(pathMod.join(recvDir, "same (2).txt"))
                && stateA2?.status === "completed" && stateA2?.savedFiles?.length === 1 && stateA2?.receivedBytes === 5,
                {status: dupA.status, names: listNames(), saved: stateA2?.savedFiles?.length, bytes: stateA2?.receivedBytes});

            const badTok = await upload(prepA.sessionId, "f1", "wrong-token", "xxxxx");
            rec("invalid_token_still_rejected_after_complete",
                badTok.status === 403 && readText("same (1).txt") === "bravo",
                {status: badTok.status});

            const shortDup = await upload(prepA.sessionId, "f1", tokA, "xy");
            const stateA3: any = incomingTransfers.get(prepA.sessionId);
            rec("failed_retry_keeps_completed_file",
                shortDup.status === 400 && readText("same (1).txt") === "bravo"
                && stateA3?.status === "completed" && !stateA3?.error && stateA3?.savedFiles?.length === 1,
                {status: shortDup.status, state: stateA3?.status, error: stateA3?.error || ""});

            const recoverA = await upload(prepA.sessionId, "f1", tokA, "alpha");
            rec("completed_retry_remains_available_after_failed_attempt",
                recoverA.status === 200 && readText("same (1).txt") === "alpha"
                && !fs.existsSync(pathMod.join(recvDir, "same (2).txt")),
                {status: recoverA.status, names: listNames()});
        } catch (e: any) {
            rec("scenario_completed_retry", false, String(e?.stack || e));
        }

        try {
            // B：多文件会话中已完成文件在其余文件仍上传时被重复上传；全部完成后末尾文件可再次幂等重传。
            const prepB = await prepare({
                f0: {id: "f0", fileName: "a.txt", size: 3, fileType: "text/plain"},
                f1: {id: "f1", fileName: "b.txt", size: 3, fileType: "text/plain"},
            });
            const t0 = String(prepB.files?.f0 || "");
            const t1 = String(prepB.files?.f1 || "");
            const bf0 = await upload(prepB.sessionId, "f0", t0, "aaa");
            const bf0dup = await upload(prepB.sessionId, "f0", t0, "zzz");
            const stateB1: any = incomingTransfers.get(prepB.sessionId);
            rec("done_file_retry_while_session_receiving",
                bf0.status === 200 && bf0dup.status === 200
                && readText("a.txt") === "zzz" && !fs.existsSync(pathMod.join(recvDir, "b.txt"))
                && stateB1?.status === "receiving" && stateB1?.savedFiles?.length === 1,
                {first: bf0.status, dup: bf0dup.status, state: stateB1?.status, saved: stateB1?.savedFiles?.length});

            const bf1 = await upload(prepB.sessionId, "f1", t1, "bbb");
            const bf1dup = await upload(prepB.sessionId, "f1", t1, "ccc");
            const stateB2: any = incomingTransfers.get(prepB.sessionId);
            rec("multi_file_final_retry_keeps_state_and_count",
                bf1.status === 200 && bf1dup.status === 200
                && readText("a.txt") === "zzz" && readText("b.txt") === "ccc"
                && !fs.existsSync(pathMod.join(recvDir, "a (1).txt")) && !fs.existsSync(pathMod.join(recvDir, "b (1).txt"))
                && stateB2?.status === "completed" && stateB2?.savedFiles?.length === 2 && stateB2?.receivedBytes === 6,
                {first: bf1.status, dup: bf1dup.status, state: stateB2?.status, saved: stateB2?.savedFiles?.length, names: listNames()});
        } catch (e: any) {
            rec("scenario_multi_file_retry", false, String(e?.stack || e));
        }

        try {
            // C：带 SHA-256 校验：重传内容不匹配时保留首次已保存文件并返回终态 422；再次正确重传恢复 200。
            const shaHello = cryptoMod.createHash("sha256").update("hello", "utf8").digest("hex");
            const prepC = await prepare({f0: {id: "f0", fileName: "hash.txt", size: 5, fileType: "text/plain", sha256: shaHello}});
            const tokC = String(prepC.files?.f0 || "");
            const okC = await upload(prepC.sessionId, "f0", tokC, "hello");
            const mismatchC = await upload(prepC.sessionId, "f0", tokC, "world");
            const stateC1: any = incomingTransfers.get(prepC.sessionId);
            rec("checksum_mismatch_retry_preserves_original",
                okC.status === 200 && mismatchC.status === 422 && mismatchC.json?.checksumMismatch === true
                && mismatchC.json?.attempt === 3 && mismatchC.json?.maxAttempts === 3
                && readText("hash.txt") === "hello" && stateC1?.status === "completed" && !stateC1?.error
                && stateC1?.savedFiles?.length === 1,
                {first: okC.status, mismatch: mismatchC.status, body: mismatchC.json, text: readText("hash.txt"), state: stateC1?.status, error: stateC1?.error || ""});

            fs.rmSync(pathMod.join(recvDir, "hash.txt"), {force: true});
            const restoreC = await upload(prepC.sessionId, "f0", tokC, "hello");
            rec("completed_retry_recreates_missing_target",
                restoreC.status === 200 && readText("hash.txt") === "hello",
                {status: restoreC.status, exists: fs.existsSync(pathMod.join(recvDir, "hash.txt"))});
        } catch (e: any) {
            rec("scenario_checksum_retry", false, String(e?.stack || e));
        }
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        for (const sid of sessions) {
            try { clearIncomingPendingTimer(sid); } catch { /* 忽略 */ }
            try { incomingTransfers.delete(sid); } catch { /* 忽略 */ }
        }
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.length > 0 && checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.660 自检：网页互传浏览器端分片/断点续传上传。
 * 真实本地 HTTP 服务直接挂接 handleLocalSendRequest，覆盖：多分片 202 进度与单次尝试计数、
 * 偏移不一致 409 按服务端已收偏移重发、半途重试截断重写、跨分片 SHA-256 校验、传统整文件上传兼容、
 * 空文件分片上传、非法 offset 拒绝，以及网页上传脚本分片标记/语法。
 */
export async function lanTempChunkedUpload0660ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    // 网页上传脚本分片标记与语法：移动端也可执行。
    try {
        const html = getLanTempWebUploadHtmlForTest({config: {lanSyncDeviceName: "分片自检"}});
        let syntaxOk = false;
        let syntaxErr = "";
        try {
            const m = html.match(/<script>([\s\S]*)<\/script>/);
            if (!m) syntaxErr = "script tag missing";
            else { new Function(m[1]); syntaxOk = true; }
        } catch (se: any) {
            syntaxErr = String(se?.message || se);
        }
        rec("web_page_chunk_markers",
            html.includes(`var WEB_UPLOAD_CHUNK_BYTES = ${LAN_TEMP_WEB_UPLOAD_CHUNK_BYTES};`)
            && html.includes(`"&offset=" + encodeURIComponent(String(upOffset))`)
            && html.includes(`up.status === 202 && upData && typeof upData.received === "number"`)
            && html.includes(`up.status === 409 && upData && typeof upData.received === "number"`)
            && html.includes(`续传`) && html.includes(`8 MB 分片`)
            && syntaxOk,
            {syntaxOk, syntaxErr, hasChunkConst: html.includes(`var WEB_UPLOAD_CHUNK_BYTES = ${LAN_TEMP_WEB_UPLOAD_CHUNK_BYTES};`)});
    } catch (e: any) {
        rec("web_page_chunk_markers", false, String(e?.stack || e));
    }
    const req = getNativeRequire();
    if (!req) return {ok: checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node http 模块，分片上传 HTTP 自检在桌面端实测"};
    const http = req("http");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    const cryptoMod = req("crypto");
    let tmpDir = "";
    let server: any = null;
    const sessions: string[] = [];
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-chunk0660-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        const plugin: any = {
            config: {
                lanTempReceiveEnabled: true,
                lanTempLocalSendCompat: true,
                lanTempAutoAccept: true,
                lanTempAutoAcceptMode: "on",
                lanTempReceiveDir: recvDir,
                lanTempSaveHistory: false,
                lanTempOverwrite: false,
                lanTempVerifyChecksums: true,
                lanTempWebShareEnabled: false,
                lanTempReceivePin: "",
                lanSyncDeviceName: "分片上传自检",
            },
        };
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try {
                res.statusCode = status;
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify(obj));
            } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(plugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (method: string, pathName: string, body: string | Buffer = "", contentType = ""): Promise<{status: number; json: any}> => new Promise((resolve, reject) => {
            const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
            const headers: Record<string, string> = {};
            if (contentType) headers["Content-Type"] = contentType;
            if (buf.length || method === "POST" || method === "PUT") headers["Content-Length"] = String(buf.length);
            const r = http.request({host: "127.0.0.1", port, path: pathName, method, headers}, (resp: any) => {
                const chunks: Buffer[] = [];
                resp.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let parsed: any = null;
                    try { parsed = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
                    resolve({status: Number(resp.statusCode) || 0, json: parsed});
                });
            });
            r.on("error", reject);
            if (buf.length) r.write(buf);
            r.end();
        });
        const prepare = async (files: Record<string, any>): Promise<{status: number; sessionId: string; files: Record<string, string>}> => {
            const payload = {
                info: {alias: "分片上传自检端", version: "2.2", deviceModel: "Test", deviceType: "desktop", protocol: "http", port: 53317},
                files,
            };
            const out = await call("POST", "/api/localsend/v2/prepare-upload", JSON.stringify(payload), "application/json");
            const sessionId = String(out.json?.sessionId || "");
            if (sessionId) sessions.push(sessionId);
            return {status: out.status, sessionId, files: out.json?.files || {}};
        };
        const uploadAt = (sid: string, fileId: string, token: string, data: string | Buffer, offset?: number): Promise<{status: number; json: any}> => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
            const base = `/api/localsend/v2/upload?sessionId=${encodeURIComponent(sid)}&fileId=${encodeURIComponent(fileId)}&token=${encodeURIComponent(token)}`;
            return call("POST", typeof offset === "number" ? `${base}&offset=${offset}` : base, buf, "application/octet-stream");
        };
        const readBuf = (name: string): Buffer | null => {
            try { return fs.readFileSync(pathMod.join(recvDir, name)); } catch { return null; }
        };

        // A：三个分片依次上传，前两片 202 且进度递增，尝试次数仍为 1；最后一片 200 落盘。
        try {
            const prep = await prepare({f1: {id: "f1", fileName: "chunk.txt", size: 11, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const s0: any = incomingTransfers.get(prep.sessionId);
            const a1 = await uploadAt(prep.sessionId, "f1", tok, "hello", 0);
            const s1: any = incomingTransfers.get(prep.sessionId);
            const s1Snap = {status: s1?.status, receivedBytes: s1?.receivedBytes, written: s1?.fileWritten?.[0]};
            const a2 = await uploadAt(prep.sessionId, "f1", tok, " wor", 5);
            const s2: any = incomingTransfers.get(prep.sessionId);
            const s2Snap = {status: s2?.status, receivedBytes: s2?.receivedBytes, written: s2?.fileWritten?.[0]};
            const a3 = await uploadAt(prep.sessionId, "f1", tok, "ld", 9);
            const s3: any = incomingTransfers.get(prep.sessionId);
            rec("chunked_three_parts_progress_and_attempts",
                prep.status === 200 && !!tok && !!s0
                && a1.status === 202 && a1.json?.received === 5 && a1.json?.complete === false
                && a2.status === 202 && a2.json?.received === 9
                && a3.status === 200 && readBuf("chunk.txt")?.toString("utf8") === "hello world"
                && s1Snap.status === "receiving" && s1Snap.receivedBytes === 5 && s1Snap.written === 5
                && s2Snap.status === "receiving" && s2Snap.receivedBytes === 9 && s2Snap.written === 9
                && s3?.status === "completed" && s3?.receivedBytes === 11 && s3?.savedFiles?.length === 1
                && s3?.v2UploadAttempts?.[0] === 1,
                {a1: a1.status, a2: a2.status, a3: a3.status, s1: s1Snap, s2: s2Snap, s3: [s3?.status, s3?.receivedBytes, s3?.v2UploadAttempts], text: readBuf("chunk.txt")?.toString("utf8")});
        } catch (e: any) {
            rec("chunked_three_parts_progress_and_attempts", false, String(e?.stack || e));
        }

        try {
            // B：跳片 offset 返回 409 received=当前已收偏移，按回执重发后完成。
            const prep = await prepare({f1: {id: "f1", fileName: "resync.txt", size: 6, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const early = await uploadAt(prep.sessionId, "f1", tok, "cdef", 2);
            const p0 = await uploadAt(prep.sessionId, "f1", tok, "abc", 0);
            const skip = await uploadAt(prep.sessionId, "f1", tok, "f", 5);
            const done = await uploadAt(prep.sessionId, "f1", tok, "def", 3);
            const st: any = incomingTransfers.get(prep.sessionId);
            rec("offset_mismatch_resync_409",
                early.status === 409 && early.json?.received === 0 && early.json?.error === "Offset mismatch"
                && p0.status === 202 && p0.json?.received === 3
                && skip.status === 409 && skip.json?.received === 3
                && done.status === 200 && readBuf("resync.txt")?.toString("utf8") === "abcdef"
                && st?.status === "completed",
                {early: [early.status, early.json], p0: [p0.status, p0.json], skip: [skip.status, skip.json], done: done.status, text: readBuf("resync.txt")?.toString("utf8")});
        } catch (e: any) {
            rec("offset_mismatch_resync_409", false, String(e?.stack || e));
        }

        try {
            // C：同一 offset 重发时截断上次半途内容并重写，不残留多余尾字节。
            const prep = await prepare({f1: {id: "f1", fileName: "rewrite.txt", size: 6, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const first = await uploadAt(prep.sessionId, "f1", tok, "abc", 0);
            const retry = await uploadAt(prep.sessionId, "f1", tok, "abcdef", 0);
            const buf = readBuf("rewrite.txt");
            const st: any = incomingTransfers.get(prep.sessionId);
            rec("partial_retry_truncates_and_rewrites",
                first.status === 202 && first.json?.received === 3 && retry.status === 200
                && buf?.toString("utf8") === "abcdef" && buf?.length === 6
                && st?.status === "completed" && st?.receivedBytes === 6,
                {first: [first.status, first.json], retry: retry.status, text: buf?.toString("utf8"), len: buf?.length});
        } catch (e: any) {
            rec("partial_retry_truncates_and_rewrites", false, String(e?.stack || e));
        }

        try {
            // D：跨分片上传在最后一片收齐后按整文件 SHA-256 校验。
            const sha = cryptoMod.createHash("sha256").update("hello world", "utf8").digest("hex");
            const prep = await prepare({f1: {id: "f1", fileName: "sum.txt", size: 11, fileType: "text/plain", sha256: sha}});
            const tok = String(prep.files?.f1 || "");
            const c1 = await uploadAt(prep.sessionId, "f1", tok, "hello", 0);
            const c2 = await uploadAt(prep.sessionId, "f1", tok, " world", 5);
            const st: any = incomingTransfers.get(prep.sessionId);
            rec("checksum_verified_across_chunks",
                c1.status === 202 && c2.status === 200 && readBuf("sum.txt")?.toString("utf8") === "hello world"
                && st?.status === "completed" && st?.savedFiles?.[0]?.verified === true
                && st?.fileVerified?.[0] === true && st?.v2UploadAttempts?.[0] === 1,
                {c1: c1.status, c2: c2.status, saved: st?.savedFiles, verified: st?.fileVerified, attempts: st?.v2UploadAttempts});
        } catch (e: any) {
            rec("checksum_verified_across_chunks", false, String(e?.stack || e));
        }

        try {
            // E：传统整文件上传（不带 offset）保持原有行为。
            const prep = await prepare({f1: {id: "f1", fileName: "legacy.txt", size: 5, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const out = await uploadAt(prep.sessionId, "f1", tok, "alpha");
            const st: any = incomingTransfers.get(prep.sessionId);
            rec("legacy_whole_upload_preserved",
                out.status === 200 && readBuf("legacy.txt")?.toString("utf8") === "alpha" && st?.status === "completed",
                {status: out.status, text: readBuf("legacy.txt")?.toString("utf8"), state: st?.status});
        } catch (e: any) {
            rec("legacy_whole_upload_preserved", false, String(e?.stack || e));
        }

        try {
            // F：空文件用 offset=0 的空分片上传直接完成。
            const prep = await prepare({f1: {id: "f1", fileName: "empty.txt", size: 0, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const out = await uploadAt(prep.sessionId, "f1", tok, Buffer.alloc(0), 0);
            const st: any = incomingTransfers.get(prep.sessionId);
            const buf = readBuf("empty.txt");
            rec("empty_file_chunk_upload",
                out.status === 200 && !!buf && buf.length === 0 && st?.status === "completed" && st?.savedFiles?.length === 1,
                {status: out.status, exists: !!buf, len: buf?.length, state: st?.status});
        } catch (e: any) {
            rec("empty_file_chunk_upload", false, String(e?.stack || e));
        }

        try {
            // G：非法/越界 offset 在读取请求体前拒绝，不增加上传尝试次数。
            const prep = await prepare({f1: {id: "f1", fileName: "bad.txt", size: 4, fileType: "text/plain"}});
            const tok = String(prep.files?.f1 || "");
            const badText = await call("POST", `/api/localsend/v2/upload?sessionId=${encodeURIComponent(prep.sessionId)}&fileId=f1&token=${encodeURIComponent(tok)}&offset=abc`, Buffer.alloc(0), "application/octet-stream");
            const tooFar = await uploadAt(prep.sessionId, "f1", tok, "", 5);
            const st: any = incomingTransfers.get(prep.sessionId);
            rec("invalid_offset_rejected_before_attempt",
                badText.status === 400 && badText.json?.error === "Invalid offset"
                && tooFar.status === 400 && tooFar.json?.error === "Invalid offset"
                && st?.v2UploadAttempts?.[0] === 0 && st?.status === "accepted",
                {badText: [badText.status, badText.json], tooFar: [tooFar.status, tooFar.json], attempts: st?.v2UploadAttempts, state: st?.status});
        } catch (e: any) {
            rec("invalid_offset_rejected_before_attempt", false, String(e?.stack || e));
        }
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        for (const sid of sessions) {
            try { clearIncomingPendingTimer(sid); } catch { /* 忽略 */ }
            try { incomingTransfers.delete(sid); } catch { /* 忽略 */ }
        }
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.length > 0 && checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.661 自检：网页互传 PWA 清单、内嵌图标、Service Worker 与页面接入（参考 LocalSend manifest / service worker 安装与离线壳）。
 * 纯逻辑在桌面/移动端均执行；桌面端额外起本机 HTTP 服务真实校验路由回包与响应头。
 */
export async function lanTempWebPwa0661ForTest(pluginOverride?: any): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const decodeB64 = (b64: string): any => {
        if (typeof Buffer !== "undefined") return Buffer.from(b64, "base64");
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    };
    const pngInfo = (buf: any): {ok: boolean; width: number; height: number} => {
        const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        let sigOk = !!buf && buf.length >= 24;
        for (let i = 0; sigOk && i < sig.length; i++) if (buf[i] !== sig[i]) sigOk = false;
        const ihdr = sigOk && buf[12] === 0x49 && buf[13] === 0x48 && buf[14] === 0x44 && buf[15] === 0x52;
        const width = ihdr ? (((buf[16] << 24) | (buf[17] << 16) | (buf[18] << 8) | buf[19]) >>> 0) : 0;
        const height = ihdr ? (((buf[20] << 24) | (buf[21] << 16) | (buf[22] << 8) | buf[23]) >>> 0) : 0;
        return {ok: !!ihdr, width, height};
    };
    const testPlugin: any = {
        ...(pluginOverride || {}),
        config: {
            ...((pluginOverride && pluginOverride.config) || {}),
            lanSyncDeviceName: "PWA自检设备",
            lanTempReceiveEnabled: true,
            lanTempLocalSendCompat: true,
            lanTempAutoAccept: true,
            lanTempAutoAcceptMode: "on",
            lanTempSaveHistory: false,
            lanTempVerifyChecksums: false,
            lanTempReceivePin: "",
            lanTempWebShareEnabled: true,
        },
    };
    const swSource = buildLocalSendWebServiceWorker();
    const manifestSource = buildLocalSendWebManifest();

    // 1) 清单结构与图标声明、快捷方式、品牌文案约束
    try {
        const m = JSON.parse(manifestSource);
        const icons = Array.isArray(m.icons) ? m.icons : [];
        const has192 = icons.some((ic: any) => ic?.src === LOCAL_SEND_WEB_PWA_ICON_192_PATH && ic?.sizes === "192x192" && ic?.type === "image/png" && ic?.purpose === "any");
        const has512 = icons.some((ic: any) => ic?.src === LOCAL_SEND_WEB_PWA_ICON_512_PATH && ic?.sizes === "512x512" && ic?.type === "image/png" && ic?.purpose === "any");
        const hasMaskable = icons.some((ic: any) => ic?.src === LOCAL_SEND_WEB_PWA_ICON_512_PATH && ic?.purpose === "maskable");
        const shortcuts = Array.isArray(m.shortcuts) ? m.shortcuts : [];
        const hasUpload = shortcuts.some((s: any) => s?.url === "/?mode=upload" && s?.name === "发送文件到这台设备");
        const hasDownload = shortcuts.some((s: any) => s?.url === "/?mode=download" && s?.name === "下载共享文件");
        rec("manifest_structure_and_shortcuts",
            m.name === "局域网互传" && m.short_name === "局域网互传" && m.start_url === "/" && m.scope === "/"
            && m.display === "standalone" && m.theme_color === LOCAL_SEND_WEB_PWA_THEME_COLOR && m.background_color === LOCAL_SEND_WEB_PWA_BACKGROUND_COLOR
            && has192 && has512 && hasMaskable && hasUpload && hasDownload
            && !/localsend/i.test(manifestSource),
            {name: m.name, display: m.display, icons: icons.length, shortcuts: shortcuts.map((s: any) => s.url), has192, has512, hasMaskable});
    } catch (e: any) {
        rec("manifest_structure_and_shortcuts", false, String(e?.stack || e));
    }

    // 2) Service Worker 关键策略与语法（安装/激活/导航网络优先并回退离线壳/静态缓存优先/API 与 Range 直连）
    try {
        let syntaxOk = false;
        let syntaxErr = "";
        try { new Function(swSource); syntaxOk = true; } catch (se: any) { syntaxErr = String(se?.message || se); }
        const markers = [
            `var CACHE_NAME = "${LOCAL_SEND_WEB_PWA_CACHE_NAME}"`,
            "self.addEventListener(\"install\"", "self.addEventListener(\"activate\"", "self.addEventListener(\"fetch\"",
            "self.skipWaiting()", "self.clients.claim()", "request.mode === \"navigate\"",
            "networkFirstPage(request)", "networkFirstJson(request)", "request.headers.has(\"range\")",
            "path.indexOf(\"/api/\") === 0", "cache.put(request", "caches.match(request",
            "OFFLINE_HTML", "暂时无法连接接收方",
        ];
        const missing = markers.filter(mk => !swSource.includes(mk));
        rec("sw_markers_and_syntax",
            syntaxOk && missing.length === 0
            && swSource.includes(`"${LOCAL_SEND_WEB_PWA_MANIFEST_PATH}"`) && swSource.includes(`"${LOCAL_SEND_WEB_PWA_ICON_192_PATH}"`) && swSource.includes(`"${LOCAL_SEND_WEB_PWA_ICON_512_PATH}"`)
            && swSource.includes("if (path === \"/sw.js\" || path.indexOf(\"/api/\") === 0) return;"),
            {syntaxOk, syntaxErr, missing});
    } catch (e: any) {
        rec("sw_markers_and_syntax", false, String(e?.stack || e));
    }

    // 3) 内嵌 192/512 PNG 图标签名与尺寸
    try {
        const icon192 = decodeB64(LOCAL_SEND_WEB_PWA_ICON_192_B64);
        const icon512 = decodeB64(LOCAL_SEND_WEB_PWA_ICON_512_B64);
        const info192 = pngInfo(icon192);
        const info512 = pngInfo(icon512);
        rec("embedded_png_icons_192_512",
            info192.ok && info192.width === 192 && info192.height === 192 && icon192.length > 500
            && info512.ok && info512.width === 512 && info512.height === 512 && icon512.length > 1000,
            {icon192: {...info192, bytes: icon192.length}, icon512: {...info512, bytes: icon512.length}});
    } catch (e: any) {
        rec("embedded_png_icons_192_512", false, String(e?.stack || e));
    }

    // 4) 三类页面均接入 manifest/theme-color/apple-touch-icon 与 Service Worker 注册，内联脚本语法合法
    try {
        const pages = {
            upload: getLanTempWebUploadHtmlForTest(testPlugin),
            download: getLanTempWebDownloadHtmlForTest(testPlugin),
            forbidden: buildLocalSendWebForbiddenHtml(testPlugin, "网页互传未开启。"),
        };
        const required = [
            `<link rel="manifest" href="${LOCAL_SEND_WEB_PWA_MANIFEST_PATH}">`,
            `<meta name="theme-color" content="${LOCAL_SEND_WEB_PWA_THEME_COLOR}">`,
            `<link rel="apple-touch-icon" href="${LOCAL_SEND_WEB_PWA_ICON_192_PATH}">`,
            `navigator.serviceWorker.register("/sw.js")`,
        ];
        const detail: any = {};
        let allOk = true;
        for (const [name, html] of Object.entries(pages)) {
            const missing = required.filter(mk => !html.includes(mk));
            let syntaxOk = false;
            let syntaxErr = "";
            try {
                const m = html.match(/<script>([\s\S]*)<\/script>/);
                if (!m) syntaxErr = "script tag missing";
                else { new Function(m[1]); syntaxOk = true; }
            } catch (se: any) { syntaxErr = String(se?.message || se); }
            detail[name] = {missing, syntaxOk, ...(syntaxErr ? {syntaxErr} : {})};
            if (missing.length || !syntaxOk) allOk = false;
        }
        rec("pages_pwa_links_and_register", allOk, detail);
    } catch (e: any) {
        rec("pages_pwa_links_and_register", false, String(e?.stack || e));
    }

    const req = getNativeRequire();
    if (!req) return {ok: checks.length > 0 && checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node http 模块，PWA 路由 HTTP 自检在桌面端实测"};

    const http = req("http");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    let tmpDir = "";
    let server: any = null;
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-pwa0661-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        testPlugin.config.lanTempReceiveDir = recvDir;
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(testPlugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (method: string, pathName: string, headers: Record<string, string> = {}): Promise<{status: number; headers: Record<string, string>; text: string; buf: any}> => new Promise((resolve, reject) => {
            const r = http.request({host: "127.0.0.1", port, path: pathName, method, headers}, (resp: any) => {
                const chunks: any[] = [];
                resp.on("data", (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const buf = Buffer.concat(chunks);
                    const hdrs: Record<string, string> = {};
                    for (const [k, v] of Object.entries(resp.headers || {})) hdrs[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
                    resolve({status: Number(resp.statusCode) || 0, headers: hdrs, text: buf.toString("utf8"), buf});
                });
            });
            r.on("error", reject);
            r.end();
        });

        try {
            const man = await call("GET", LOCAL_SEND_WEB_PWA_MANIFEST_PATH);
            let parsed: any = null;
            try { parsed = JSON.parse(man.text); } catch { /* 忽略 */ }
            const alias = await call("GET", LOCAL_SEND_WEB_PWA_MANIFEST_ALIAS_PATH);
            rec("http_manifest_and_alias",
                man.status === 200 && String(man.headers["content-type"] || "").startsWith("application/manifest+json")
                && String(man.headers["cache-control"] || "").includes("max-age=3600")
                && String(man.headers["x-content-type-options"] || "") === "nosniff"
                && parsed?.display === "standalone" && parsed?.name === "局域网互传" && man.text === manifestSource
                && alias.status === 200 && alias.text === manifestSource,
                {status: man.status, contentType: man.headers["content-type"], cacheControl: man.headers["cache-control"], aliasStatus: alias.status});
        } catch (e: any) {
            rec("http_manifest_and_alias", false, String(e?.stack || e));
        }

        try {
            const i192 = await call("GET", LOCAL_SEND_WEB_PWA_ICON_192_PATH);
            const i512 = await call("GET", LOCAL_SEND_WEB_PWA_ICON_512_PATH);
            const expected192 = Buffer.from(LOCAL_SEND_WEB_PWA_ICON_192_B64, "base64");
            const expected512 = Buffer.from(LOCAL_SEND_WEB_PWA_ICON_512_B64, "base64");
            const head192 = await call("HEAD", LOCAL_SEND_WEB_PWA_ICON_192_PATH);
            const n192 = pngInfo(i192.buf);
            const n512 = pngInfo(i512.buf);
            rec("http_icon_bytes_and_head",
                i192.status === 200 && i192.headers["content-type"] === "image/png" && i192.buf.equals(expected192) && n192.width === 192 && n192.height === 192
                && i512.status === 200 && i512.headers["content-type"] === "image/png" && i512.buf.equals(expected512) && n512.width === 512 && n512.height === 512
                && head192.status === 200 && Number(head192.headers["content-length"] || 0) === expected192.length && head192.buf.length === 0,
                {i192: [i192.status, i192.buf.length, n192], i512: [i512.status, i512.buf.length, n512], head: [head192.status, head192.headers["content-length"], head192.buf.length]});
        } catch (e: any) {
            rec("http_icon_bytes_and_head", false, String(e?.stack || e));
        }

        try {
            const sw = await call("GET", LOCAL_SEND_WEB_PWA_SW_PATH);
            const swHead = await call("HEAD", LOCAL_SEND_WEB_PWA_SW_PATH);
            rec("http_service_worker_headers",
                sw.status === 200 && String(sw.headers["content-type"] || "").startsWith("application/javascript")
                && String(sw.headers["cache-control"] || "").includes("no-cache") && sw.headers["service-worker-allowed"] === "/"
                && sw.text === swSource && swHead.status === 200 && swHead.buf.length === 0,
                {status: sw.status, contentType: sw.headers["content-type"], cacheControl: sw.headers["cache-control"], allowed: sw.headers["service-worker-allowed"], len: sw.buf.length});
        } catch (e: any) {
            rec("http_service_worker_headers", false, String(e?.stack || e));
        }

        try {
            const up = await call("GET", "/?mode=upload");
            const csp = String(up.headers["content-security-policy"] || "");
            rec("http_page_csp_and_pwa_markup",
                up.status === 200 && csp.includes("manifest-src 'self'") && csp.includes("worker-src 'self'") && csp.includes("frame-ancestors 'none'")
                && String(up.headers["cache-control"] || "") === "no-store"
                && up.text.includes(`<link rel="manifest" href="${LOCAL_SEND_WEB_PWA_MANIFEST_PATH}">`)
                && up.text.includes(`<meta name="theme-color" content="${LOCAL_SEND_WEB_PWA_THEME_COLOR}">`)
                && up.text.includes(`navigator.serviceWorker.register("/sw.js")`),
                {status: up.status, csp, hasManifest: up.text.includes("rel=\"manifest\"")});
        } catch (e: any) {
            rec("http_page_csp_and_pwa_markup", false, String(e?.stack || e));
        }

        try {
            testPlugin.config.lanTempWebShareEnabled = false;
            const manOff = await call("GET", LOCAL_SEND_WEB_PWA_MANIFEST_PATH);
            const swOff = await call("GET", LOCAL_SEND_WEB_PWA_SW_PATH);
            const rootOff = await call("GET", "/");
            const postManifest = await call("POST", LOCAL_SEND_WEB_PWA_MANIFEST_PATH);
            rec("http_disabled_static_available_and_method_guard",
                manOff.status === 200 && swOff.status === 200 && rootOff.status === 403
                && rootOff.text.includes(`rel="manifest"`) && rootOff.text.includes(`navigator.serviceWorker.register("/sw.js")`)
                && postManifest.status === 405 && postManifest.text.includes("Method not allowed"),
                {manOff: manOff.status, swOff: swOff.status, rootOff: rootOff.status, post: [postManifest.status, postManifest.text.slice(0, 80)]});
        } catch (e: any) {
            rec("http_disabled_static_available_and_method_guard", false, String(e?.stack || e));
        } finally {
            testPlugin.config.lanTempWebShareEnabled = true;
        }
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.length > 0 && checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.662 自检：网页互传中英双语 i18n、语言协商与页面本地化。
 * 纯逻辑在桌面/移动端均执行；桌面端额外起本机 HTTP 服务校验 /i18n.json、页面、403 页与响应头。
 */
export async function lanTempWebI18n0662ForTest(pluginOverride?: any): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const zhDict = LOCAL_SEND_WEB_I18N_BY_LANG["zh-CN"];
    const enDict = LOCAL_SEND_WEB_I18N_BY_LANG["en-US"];
    const testPlugin: any = {
        ...(pluginOverride || {}),
        config: {
            ...((pluginOverride && pluginOverride.config) || {}),
            lanSyncDeviceName: "i18n-check-device",
            lanTempReceiveEnabled: true,
            lanTempLocalSendCompat: true,
            lanTempAutoAccept: true,
            lanTempAutoAcceptMode: "on",
            lanTempSaveHistory: false,
            lanTempVerifyChecksums: false,
            lanTempReceivePin: "",
            lanTempWebShareEnabled: true,
        },
    };

    // 1) 语言解析与优先级矩阵（?lang > Cookie > Accept-Language > 默认中文）
    try {
        const q = (s: string): URLSearchParams => new URLSearchParams(s);
        const cases: Array<[string, any, string, LocalSendWebLang, boolean]> = [
            ["normalize-zh", null, "", "zh-CN", false],
            ["normalize-zh-hans", null, "", "zh-CN", false],
            ["normalize-en-gb", null, "", "en-US", false],
            ["normalize-unknown", null, "", "zh-CN", false],
            ["query-en", {headers: {"accept-language": "zh-CN"}}, "lang=en-US", "en-US", true],
            ["query-zh-over-cookie", {headers: {cookie: "syfe_web_lang=en-US"}}, "lang=zh-CN", "zh-CN", true],
            ["cookie-over-header", {headers: {cookie: "a=1; syfe_web_lang=en-US", "accept-language": "zh-CN"}}, "", "en-US", false],
            ["query-invalid-falls-cookie", {headers: {cookie: "syfe_web_lang=en-US"}}, "lang=fr", "en-US", false],
            ["header-en-list", {headers: {"accept-language": "fr-FR,en-GB;q=0.9,zh-CN;q=0.5"}}, "", "en-US", false],
            ["header-zh-after-unknown", {headers: {"accept-language": "de-DE,zh-CN;q=0.8,en;q=0.6"}}, "", "zh-CN", false],
            ["header-zero-q", {headers: {"accept-language": "en;q=0,zh-CN;q=0.5"}}, "", "zh-CN", false],
            ["default-zh", {headers: {}}, "", "zh-CN", false],
        ];
        const detail: any[] = [];
        let ok = true;
        for (const [name, reqObj, queryStr, expLang, expExplicit] of cases) {
            let lang = "";
            let explicit = false;
            if (name.startsWith("normalize-")) {
                const input = name === "normalize-zh" ? "zh" : name === "normalize-zh-hans" ? "zh-Hans" : name === "normalize-en-gb" ? "en_GB" : "fr-FR";
                lang = normalizeLocalSendWebLang(input);
                explicit = lang === "zh-CN" ? false : false;
                const pass = lang === (name === "normalize-unknown" ? "" : expLang);
                if (!pass) ok = false;
                detail.push({name, lang});
                continue;
            }
            const resolved = resolveLocalSendWebLang(reqObj, q(queryStr));
            lang = resolved.lang;
            explicit = resolved.explicit;
            if (lang !== expLang || explicit !== expExplicit) {
                ok = false;
                detail.push({name, lang, explicit, expLang, expExplicit});
            }
        }
        rec("language_negotiation_matrix", ok && normalizeLocalSendWebLang("zh-Hans") === "zh-CN" && normalizeLocalSendWebLang("en_GB") === "en-US" && normalizeLocalSendWebLang("fr-FR") === "", detail);
    } catch (e: any) {
        rec("language_negotiation_matrix", false, String(e?.stack || e));
    }

    // 2) 双语字典契约：字段与上游 WebI18n 对齐、同键同量、非空，英文不含中文，品牌文案合规
    try {
        const keys = ["waiting", "enterPin", "invalidPin", "tooManyAttempts", "rejected", "uploadRejected", "busy", "files", "fileName", "size", "dropHint"];
        const zhKeys = Object.keys(zhDict).sort();
        const enKeys = Object.keys(enDict).sort();
        const allFilled = keys.every(k => typeof zhDict[k] === "string" && zhDict[k].trim().length > 0 && typeof enDict[k] === "string" && enDict[k].trim().length > 0);
        const enNoCjk = keys.every(k => !/[\u4e00-\u9fff]/.test(enDict[k]));
        const sameKeys = JSON.stringify(zhKeys) === JSON.stringify([...keys].sort()) && JSON.stringify(enKeys) === JSON.stringify([...keys].sort());
        const brandOk = !/localsend/i.test(JSON.stringify([zhDict, enDict]));
        rec("i18n_dictionary_contract", sameKeys && allFilled && enNoCjk && brandOk, {zhKeys, enKeys, allFilled, enNoCjk, brandOk});
    } catch (e: any) {
        rec("i18n_dictionary_contract", false, String(e?.stack || e));
    }

    // 3) 三页中英内容与可见文本检查（英文页可见文本不含中文；语言切换入口保留「简体中文」）
    try {
        const visible = (html: string): string => html
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/简体中文/g, "");
        const hasCjk = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);
        const zhUp = getLanTempWebUploadHtmlForTest(testPlugin);
        const enUp = getLanTempWebUploadHtmlForTest(testPlugin, "en-US");
        const enDown = getLanTempWebDownloadHtmlForTest(testPlugin, "en-US");
        const zhDown = getLanTempWebDownloadHtmlForTest(testPlugin);
        const en403 = buildLocalSendWebForbiddenHtml(testPlugin, "Web sharing is disabled.", "en-US");
        const zh403 = buildLocalSendWebForbiddenHtml(testPlugin, "网页互传未开启。", "zh-CN");
        const ok = zhUp.includes(`<html lang="zh-CN">`) && zhUp.includes("局域网互传 · 网页上传") && zhUp.includes("开始上传") && zhUp.includes(`data-web-lang="en-US"`)
            && enUp.includes(`<html lang="en-US">`) && enUp.includes("LAN Transfer · Web Upload") && enUp.includes("Choose Folder") && enUp.includes("Start Upload") && enUp.includes("Receive PIN (leave empty if not set)") && enUp.includes(`data-web-lang="zh-CN"`)
            && enDown.includes("LAN Transfer · Web Download") && enDown.includes("Load Shared Files") && enDown.includes("Text Preview") && enDown.includes("Upload files to the receiver instead")
            && zhDown.includes("局域网互传 · 网页下载") && zhDown.includes("加载共享文件")
            && en403.includes("Receiver:") && en403.includes("Web sharing is disabled.") && en403.includes("For local network use only")
            && zh403.includes("接收方：") && zh403.includes("网页互传未开启。")
            && !hasCjk(visible(enUp)) && !hasCjk(visible(enDown)) && !hasCjk(visible(en403));
        rec("localized_pages_content", ok, {
            zhUp: [zhUp.includes("局域网互传 · 网页上传"), zhUp.includes("开始上传")],
            enUpVisibleCjk: hasCjk(visible(enUp)),
            enDownVisibleCjk: hasCjk(visible(enDown)),
            en403VisibleCjk: hasCjk(visible(en403)),
            enUpMarkers: [enUp.includes("Choose Folder"), enUp.includes("Start Upload")],
        });
    } catch (e: any) {
        rec("localized_pages_content", false, String(e?.stack || e));
    }

    // 4) 中英脚本语法、T 助手、语言切换点击脚本与 PWA 接入
    try {
        const pages = {
            zhUpload: getLanTempWebUploadHtmlForTest(testPlugin),
            enUpload: getLanTempWebUploadHtmlForTest(testPlugin, "en-US"),
            zhDownload: getLanTempWebDownloadHtmlForTest(testPlugin),
            enDownload: getLanTempWebDownloadHtmlForTest(testPlugin, "en-US"),
        };
        const detail: any = {};
        let allOk = true;
        for (const [name, html] of Object.entries(pages)) {
            let syntaxOk = false;
            let syntaxErr = "";
            try {
                const m = html.match(/<script>([\s\S]*)<\/script>/);
                if (!m) syntaxErr = "script tag missing";
                else { new Function(m[1]); syntaxOk = true; }
            } catch (se: any) { syntaxErr = String(se?.message || se); }
            const lang = name.startsWith("en") ? "en-US" : "zh-CN";
            const markersOk = html.includes(`var LANG = ${JSON.stringify(lang)}`)
                && html.includes("function T(zh, en)") && html.includes("data-web-lang")
                && html.includes("location.href = url.toString()")
                && html.includes(`<link rel="manifest" href="${LOCAL_SEND_WEB_PWA_MANIFEST_PATH}">`)
                && html.includes(`navigator.serviceWorker.register("/sw.js")`);
            detail[name] = {syntaxOk, markersOk, ...(syntaxErr ? {syntaxErr} : {})};
            if (!syntaxOk || !markersOk) allOk = false;
        }
        rec("scripts_syntax_and_switch", allOk, detail);
    } catch (e: any) {
        rec("scripts_syntax_and_switch", false, String(e?.stack || e));
    }

    const req = getNativeRequire();
    if (!req) return {ok: checks.length > 0 && checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node http 模块，网页互传 i18n 路由 HTTP 自检在桌面端实测"};

    const http = req("http");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    let tmpDir = "";
    let server: any = null;
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-i18n0662-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        testPlugin.config.lanTempReceiveDir = recvDir;
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(testPlugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (method: string, pathName: string, headers: Record<string, string> = {}): Promise<{status: number; headers: Record<string, string>; text: string; buf: any}> => new Promise((resolve, reject) => {
            const r = http.request({host: "127.0.0.1", port, path: pathName, method, headers}, (resp: any) => {
                const chunks: any[] = [];
                resp.on("data", (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const buf = Buffer.concat(chunks);
                    const hdrs: Record<string, string> = {};
                    for (const [k, v] of Object.entries(resp.headers || {})) hdrs[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
                    resolve({status: Number(resp.statusCode) || 0, headers: hdrs, text: buf.toString("utf8"), buf});
                });
            });
            r.on("error", reject);
            r.end();
        });
        const visible = (html: string): string => html
            .replace(/<script[\s\S]*?<\/script>/gi, "")
            .replace(/<style[\s\S]*?<\/style>/gi, "")
            .replace(/简体中文/g, "");
        const hasCjk = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);

        // 5) /i18n.json 双语字典、查询参数 Cookie 与响应头
        try {
            const zh = await call("GET", "/i18n.json");
            const enHeader = await call("GET", "/i18n.json", {"Accept-Language": "en-US,en;q=0.9"});
            const enQuery = await call("GET", "/i18n.json?lang=en-US", {"Accept-Language": "zh-CN"});
            const zhQuery = await call("GET", "/i18n.json?lang=zh-CN", {"Cookie": "syfe_web_lang=en-US"});
            const enCookie = await call("GET", "/i18n.json", {"Cookie": "a=1; syfe_web_lang=en-US", "Accept-Language": "zh-CN"});
            const invalidQuery = await call("GET", "/i18n.json?lang=fr", {"Cookie": "syfe_web_lang=en-US"});
            const jZh = JSON.parse(zh.text || "{}");
            const jEn = JSON.parse(enHeader.text || "{}");
            const jQuery = JSON.parse(enQuery.text || "{}");
            const jZhQ = JSON.parse(zhQuery.text || "{}");
            const jCookie = JSON.parse(enCookie.text || "{}");
            const ok = zh.status === 200 && jZh.waiting === zhDict.waiting && zh.headers["content-language"] === "zh-CN"
                && String(zh.headers["vary"] || "").toLowerCase().includes("accept-language") && String(zh.headers["vary"] || "").toLowerCase().includes("cookie")
                && !zh.headers["set-cookie"]
                && enHeader.status === 200 && jEn.waiting === enDict.waiting && jEn.enterPin === "Enter receive PIN" && enHeader.headers["content-language"] === "en-US"
                && enQuery.status === 200 && jQuery.waiting === enDict.waiting && enQuery.headers["content-language"] === "en-US"
                && String(enQuery.headers["set-cookie"] || "").includes("syfe_web_lang=en-US; Path=/; Max-Age=31536000; SameSite=Lax")
                && zhQuery.status === 200 && jZhQ.waiting === zhDict.waiting && String(zhQuery.headers["set-cookie"] || "").includes("syfe_web_lang=zh-CN;")
                && enCookie.status === 200 && jCookie.waiting === enDict.waiting && enCookie.headers["content-language"] === "en-US" && !enCookie.headers["set-cookie"]
                && invalidQuery.status === 200 && JSON.parse(invalidQuery.text || "{}").waiting === enDict.waiting && !invalidQuery.headers["set-cookie"];
            rec("http_i18n_negotiation_and_headers", ok, {
                zh: [zh.status, zh.headers["content-language"], jZh.waiting],
                enHeader: [enHeader.status, enHeader.headers["content-language"], jEn.waiting],
                enQuery: [enQuery.status, enQuery.headers["set-cookie"]],
                zhQuery: [zhQuery.status, zhQuery.headers["set-cookie"]],
                enCookie: [enCookie.status, enCookie.headers["content-language"]],
            });
        } catch (e: any) {
            rec("http_i18n_negotiation_and_headers", false, String(e?.stack || e));
        }

        // 6) 上传/下载页语言协商、Cookie 设置与 HEAD
        try {
            const zhUp = await call("GET", "/?mode=upload");
            const enUp = await call("GET", "/?mode=upload", {"Accept-Language": "en-GB,en;q=0.9"});
            const enUpQuery = await call("GET", "/?mode=upload&lang=en-US", {"Accept-Language": "zh-CN"});
            const enDown = await call("GET", "/?mode=download&lang=en-US");
            const headEn = await call("HEAD", "/?mode=upload&lang=en-US");
            const ok = zhUp.status === 200 && zhUp.headers["content-language"] === "zh-CN" && zhUp.text.includes(`<html lang="zh-CN">`) && zhUp.text.includes("局域网互传 · 网页上传") && !zhUp.headers["set-cookie"]
                && enUp.status === 200 && enUp.headers["content-language"] === "en-US" && enUp.text.includes(`<html lang="en-US">`) && enUp.text.includes("LAN Transfer · Web Upload") && enUp.text.includes("Start Upload") && enUp.text.includes(`data-web-lang="zh-CN"`) && !hasCjk(visible(enUp.text)) && !enUp.headers["set-cookie"]
                && enUpQuery.status === 200 && String(enUpQuery.headers["set-cookie"] || "").includes("syfe_web_lang=en-US;")
                && enDown.status === 200 && enDown.headers["content-language"] === "en-US" && enDown.text.includes("LAN Transfer · Web Download") && enDown.text.includes("Load Shared Files") && !hasCjk(visible(enDown.text))
                && headEn.status === 200 && headEn.headers["content-language"] === "en-US" && headEn.buf.length === 0;
            rec("http_pages_i18n_and_head", ok, {
                zhUp: [zhUp.status, zhUp.headers["content-language"]],
                enUp: [enUp.status, enUp.headers["content-language"], hasCjk(visible(enUp.text))],
                enUpQuery: [enUpQuery.status, enUpQuery.headers["set-cookie"]],
                enDown: [enDown.status, enDown.headers["content-language"], hasCjk(visible(enDown.text))],
                headEn: [headEn.status, headEn.headers["content-language"], headEn.buf.length],
            });
        } catch (e: any) {
            rec("http_pages_i18n_and_head", false, String(e?.stack || e));
        }

        // 7) 403 页中英双语与关闭网页互传后的 /i18n.json 行为
        try {
            testPlugin.config.lanTempReceiveEnabled = false;
            const zh403 = await call("GET", "/?mode=upload");
            const en403 = await call("GET", "/?mode=upload", {"Accept-Language": "en-US"});
            testPlugin.config.lanTempWebShareEnabled = false;
            const rootEn = await call("GET", "/", {"Accept-Language": "en-US"});
            const i18nOffEn = await call("GET", "/i18n.json?lang=en-US");
            const i18nOffZh = await call("GET", "/i18n.json");
            const ok = zh403.status === 403 && zh403.headers["content-language"] === "zh-CN" && zh403.text.includes("本机尚未开启")
                && en403.status === 403 && en403.headers["content-language"] === "en-US" && en403.text.includes("web uploads are temporarily unavailable") && en403.text.includes(`<html lang="en-US">`) && !hasCjk(visible(en403.text))
                && rootEn.status === 403 && rootEn.headers["content-language"] === "en-US" && rootEn.text.includes("Web sharing is disabled.") && rootEn.text.includes("For local network use only") && !hasCjk(visible(rootEn.text))
                && i18nOffEn.status === 403 && i18nOffEn.headers["content-language"] === "en-US" && String(i18nOffEn.headers["set-cookie"] || "").includes("syfe_web_lang=en-US;") && i18nOffEn.text.includes("Web sharing is disabled")
                && i18nOffZh.status === 403 && i18nOffZh.headers["content-language"] === "zh-CN" && i18nOffZh.text.includes("网页互传未开启");
            rec("http_forbidden_and_disabled_i18n", ok, {
                zh403: [zh403.status, zh403.headers["content-language"]],
                en403: [en403.status, en403.headers["content-language"], hasCjk(visible(en403.text))],
                rootEn: [rootEn.status, rootEn.headers["content-language"], rootEn.text.includes("Web sharing is disabled.")],
                i18nOffEn: [i18nOffEn.status, i18nOffEn.headers["set-cookie"], i18nOffEn.text.slice(0, 100)],
                i18nOffZh: [i18nOffZh.status, i18nOffZh.text.slice(0, 100)],
            });
        } catch (e: any) {
            rec("http_forbidden_and_disabled_i18n", false, String(e?.stack || e));
        } finally {
            testPlugin.config.lanTempWebShareEnabled = true;
            testPlugin.config.lanTempReceiveEnabled = true;
        }

        // 8) Vary/Content-Language/CSP 与 POST 方法保护（i18n 路由）
        try {
            const getEn = await call("GET", "/i18n.json?lang=en-US");
            const post = await call("POST", "/i18n.json?lang=en-US", {"Content-Length": "0"});
            const csp = String(getEn.headers["content-security-policy"] || "");
            const vary = String(getEn.headers["vary"] || "").toLowerCase();
            const ok = getEn.status === 200 && vary.includes("accept-language") && vary.includes("cookie")
                && String(getEn.headers["cache-control"] || "") === "no-store"
                && getEn.headers["x-content-type-options"] === "nosniff"
                && String(getEn.headers["content-type"] || "").startsWith("application/json")
                && post.status === 405 && post.text.includes("Method not allowed")
                && String(post.headers["x-content-type-options"] || "") === "nosniff"
                && (csp === "" || csp.includes("default-src"));
            rec("http_headers_and_method_guard", ok, {
                status: getEn.status, vary: getEn.headers["vary"], cache: getEn.headers["cache-control"],
                contentType: getEn.headers["content-type"], post: [post.status, post.text.slice(0, 80)],
            });
        } catch (e: any) {
            rec("http_headers_and_method_guard", false, String(e?.stack || e));
        }
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        try { if (tmpDir) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        ok: checks.length > 0 && checks.every(c => c.pass),
        skipped: false,
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 计算接收进度统计：整体百分比、瞬时平滑速度、剩余时间、已完成文件数与当前接收文件。
 * prev 为上一次轮询样本；未提供时速度按 0 处理（等待下一轮计算）。
 * 累计字节少于 500 KiB 时不估算速度与剩余时间（与发送进度同口径，参考 LocalSend 8e999736）。
 */
export function computeLanTempProgressStats(
    view: Pick<LanTempTransferView, "status" | "receivedBytes" | "totalBytes" | "files" | "fileReceivedBytes" | "fileDone">,
    prev: {t: number; bytes: number; speedBps?: number} | null,
    now = Date.now(),
): LanTempProgressStats {
    const totalBytes = Math.max(0, Number(view?.totalBytes) || 0);
    const receivedBytes = Math.max(0, Number(view?.receivedBytes) || 0);
    const files = Array.isArray(view?.files) ? view.files : [];
    const done = Array.isArray(view?.fileDone) ? view.fileDone : [];
    let totalFiles = 0;
    let finishedFiles = 0;
    let activeFileIndex = -1;
    for (let i = 0; i < files.length; i++) {
        if (files[i]?.skipped === true) continue;
        totalFiles++;
        if (done[i] === true) finishedFiles++;
        else if (activeFileIndex < 0) activeFileIndex = i;
    }
    const percent = totalBytes > 0
        ? Math.max(0, Math.min(100, Math.floor(receivedBytes / totalBytes * 100)))
        : (view?.status === "completed" ? 100 : 0);
    let speedBps = 0;
    if (receivedBytes >= LAN_TEMP_SPEED_MIN_BYTES && prev && now > prev.t) {
        const dt = (now - prev.t) / 1000;
        const delta = Math.max(0, receivedBytes - Math.max(0, Number(prev.bytes) || 0));
        if (dt > 0.05 && delta > 0) {
            const inst = delta / dt;
            const prevSpeed = Math.max(0, Number(prev.speedBps) || 0);
            speedBps = prevSpeed > 0 ? prevSpeed * 0.5 + inst * 0.5 : inst;
        }
    }
    const remaining = Math.max(0, totalBytes - receivedBytes);
    const etaSec = speedBps > 0 ? Math.ceil(remaining / speedBps) : null;
    return {percent, speedBps, etaSec, finishedFiles, totalFiles, activeFileIndex};
}

/** 速率格式化（接收/发送进度展示）。 */
export function formatLanTempSpeed(bps: number): string {
    // 与文件大小保持一致：十进制（1 KB = 1000 B），KB/MB/GB 固定一位小数。
    const n = Math.max(0, Number(bps) || 0);
    if (n < 1000) return `${Math.round(n)} B/s`;
    if (n < 1000 * 1000) return `${(n / 1000).toFixed(1)} KB/s`;
    if (n < 1000 * 1000 * 1000) return `${(n / 1000 / 1000).toFixed(1)} MB/s`;
    return `${(n / 1000 / 1000 / 1000).toFixed(1)} GB/s`;
}

/** 时长格式化（参考 LocalSend 07650f46 剩余时间展示：秒 / 分秒 / 时 分 / 天 时 分）。 */
export function formatLanTempDuration(seconds: number): string {
    const raw = Number(seconds);
    if (!Number.isFinite(raw)) return "0 秒";
    const s = Math.max(0, Math.round(raw || 0));
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m < 60) return r > 0 ? `${m} 分 ${r} 秒` : `${m} 分`;
    if (s < 86400) {
        const h = Math.floor(m / 60);
        const mm = m % 60;
        return mm > 0 ? `${h} 小时 ${mm} 分` : `${h} 小时`;
    }
    const days = Math.floor(s / 86400);
    const afterDays = s % 86400;
    const hours = Math.floor(afterDays / 3600);
    const minutes = Math.floor((afterDays % 3600) / 60);
    return `${days} 天 ${hours} 小时 ${minutes} 分`;
}

/**
 * 时间格式化（参考 LocalSend 9529e915 respect system date and time formats）：
 * 不锁定 zh-CN 与 24 小时制，使用运行环境的系统区域/时制偏好；WebView 不支持 Intl 时回退 toLocale*。
 */
export function formatLanTempSystemDateTime(ts: number, opts: {timeOnly?: boolean} = {}): string {
    const n = Number(ts);
    const d = new Date(Number.isFinite(n) && n > 0 ? n : 0);
    if (!Number.isFinite(d.getTime())) return "";
    try {
        const fmt = new Intl.DateTimeFormat(undefined, opts.timeOnly
            ? {hour: "2-digit", minute: "2-digit"}
            : {year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"});
        return fmt.format(d);
    } catch {
        try {
            return opts.timeOnly ? d.toLocaleTimeString() : d.toLocaleString();
        } catch {
            return "";
        }
    }
}

function removeDirQuiet(abs: string): void {
    if (!abs) return;
    if (isSharedStoragePath(abs)) {
        void sharedRemove(abs).catch(() => { /* 目录可能还不存在或已清理 */ });
        return;
    }
    try {
        const req = getNativeRequire();
        if (!req) return;
        req("fs").rmSync(abs, {recursive: true, force: true});
    } catch { /* 忽略 */ }
}

function isTerminalTempStatus(status: LanTempTransferStatus): boolean {
    return status === "completed" || status === "rejected" || status === "cancelled" || status === "expired" || status === "failed";
}

function pruneTempIncoming(now = Date.now()): void {
    for (const [id, state] of incomingTransfers) {
        if (state.status === "pending" && now - state.createdAt > TEMP_PENDING_TTL_MS) {
            clearIncomingPendingTimer(id);
            state.status = "expired";
            state.error = "等待确认超时";
            state.updatedAt = now;
            syncIncomingAwakeHold(state);
            continue;
        }
        if (isTerminalTempStatus(state.status) && now - state.updatedAt > TEMP_TERMINAL_HISTORY_MS) {
            clearIncomingPendingTimer(id);
            releaseIncomingAwakeHold(id);
            abortTempIncomingUploads(id);
            incomingTransfers.delete(id);
        }
    }
}

function emitTempChanged(plugin: any, id: string, kind: string, state?: LanTempIncomingState): void {
    if (state && state.status !== "pending") clearIncomingPendingTimer(id);
    syncIncomingAwakeHold(state);
    try {
        window.dispatchEvent(new CustomEvent("syfe:lan-temp-changed", {detail: {id, kind}}));
    } catch { /* 忽略 */ }
    if (kind === "offer" && state && !tempUiState.count) {
        try {
            const count = state.files.length;
            showMessage(`收到来自「${state.senderName || "局域网设备"}」的临时文件请求（${count} 个文件），请打开局域网同步 →「局域网临时传送」处理`, 7000, "info");
        } catch { /* 忽略 */ }
    }
    void plugin;
}

/** 临时传送面板打开期间抑制系统通知；返回释放函数。 */
export function acquireLanTempUi(): () => void {
    tempUiState.count++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        tempUiState.count = Math.max(0, tempUiState.count - 1);
    };
}

function tempDirReady(state: LanTempIncomingState): void {
    const {fs, path: pathMod} = readNodeFs();
    fs.mkdirSync(state.savedDir, {recursive: true});
    lanTempAssertNativePathWithinRoot(state.savedDir, state.savedDir, "接收目录", fs, pathMod);
    fs.mkdirSync(state.stagingDir, {recursive: true});
    // 参考 Syncthing 738262989 os.Root：暂存目录也必须真实位于接收目录内，避免预置符号链接把分片写到根外。
    lanTempAssertNativePathWithinRoot(state.savedDir, state.stagingDir, "临时暂存目录", fs, pathMod);
}

function failTempState(state: LanTempIncomingState, message: string, plugin: any): void {
    state.status = "failed";
    state.error = message;
    state.updatedAt = Date.now();
    abortTempIncomingUploads(state.id);
    removeDirQuiet(state.stagingDir);
    emitTempChanged(plugin, state.id, "failed", state);
}

export function listLanTempTransfers(): LanTempTransferView[] {
    pruneTempIncoming();
    return Array.from(incomingTransfers.values())
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(tempView);
}

export function getLanTempTransfer(id: string): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    return state ? tempView(state) : null;
}

/** 自动接收完成后的「打开文件」提示数据（参考 LocalSend OpenFileDialog）。 */
export interface LanTempAutoOpenPromptData {
    fileName: string;
    fileSize: number;
    path: string;
    savedDir: string;
    transferId: string;
    /** 接收历史中对应的真实条目（可用「从历史移除」；关闭历史记录或未命中时缺省）。 */
    historyEntry?: LanTempHistoryEntry;
}

/**
 * 判断一次刚完成的临时接收是否应弹出「打开文件」倒计时提示（参考 LocalSend receive_controller onFileUploadResult）：
 * - 仅完整成功的自动接收（快速保存 / 仅收藏 / 网页互传自动接收，state.autoAccepted=true）；
 * - 文本消息请求不弹出；
 * - 取本次会话最后保存成功的文件（与 LocalSend 事件 filePath 一致）；
 * - 命中接收历史时携带真实条目，便于打开失败弹窗中移除历史。
 */
export function resolveLanTempAutoOpenPrompt(view: LanTempTransferView | null | undefined, plugin?: any): LanTempAutoOpenPromptData | null {
    if (!view || view.status !== "completed" || view.autoAccepted !== true) return null;
    if (view.messageRequest === true) return null;
    const saved = Array.isArray(view.savedFiles) && view.savedFiles.length ? view.savedFiles[view.savedFiles.length - 1] : null;
    const targetPath = String(saved?.path || "");
    if (!saved || !targetPath) return null;
    const fileName = String(saved.rel || targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath);
    const transferId = String(view.id || "");
    let historyEntry: LanTempHistoryEntry | undefined;
    try {
        historyEntry = listLanTempHistory(tempHistoryMaxFor(plugin), plugin)
            .find(item => item.transferId === transferId && item.isMessage !== true && item.path === targetPath);
    } catch { /* 忽略历史读取失败 */ }
    return {
        fileName,
        fileSize: Math.max(0, Number(saved.size) || 0),
        path: targetPath,
        savedDir: String(view.savedDir || ""),
        transferId,
        ...(historyEntry ? {historyEntry} : {}),
    };
}

/**
 * 测试用：构造一条已完成的自动接收会话并广播 completed 事件（用于 0.6.669 CDP 端到端验证）。
 * 调用后由真实的事件监听器决定是否弹出打开文件提示。
 */
export function seedLanTempAutoCompleted0669ForTest(
    plugin: any,
    opts: {fileName?: string; filePath?: string; autoAccepted?: boolean; messageRequest?: boolean; withHistory?: boolean} = {},
): {id: string; fileName: string; filePath: string; entryId: string} {
    const now = Date.now();
    const id = "auto0669" + now.toString(36) + (++tempSeq).toString(36);
    const fileName = String(opts.fileName || "syfe-auto-open-0669.txt");
    const fileSize = 321;
    const filePath = String(opts.filePath || `E:/HOME/Local/siyuan-test-ws/${fileName}`);
    const savedDir = filePath.replace(/[\\/][^\\/]*$/, "");
    const files: LanTempFileEntry[] = [{rel: fileName, originalRel: fileName, size: fileSize, mtimeMs: now}];
    const state: LanTempIncomingState = {
        id,
        senderId: "auto-0669-peer",
        senderName: "自动接收测试设备",
        senderAddress: "127.0.0.1",
        message: opts.messageRequest === true ? "文本消息" : "自动接收完成",
        ...(opts.messageRequest === true ? {messageRequest: true, messagePreview: "自动接收测试文本"} : {}),
        files,
        totalBytes: fileSize,
        receivedBytes: fileSize,
        createdAt: now,
        updatedAt: now,
        status: "completed",
        autoAccepted: opts.autoAccepted !== false,
        autoAcceptedFromFavorite: false,
        autoAcceptedFromWebShare: false,
        savedDir,
        savedFiles: [{rel: fileName, path: filePath, size: fileSize, verified: true}],
        error: "",
        stagingDir: "",
        fileWritten: [fileSize],
        doneFiles: [true],
        hashes: [],
        fileVerified: [true],
        verifyChecksums: false,
    };
    incomingTransfers.set(id, state);
    let entryId = "";
    if (opts.withHistory !== false) {
        pushTempHistory(plugin, {
            transferId: id,
            fileName,
            fileSize,
            senderId: state.senderId,
            senderName: state.senderName,
            message: state.message,
            path: filePath,
            savedDir,
            timestamp: now,
            verified: true,
        });
        entryId = readTempHistory(plugin).find(item => item.transferId === id)?.id || "";
    }
    emitTempChanged(plugin, id, "completed", state);
    return {id, fileName, filePath, entryId};
}

/** 0.6.669 自检：自动接收完成打开文件提示判定（纯逻辑，DOM 端到端由 CDP 覆盖）。 */
export function lanTempAutoOpen0669ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    const makeView = (patch: Partial<LanTempTransferView> = {}): LanTempTransferView => ({
        id: "t-auto-0669",
        senderId: "peer",
        senderName: "测试设备",
        senderAddress: "127.0.0.1",
        message: "",
        files: [{rel: "a.txt", originalRel: "a.txt", size: 10, mtimeMs: 1}, {rel: "b.txt", originalRel: "b.txt", size: 20, mtimeMs: 1}],
        totalBytes: 30,
        receivedBytes: 30,
        createdAt: 1,
        updatedAt: 2,
        status: "completed",
        autoAccepted: true,
        savedDir: "/tmp/auto-0669",
        savedFiles: [
            {rel: "a.txt", path: "/tmp/auto-0669/a.txt", size: 10, verified: true},
            {rel: "b.txt", path: "/tmp/auto-0669/b.txt", size: 20, verified: true},
        ],
        error: "",
        ...patch,
    });
    try {
        const data = resolveLanTempAutoOpenPrompt(makeView());
        add("completed_auto_accept_returns_last_file", !!data && data.fileName === "b.txt" && data.path === "/tmp/auto-0669/b.txt" && data.fileSize === 20 && data.transferId === "t-auto-0669", data);
    } catch (e: any) {
        add("completed_auto_accept_returns_last_file", false, String(e?.stack || e));
    }
    try {
        const pending = makeView({status: "pending"});
        const failed = makeView({status: "failed"});
        const manual = makeView({autoAccepted: false});
        add("requires_completed_and_auto_accepted", resolveLanTempAutoOpenPrompt(pending) === null && resolveLanTempAutoOpenPrompt(failed) === null && resolveLanTempAutoOpenPrompt(manual) === null, {
            pending: resolveLanTempAutoOpenPrompt(pending), failed: resolveLanTempAutoOpenPrompt(failed), manual: resolveLanTempAutoOpenPrompt(manual),
        });
    } catch (e: any) {
        add("requires_completed_and_auto_accepted", false, String(e?.stack || e));
    }
    try {
        const msg = makeView({messageRequest: true});
        const previewMsg = makeView({messagePreview: "文本消息"});
        const noSaved = makeView({savedFiles: []});
        const emptyPath = makeView({savedFiles: [{rel: "x.txt", path: "", size: 1}]});
        add("message_and_missing_file_excluded",
            resolveLanTempAutoOpenPrompt(msg) === null && resolveLanTempAutoOpenPrompt(previewMsg) !== null
            && resolveLanTempAutoOpenPrompt(noSaved) === null && resolveLanTempAutoOpenPrompt(emptyPath) === null, {
                msg: resolveLanTempAutoOpenPrompt(msg), noSaved: resolveLanTempAutoOpenPrompt(noSaved), emptyPath: resolveLanTempAutoOpenPrompt(emptyPath),
            });
    } catch (e: any) {
        add("message_and_missing_file_excluded", false, String(e?.stack || e));
    }
    try {
        const favorite = makeView({autoAcceptedFromFavorite: true});
        const web = makeView({autoAcceptedFromWebShare: true});
        const a = resolveLanTempAutoOpenPrompt(favorite);
        const b = resolveLanTempAutoOpenPrompt(web);
        add("favorite_and_web_share_included", !!a && !!b && a.fileName === "b.txt" && b.fileName === "b.txt", {a, b});
    } catch (e: any) {
        add("favorite_and_web_share_included", false, String(e?.stack || e));
    }
    const KEY = "syfe.lanTemp.history.v1";
    let origHist: string | null = null;
    try {
        origHist = localStorage.getItem(KEY);
        const base = {id: "th-auto-0669", transferId: "t-auto-0669", fileName: "b.txt", fileSize: 20, senderId: "peer", senderName: "测试设备", message: "", path: "/tmp/auto-0669/b.txt", savedDir: "/tmp/auto-0669", timestamp: 2, verified: true};
        localStorage.setItem(KEY, JSON.stringify([base]));
        const hit = resolveLanTempAutoOpenPrompt(makeView());
        localStorage.setItem(KEY, JSON.stringify([{...base, path: "/tmp/auto-0669/a.txt"}, {...base, id: "th-msg", isMessage: true}]));
        const miss = resolveLanTempAutoOpenPrompt(makeView());
        add("history_entry_matched_or_fallback", hit?.historyEntry?.id === "th-auto-0669" && hit?.historyEntry?.path === "/tmp/auto-0669/b.txt"
            && miss?.historyEntry === undefined, {hit: hit?.historyEntry, miss: miss?.historyEntry});
    } catch (e: any) {
        add("history_entry_matched_or_fallback", false, String(e?.stack || e));
    } finally {
        try {
            if (origHist == null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, origHist);
        } catch { /* 忽略 */ }
    }
    try {
        const fakePlugin: any = {config: {lanTempSaveHistory: false}};
        const seeded = seedLanTempAutoCompleted0669ForTest(fakePlugin, {fileName: "seed-0669.txt", withHistory: false});
        const view = getLanTempTransfer(seeded.id);
        const data = resolveLanTempAutoOpenPrompt(view, fakePlugin);
        const ok = !!data && data.fileName === "seed-0669.txt" && data.path.endsWith("seed-0669.txt") && data.historyEntry === undefined && seeded.entryId === "";
        clearFinishedLanTempTransfers();
        add("seed_completed_view_and_resolve", ok, {seeded, data});
    } catch (e: any) {
        add("seed_completed_view_and_resolve", false, String(e?.stack || e));
    }
    const failed = checks.filter(c => !c.pass).map(c => c.name);
    return {passed: failed.length === 0, total: checks.length, failed, checks};
}

/** 接收方在确认前修改待接收文件：跳过/恢复（参考 LocalSend 接收选项）或重命名目标相对路径。 */
export function updateLanTempPendingSelection(
    plugin: any,
    id: string,
    index: number,
    patch: {keep?: boolean; rel?: string},
): {ok: boolean; error?: string; view?: LanTempTransferView} {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") {
        return {ok: false, error: "当前状态不可修改接收选项", view: state ? tempView(state) : undefined};
    }
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= state.files.length) {
        return {ok: false, error: "文件序号无效", view: tempView(state)};
    }
    const entry = state.files[i];
    if (typeof patch?.keep === "boolean") {
        if (patch.keep) delete entry.skipped;
        else entry.skipped = true;
    }
    if (typeof patch?.rel === "string") {
        try {
            const rel = cleanTempRel(patch.rel);
            if (!rel) throw new Error("文件名无效");
            entry.rel = rel;
        } catch (e) {
            return {ok: false, error: (e as Error)?.message || String(e), view: tempView(state)};
        }
    }
    state.updatedAt = Date.now();
    void plugin;
    return {ok: true, view: tempView(state)};
}

/**
 * 校验待接收单文件的保存文件名（参考 LocalSend FileNameInputDialog + filename.is_valid）：
 * 仅允许修改文件名本身，不允许路径分隔符；按跨平台安全规则拒绝空名、. / ..、
 * 非法字符、尾随空格/句点与 Windows 保留设备名；输入未带扩展名时沿用原文件扩展名。
 */
export function validateLanTempSingleFileName(
    originalRel: string,
    rawInput: string,
    currentRel?: string,
): {ok: boolean; error?: string; rel?: string; name?: string; extended?: boolean} {
    const original = String(originalRel || currentRel || "").replace(/\\/g, "/");
    const current = String(currentRel || original).replace(/\\/g, "/");
    const currentSlash = current.lastIndexOf("/");
    const dir = currentSlash >= 0 ? current.slice(0, currentSlash + 1) : "";
    const originalBase = original.slice(original.lastIndexOf("/") + 1);
    let name = String(rawInput ?? "").normalize("NFC").trim();
    if (!name) return {ok: false, error: "文件名不能为空"};
    if (name === "." || name === "..") return {ok: false, error: "文件名不能为 . 或 .."};
    if (/[\\/]/.test(name)) return {ok: false, error: "文件名不能包含路径分隔符 / 或 \\"};
    if (/[<>:"|?*]/.test(name) || hasLanTempControlChar(name)) return {ok: false, error: "文件名不能包含 \\ / : * ? \" < > | 或控制字符"};
    if (/[ .]$/.test(name)) return {ok: false, error: "文件名不能以空格或句点结尾"};
    let extended = false;
    const originalDot = originalBase.lastIndexOf(".");
    if (!name.includes(".") && originalDot > 0) {
        name += originalBase.slice(originalDot);
        extended = true;
    }
    const stem = name.split(".")[0] || name;
    if (LAN_TEMP_RESERVED_DEVICE_RE.test(stem)) return {ok: false, error: `文件名不能使用系统保留名 ${stem}`};
    if (tempUtf8ByteLength(name) > LAN_TEMP_MAX_NAME_BYTES) return {ok: false, error: `文件名过长（最多 ${LAN_TEMP_MAX_NAME_BYTES} 字节）`};
    const rel = `${dir}${name}`;
    if (rel.length > 1024) return {ok: false, error: "文件名过长"};
    return {ok: true, rel, name, extended};
}

/** 按单文件改名弹窗结果更新待确认请求中的文件相对路径（保留目录与原扩展名）。 */
export function renameLanTempPendingFile(
    plugin: any,
    id: string,
    index: number,
    rawInput: string,
): {ok: boolean; error?: string; view?: LanTempTransferView; rel?: string; name?: string; extended?: boolean} {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") {
        return {ok: false, error: "当前状态不可修改接收选项", view: state ? tempView(state) : undefined};
    }
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= state.files.length) {
        return {ok: false, error: "文件序号无效", view: tempView(state)};
    }
    const entry = state.files[i];
    if (entry.skipped === true) {
        return {ok: false, error: "已跳过的文件不可重命名", view: tempView(state)};
    }
    const originalRel = entry.originalRel || entry.rel;
    const checked = validateLanTempSingleFileName(originalRel, rawInput, entry.rel);
    if (!checked.ok || !checked.rel) return {ok: false, error: checked.error || "文件名无效", view: tempView(state)};
    if (!entry.originalRel) entry.originalRel = entry.rel;
    entry.rel = checked.rel;
    state.updatedAt = Date.now();
    void plugin;
    return {ok: true, view: tempView(state), rel: checked.rel, name: checked.name, extended: checked.extended};
}

/** 构造临时接收暂存目录路径（支持桌面绝对路径与移动端共享文件夹 VPath）。 */
function tempStagingDirIn(baseDir: string, id: string): string {
    if (isSharedStoragePath(baseDir)) return tempJoinVPath(baseDir, ".syfe-temp-" + id);
    const req = getNativeRequire();
    if (req) {
        try {
            return req("path").join(baseDir, ".syfe-temp-" + id);
        } catch { /* 回退字符串拼接 */ }
    }
    return baseDir.replace(/[\\/]+$/, "") + "/.syfe-temp-" + id;
}

/**
 * 校验并规范化单次接收目标目录输入（参考 LocalSend ReceiveOptionsPage destination 编辑）。
 * 空字符串表示使用默认/全局接收目录；桌面端支持绝对路径、相对工作空间路径与 /data/... 映射；
 * 移动端仅接受共享文件夹路径（shared://…），与移动端实际写入能力一致。
 */
export function validateLanTempDestinationInput(plugin: any, rawDir: string): {ok: boolean; error?: string; path?: string; reset?: boolean} {
    const text = String(rawDir ?? "").trim();
    if (!text) return {ok: true, path: "", reset: true};
    if (/[\u0000\r\n]/.test(text)) return {ok: false, error: "接收目录不能包含换行符或空字符"};
    if (isSharedStoragePath(text)) {
        const rest = text.replace(/^shared:\/\//i, "").replace(/^\/+|\/+$/g, "");
        if (!rest) return {ok: false, error: "共享文件夹目录不能为空（例如 shared://Download）"};
        if (!isMobileFrontend()) return {ok: false, error: "shared:// 路径仅适用于移动端"};
        return {ok: true, path: `shared://${rest}`};
    }
    if (isMobileFrontend()) {
        return {ok: false, error: "移动端接收目录需为共享文件夹路径（例如 shared://Download）"};
    }
    let abs = text;
    if (/^\/data(\/|$)/i.test(text)) abs = toSystemPath(text, getWorkspacePath());
    const req = getNativeRequire();
    if (req) {
        try {
            const pathMod = req("path");
            if (!pathMod.isAbsolute(abs)) abs = pathMod.join(getWorkspacePath(), abs);
            abs = pathMod.normalize(abs);
        } catch { /* 保持原样 */ }
    }
    if (!abs) return {ok: false, error: "接收目录无效"};
    void plugin;
    return {ok: true, path: abs};
}

/**
 * 更改某条待确认临时接收请求的单次目标目录（参考 LocalSend ReceiveOptionsPage.setSessionDestinationDir）。
 * 仅 pending 状态可改；只影响本次接收，不修改全局 lanTempReceiveDir 设置；传空字符串恢复默认目录。
 */
export function setLanTempPendingDestination(
    plugin: any,
    id: string,
    rawDir: string,
): {ok: boolean; error?: string; view?: LanTempTransferView} {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") {
        return {ok: false, error: "当前状态不可修改接收目录", view: state ? tempView(state) : undefined};
    }
    const checked = validateLanTempDestinationInput(plugin, rawDir);
    if (!checked.ok) return {ok: false, error: checked.error || "接收目录无效", view: tempView(state)};
    if (checked.reset) {
        delete state.destDir;
        state.savedDir = resolveLanTempReceiveDir(plugin);
    } else {
        state.destDir = checked.path || "";
        state.savedDir = state.destDir;
    }
    if (state.savedDir) state.stagingDir = tempStagingDirIn(state.savedDir, state.id);
    state.updatedAt = Date.now();
    return {ok: true, view: tempView(state)};
}

export interface LanTempQuickRenameOptions {
    /** counter：前缀 + 递增序号；random：随机 UUID v4（保留扩展名） */
    mode: "counter" | "random";
    prefix?: string;
    padZero?: boolean;
    sortBeforehand?: boolean;
}

/** 参考 LocalSend QuickActionsDialog：只对未跳过的文件重命名，保留目录与扩展名（扩展名保留原大小写，隐藏文件前导点属于文件名）。 */
export function computeLanTempQuickRenameMap(
    files: Array<{rel: string; skipped?: boolean}>,
    opts: LanTempQuickRenameOptions,
    uuidFactory: () => string = lanTempUuidV4,
): {ok: boolean; error?: string; rels: Record<number, string>} {
    const rels: Record<number, string> = {};
    const kept: Array<{index: number; rel: string}> = [];
    for (let i = 0; i < files.length; i++) {
        if (files[i]?.skipped !== true) kept.push({index: i, rel: String(files[i]?.rel || "")});
    }
    if (!kept.length) return {ok: true, rels};
    const mode = opts?.mode === "random" ? "random" : "counter";
    if (mode === "random") {
        for (const entry of kept) {
            let uuid = "";
            try {
                uuid = String(uuidFactory() || "").trim().toLowerCase();
            } catch {
                uuid = "";
            }
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(uuid)) uuid = lanTempUuidV4();
            rels[entry.index] = lanTempRenameBaseKeepExt(entry.rel, uuid);
        }
        return {ok: true, rels};
    }
    const prefix = String(opts?.prefix ?? "");
    const prefixErr = validateLanTempQuickRenamePrefix(prefix);
    if (prefixErr) return {ok: false, error: prefixErr, rels};
    const ordered = opts?.sortBeforehand === true
        ? [...kept].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
        : kept;
    const width = String(ordered.length).length;
    for (let i = 0; i < ordered.length; i++) {
        let number = String(i + 1);
        if (opts?.padZero === true) number = number.padStart(width, "0");
        rels[ordered[i].index] = lanTempRenameBaseKeepExt(ordered[i].rel, `${prefix}${number}`);
    }
    return {ok: true, rels};
}

function lanTempUuidV4(): string {
    try {
        const c: any = (globalThis as any).crypto;
        if (c?.randomUUID) return String(c.randomUUID()).toLowerCase();
        if (c?.getRandomValues) {
            const b = new Uint8Array(16);
            c.getRandomValues(b);
            b[6] = (b[6] & 0x0f) | 0x40;
            b[8] = (b[8] & 0x3f) | 0x80;
            const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
            return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        }
    } catch {
        // 回退到 Math.random
    }
    const seg = (n: number): string => {
        let out = "";
        for (let i = 0; i < n; i++) out += Math.floor(Math.random() * 16).toString(16);
        return out;
    };
    return `${seg(8)}-${seg(4)}-4${seg(3)}-${((8 + Math.floor(Math.random() * 4)).toString(16))}${seg(3)}-${seg(12)}`;
}

function validateLanTempQuickRenamePrefix(prefix: string): string {
    if (prefix.length > 180) return "前缀过长（最多 180 个字符）";
    if (/[<>:"/\\|?*]/.test(prefix) || hasLanTempControlChar(prefix)) return "前缀不能包含 \\ / : * ? \" < > | 或控制字符";
    if (prefix === "." || prefix === "..") return "前缀不能是 . 或 ..";
    if (/[ .]$/.test(prefix)) return "前缀不能以空格或句点结尾";
    return "";
}

/** 参考 LocalSend 89881acb：快捷重命名示例扩展名保留原大小写，隐藏文件前导点不作为扩展名分隔符。 */
export function lanTempRenameExtSuffix(rel: string): string {
    const slash = rel.lastIndexOf("/");
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot + 1) : "";
    return ext ? `.${ext}` : "";
}

function lanTempRenameBaseKeepExt(rel: string, newBase: string): string {
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = base.lastIndexOf(".");
    // 参考 LocalSend 89881acb：隐藏文件的前导点不是扩展名分隔符（.bashrc → .bashrc (2)；.config.json → .config (2).json），
    // 扩展名保留原大小写（Photo.JPG → Photo (2).JPG）。
    const ext = dot > 0 ? base.slice(dot + 1) : "";
    return `${dir}${ext ? `${newBase}.${ext}` : newBase}`;
}

/** 对待确认请求应用快捷重命名（参考 LocalSend QuickActionsDialog：计数器 / 随机 UUID）。 */
export function applyLanTempPendingQuickRename(
    plugin: any,
    id: string,
    opts: LanTempQuickRenameOptions,
    uuidFactory?: () => string,
): {ok: boolean; error?: string; view?: LanTempTransferView} {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") {
        return {ok: false, error: "当前状态不可修改接收选项", view: state ? tempView(state) : undefined};
    }
    const result = computeLanTempQuickRenameMap(state.files, opts, uuidFactory);
    if (!result.ok) return {ok: false, error: result.error, view: tempView(state)};
    for (const key of Object.keys(result.rels)) {
        const i = Number(key);
        if (Number.isInteger(i) && i >= 0 && i < state.files.length) state.files[i].rel = result.rels[i];
    }
    state.updatedAt = Date.now();
    void plugin;
    return {ok: true, view: tempView(state)};
}

/** 待确认请求恢复原始文件名并重新勾选全部文件（参考 LocalSend 接收选项重置）。 */
export function resetLanTempPendingSelection(
    plugin: any,
    id: string,
): {ok: boolean; error?: string; view?: LanTempTransferView} {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") {
        return {ok: false, error: "当前状态不可修改接收选项", view: state ? tempView(state) : undefined};
    }
    for (const entry of state.files) {
        delete entry.skipped;
        if (entry.originalRel) entry.rel = entry.originalRel;
    }
    state.updatedAt = Date.now();
    void plugin;
    return {ok: true, view: tempView(state)};
}

/** 测试/调试：直接注入一条待确认的临时接收请求（桌面端与移动端界面测试共用，不经过网络）。 */
export function seedLanTempPendingTransferForTest(
    files: Array<{rel: string; size?: number; skipped?: boolean}>,
    opts?: {senderName?: string; message?: string; senderId?: string; senderFingerprint?: string; messagePreview?: string},
): LanTempTransferView {
    const now = Date.now();
    const id = "test" + now.toString(36) + (++tempSeq).toString(36);
    const used = new Set<string>();
    const entries: LanTempFileEntry[] = [];
    let totalBytes = 0;
    for (const f of Array.isArray(files) ? files : []) {
        const rel = dedupeTempRel(cleanTempRel(String(f?.rel || "file")), used);
        const size = Math.max(0, Number(f?.size) || 0);
        totalBytes += size;
        entries.push({rel, originalRel: rel, size, mtimeMs: now, ...(f?.skipped ? {skipped: true} : {})});
    }
    const state: LanTempIncomingState = {
        id,
        senderId: String(opts?.senderId || "test-sender").slice(0, 120),
        senderName: String(opts?.senderName || "测试设备").slice(0, 120),
        senderAddress: "127.0.0.1",
        message: String(opts?.message || "").slice(0, 1000),
        files: entries,
        totalBytes,
        receivedBytes: 0,
        createdAt: now,
        updatedAt: now,
        status: "pending",
        autoAccepted: false,
        autoAcceptedFromFavorite: false,
        autoAcceptedFromWebShare: false,
        savedDir: "",
        savedFiles: [],
        error: "",
        stagingDir: "",
        fileWritten: entries.map(() => 0),
        doneFiles: entries.map(() => false),
        hashes: [],
        fileVerified: entries.map(() => false),
        verifyChecksums: false,
        ...(opts?.senderFingerprint
            ? {v2SenderFingerprint: String(opts.senderFingerprint).trim().toUpperCase()}
            : {}),
        ...(typeof opts?.messagePreview === "string" && opts.messagePreview
            ? {messagePreview: opts.messagePreview}
            : {}),
    };
    incomingTransfers.set(id, state);
    scheduleIncomingPendingExpiry((typeof window !== "undefined" ? (window as any)?.syfePlugin : null), state);
    return tempView(state);
}

/** 测试/调试：注入一条接收中/已完成的临时接收记录（用于验证进度速度、剩余时间与逐文件进度展示）。 */
export function seedLanTempReceivingTransferForTest(
    files: Array<{rel: string; size?: number; received?: number; done?: boolean; skipped?: boolean}>,
    opts?: {status?: "accepted" | "receiving" | "completed"; destDir?: string; savedDir?: string; senderName?: string},
): LanTempTransferView {
    const now = Date.now();
    const id = "recv" + now.toString(36) + (++tempSeq).toString(36);
    const status = opts?.status === "completed" ? "completed" : (opts?.status === "accepted" ? "accepted" : "receiving");
    const destDir = String(opts?.destDir || "").trim();
    const savedDir = String(opts?.savedDir || destDir || defaultLanTempReceiveDir()).trim();
    const used = new Set<string>();
    const entries: LanTempFileEntry[] = [];
    const fileWritten: number[] = [];
    const doneFiles: boolean[] = [];
    const savedFiles: LanTempSavedFile[] = [];
    let totalBytes = 0;
    let receivedBytes = 0;
    for (const f of Array.isArray(files) ? files : []) {
        const rel = dedupeTempRel(cleanTempRel(String(f?.rel || "file")), used);
        const size = Math.max(0, Number(f?.size) || 0);
        const skipped = f?.skipped === true;
        const done = skipped || f?.done === true || status === "completed";
        const rec = skipped ? 0 : Math.min(size, Math.max(0, Number(f?.received ?? (done ? size : 0)) || 0));
        entries.push({rel, originalRel: rel, size, mtimeMs: now, ...(skipped ? {skipped: true} : {})});
        fileWritten.push(rec);
        doneFiles.push(done);
        if (!skipped) {
            totalBytes += size;
            receivedBytes += rec;
            if (done && status === "completed") {
                savedFiles.push({rel, path: savedDir.replace(/[\\/]+$/, "") + "/" + rel, size});
            }
        }
    }
    const state: LanTempIncomingState = {
        id,
        senderId: "test-receiver-sender",
        senderName: String(opts?.senderName || "测试设备").slice(0, 120),
        senderAddress: "127.0.0.1",
        message: "",
        files: entries,
        totalBytes,
        receivedBytes,
        createdAt: now - 5000,
        updatedAt: now,
        status,
        autoAccepted: false,
        autoAcceptedFromFavorite: false,
        autoAcceptedFromWebShare: false,
        ...(destDir ? {destDir} : {}),
        savedDir,
        savedFiles,
        error: "",
        stagingDir: "",
        fileWritten,
        doneFiles,
        hashes: [],
        fileVerified: entries.map(() => false),
        verifyChecksums: false,
    };
    incomingTransfers.set(id, state);
    return tempView(state);
}

/** 测试/调试：把注入的接收记录切换为已完成（用于验证 0.6.559 传送完成 3 秒倒计时与取消自动关闭）。 */
export function completeLanTempReceivingForTest(id: string): LanTempTransferView | null {
    const state = incomingTransfers.get(String(id || ""));
    if (!state) return null;
    state.status = "completed";
    state.updatedAt = Date.now();
    state.receivedBytes = state.totalBytes;
    state.error = "";
    if (!state.savedDir) state.savedDir = defaultLanTempReceiveDir();
    state.savedFiles = [];
    state.files.forEach((f, i) => {
        state.fileWritten[i] = f.skipped === true ? 0 : f.size;
        state.doneFiles[i] = true;
        if (f.skipped !== true) {
            state.savedFiles.push({rel: f.rel, path: `${state.savedDir.replace(/[\\/]+$/, "")}/${f.rel}`, size: f.size});
        }
    });
    return tempView(state);
}

export function acceptLanTempTransfer(
    plugin: any,
    id: string,
    selection?: {keep?: boolean[]; rename?: Record<number, string>},
): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") return state ? tempView(state) : null;
    // 参考 LocalSend ReceiveSession message：单文本文件 + preview 视为文本消息，不落盘；确认后直接记入历史并让发送端收到 204。
    if (typeof state.messagePreview === "string") {
        const content = state.messagePreview;
        const bytes = tempUtf8ByteLength(content);
        state.savedDir = "";
        state.savedFiles = [];
        state.totalBytes = bytes;
        state.receivedBytes = bytes;
        for (let i = 0; i < state.files.length; i++) {
            state.fileWritten[i] = 0;
            state.doneFiles[i] = true;
        }
        state.status = "completed";
        state.error = "";
        state.updatedAt = Date.now();
        removeDirQuiet(state.stagingDir);
        pushTempHistory(plugin, {
            transferId: state.id,
            fileName: content,
            fileSize: bytes,
            senderId: state.senderId,
            senderName: state.senderName || "局域网设备",
            message: state.message || "文本消息",
            path: "",
            savedDir: "",
            timestamp: Date.now(),
            isMessage: true,
        });
        emitTempChanged(plugin, state.id, "completed", state);
        return tempView(state);
    }
    try {
        state.savedDir = state.destDir || resolveLanTempReceiveDir(plugin);
        if (state.destDir) state.stagingDir = tempStagingDirIn(state.savedDir, state.id);
        if (isSharedStoragePath(state.savedDir)) {
            // 共享文件夹走 Android 桥接(异步):目录在首个分片到达时创建
            if (!isSharedStorageBridgeAvailable()) throw new Error("当前客户端不支持共享文件夹写入");
        } else {
            tempDirReady(state);
        }
    } catch (e) {
        failTempState(state, `创建接收目录失败: ${(e as Error)?.message || e}`, plugin);
        return tempView(state);
    }
    // 应用接收方逐文件选择：跳过的不下载、不计入总大小；保留的文件按最终名称去重。
    const keepArr = Array.isArray(selection?.keep) ? selection!.keep : [];
    const renameMap = selection?.rename && typeof selection.rename === "object" ? selection.rename : {};
    for (let i = 0; i < state.files.length; i++) {
        const entry = state.files[i];
        if (keepArr[i] === false) entry.skipped = true;
        else if (keepArr[i] === true) delete entry.skipped;
        const renamed = renameMap[i];
        if (typeof renamed === "string" && renamed.trim()) {
            try {
                entry.rel = cleanTempRel(renamed);
            } catch {
                /* 非法名称忽略，保留原名称（UI 已提前校验） */
            }
        }
    }
    const used = new Set<string>();
    let effectiveTotal = 0;
    let keptCount = 0;
    for (let i = 0; i < state.files.length; i++) {
        const entry = state.files[i];
        if (entry.skipped) {
            state.fileWritten[i] = 0;
            state.doneFiles[i] = true;
            continue;
        }
        keptCount++;
        try {
            entry.rel = dedupeTempRel(cleanTempRel(entry.rel), used);
        } catch {
            entry.rel = dedupeTempRel(`file-${i + 1}`, used);
        }
        effectiveTotal += Number(entry.size) || 0;
    }
    state.totalBytes = effectiveTotal;
    state.receivedBytes = 0;
    state.updatedAt = Date.now();
    if (keptCount === 0) {
        state.status = "completed";
        state.error = "";
        removeDirQuiet(state.stagingDir);
        emitTempChanged(plugin, state.id, "completed", state);
        return tempView(state);
    }
    state.status = "accepted";
    state.error = "";
    emitTempChanged(plugin, state.id, "accepted", state);
    return tempView(state);
}

export function rejectLanTempTransfer(plugin: any, id: string): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") return state ? tempView(state) : null;
    state.status = "rejected";
    state.error = "接收方拒绝了请求";
    state.updatedAt = Date.now();
    abortTempIncomingUploads(state.id);
    removeDirQuiet(state.stagingDir);
    emitTempChanged(plugin, state.id, "rejected", state);
    return tempView(state);
}

function notifyLocalSendSenderCancel(state: LanTempIncomingState): void {
    if (!state.v2Mode) return;
    const port = Number(state.v2SenderPort) || 0;
    const protocol = String(state.v2SenderProtocol || "http").toLowerCase();
    const host = String(state.senderAddress || "").trim();
    if (!port || !host || (protocol !== "http" && protocol !== "https")) return;
    const pathQuery = `/api/localsend/v2/cancel?sessionId=${encodeURIComponent(state.id)}`;
    if (protocol === "https") {
        const base = `https://${formatLanHostForUrl(host)}:${port}`;
        void localSendRawRequest(base, pathQuery, "POST", {}, null, 4000, undefined, state.v2SenderFingerprint)
            .catch(() => { /* 对端已离线时忽略取消通知失败 */ });
        return;
    }
    const url = `http://${formatLanHostForUrl(host)}:${port}${pathQuery}`;
    void localHttp(url, "POST", withLanOutgoingHeaders({}, {close: !!getNativeRequire()}), null, 4000).catch(() => { /* 对端已离线时忽略取消通知失败 */ });
}

export function cancelLanTempTransfer(plugin: any, id: string, opts?: {notifySender?: boolean}): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || isTerminalTempStatus(state.status)) return state ? tempView(state) : null;
    // 参考 LocalSend 接收端 cancelSession：除终止本地会话外，还要通知发送端取消（否则发送端会继续上传）
    if (opts?.notifySender !== false) notifyLocalSendSenderCancel(state);
    state.status = "cancelled";
    state.error = "传输已取消";
    state.updatedAt = Date.now();
    abortTempIncomingUploads(state.id);
    removeDirQuiet(state.stagingDir);
    emitTempChanged(plugin, state.id, "cancelled", state);
    return tempView(state);
}

export function clearFinishedLanTempTransfers(): void {
    for (const [id, state] of incomingTransfers) {
        if (isTerminalTempStatus(state.status)) {
            releaseIncomingAwakeHold(id);
            abortTempIncomingUploads(id);
            incomingTransfers.delete(id);
        }
    }
}

/**
 * 关闭临时接收/停止服务时终止所有非终态接收会话（参考 LocalSend df428285：
 * 已停止服务器排队的 prepare-upload 事件不能再被确认或继续上传）。
 * 返回被终止的会话数；v2 会话会向发送端回发 /v2/cancel。
 */
export function cancelActiveLanTempTransfers(plugin: any, reason = "接收方已关闭临时接收"): number {
    pruneTempIncoming();
    const msg = String(reason || "接收方已关闭临时接收").slice(0, 200);
    let count = 0;
    for (const state of incomingTransfers.values()) {
        if (isTerminalTempStatus(state.status)) continue;
        if (state.v2Mode) notifyLocalSendSenderCancel(state);
        state.status = "cancelled";
        state.error = msg;
        state.updatedAt = Date.now();
        abortTempIncomingUploads(state.id);
        removeDirQuiet(state.stagingDir);
        emitTempChanged(plugin, state.id, "cancelled", state);
        count++;
    }
    return count;
}

export interface LanTempStaleCleanupResult {
    removed: number;
    scanned: number;
    errors: string[];
}

/**
 * 清理接收目录下崩溃/强制退出遗留的临时产物：
 * - `.syfe-temp-*` 暂存目录（仅目录，且跳过仍在进行的会话）；
 * - `.syfe-ldl-*.part` 远端共享下载写到一半的临时文件。
 * 默认只清理超过 24 小时（参考 Syncthing KeepTemporariesH）的条目，支持本地目录与移动端共享目录。
 */
export async function cleanupStaleLanTempArtifacts(
    plugin: any,
    opts?: {maxAgeMs?: number; receiveDir?: string},
): Promise<LanTempStaleCleanupResult> {
    const out: LanTempStaleCleanupResult = {removed: 0, scanned: 0, errors: []};
    const configuredAge = Number(opts?.maxAgeMs);
    const maxAgeMs = Number.isFinite(configuredAge) && configuredAge >= 0 ? configuredAge : LAN_TEMP_STALE_ARTIFACT_MS;
    const dir = String(opts?.receiveDir || resolveLanTempReceiveDir(plugin) || "").trim();
    if (!dir) return out;
    const now = Date.now();
    const activeNames = new Set<string>();
    for (const state of incomingTransfers.values()) {
        if (isTerminalTempStatus(state.status) || !state.stagingDir) continue;
        const base = state.stagingDir.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
        if (base) activeNames.add(base);
    }
    const isCandidate = (name: string, isDir: boolean): boolean => {
        if (!name) return false;
        if (name.startsWith(".syfe-temp-")) return isDir;
        return /^\.syfe-ldl-.*\.part$/.test(name);
    };
    if (isSharedStoragePath(dir)) {
        if (!isSharedStorageBridgeAvailable()) return out;
        try {
            const entries = await sharedListDir(dir);
            for (const e of entries) {
                if (!isCandidate(e.name, !!e.isDir) || activeNames.has(e.name)) continue;
                out.scanned++;
                const updatedMs = (Number(e.updated) || 0) * 1000;
                if (updatedMs > 0 && now - updatedMs < maxAgeMs) continue;
                try {
                    await sharedRemove(tempJoinVPath(dir, e.name));
                    out.removed++;
                } catch (err) {
                    out.errors.push(`${e.name}: ${(err as Error)?.message || err}`);
                }
            }
        } catch (err) {
            out.errors.push(String((err as Error)?.message || err));
        }
        return out;
    }
    const req = getNativeRequire();
    if (!req) return out;
    try {
        const fs = req("fs");
        const pathMod = req("path");
        if (!fs.existsSync(dir)) return out;
        for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
            const name = String(ent?.name || "");
            const isDir = !!ent?.isDirectory?.();
            if (!isCandidate(name, isDir) || activeNames.has(name)) continue;
            out.scanned++;
            const full = pathMod.join(dir, name);
            let mtimeMs = 0;
            try {
                mtimeMs = Number(fs.statSync(full).mtimeMs) || 0;
            } catch {
                continue;
            }
            if (mtimeMs > 0 && now - mtimeMs < maxAgeMs) continue;
            try {
                fs.rmSync(full, {recursive: true, force: true});
                out.removed++;
            } catch (err) {
                out.errors.push(`${name}: ${(err as Error)?.message || err}`);
            }
        }
    } catch (err) {
        out.errors.push(String((err as Error)?.message || err));
    }
    return out;
}

export function resetLanTempState(): void {
    for (const id of Array.from(activeTempUploads.keys())) abortTempIncomingUploads(id);
    releaseAllIncomingPendingTimers();
    releaseAllIncomingAwakeHolds();
    for (const state of incomingTransfers.values()) removeDirQuiet(state.stagingDir);
    incomingTransfers.clear();
    for (const out of outboundLocalSendSessions.values()) {
        try { out.abort(); } catch { /* 忽略 */ }
    }
    outboundLocalSendSessions.clear();
    localSendV3NonceState.received.clear();
    localSendV3NonceState.generated.clear();
    localSendV3NonceState.lastReceivedBytes = 0;
    localSendV3NonceState.lastGeneratedBytes = 0;
    tempWebSessions.clear();
}

export interface LanTempOpenPathResult {
    ok: boolean;
    error: string;
    missing?: boolean;
}

/**
 * 打开/定位本机路径并返回结果（参考 LocalSend CannotOpenFileDialog）：
 * 文件不存在、没有可用默认应用或 Electron 调用失败时不再静默吞掉，交由界面提示并可处理历史记录。
 */
export async function openLanTempReceiveFolderResult(pathToShow?: string, asDirectory = false): Promise<LanTempOpenPathResult> {
    const target = String(pathToShow || "");
    if (!target) return {ok: false, error: "未记录保存路径"};
    const req = getNativeRequire();
    if (!req) return {ok: false, error: "当前环境不支持打开本机文件"};
    try {
        const fs = req("fs");
        if (fs?.existsSync && !fs.existsSync(target)) {
            return {ok: false, missing: true, error: "文件或文件夹不存在，可能已被移动或删除"};
        }
    } catch { /* 无法检查时继续交给系统打开，由返回值给出原因 */ }
    try {
        const {shell} = req("electron");
        if (asDirectory) {
            if (!shell?.openPath) return {ok: false, error: "当前环境不支持调用系统默认应用"};
            const err = await shell.openPath(target);
            if (err) return {ok: false, error: String(err)};
            return {ok: true, error: ""};
        }
        if (shell?.showItemInFolder) {
            shell.showItemInFolder(target);
            return {ok: true, error: ""};
        }
        if (shell?.openPath) {
            const err = await shell.openPath(target);
            if (err) return {ok: false, error: String(err)};
            return {ok: true, error: ""};
        }
        return {ok: false, error: "当前环境不支持定位文件"};
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e || "系统调用失败")};
    }
}

export function openLanTempReceiveFolder(pathToShow?: string, asDirectory = false): Promise<void> {
    return openLanTempReceiveFolderResult(pathToShow, asDirectory).then(() => undefined);
}

/** 读取插件私有临时请求 JSON（参考 LocalSend d73532df：超限返回 413，且不销毁连接以便回包）。 */
function readTempBody(req: any): Promise<any> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (status: number, message: string): void => {
            if (settled) return;
            settled = true;
            const err: any = new Error(message);
            err.status = status;
            reject(err);
        };
        const declared = Number(req?.headers?.["content-length"]);
        if (Number.isFinite(declared) && declared > TEMP_BODY_LIMIT) {
            fail(413, `请求体过大（上限 ${Math.floor(TEMP_BODY_LIMIT / 1024)} KiB）`);
            try { req.resume?.(); } catch { /* 忽略 */ }
            return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            if (settled) return;
            size += c.length;
            if (size > TEMP_BODY_LIMIT) {
                chunks.length = 0;
                fail(413, `请求体过大（上限 ${Math.floor(TEMP_BODY_LIMIT / 1024)} KiB）`);
                try {
                    req.removeAllListeners("data");
                    req.resume?.();
                } catch { /* 忽略 */ }
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => {
            if (settled) return;
            settled = true;
            try {
                const raw = Buffer.concat(chunks).toString("utf8") || "{}";
                resolve(JSON.parse(raw));
            } catch (e) {
                const err: any = new Error(`请求体不是有效 JSON: ${(e as Error)?.message || e}`);
                err.status = 400;
                reject(err);
            }
        });
        req.on("error", (e: Error) => fail(400, `读取请求体失败: ${e?.message || e}`));
    });
}

/** LocalSend 请求体读取（参考 LocalSend d73532df：限制 JSON 体积，超限返回 413，不销毁连接以便回包）。 */
function readLocalSendJsonBody(req: any, limit: number, label: string): Promise<any> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (status: number, message: string): void => {
            if (settled) return;
            settled = true;
            const err: any = new Error(message);
            err.status = status;
            reject(err);
        };
        const declared = Number(req?.headers?.["content-length"]);
        if (Number.isFinite(declared) && declared > limit) {
            fail(413, `${label}请求体过大（上限 ${Math.floor(limit / 1024)} KiB）`);
            try { req.resume?.(); } catch { /* 忽略 */ }
            return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            if (settled) return;
            size += c.length;
            if (size > limit) {
                chunks.length = 0;
                fail(413, `${label}请求体过大（上限 ${Math.floor(limit / 1024)} KiB）`);
                try {
                    req.removeAllListeners("data");
                    req.resume?.();
                } catch { /* 忽略 */ }
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => {
            if (settled) return;
            settled = true;
            try {
                const raw = Buffer.concat(chunks).toString("utf8") || "{}";
                resolve(JSON.parse(raw));
            } catch (e) {
                const err: any = new Error(`请求体不是有效 JSON: ${(e as Error)?.message || e}`);
                err.status = 400;
                reject(err);
            }
        });
        req.on("error", (e: Error) => fail(400, `读取请求体失败: ${e?.message || e}`));
    });
}

// 参考 Syncthing 7eee65afc（对公开协议入站消息做合理边界校验）与 LocalSend v2 FileDto/info：
// 拒绝非对象清单、非法/超长/原型污染文件 ID、非整数大小与畸形发送端信息，避免把异常值带进会话状态与令牌表。
const LOCALSEND_FILE_ID_MAX_CHARS = 128;
const LOCALSEND_FILE_NAME_MAX_CHARS = 4096;
const LOCALSEND_INFO_FIELD_MAX_CHARS = 256;
const LOCALSEND_INFO_MAX_KEYS = 64;
const LOCALSEND_UNSAFE_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isPlainRecord(v: any): v is Record<string, any> {
    return !!v && typeof v === "object" && !Array.isArray(v);
}

interface LocalSendPrepareUploadEnvelope {
    ok: true;
    fileIds: string[];
    rawFiles: Record<string, any>;
    info: Record<string, any>;
}

export function validateLocalSendPrepareUploadEnvelope(body: any): LocalSendPrepareUploadEnvelope | {ok: false; status: number; error: string} {
    if (!isPlainRecord(body)) return {ok: false, status: 400, error: "上传请求体格式无效"};
    if (body.files !== undefined && !isPlainRecord(body.files)) {
        return {ok: false, status: 400, error: "文件清单格式无效"};
    }
    const sourceFiles = body.files === undefined ? {} : body.files;
    const fileIds = Object.keys(sourceFiles);
    if (!fileIds.length) return {ok: false, status: 400, error: "No files provided"};
    if (fileIds.length > LAN_TEMP_MAX_FILES) {
        return {ok: false, status: 413, error: `文件数超过上限 ${LAN_TEMP_MAX_FILES}`};
    }
    const rawFiles: Record<string, any> = Object.create(null);
    for (const fid of fileIds) {
        if (!fid || fid.length > LOCALSEND_FILE_ID_MAX_CHARS || hasLanTempControlChar(fid) || LOCALSEND_UNSAFE_OBJECT_KEYS.has(fid)) {
            return {ok: false, status: 400, error: "文件编号无效"};
        }
        const dto = sourceFiles[fid];
        if (!isPlainRecord(dto)) return {ok: false, status: 400, error: `文件信息无效: ${fid}`};
        const rawName = dto.fileName !== undefined ? dto.fileName : dto.file_name;
        if (rawName !== undefined && typeof rawName !== "string") {
            return {ok: false, status: 400, error: `文件名类型无效: ${fid}`};
        }
        if (typeof rawName === "string" && rawName.length > LOCALSEND_FILE_NAME_MAX_CHARS) {
            return {ok: false, status: 400, error: `文件名过长: ${fid}`};
        }
        if (dto.metadata !== undefined && !isPlainRecord(dto.metadata)) {
            return {ok: false, status: 400, error: `文件元信息格式无效: ${fid}`};
        }
        if (typeof dto.size !== "number" || !Number.isFinite(dto.size) || !Number.isInteger(dto.size) || dto.size < 0) {
            return {ok: false, status: 400, error: `文件大小无效: ${typeof rawName === "string" && rawName ? rawName : fid}`};
        }
        if (dto.fileType !== undefined && typeof dto.fileType !== "string") {
            return {ok: false, status: 400, error: `文件类型无效: ${fid}`};
        }
        rawFiles[fid] = dto;
    }
    if (body.info !== undefined && body.info !== null && !isPlainRecord(body.info)) {
        return {ok: false, status: 400, error: "发送端信息格式无效"};
    }
    const info: Record<string, any> = isPlainRecord(body.info) ? body.info : {};
    const infoKeys = Object.keys(info);
    if (infoKeys.length > LOCALSEND_INFO_MAX_KEYS) {
        return {ok: false, status: 400, error: "发送端信息字段过多"};
    }
    for (const key of ["alias", "version", "deviceModel", "deviceType", "fingerprint", "protocol"]) {
        const v = info[key];
        if (v === undefined || v === null) continue;
        if (typeof v !== "string") return {ok: false, status: 400, error: `发送端信息字段无效: ${key}`};
        if (v.length > LOCALSEND_INFO_FIELD_MAX_CHARS) return {ok: false, status: 400, error: `发送端信息字段过长: ${key}`};
    }
    if (typeof info.protocol === "string" && info.protocol !== "" && !/^https?$/i.test(info.protocol)) {
        return {ok: false, status: 400, error: "发送端协议无效"};
    }
    if (info.port !== undefined && info.port !== null) {
        if (typeof info.port !== "number" || !Number.isInteger(info.port) || info.port < 0 || info.port > 65535) {
            return {ok: false, status: 400, error: "发送端端口无效"};
        }
    }
    if (info.download !== undefined && typeof info.download !== "boolean") {
        return {ok: false, status: 400, error: "发送端下载标记无效"};
    }
    return {ok: true, fileIds, rawFiles, info};
}

export function lanTempPrepareUploadEnvelopeForTest(body: any): Record<string, any> {
    const checked = validateLocalSendPrepareUploadEnvelope(body);
    if (!checked.ok) return {ok: false, status: checked.status, error: checked.error};
    const info = checked.info as Record<string, any>;
    return {
        ok: true,
        fileIds: checked.fileIds.slice(),
        infoKeys: Object.keys(info).sort(),
        protocol: info.protocol ?? null,
        port: info.port ?? null,
        download: info.download ?? null,
    };
}

function tempStatusPayload(state: LanTempIncomingState): Record<string, unknown> {
    return {
        id: state.id,
        status: state.status,
        totalBytes: state.totalBytes,
        receivedBytes: state.receivedBytes,
        error: state.error,
        savedCount: state.savedFiles.length,
        files: state.files.map(f => ({rel: f.rel, size: f.size, skipped: f.skipped === true})),
    };
}

/** 把本插件临时传送入站请求记入设备发现记录（参考 LocalSend discovery/store.rs ReachedUs）。 */
function recordLanTempInboundFromRequest(req: any, fallbackId = "", fallbackName = ""): void {
    try {
        const headers = req?.headers || {};
        const senderId = String(headers["x-lansync-client-id"] || fallbackId || "").trim().slice(0, 120);
        if (!senderId || senderId === lanLocalDeviceId()) return;
        const remoteAddr = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
        if (!remoteAddr) return;
        let senderName = "";
        try {
            senderName = decodeURIComponent(String(headers["x-lansync-client-name"] || ""));
        } catch {
            senderName = String(headers["x-lansync-client-name"] || "");
        }
        if (!senderName) senderName = String(fallbackName || "").trim();
        senderName = normalizeLanRemoteAlias(senderName);
        const clientPort = Math.max(0, Math.floor(Number(headers["x-lansync-client-port"]) || 0));
        recordLanDeviceInbound({
            deviceId: senderId,
            alias: senderName,
            protocol: "syfe",
            address: remoteAddr,
            port: clientPort,
            tls: false,
        });
    } catch { /* 发现记录异常不影响临时传送 */ }
}

export interface LanTempRequestIo {
    json: (res: any, code: number, data: any) => void;
}

/** 服务端临时传送路由（临时令牌与开关状态已由 lan-sync.ts 入口校验）。 */
export async function handleLanTempRequest(
    plugin: Plugin,
    req: any,
    res: any,
    pathname: string,
    query: URLSearchParams,
    io: LanTempRequestIo,
): Promise<void> {
    const {json} = io;
    if (!lanTempReceiveEnabled(plugin)) {
        json(res, 403, {error: "本机未开启临时接收"});
        return;
    }
    pruneTempIncoming();
    const method = String(req.method || "GET").toUpperCase();
    const remoteAddr = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");

    if (pathname === "/api/lan-sync/temp/ping" && method === "GET") {
        recordLanTempInboundFromRequest(req);
        json(res, 200, {
            ok: true,
            deviceId: lanLocalDeviceId(),
            name: lanDeviceDisplayName(plugin),
            pinRequired: lanTempPinRequired(plugin),
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            maxTotalBytes: LAN_TEMP_MAX_TOTAL_BYTES,
            maxFiles: LAN_TEMP_MAX_FILES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        });
        return;
    }

    if (pathname === "/api/lan-sync/temp/offer" && method === "POST") {
        const pinErr = verifyLanTempPin(plugin, query.get("pin") || req.headers["x-lansync-temp-pin"] || "", remoteAddr);
        if (pinErr) {
            json(res, pinErr.status, {error: pinErr.error, pinRequired: pinErr.pinRequired === true});
            return;
        }
        let body: any;
        try {
            body = await readTempBody(req);
        } catch (e) {
            json(res, Number((e as any)?.status) || 400, {error: (e as Error)?.message || String(e)});
            return;
        }
        recordLanTempInboundFromRequest(req, String(body?.senderId || ""), String(body?.senderName || ""));
        const rawFiles = Array.isArray(body?.files) ? body.files : [];
        if (!rawFiles.length) {
            json(res, 400, {error: "文件清单为空"});
            return;
        }
        if (rawFiles.length > LAN_TEMP_MAX_FILES) {
            json(res, 413, {error: `文件数超过上限 ${LAN_TEMP_MAX_FILES}`});
            return;
        }
        const used = new Set<string>();
        const files: LanTempFileEntry[] = [];
        let totalBytes = 0;
        for (const f of rawFiles) {
            let rel: string;
            try {
                rel = cleanTempRel(f?.rel);
            } catch (e) {
                json(res, 400, {error: (e as Error)?.message || String(e)});
                return;
            }
            const size = Number(f?.size) || 0;
            if (!Number.isFinite(size) || size < 0) {
                json(res, 400, {error: `文件大小无效: ${rel}`});
                return;
            }
            if (size > LAN_TEMP_MAX_FILE_BYTES) {
                json(res, 413, {error: `文件「${rel}」超过单文件上限 ${Math.round(LAN_TEMP_MAX_FILE_BYTES / 1024 / 1024 / 1024)}GB`});
                return;
            }
            const sha = normalizeLanTempSha256(f?.sha256);
            if (sha === null) {
                json(res, 400, {error: `文件校验和格式无效: ${rel}`});
                return;
            }
            totalBytes += size;
            if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) {
                json(res, 413, {error: `文件总量超过上限 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB`});
                return;
            }
            const unique = dedupeTempRel(rel, used);
            const mtimeNs = normalizeTempTimestampNs(f?.mtimeNs);
            const atimeNs = normalizeTempTimestampNs(f?.atimeNs);
            const mtimeMs = mtimeNs ? Number(BigInt(mtimeNs) / BigInt(1_000_000)) : (Number(f?.mtimeMs) || Date.now());
            const atimeMsRaw = atimeNs ? Number(BigInt(atimeNs) / BigInt(1_000_000)) : Number(f?.atimeMs);
            const atimeMs = Number.isFinite(atimeMsRaw) && atimeMsRaw > 0 ? atimeMsRaw : undefined;
            files.push({
                rel: unique, originalRel: unique, size, mtimeMs,
                ...(mtimeNs ? {mtimeNs} : {}),
                ...(atimeMs !== undefined ? {atimeMs} : {}),
                ...(atimeNs ? {atimeNs} : {}),
                ...(sha ? {sha256: sha} : {}),
            });
        }
        const receiveDir = resolveLanTempReceiveDir(plugin);
        const diskPrecheck = lanTempReceiveDiskSpaceCheck(plugin, receiveDir, totalBytes);
        if (!diskPrecheck.ok) {
            json(res, 507, {error: diskPrecheck.message});
            return;
        }
        const now = Date.now();
        const id = "tmp" + now.toString(36) + (++tempSeq).toString(36) + Math.random().toString(36).slice(2, 6);
        let stagingDir = "";
        try {
            const {path: pathMod} = readNodeFs();
            stagingDir = pathMod.join(receiveDir, ".syfe-temp-" + id);
        } catch (e) {
            json(res, 500, {error: (e as Error)?.message || String(e)});
            return;
        }
        const senderId = String(body?.senderId || "").slice(0, 120);
        const state: LanTempIncomingState = {
            id,
            senderId,
            senderName: normalizeLanRemoteAlias(body?.senderName, "局域网设备"),
            senderAddress: remoteAddr,
            message: sanitizeLanRemoteSingleLineText(body?.message).slice(0, 1000),
            files,
            totalBytes,
            receivedBytes: 0,
            createdAt: now,
            updatedAt: now,
            status: "pending",
            autoAccepted: false,
            autoAcceptedFromFavorite: false,
            savedDir: receiveDir,
            savedFiles: [],
            error: "",
            stagingDir,
            fileWritten: files.map(() => 0),
            doneFiles: files.map(() => false),
            hashes: [],
            fileVerified: files.map(() => false),
            verifyChecksums: lanTempVerifyChecksumsEnabled(plugin) && files.some(f => !!f.sha256),
            uploadAttempts: files.map(() => 0),
        };
        incomingTransfers.set(id, state);
        if (lanTempShouldAutoAccept(plugin, senderId)) {
            const favoritesMode = lanTempAutoAcceptMode(plugin) === "favorites";
            acceptLanTempTransfer(plugin, id);
            state.autoAccepted = state.status === "accepted";
            state.autoAcceptedFromFavorite = state.autoAccepted && favoritesMode;
        }
        scheduleIncomingPendingExpiry(plugin, state);
        emitTempChanged(plugin, id, "offer", state);
        json(res, 200, {
            id,
            status: state.status,
            files,
            expiresAt: now + TEMP_PENDING_TTL_MS,
            autoAccepted: state.autoAccepted,
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        });
        return;
    }

    if (pathname === "/api/lan-sync/temp/status" && method === "GET") {
        const state = incomingTransfers.get(String(query.get("id") || ""));
        if (!state) {
            json(res, 404, {error: "临时传送不存在或已过期"});
            return;
        }
        json(res, 200, tempStatusPayload(state));
        return;
    }

    if (pathname === "/api/lan-sync/temp/upload" && method === "POST") {
        let body: any;
        try {
            body = await readTempBody(req);
        } catch (e) {
            json(res, Number((e as any)?.status) || 400, {error: (e as Error)?.message || String(e)});
            return;
        }
        const state = incomingTransfers.get(String(body?.id || ""));
        if (!state) {
            json(res, 404, {error: "临时传送不存在或已取消"});
            return;
        }
        if (state.status === "completed") {
            json(res, 200, {done: true, status: state.status, receivedBytes: state.receivedBytes});
            return;
        }
        if (state.status !== "accepted" && state.status !== "receiving") {
            json(res, 409, {error: state.error || `当前状态不可上传: ${state.status}`, status: state.status});
            return;
        }
        const index = Number(body?.index);
        if (!Number.isInteger(index) || index < 0 || index >= state.files.length) {
            json(res, 400, {error: "文件序号无效"});
            return;
        }
        const entry = state.files[index];
        if (entry.skipped === true) {
            json(res, 409, {error: `接收方已跳过文件: ${entry.rel}`, skipped: true, status: state.status});
            return;
        }
        const offset = Number(body?.offset);
        if (!Number.isInteger(offset) || offset < 0 || offset > entry.size) {
            json(res, 400, {error: "分片偏移无效"});
            return;
        }
        if (body?.total !== undefined && Number(body.total) !== entry.size) {
            json(res, 400, {error: "文件大小与清单不一致"});
            return;
        }
        const dataB64 = typeof body?.data === "string" ? body.data : "";
        let chunk: Buffer;
        try {
            chunk = Buffer.from(dataB64, "base64");
        } catch {
            json(res, 400, {error: "分片数据无效"});
            return;
        }
        if (chunk.length > LAN_TEMP_CHUNK_BYTES) {
            json(res, 413, {error: "分片过大"});
            return;
        }
        if (offset + chunk.length > entry.size) {
            json(res, 400, {error: "分片超过文件大小"});
            return;
        }
        if (offset === entry.size && entry.size > 0) {
            json(res, 400, {error: "文件已接收完成"});
            return;
        }
        const {fs, path: pathMod} = readNodeFs();
        try {
            if (state.status === "accepted") {
                tempDirReady(state);
                state.status = "receiving";
                state.updatedAt = Date.now();
                emitTempChanged(plugin, state.id, "receiving", state);
            }
            const partAbs = pathMod.join(state.stagingDir, `${index}.part`);
            const currentSize = state.fileWritten[index] || 0;
            if (offset < currentSize) {
                // 幂等重试：整段已收到则直接回报当前进度
                if (offset + chunk.length <= currentSize) {
                    json(res, 200, {
                        done: false,
                        status: state.status,
                        receivedBytes: state.receivedBytes,
                        fileDone: state.doneFiles[index] === true,
                    });
                    return;
                }
                json(res, 409, {error: "分片偏移不一致", expectedOffset: currentSize, receivedBytes: state.receivedBytes});
                return;
            }
            if (offset > currentSize) {
                json(res, 409, {error: "分片偏移不一致", expectedOffset: currentSize, receivedBytes: state.receivedBytes});
                return;
            }
            if (chunk.length > 0) {
                const diskCheck = lanTempCheckIncomingDiskSpace(plugin, state);
                if (!diskCheck.ok) {
                    failTempState(state, diskCheck.message, plugin);
                    json(res, 507, {error: diskCheck.message, status: state.status});
                    return;
                }
                await throttleTempBytes(plugin, "recv", chunk.length, undefined, remoteAddr);
                fs.mkdirSync(state.stagingDir, {recursive: true});
                lanTempAssertNativePathWithinRoot(state.savedDir, state.stagingDir, "临时暂存目录", fs, pathMod);
                lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
                fs.appendFileSync(partAbs, chunk);
                if (state.verifyChecksums === true && entry.sha256) {
                    if (!state.hashes) state.hashes = [];
                    if (!state.hashes[index]) state.hashes[index] = createTempSha256();
                    state.hashes[index]!.update(chunk);
                }
            }
            const newSize = currentSize + chunk.length;
            state.fileWritten[index] = newSize;
            state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
            state.updatedAt = Date.now();
            let fileDone = state.doneFiles[index] === true;
            if (newSize === entry.size) {
                let verified = false;
                if (state.verifyChecksums === true && entry.sha256) {
                    const actual = entry.size === 0
                        ? TEMP_SHA256_EMPTY
                        : String(state.hashes?.[index]?.hex() || TEMP_SHA256_EMPTY);
                    if (actual !== entry.sha256.toLowerCase()) {
                        try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
                        if (!state.uploadAttempts) state.uploadAttempts = state.files.map(() => 0);
                        const attempt = Math.max(0, Number(state.uploadAttempts[index]) || 0) + 1;
                        state.uploadAttempts[index] = attempt;
                        const maxAttempts = 3;
                        if (attempt < maxAttempts) {
                            // 参考 LocalSend v2.rs MAX_UPLOAD_ATTEMPTS：校验不一致时保留会话并清空该文件暂存分片，
                            // 让发送端从 0 重传，而不是直接判定整次传送失败（最多 3 次尝试）。
                            if (state.hashes) state.hashes[index] = null;
                            state.fileWritten[index] = 0;
                            state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
                            state.updatedAt = Date.now();
                            recordLanVerbose("server", `局域网互传文件校验失败，保留会话等待重发 ${attempt}/${maxAttempts}: ${entry.rel}`, {
                                transferId: state.id,
                                file: entry.rel,
                                attempt,
                                maxAttempts,
                            });
                            emitTempChanged(plugin, state.id, "receiving", state);
                            json(res, 422, {
                                error: "Checksum mismatch",
                                checksumMismatch: true,
                                attempt,
                                maxAttempts,
                                expectedOffset: 0,
                                receivedBytes: state.receivedBytes,
                            });
                            return;
                        }
                        failTempState(state, `文件校验失败（SHA-256 不匹配，已重试 ${maxAttempts} 次）: ${entry.rel}`, plugin);
                        json(res, 422, {
                            error: state.error,
                            checksumMismatch: true,
                            attempt,
                            maxAttempts,
                            expectedOffset: 0,
                            receivedBytes: 0,
                        });
                        return;
                    }
                    verified = true;
                }
                state.savedDir = state.destDir || resolveLanTempReceiveDir(plugin);
                fs.mkdirSync(state.savedDir, {recursive: true});
                lanTempAssertNativePathWithinRoot(state.savedDir, state.stagingDir, "临时暂存目录", fs, pathMod);
                lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
                const dest = pickDestinationAbs(state.savedDir, entry.rel, fs, pathMod, lanTempOverwriteEnabled(plugin));
                fs.mkdirSync(pathMod.dirname(dest.abs), {recursive: true});
                lanTempAssertNativePathWithinRoot(state.savedDir, dest.abs, dest.rel, fs, pathMod);
                if (entry.size === 0) {
                    if (!fs.existsSync(partAbs)) fs.writeFileSync(partAbs, Buffer.alloc(0));
                }
                lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
                moveIntoPlaceAbs(partAbs, dest.abs, dest.overwrite, fs);
                applyTempMtimeAbs(fs, dest.abs, entry.mtimeMs, entry.atimeMs, entry.mtimeNs, entry.atimeNs);
                const savedFile: LanTempSavedFile = {
                    rel: dest.rel, path: dest.abs, size: entry.size,
                    ...(entry.sha256 ? {sha256: entry.sha256} : {}),
                    ...(verified ? {verified: true} : {}),
                };
                state.savedFiles.push(savedFile);
                if (state.fileVerified) state.fileVerified[index] = verified;
                recordTempHistory(plugin, state, savedFile);
                state.doneFiles[index] = true;
                fileDone = true;
                try { fs.rmSync(pathMod.join(state.stagingDir, `${index}.part`), {force: true}); } catch { /* 忽略 */ }
            }
            const allDone = state.doneFiles.every(Boolean);
            if (allDone) {
                state.status = "completed";
                state.error = "";
                state.updatedAt = Date.now();
                removeDirQuiet(state.stagingDir);
                emitTempChanged(plugin, state.id, "completed", state);
            } else {
                emitTempChanged(plugin, state.id, "progress", state);
            }
            json(res, 200, {
                done: allDone,
                status: state.status,
                receivedBytes: state.receivedBytes,
                fileDone,
                savedName: fileDone ? state.savedFiles[state.savedFiles.length - 1]?.rel : undefined,
            });
        } catch (e) {
            failTempState(state, `保存文件失败: ${(e as Error)?.message || e}`, plugin);
            json(res, 500, {error: state.error});
        }
        return;
    }

    if (pathname === "/api/lan-sync/temp/cancel" && method === "POST") {
        let body: any = {};
        try {
            body = await readTempBody(req);
        } catch (e) {
            const status = Number((e as any)?.status) || 0;
            if (status === 413) {
                json(res, 413, {error: (e as Error)?.message || "请求体过大"});
                return;
            }
            body = {};
        }
        const state = incomingTransfers.get(String(body?.id || ""));
        if (!state) {
            json(res, 404, {error: "临时传送不存在"});
            return;
        }
        if (!isTerminalTempStatus(state.status)) {
            state.status = "cancelled";
            state.error = String(body?.reason || "发送方已取消").slice(0, 200);
            state.updatedAt = Date.now();
            abortTempIncomingUploads(state.id);
            removeDirQuiet(state.stagingDir);
            emitTempChanged(plugin, state.id, "cancelled", state);
        }
        json(res, 200, tempStatusPayload(state));
        return;
    }

    json(res, 404, {error: "未知临时传送端点"});
}

// ===== LocalSend v2 协议兼容接收端（参考 LocalSend packages/core/src/http/server/v2.rs） =====
// 复用现有临时接收状态机：prepare-upload 生成 pending 记录 → 面板确认/自动接收 → upload 原始二进制流
// 直接落到现有分段/校验/历史/目录逻辑；另实现 v2.2 共享下载接口（prepare-download / download），
// 仅在本机显式开始共享下载时声明 download:true 并放行；HTTPS 版本走独立 mTLS 旁路（requestCert + 自签证书校验 + 发现公告指纹固定）。

function localSendDeviceInfo(plugin: any, tls = false): Record<string, any> {
    const identity = tls ? getLocalSendIdentity(plugin) : null;
    return {
        alias: lanDeviceDisplayName(plugin),
        version: "2.2",
        deviceModel: lanDeviceModel(plugin),
        deviceType: lanDeviceType(plugin),
        fingerprint: identity?.fingerprint || lanLocalDeviceId(),
        download: isLanTempDownloadShareActive(),
    };
}

/** 判断 LocalSend 指纹是否属于本机（HTTP 模式为设备 ID，HTTPS 模式为自签证书指纹），避免把自身探测记成对端设备。 */
function isOwnLocalSendFingerprint(plugin: any, raw: string): boolean {
    const fp = String(raw || "").trim().toUpperCase();
    if (!fp) return false;
    if (fp === lanLocalDeviceId().toUpperCase()) return true;
    const ownCert = String(plugin?.config?.lanTempLocalSendTlsFingerprint || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    return !!ownCert && fp === ownCert;
}

interface LocalSendRequestTlsState {
    tls: boolean;
    verified: boolean;
    peerFp: string;
}

function localSendRequestTlsState(req: any): LocalSendRequestTlsState {
    const sock = req?.socket || {};
    const verified = sock.__syfeTlsVerified === true;
    const anonymousTls = sock.__syfeTlsNoClientCert === true;
    return {
        tls: verified || anonymousTls,
        verified,
        peerFp: verified ? String(sock.__syfeTlsPeerFp || "").trim().toUpperCase() : "",
    };
}

/** 参考 LocalSend RequestClientInfo::identifier：有客户端证书时按证书身份区分，否则按来源 IP 区分。 */
function localSendV3NonceClientKey(req: any, remoteAddr: string): string {
    const tlsState = localSendRequestTlsState(req);
    if (tlsState.verified && tlsState.peerFp) return `cert:${tlsState.peerFp}`;
    return `ip:${String(remoteAddr || "").trim().toLowerCase()}`;
}

function localSendV3CachePut(
    cache: Map<string, LocalSendV3NonceEntry>,
    key: string,
    entry: LocalSendV3NonceEntry,
): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > LOCALSEND_V3_NONCE_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
    }
}

type LocalSendV3DecodedNonce = {ok: true; nonce: string; bytes: number} | {ok: false; error: string};

// 纯 Uint8Array / Web Crypto 兼容：移动端 WebView 没有 Node Buffer/crypto 时也能进行 v3 nonce 交换。
function localSendBytesToBase64(bytes: Uint8Array): string {
    const B = (globalThis as any).Buffer;
    if (B && typeof B.from === "function") return B.from(bytes).toString("base64");
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

function localSendBase64ToBytes(text: string): Uint8Array | null {
    try {
        const B = (globalThis as any).Buffer;
        if (B && typeof B.from === "function") return new Uint8Array(B.from(text, "base64"));
        const binary = atob(text);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
    } catch {
        return null;
    }
}

/** 参考 LocalSend v3 nonce.rs：严格 base64 解码后长度必须为 16~128 字节。 */
function decodeLocalSendV3Nonce(raw: unknown): LocalSendV3DecodedNonce {
    if (typeof raw !== "string") return {ok: false, error: "Invalid nonce format"};
    const text = raw.trim();
    if (!text || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
        return {ok: false, error: "Invalid nonce format"};
    }
    const bytes = localSendBase64ToBytes(text);
    if (!bytes) return {ok: false, error: "Invalid nonce format"};
    if (localSendBytesToBase64(bytes) !== text) return {ok: false, error: "Invalid nonce format"};
    if (bytes.length < LOCALSEND_V3_NONCE_MIN_BYTES || bytes.length > LOCALSEND_V3_NONCE_MAX_BYTES) {
        return {ok: false, error: "Invalid nonce"};
    }
    return {ok: true, nonce: text, bytes: bytes.length};
}

function generateLocalSendV3Nonce(): {nonce: string; bytes: number} {
    const size = LOCALSEND_V3_NONCE_GENERATE_BYTES;
    let raw: Uint8Array | null = null;
    const req = getNativeRequire();
    if (req) {
        try {
            const cryptoMod = req("crypto");
            if (cryptoMod && typeof cryptoMod.randomBytes === "function") {
                raw = new Uint8Array(cryptoMod.randomBytes(size));
            }
        } catch { /* 移动端无 Node crypto，继续尝试 Web Crypto */ }
    }
    if (!raw) {
        const webCrypto = (globalThis as any)?.crypto;
        if (!webCrypto || typeof webCrypto.getRandomValues !== "function") {
            throw new Error("当前环境不支持安全随机数");
        }
        raw = new Uint8Array(size);
        webCrypto.getRandomValues(raw);
    }
    return {nonce: localSendBytesToBase64(raw), bytes: raw.length};
}

async function handleLocalSendV3NonceExchange(
    req: any,
    res: any,
    remoteAddr: string,
    json: LanTempRequestIo["json"],
): Promise<void> {
    let body: any;
    try {
        body = await readLocalSendJsonBody(req, LOCALSEND_SMALL_JSON_BODY_LIMIT, "随机数交换");
    } catch (e) {
        json(res, Number((e as any)?.status) || 400, {error: (e as Error)?.message || String(e)});
        return;
    }
    const decoded = decodeLocalSendV3Nonce(body?.nonce);
    if (!decoded.ok) {
        json(res, 400, {error: decoded.error});
        return;
    }
    let generated: {nonce: string; bytes: number};
    try {
        generated = generateLocalSendV3Nonce();
    } catch (e) {
        json(res, 500, {error: (e as Error)?.message || "生成随机数失败"});
        return;
    }
    const key = localSendV3NonceClientKey(req, remoteAddr);
    const now = Date.now();
    localSendV3CachePut(localSendV3NonceState.received, key, {nonce: decoded.nonce, bytes: decoded.bytes, at: now});
    localSendV3NonceState.lastReceivedBytes = decoded.bytes;
    localSendV3CachePut(localSendV3NonceState.generated, key, {nonce: generated.nonce, bytes: generated.bytes, at: now});
    localSendV3NonceState.lastGeneratedBytes = generated.bytes;
    json(res, 200, {nonce: generated.nonce});
}

async function handleLocalSendV3Register(
    plugin: any,
    req: any,
    res: any,
    json: LanTempRequestIo["json"],
): Promise<void> {
    try {
        await readLocalSendJsonBody(req, LOCALSEND_SMALL_JSON_BODY_LIMIT, "注册");
    } catch (e) {
        json(res, Number((e as any)?.status) || 400, {error: (e as Error)?.message || String(e)});
        return;
    }
    const tlsState = localSendRequestTlsState(req);
    const info = localSendDeviceInfo(plugin, tlsState.tls);
    const payload: Record<string, unknown> = {
        alias: info.alias,
        version: info.version,
        token: String(info.fingerprint || ""),
    };
    if (info.deviceModel) payload.deviceModel = info.deviceModel;
    if (info.deviceType) payload.deviceType = info.deviceType;
    if (info.download === true) payload.hasWebInterface = true;
    json(res, 200, payload);
}

/** 测试/诊断用：v3 nonce 交换缓存快照（不泄露 nonce 原文）。 */
export function getLocalSendV3NonceSnapshot(): {
    limit: number;
    received: number;
    generated: number;
    lastReceivedBytes: number;
    lastGeneratedBytes: number;
} {
    return {
        limit: LOCALSEND_V3_NONCE_CACHE_LIMIT,
        received: localSendV3NonceState.received.size,
        generated: localSendV3NonceState.generated.size,
        lastReceivedBytes: localSendV3NonceState.lastReceivedBytes,
        lastGeneratedBytes: localSendV3NonceState.lastGeneratedBytes,
    };
}

/**
 * 参考 LocalSend 0d9060ee 匿名发送者语义：
 * - HTTPS + 已验证客户端证书：只采用证书指纹；声明指纹不一致由调用方返回 403；
 * - HTTPS 但未提供客户端证书（例如浏览器网页互传）：匿名发送者，不信任任何声明指纹，返回空串；
 * - 纯 HTTP（兼容模式）：沿用协议声明指纹。
 */
export function resolveLocalSendSenderIdentity(tls: boolean, verified: boolean, peerFpRaw: string, claimedRaw: string): string {
    const peerFp = String(peerFpRaw || "").trim().toUpperCase();
    const claimedFp = String(claimedRaw || "").trim().toUpperCase();
    if (tls) return verified ? peerFp.slice(0, 128) : "";
    return claimedFp.slice(0, 128);
}

function localSendEmpty(res: any, code: number): void {
    try {
        res.writeHead(code, {"Content-Length": "0"});
        res.end();
    } catch { /* 连接可能已关闭 */ }
}

function normalizeLocalSendPeerHost(raw: string): string {
    return String(raw || "").trim().replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "").toLowerCase();
}

function isLocalSendPeerAddress(host: string, remoteAddr: string): boolean {
    const h = normalizeLocalSendPeerHost(host);
    const r = normalizeLocalSendPeerHost(remoteAddr);
    if (!h || !r) return false;
    if (h === r) return true;
    if (h === "localhost") return r === "127.0.0.1" || r === "::1";
    const hIsIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":");
    // 目标以主机名配置时无法同步做 DNS 反查，参考 LocalSend 的 IP 匹配但放宽为允许该主机名来源
    return !hIsIp;
}

function pruneLocalSendDownloadSessions(rt: LanTempDownloadRuntime): void {
    const now = Date.now();
    const cutoff = now - 4 * 60 * 60 * 1000;
    for (const [rid, req] of [...rt.requests]) {
        if (!req) { rt.requests.delete(rid); continue; }
        if (req.status === "pending" && req.createdAt < now - TEMP_WEB_DOWNLOAD_PENDING_TTL_MS) {
            settleWebDownloadRequest(rt, rid, false, true);
        } else if (req.status === "accepted" && req.acceptedAt < cutoff) {
            rt.requests.delete(rid);
            rt.sessions.delete(rid);
        }
    }
    for (const [sid, session] of rt.sessions) {
        if (!session || session.acceptedAt < cutoff) rt.sessions.delete(sid);
    }
    while (rt.sessions.size > 128) {
        const oldest = rt.sessions.keys().next().value;
        if (!oldest) break;
        rt.sessions.delete(oldest);
        rt.requests.delete(oldest);
    }
    // 无对应 session 的已接受请求不再展示
    for (const rid of [...rt.requests.keys()]) {
        const req = rt.requests.get(rid);
        if (req?.status === "accepted" && !rt.sessions.has(rid)) rt.requests.delete(rid);
    }
}

function localSendDownloadListPayload(plugin: any, share: LanTempDownloadShareInternal, sessionId: string, tls: boolean): Record<string, any> {
    const files: Record<string, any> = {};
    for (const file of share.files) {
        const withPreview = typeof file.preview === "string" && shouldLanTempEmbedDownloadPreview(share.files.length, file.fileType);
        files[file.id] = {
            id: file.id,
            fileName: normalizeLanTempWireFileName(file.fileName),
            size: file.size,
            fileType: file.fileType,
            ...(file.sha256 ? {sha256: file.sha256} : {}),
            ...(withPreview ? {preview: file.preview} : {}),
            metadata: buildLocalSendFileMetadata(file.mtimeMs || Date.now(), file.atimeMs, file.mtimeNs, file.atimeNs),
        };
    }
    return {info: localSendDeviceInfo(plugin, tls), sessionId, files};
}

async function waitWebDownloadDecision(rt: LanTempDownloadRuntime, record: LanTempWebDownloadRequestInternal, res: any, share: LanTempDownloadShareInternal): Promise<boolean> {
    if (record.status === "accepted" && rt.sessions.has(record.id) && rt.share === share) return true;
    if (rt.share !== share || record.status !== "pending") return false;
    return await new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: any = null;
        const finish = (ok: boolean): void => {
            if (settled) return;
            settled = true;
            if (timer) { try { clearTimeout(timer); } catch { /* 忽略 */ } }
            record.waiters.delete(waiter);
            try { res.removeListener?.("close", onClose); } catch { /* 忽略 */ }
            resolve(ok);
        };
        const waiter = (ok: boolean): void => {
            finish(ok && rt.share === share && record.status === "accepted" && rt.sessions.has(record.id));
        };
        const onClose = (): void => {
            if (res.writableEnded) return;
            if (record.status === "pending") {
                record.status = "expired";
                rt.requests.delete(record.id);
                for (const w of [...record.waiters]) {
                    try { w(false); } catch { /* 忽略 */ }
                }
            } else if (rt.share !== share) {
                finish(false);
            }
        };
        record.waiters.add(waiter);
        try { res.once?.("close", onClose); } catch { /* 忽略 */ }
        timer = setTimeout(() => {
            if (record.status === "pending") {
                record.status = "expired";
                rt.requests.delete(record.id);
                for (const w of [...record.waiters]) {
                    try { w(false); } catch { /* 忽略 */ }
                }
            } else {
                finish(record.status === "accepted" && rt.share === share && rt.sessions.has(record.id));
            }
        }, TEMP_WEB_DOWNLOAD_PENDING_TTL_MS);
        if (rt.share !== share) finish(false);
    });
}

/** POST /api/localsend/v2/prepare-download：按客户端 IP 建立/复用下载会话。
 *  参考 LocalSend web.rs WebDownloadEvent::PrepareDownload：默认先挂起等待共享方确认（面板接受/拒绝，或开启自动接受）；
 *  支持 PIN 与 401/403/429；未确认前不建立可下载会话。 */
async function handleLocalSendPrepareDownload(plugin: any, req: any, res: any, query: URLSearchParams, remoteAddr: string, json: LanTempRequestIo["json"]): Promise<void> {
    const rt = sharedDownloadRuntime();
    const share = rt.share;
    if (!share) {
        json(res, 403, {error: "Web download not initialized."});
        return;
    }
    pruneLocalSendDownloadSessions(rt);
    const tls = req?.socket?.__syfeTlsVerified === true;
    const existingSid = String(query.get("sessionId") || "").trim();
    if (existingSid) {
        const existing = rt.sessions.get(existingSid);
        if (existing && existing.ip === remoteAddr) {
            json(res, 200, localSendDownloadListPayload(plugin, share, existingSid, tls));
            return;
        }
        const existingReq = rt.requests.get(existingSid);
        if (existingReq && existingReq.ip === remoteAddr && existingReq.status === "pending") {
            // 重复发起同一 sessionId：复用原待确认请求，不重复挂起
            const ok = await waitWebDownloadDecision(rt, existingReq, res, share);
            if (!ok) {
                if (rt.share === share) json(res, 403, {error: "File transfer rejected."});
                return;
            }
            json(res, 200, localSendDownloadListPayload(plugin, share, existingSid, tls));
            return;
        }
    }
    const pin = normalizeLanTempPin(query.get("pin") || req?.headers?.["x-localsend-pin"] || "");
    const pinErr = authorizeLanTempWebSharePin(plugin, req, res, pin, remoteAddr);
    if (pinErr) {
        json(res, pinErr.status, {error: pinErr.error, pinRequired: pinErr.pinRequired === true});
        return;
    }
    // 同一来源 IP 仅保留一条有效下载会话/待确认请求：旧请求按取消处理
    for (const [sid, session] of [...rt.sessions]) {
        if (session?.ip === remoteAddr) {
            rt.sessions.delete(sid);
            rt.requests.delete(sid);
        }
    }
    for (const [rid, prev] of [...rt.requests]) {
        if (prev?.ip === remoteAddr && prev.status === "pending") {
            settleWebDownloadRequest(rt, rid, false, true);
        } else if (prev?.ip === remoteAddr && prev.status !== "accepted") {
            rt.requests.delete(rid);
        }
    }
    const sessionId = "lsdl" + Date.now().toString(36) + (++rt.seq).toString(36) + Math.random().toString(36).slice(2, 7);
    const ua = String(req?.headers?.["user-agent"] || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
    const parsedUa = parseLanTempUserAgentDeviceInfo(ua);
    const record: LanTempWebDownloadRequestInternal = {
        id: sessionId,
        ip: remoteAddr,
        deviceInfo: parsedUa !== "Unknown" ? parsedUa : (ua || "浏览器/局域网客户端"),
        createdAt: Date.now(),
        acceptedAt: 0,
        status: "pending",
        waiters: new Set(),
    };
    rt.requests.set(sessionId, record);
    const autoAccept = lanTempWebShareDownloadAutoAcceptEnabled(plugin);
    rt.autoAccept = autoAccept;
    if (autoAccept) {
        settleWebDownloadRequest(rt, sessionId, true);
        recordLanVerbose("server", `共享下载请求已自动接受：${share.files.length} 个文件`, {from: remoteAddr, sessionId});
    } else {
        recordLanVerbose("server", "收到共享下载请求，等待本机确认", {from: remoteAddr, sessionId, deviceInfo: record.deviceInfo});
        const ok = await waitWebDownloadDecision(rt, record, res, share);
        if (rt.share !== share) return;
        if (!ok || record.status !== "accepted" || !rt.sessions.has(sessionId)) {
            json(res, 403, {error: "File transfer rejected."});
            return;
        }
        recordLanVerbose("server", `共享下载会话已建立：${share.files.length} 个文件`, {from: remoteAddr, sessionId});
    }
    if (rt.share !== share || !rt.sessions.has(sessionId)) {
        json(res, 403, {error: "Web download not initialized."});
        return;
    }
    json(res, 200, localSendDownloadListPayload(plugin, share, sessionId, tls));
}

/** 共享下载 Content-Disposition：同时提供 ASCII 回退 filename 与 RFC 5987 filename*（UTF-8），并清理控制字符/引号/路径分隔符。 */
export function localSendDownloadContentDisposition(fileName: string): string {
    const base = String(fileName || "download.bin").replace(/[\/\\]/g, "-");
    const clean = base.replace(/[\u0000-\u001f\u007f-\u009f"]/g, "_").trim() || "download.bin";
    const asciiFallback = clean.replace(/[^\x20-\x7e]/g, "_");
    const encoded = encodeURIComponent(clean).replace(/['()*]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** GET /api/localsend/v2/download?sessionId=&fileId=：校验会话 IP 后流式返回文件（受全局限速约束）。 */
function handleLocalSendDownloadFile(plugin: any, req: any, res: any, query: URLSearchParams, remoteAddr: string, json: LanTempRequestIo["json"]): void {
    const rt = sharedDownloadRuntime();
    const share = rt.share;
    if (!share) {
        json(res, 403, {error: "Web download not initialized."});
        return;
    }
    const sessionId = String(query.get("sessionId") || "").trim();
    const fileId = String(query.get("fileId") || "").trim();
    const session = sessionId ? rt.sessions.get(sessionId) : undefined;
    if (!session || session.ip !== remoteAddr) {
        json(res, 403, {error: "Invalid or expired download session"});
        return;
    }
    const file = fileId ? share.files.find(item => item.id === fileId) : undefined;
    if (!file) {
        json(res, 404, {error: "File not found"});
        return;
    }
    let fs: any;
    let pathMod: any;
    try {
        const pair = readNodeFs();
        fs = pair.fs;
        pathMod = pair.path;
    } catch (e) {
        json(res, 500, {error: (e as Error)?.message || String(e)});
        return;
    }
    // 参考 Syncthing 738262989 os.Root：共享开始后文件若被替换成指向共享根外的符号链接，拒绝继续读取。
    try {
        lanTempAssertShareFileReadable(share.allowedRoots, file.absPath, file.fileName, fs, pathMod);
    } catch (e: any) {
        if (e?.code === "ENOENT") json(res, 404, {error: "File not found"});
        else if (e?.code === "LAN_TEMP_SYMLINK_TRAVERSAL") json(res, 403, {error: "共享文件路径已越出共享根或为符号链接"});
        else json(res, 500, {error: "读取共享文件失败"});
        return;
    }
    let fd = -1;
try {
        fd = fs.openSync(file.absPath, "r");
    } catch (e: any) {
        if (e?.code === "ENOENT") json(res, 404, {error: "File not found"});
        else json(res, 500, {error: "读取共享文件失败"});
        return;
    }
    let stat: any;
    try {
        stat = fs.fstatSync(fd);
    } catch {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        json(res, 500, {error: "读取共享文件失败"});
        return;
    }
    if (!stat?.isFile?.()) {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        json(res, 404, {error: "File not found"});
        return;
    }
    try {
        res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(stat.size),
            "Content-Disposition": localSendDownloadContentDisposition(file.fileName),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        });
    } catch {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        return;
    }
    let stream: any;
    try {
        // 已提前打开 fd，避免 stat 与 createReadStream 之间源文件消失时先发送 200 头却返回空/截断内容。
        stream = fs.createReadStream(file.absPath, {fd, autoClose: true});
        fd = -1;
    } catch {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        try { res.destroy(); } catch { /* 忽略 */ }
        return;
    }
    let closed = false;
    let chain = Promise.resolve();
    const closeAll = (): void => {
        if (closed) return;
        closed = true;
        try { stream.destroy(); } catch { /* 忽略 */ }
    };
    res.on?.("close", () => {
        if (!res.writableEnded) closeAll();
    });
    stream.on("data", (chunk: Buffer) => {
        if (closed) return;
        stream.pause();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chain = chain.then(async () => {
            if (closed) return;
            await throttleTempBytes(plugin, "send", buf.length, undefined, remoteAddr);
            if (closed || res.destroyed || res.writableEnded) {
                closeAll();
                return;
            }
            if (!res.write(buf)) {
                await new Promise<void>(resolveDrain => {
                    const onDrain = (): void => { res.removeListener?.("close", onClose); resolveDrain(); };
                    const onClose = (): void => { res.removeListener?.("drain", onDrain); resolveDrain(); };
                    res.once?.("drain", onDrain);
                    res.once?.("close", onClose);
                });
            }
            if (!closed) stream.resume();
        }).catch(() => {
            closeAll();
            try { res.destroy(); } catch { /* 忽略 */ }
        });
    });
    stream.on("end", () => {
        void chain.then(() => {
            if (closed) return;
            closed = true;
            try { if (!res.writableEnded) res.end(); } catch { /* 忽略 */ }
        });
    });
    stream.on("error", () => {
        closeAll();
        if (!res.headersSent) {
            try { json(res, 500, {error: "读取共享文件失败"}); } catch { /* 忽略 */ }
        } else {
            try { res.destroy(); } catch { /* 忽略 */ }
        }
    });
}

/** 处理 LocalSend v2 取消通知（双向）：
 *  1) 命中本机正在接收的会话 → 终止并清理；
 *  2) 无 sessionId（发送端取消等待确认的 prepare-upload）→ 终止同来源 IP 的待确认会话；
 *  3) 命中本机正在向该设备发送的 LocalSend 会话 → 中止上传并标记为对端取消（参考 LocalSend CancelReceived）。 */
export function handleLocalSendCancelNotification(plugin: any, sessionId: string, remoteAddr: string): boolean {
    pruneTempIncoming();
    const sid = String(sessionId || "").trim();
    const remote = normalizeLocalSendPeerHost(remoteAddr);
    let matched = false;
    if (sid) {
        const state = incomingTransfers.get(sid);
        if (state && !isTerminalTempStatus(state.status)) {
            state.status = "cancelled";
            state.error = "发送方已取消";
            state.updatedAt = Date.now();
            abortTempIncomingUploads(state.id);
            removeDirQuiet(state.stagingDir);
            emitTempChanged(plugin, state.id, "cancelled", state);
            matched = true;
        }
    }
    if (!matched) {
        for (const state of incomingTransfers.values()) {
            if (!state.v2Mode || state.status !== "pending") continue;
            if (remote && normalizeLocalSendPeerHost(state.senderAddress) !== remote) continue;
            state.status = "cancelled";
            state.error = "发送方已取消";
            state.updatedAt = Date.now();
            abortTempIncomingUploads(state.id);
            removeDirQuiet(state.stagingDir);
            emitTempChanged(plugin, state.id, "cancelled", state);
            matched = true;
        }
    }
    if (sid) {
        for (const out of outboundLocalSendSessions.values()) {
            if (out.sessionId !== sid || !isLocalSendPeerAddress(out.host, remote)) continue;
            out.remoteCancelled = true;
            try { out.abort(); } catch { /* 忽略 */ }
            matched = true;
        }
    }
    return matched;
}

function streamLocalSendUpload(
    req: any,
    partAbs: string,
    fs: any,
    expectedSize: number,
    verifyHash: boolean,
): Promise<{received: number; sha256?: string}> {
    return new Promise((resolve, reject) => {
        let fd = -1;
        let received = 0;
        let settled = false;
        const hasher = verifyHash ? createTempSha256() : null;
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            try { if (fd >= 0) fs.closeSync(fd); } catch { /* 忽略 */ }
            fn();
        };
        try {
            fs.mkdirSync(partAbs.slice(0, Math.max(partAbs.lastIndexOf("/"), partAbs.lastIndexOf("\\"))), {recursive: true});
            fs.rmSync(partAbs, {force: true});
            fd = fs.openSync(partAbs, "w");
        } catch (e) {
            reject(e);
            return;
        }
        req.on("data", (chunk: Buffer) => {
            if (settled) return;
            try {
                received += chunk.length;
                if (received > expectedSize) throw new Error("上传内容超过声明大小");
                if (chunk.length > 0) fs.writeSync(fd, chunk);
                if (hasher) hasher.update(chunk);
            } catch (e) {
                finish(() => reject(e));
                try { req.destroy(); } catch { /* 忽略 */ }
            }
        });
        req.on("end", () => {
            finish(() => resolve({received, ...(hasher ? {sha256: hasher.hex()} : {})}));
        });
        req.on("error", (e: Error) => finish(() => reject(e)));
        req.on("aborted", () => finish(() => reject(new Error("上传连接已中断"))));
    });
}

/**
 * 0.6.660 浏览器端分片/断点续传上传：按 offset 追加写入同一 .part 暂存文件。
 * - 已有暂存文件大于 offset：截断回 offset 后重写（上次分片半途中断后的安全重试）；
 * - 已有暂存文件小于 offset：返回 offsetMismatch + received，浏览器按服务端已收偏移重发；
 * - 收满声明大小才算该文件完成；仅在完成且需要校验时读取整文件计算 SHA-256。
 */
function streamLocalSendUploadChunk(
    req: any,
    partAbs: string,
    fs: any,
    offset: number,
    expectedSize: number,
    verifyHash: boolean,
): Promise<{received: number; complete: boolean; sha256?: string}> {
    return new Promise((resolve, reject) => {
        let fd = -1;
        let writePos = offset;
        let settled = false;
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            try { if (fd >= 0) fs.closeSync(fd); } catch { /* 忽略 */ }
            fn();
        };
        const rejectWith = (e: any): void => {
            try { if (e && typeof e === "object" && e.received === undefined) e.received = writePos; } catch { /* 忽略 */ }
            finish(() => reject(e));
        };
        try {
            fs.mkdirSync(partAbs.slice(0, Math.max(partAbs.lastIndexOf("/"), partAbs.lastIndexOf("\\"))), {recursive: true});
            const existed = fs.existsSync(partAbs);
            const existing = existed ? Math.max(0, Number(fs.statSync(partAbs).size) || 0) : 0;
            if (existing < offset) {
                const mismatch: any = new Error("Offset mismatch");
                mismatch.offsetMismatch = true;
                mismatch.received = existing;
                settled = true;
                try { req.resume?.(); } catch { /* 忽略 */ }
                reject(mismatch);
                return;
            }
            if (existed && existing > offset) fs.truncateSync(partAbs, offset);
            fd = fs.openSync(partAbs, existed ? "r+" : "w+");
        } catch (e) {
            rejectWith(e);
            return;
        }
        req.on("data", (chunk: Buffer) => {
            if (settled) return;
            try {
                if (writePos + chunk.length > expectedSize) throw new Error("上传内容超过声明大小");
                if (chunk.length > 0) {
                    fs.writeSync(fd, chunk, 0, chunk.length, writePos);
                    writePos += chunk.length;
                }
            } catch (e) {
                rejectWith(e);
                try { req.destroy(); } catch { /* 忽略 */ }
            }
        });
        req.on("end", () => {
            finish(() => {
                const complete = writePos === expectedSize;
                let sha256: string | undefined;
                if (verifyHash && complete) {
                    const hasher = createTempSha256();
                    const readFd = fs.openSync(partAbs, "r");
                    const buf = Buffer.allocUnsafe(1024 * 1024);
                    let pos = 0;
                    try {
                        for (;;) {
                            const n = fs.readSync(readFd, buf, 0, buf.length, pos);
                            if (!(n > 0)) break;
                            hasher.update(n === buf.length ? buf : buf.subarray(0, n));
                            pos += n;
                        }
                    } finally {
                        try { fs.closeSync(readFd); } catch { /* 忽略 */ }
                    }
                    sha256 = hasher.hex();
                }
                resolve({received: writePos, complete, ...(sha256 ? {sha256} : {})});
            });
        });
        req.on("error", (e: Error) => rejectWith(e));
        req.on("aborted", () => rejectWith(new Error("上传连接已中断")));
    });
}

// ===== 网页互传（参考 LocalSend Web Share）：GET /、/i18n.json 与上传/下载/403 页面 =====
// 浏览器不需要安装客户端，也不需要客户端证书；页面沿用接收 PIN、自动接收、校验和、逐文件跳过/重命名与接收历史。
const LOCAL_SEND_WEB_LANG_COOKIE = "syfe_web_lang";
type LocalSendWebLang = "zh-CN" | "en-US";
const LOCAL_SEND_WEB_I18N_BY_LANG: Record<LocalSendWebLang, Record<string, string>> = {
    "zh-CN": {
        waiting: "等待接收方确认…",
        enterPin: "请输入接收 PIN",
        invalidPin: "PIN 错误，请重新输入",
        tooManyAttempts: "PIN 尝试次数过多，请稍后再试",
        rejected: "接收方拒绝了本次请求",
        uploadRejected: "接收方拒绝了本次上传",
        busy: "接收方正忙，请稍后重试",
        files: "文件",
        fileName: "文件名",
        size: "大小",
        dropHint: "选择或拖拽要发送的文件",
    },
    "en-US": {
        waiting: "Waiting for the receiver to confirm…",
        enterPin: "Enter receive PIN",
        invalidPin: "Incorrect PIN, please try again",
        tooManyAttempts: "Too many PIN attempts, please try again later",
        rejected: "The receiver rejected this request",
        uploadRejected: "The receiver rejected this upload",
        busy: "The receiver is busy, please try again later",
        files: "Files",
        fileName: "File name",
        size: "Size",
        dropHint: "Choose or drop files to send",
    },
};

/** 0.6.662：解析/协商网页互传语言（?lang 优先，其次 Cookie，再按 Accept-Language，默认中文）。 */
export function normalizeLocalSendWebLang(raw: any): LocalSendWebLang | "" {
    const v = String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
    if (!v) return "";
    if (v === "zh" || v.startsWith("zh-")) return "zh-CN";
    if (v === "en" || v.startsWith("en-")) return "en-US";
    return "";
}

export function localSendWebLangFromCookie(cookieHeader: any): LocalSendWebLang | "" {
    const raw = String(cookieHeader || "");
    if (!raw) return "";
    const pairs = raw.split(";");
    for (const pair of pairs) {
        const idx = pair.indexOf("=");
        if (idx < 0) continue;
        const name = pair.slice(0, idx).trim();
        if (name !== LOCAL_SEND_WEB_LANG_COOKIE) continue;
        let value = pair.slice(idx + 1).trim();
        try { value = decodeURIComponent(value); } catch { /* 保留原值 */ }
        const lang = normalizeLocalSendWebLang(value);
        if (lang) return lang;
    }
    return "";
}

export function localSendWebLangFromAcceptLanguage(header: any): LocalSendWebLang | "" {
    const raw = String(header || "").trim();
    if (!raw) return "";
    const entries = raw.split(",").map((part, index) => {
        const pieces = part.trim().split(";");
        const tag = String(pieces[0] || "").trim();
        let q = 1;
        for (let i = 1; i < pieces.length; i++) {
            const param = String(pieces[i] || "").trim();
            if (/^q\s*=/i.test(param)) {
                const parsed = Number(param.split("=")[1]);
                q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
            }
        }
        return {tag, q, index};
    }).filter(e => e.tag);
    entries.sort((a, b) => (b.q - a.q) || (a.index - b.index));
    for (const entry of entries) {
        if (entry.q <= 0) continue;
        const lang = normalizeLocalSendWebLang(entry.tag);
        if (lang) return lang;
    }
    return "";
}

export function resolveLocalSendWebLang(req: any, query?: URLSearchParams): {lang: LocalSendWebLang; explicit: boolean} {
    const q = normalizeLocalSendWebLang(query && typeof query.get === "function" ? query.get("lang") : "");
    if (q) return {lang: q, explicit: true};
    const headers = req && req.headers ? req.headers : {};
    const cookie = localSendWebLangFromCookie(headers.cookie || headers.Cookie || "");
    if (cookie) return {lang: cookie, explicit: false};
    const accept = localSendWebLangFromAcceptLanguage(headers["accept-language"] || headers["Accept-Language"] || "");
    if (accept) return {lang: accept, explicit: false};
    return {lang: "zh-CN", explicit: false};
}

function localSendWebLangSwitch(lang: LocalSendWebLang): string {
    if (lang === "en-US") {
        return `<span class="lang-switch"><a href="?lang=zh-CN" data-web-lang="zh-CN">简体中文</a><span class="lang-sep">·</span><span class="lang-current">English</span></span>`;
    }
    return `<span class="lang-switch"><span class="lang-current">简体中文</span><span class="lang-sep">·</span><a href="?lang=en-US" data-web-lang="en-US">English</a></span>`;
}

function localSendWebLangSwitchScript(): string {
    return `(function () {
  document.addEventListener("click", function (e) {
    var node = e.target;
    while (node && node !== document) {
      if (node.getAttribute && node.getAttribute("data-web-lang")) {
        e.preventDefault();
        try {
          var url = new URL(location.href);
          url.searchParams.set("lang", node.getAttribute("data-web-lang"));
          location.href = url.toString();
        } catch (err) { /* 忽略 */ }
        return;
      }
      node = node.parentNode;
    }
  });
})();`;
}

// 0.6.661：网页互传 PWA 清单、图标与 Service Worker（参考 LocalSend Web manifest 与 Flutter Web 的 manifest / service worker 安装思路）。
// 图标为内嵌 PNG（192/512，透明圆角蓝色底 + 白色双向箭头），移动端与桌面端均可直接返回，不依赖额外资源文件。
const LOCAL_SEND_WEB_PWA_NAME = "局域网互传";
const LOCAL_SEND_WEB_PWA_SHORT_NAME = "局域网互传";
const LOCAL_SEND_WEB_PWA_DESCRIPTION = "在局域网内通过浏览器收发文件";
const LOCAL_SEND_WEB_PWA_THEME_COLOR = "#2563eb";
const LOCAL_SEND_WEB_PWA_BACKGROUND_COLOR = "#f4f6f8";
const LOCAL_SEND_WEB_PWA_MANIFEST_PATH = "/manifest.webmanifest";
const LOCAL_SEND_WEB_PWA_MANIFEST_ALIAS_PATH = "/manifest.json";
const LOCAL_SEND_WEB_PWA_SW_PATH = "/sw.js";
const LOCAL_SEND_WEB_PWA_ICON_192_PATH = "/icons/icon-192.png";
const LOCAL_SEND_WEB_PWA_ICON_512_PATH = "/icons/icon-512.png";
const LOCAL_SEND_WEB_PWA_CACHE_PREFIX = "syfe-lan-web-";
const LOCAL_SEND_WEB_PWA_CACHE_NAME = "syfe-lan-web-0.6.662";
const LOCAL_SEND_WEB_PWA_ICON_192_B64 = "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";
const LOCAL_SEND_WEB_PWA_ICON_512_B64 = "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";

function buildLocalSendWebManifest(): string {
    return JSON.stringify({
        id: "/",
        name: LOCAL_SEND_WEB_PWA_NAME,
        short_name: LOCAL_SEND_WEB_PWA_SHORT_NAME,
        description: LOCAL_SEND_WEB_PWA_DESCRIPTION,
        lang: "zh-CN",
        dir: "ltr",
        start_url: "/",
        scope: "/",
        display: "standalone",
        orientation: "any",
        background_color: LOCAL_SEND_WEB_PWA_BACKGROUND_COLOR,
        theme_color: LOCAL_SEND_WEB_PWA_THEME_COLOR,
        icons: [
            {src: LOCAL_SEND_WEB_PWA_ICON_192_PATH, sizes: "192x192", type: "image/png", purpose: "any"},
            {src: LOCAL_SEND_WEB_PWA_ICON_512_PATH, sizes: "512x512", type: "image/png", purpose: "any"},
            {src: LOCAL_SEND_WEB_PWA_ICON_512_PATH, sizes: "512x512", type: "image/png", purpose: "maskable"},
        ],
        shortcuts: [
            {name: "发送文件到这台设备", short_name: "发送文件", url: "/?mode=upload", icons: [{src: LOCAL_SEND_WEB_PWA_ICON_192_PATH, sizes: "192x192", type: "image/png"}]},
            {name: "下载共享文件", short_name: "下载文件", url: "/?mode=download", icons: [{src: LOCAL_SEND_WEB_PWA_ICON_192_PATH, sizes: "192x192", type: "image/png"}]},
        ],
    });
}

function buildLocalSendWebServiceWorker(): string {
    return `/* 局域网互传 Service Worker（0.6.662）：静态资源缓存优先，页面与翻译网络优先，上传/下载 API 一律直连 */
var CACHE_NAME = ${JSON.stringify(LOCAL_SEND_WEB_PWA_CACHE_NAME)};
var CACHE_PREFIX = ${JSON.stringify(LOCAL_SEND_WEB_PWA_CACHE_PREFIX)};
var STATIC_PATHS = ${JSON.stringify([LOCAL_SEND_WEB_PWA_MANIFEST_PATH, LOCAL_SEND_WEB_PWA_MANIFEST_ALIAS_PATH, LOCAL_SEND_WEB_PWA_ICON_192_PATH, LOCAL_SEND_WEB_PWA_ICON_512_PATH])};
var OFFLINE_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>局域网互传 · 离线 / Offline</title><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#1f2328}.card{max-width:460px;margin:15vh auto 0;padding:24px;background:#fff;border:1px solid #e1e5ea;border-radius:12px;line-height:1.7}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#667085;font-size:14px}</style></head><body><div class="card"><h1>暂时无法连接接收方 / Unable to reach recipient</h1><p>页面壳已从本机缓存打开。请确认已连接同一局域网且接收方正在运行，然后刷新页面重试。<br>The app shell was loaded from local cache. Make sure you are on the same LAN and the receiver is running, then refresh.</p></div></body></html>';

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return Promise.all(STATIC_PATHS.map(function (path) {
        return fetch(new Request(path, {cache: "reload"})).then(function (response) {
          if (response && response.ok) return cache.put(path, response);
        }).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME) return caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function putCache(request, response) {
  if (!response || !response.ok) return;
  var copy = response.clone();
  caches.open(CACHE_NAME).then(function (cache) {
    return cache.put(request, copy);
  }).catch(function () {});
}

function offlinePage() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"}
  });
}

function networkFirstPage(request) {
  return fetch(request).then(function (response) {
    putCache(request, response);
    return response;
  }).catch(function () {
    return caches.match(request).then(function (hit) {
      if (hit) return hit;
      return caches.open(CACHE_NAME).then(function (cache) {
        return cache.keys().then(function (keys) {
          var pageKey = null;
          for (var i = 0; i < keys.length; i++) {
            var keyUrl;
            try { keyUrl = new URL(keys[i].url); } catch (e) { continue; }
            if (keyUrl.origin === self.location.origin && (keyUrl.pathname === "/" || keyUrl.pathname === "/index.html")) {
              pageKey = keys[i];
              break;
            }
          }
          if (!pageKey) return offlinePage();
          return cache.match(pageKey).then(function (cached) { return cached || offlinePage(); });
        });
      });
    });
  });
}

function networkFirstJson(request) {
  return fetch(request).then(function (response) {
    putCache(request, response);
    return response;
  }).catch(function () {
    return caches.match(request).then(function (hit) {
      return hit || new Response("{}", {status: 503, headers: {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}});
    });
  });
}

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (!request || request.method !== "GET") return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;
  var path = url.pathname;
  if (path === "/sw.js" || path.indexOf("/api/") === 0) return;
  if (request.headers && typeof request.headers.has === "function" && request.headers.has("range")) return;
  if (request.mode === "navigate" || path === "/" || path === "/index.html") {
    event.respondWith(networkFirstPage(request));
    return;
  }
  if (path === "/i18n.json") {
    event.respondWith(networkFirstJson(request));
    return;
  }
  if (STATIC_PATHS.indexOf(path) !== -1) {
    event.respondWith(caches.match(request).then(function (hit) {
      if (hit) return hit;
      return fetch(request).then(function (response) {
        putCache(request, response);
        return response;
      });
    }));
  }
});
`;
}

function localSendWebPwaHead(): string {
    return `<meta name="theme-color" content="${LOCAL_SEND_WEB_PWA_THEME_COLOR}">
<link rel="manifest" href="${LOCAL_SEND_WEB_PWA_MANIFEST_PATH}">
<link rel="icon" type="image/png" sizes="192x192" href="${LOCAL_SEND_WEB_PWA_ICON_192_PATH}">
<link rel="apple-touch-icon" href="${LOCAL_SEND_WEB_PWA_ICON_192_PATH}">`;
}

const LOCAL_SEND_WEB_PWA_REGISTER_SCRIPT = `(function () {
  if (!("serviceWorker" in navigator)) return;
  try {
    navigator.serviceWorker.register("/sw.js").catch(function () {});
  } catch (e) { /* 非安全上下文或浏览器禁用时忽略 */ }
})();`;

function localSendWebEscapeHtml(raw: unknown): string {
    return String(raw ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function localSendWebJsonLiteral(value: unknown): string {
    return JSON.stringify(value === undefined ? null : value)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

export type LanTempWebPageKind = "upload" | "download" | "error403";

const LOCAL_SEND_WEB_CUSTOM_PAGE_FILES: Array<{kind: LanTempWebPageKind; name: string}> = [
    {kind: "upload", name: "upload.html"},
    {kind: "download", name: "download.html"},
    {kind: "error403", name: "error-403.html"},
];

export interface LanTempWebPageFileStatus {
    kind: LanTempWebPageKind;
    name: string;
    custom: boolean;
    bytes: number;
    mtimeMs: number;
    error?: string;
}

export interface LanTempWebSharePagesSnapshot {
    desktop: boolean;
    dir: string;
    files: LanTempWebPageFileStatus[];
    loaded: string[];
    missing: string[];
    errors: string[];
}

/** 默认自定义网页模板目录：<外部存储>/<局域网同步数据子文件夹>/web（默认 <工作空间>/external/siyuan-virtual-tree/lan-sync/web）。 */
export function resolveLanTempWebSharePagesDir(plugin?: any): string {
    if (!getNativeRequire()) return "";
    const workspace = String(getWorkspacePath() || "").trim();
    if (!workspace) return "";
    try {
        const cfg = plugin?.config || {};
        const dataDir = lanSyncDataFolderPath(cfg.externalStorageRoot, cfg.lanSyncDataDir, workspace);
        if (!dataDir) return "";
        const {path: pathMod} = readNodeFs();
        return pathMod.join(dataDir, "web");
    } catch {
        return "";
    }
}

function loadLocalSendCustomWebPages(plugin: any): {snapshot: LanTempWebSharePagesSnapshot; content: Partial<Record<LanTempWebPageKind, string>>} {
    const desktop = !!getNativeRequire();
    const dir = resolveLanTempWebSharePagesDir(plugin);
    const snapshot: LanTempWebSharePagesSnapshot = {
        desktop,
        dir,
        files: [],
        loaded: [],
        missing: [],
        errors: [],
    };
    const content: Partial<Record<LanTempWebPageKind, string>> = {};
    if (!desktop) return {snapshot, content};
    if (!dir) {
        snapshot.errors.push("无法定位工作空间下的局域网同步数据目录");
        return {snapshot, content};
    }
    let fs: any;
    let pathMod: any;
    try {
        ({fs, path: pathMod} = readNodeFs());
    } catch (e) {
        snapshot.errors.push(String((e as Error)?.message || e));
        return {snapshot, content};
    }
    for (const def of LOCAL_SEND_WEB_CUSTOM_PAGE_FILES) {
        const full = pathMod.join(dir, def.name);
        try {
            const stat = fs.statSync(full);
            if (!stat.isFile()) {
                const err = "不是普通文件";
                snapshot.files.push({kind: def.kind, name: def.name, custom: false, bytes: 0, mtimeMs: 0, error: err});
                snapshot.errors.push(`${def.name}：${err}`);
                snapshot.missing.push(def.name);
                continue;
            }
            if (Number(stat.size) > LOCALSEND_WEB_CUSTOM_PAGE_MAX_BYTES) {
                const err = `超过 ${Math.round(LOCALSEND_WEB_CUSTOM_PAGE_MAX_BYTES / 1024 / 1024)} MiB 上限`;
                snapshot.files.push({kind: def.kind, name: def.name, custom: false, bytes: Number(stat.size) || 0, mtimeMs: Number(stat.mtimeMs) || 0, error: err});
                snapshot.errors.push(`${def.name}：${err}`);
                snapshot.missing.push(def.name);
                continue;
            }
            const text = String(fs.readFileSync(full, "utf8"));
            content[def.kind] = text;
            snapshot.files.push({
                kind: def.kind,
                name: def.name,
                custom: true,
                bytes: Number(stat.size) || Buffer.byteLength(text, "utf8"),
                mtimeMs: Number(stat.mtimeMs) || 0,
            });
            snapshot.loaded.push(def.name);
        } catch (e) {
            const err = e as any;
            if (err?.code === "ENOENT") {
                snapshot.files.push({kind: def.kind, name: def.name, custom: false, bytes: 0, mtimeMs: 0});
                snapshot.missing.push(def.name);
            } else {
                const msg = String(err?.message || err);
                snapshot.files.push({kind: def.kind, name: def.name, custom: false, bytes: 0, mtimeMs: 0, error: msg});
                snapshot.missing.push(def.name);
                snapshot.errors.push(`${def.name}：${msg}`);
            }
        }
    }
    return {snapshot, content};
}

/** 网页互传自定义页面快照（桌面端从局域网同步数据目录/web 读取；移动端仅使用内嵌页面）。 */
export function getLanTempWebSharePagesSnapshot(plugin?: any): LanTempWebSharePagesSnapshot {
    return loadLocalSendCustomWebPages(plugin).snapshot;
}

/** 网页互传上传进度：按已发送字节计算百分比与展示文案（与内嵌上传页脚本同口径）。 */
export function lanWebUploadProgressInfo(loaded: number, total: number): {loaded: number; total: number; percent: number; label: string} {
    const totalSafe = Math.max(0, Number(total) || 0);
    const loadedRaw = Math.max(0, Number(loaded) || 0);
    const loadedSafe = totalSafe > 0 ? Math.min(totalSafe, loadedRaw) : 0;
    if (totalSafe <= 0) return {loaded: 0, total: 0, percent: 0, label: "上传中…"};
    const percent = Math.min(100, Math.floor(loadedSafe / totalSafe * 100));
    const label = `上传中 ${percent}%（${formatOutgoingJobSize(loadedSafe)} / ${formatOutgoingJobSize(totalSafe)}）`;
    return {loaded: loadedSafe, total: totalSafe, percent, label};
}

/** 供自检/自动化测试：生成网页互传上传页 HTML（含校验不一致自动重试脚本）。 */
export function getLanTempWebUploadHtmlForTest(plugin: any, lang: LocalSendWebLang = "zh-CN"): string {
    return buildLocalSendWebUploadHtml(plugin, lang);
}

/** 供自检/自动化测试：生成网页互传下载页 HTML（含单文本共享内联预览）。 */
export function getLanTempWebDownloadHtmlForTest(plugin: any, lang: LocalSendWebLang = "zh-CN"): string {
    return buildLocalSendWebDownloadHtml(plugin, lang);
}

/** 创建（如不存在）并返回自定义网页模板目录；不支持本地文件系统时返回空串。 */
export function ensureLanTempWebSharePagesDir(plugin?: any): string {
    const dir = resolveLanTempWebSharePagesDir(plugin);
    if (!dir) return "";
    try {
        const {fs} = readNodeFs();
        fs.mkdirSync(dir, {recursive: true});
        return dir;
    } catch {
        return "";
    }
}

const LOCAL_SEND_WEB_CSS = `
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html { color-scheme: light; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: #f4f6f8; color: #1f2328; }
.page { max-width: 760px; margin: 0 auto; padding: 24px 16px 40px; }
.card { background: #fff; border: 1px solid #e1e5ea; border-radius: 12px; padding: 20px; box-shadow: 0 2px 10px rgba(0, 0, 0, .04); }
h1 { font-size: 22px; margin: 0 0 4px; }
.device, .hint, footer { font-size: 13px; color: #667085; }
.hint { line-height: 1.6; }
.row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 12px 0; }
input[type=password], input[type=text] { flex: 1; min-width: 180px; padding: 9px 10px; border: 1px solid #cfd6de; border-radius: 8px; font-size: 14px; background: #fff; color: inherit; }
button, .btn { padding: 9px 14px; border-radius: 8px; border: 1px solid #2563eb; background: #2563eb; color: #fff; font-size: 14px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; }
button.secondary { background: transparent; color: #2563eb; }
button:disabled { opacity: .55; cursor: not-allowed; }
.status { margin: 12px 0; font-size: 14px; min-height: 20px; white-space: pre-wrap; line-height: 1.6; }
.status.err { color: #b42318; }
.status.ok { color: #067647; }
.preview { margin-top: 12px; border: 1px solid #e4e7ec; border-radius: 8px; background: #fafbfc; overflow: hidden; }
.preview-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-bottom: 1px solid #e4e7ec; font-size: 13px; color: #667085; }
.preview-head button { padding: 5px 10px; font-size: 12px; }
.preview-text { margin: 0; padding: 10px; max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font: 13px/1.6 ui-monospace, SFMono-Regular, Consolas, "Microsoft YaHei", monospace; color: #1f2328; }
.files { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.file { display: flex; align-items: center; gap: 10px; padding: 10px; border: 1px solid #e4e7ec; border-radius: 8px; background: #fafbfc; }
.file .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.file .meta { font-size: 12px; color: #667085; white-space: nowrap; }
.drop { border: 2px dashed #b9c2cc; border-radius: 12px; padding: 26px 16px; text-align: center; cursor: pointer; background: #fafbfc; font-size: 15px; line-height: 1.7; }
.drop.over { border-color: #2563eb; background: #eef4ff; }
.drop:focus { outline: 2px solid #2563eb; outline-offset: 2px; }
footer { margin-top: 16px; display: flex; gap: 14px; flex-wrap: wrap; align-items: center; }
footer a { color: #2563eb; text-decoration: none; }
.lang-switch { display: inline-flex; align-items: center; gap: 6px; }
.lang-switch a { color: #2563eb; text-decoration: none; }
.lang-switch .lang-sep { color: #98a2b3; }
.lang-switch .lang-current { color: #667085; }
`;

function localSendWebShell(title: string, body: string, script = "", lang: LocalSendWebLang = "zh-CN"): string {
    const htmlLang = lang === "en-US" ? "en-US" : "zh-CN";
    return `<!doctype html>
<html lang="${htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${localSendWebEscapeHtml(title)}</title>
${localSendWebPwaHead()}
<style>${LOCAL_SEND_WEB_CSS}</style>
</head>
<body>
${body}
<script>${script ? `${script}\n` : ""}${LOCAL_SEND_WEB_PWA_REGISTER_SCRIPT}
${localSendWebLangSwitchScript()}</script>
</body>
</html>`;
}

function buildLocalSendWebForbiddenHtml(plugin: any, reason: string, lang: LocalSendWebLang = "zh-CN"): string {
    const en = lang === "en-US";
    const L = (zhText: string, enText: string): string => en ? enText : zhText;
    const body = `<div class="page">
  <div class="card" data-forbidden="1">
    <h1>${L("局域网互传", "LAN Transfer")}</h1>
    <div class="device">${L("接收方：", "Receiver: ")}<span>${localSendWebEscapeHtml(lanDeviceDisplayName(plugin))}</span></div>
    <div class="status err">${localSendWebEscapeHtml(reason)}</div>
    <p class="hint">${L(
        "请在接收方设备的「局域网临时传送 → 接收文件」中开启「网页互传」，并开启「允许附近设备临时发送文件到本机」或点击「开始共享下载」后重试。若本机防火墙拦截了端口，请放行对应的局域网服务端口。",
        "On the receiving device, open LAN Transfer → Receive Files, enable Web Share, and then enable Allow nearby devices to send files to this device or click Start sharing downloads and try again. If a firewall is blocking the port, allow the corresponding LAN service port."
    )}</p>
    <footer><span>${L("仅限局域网内使用", "For local network use only")}</span>${localSendWebLangSwitch(lang)}</footer>
  </div>
</div>`;
    return localSendWebShell(L("局域网互传", "LAN Transfer"), body, "", lang);
}

function buildLocalSendWebUploadHtml(plugin: any, lang: LocalSendWebLang = "zh-CN"): string {
    const en = lang === "en-US";
    const L = (zhText: string, enText: string): string => en ? enText : zhText;
    const deviceName = lanDeviceDisplayName(plugin);
    const body = `<div class="page">
  <div class="card">
    <h1>${L("局域网互传", "LAN Transfer")}</h1>
    <div class="device">${L("接收方：", "Receiver: ")}<span id="device-name"></span></div>
    <p class="hint">${L(
        "在同一局域网用浏览器直接发送文件到接收方。提交后会等待接收方确认；若接收方开启了自动接收则直接保存。接收 PIN、校验和、逐文件跳过/重命名与接收历史沿用接收方设置。",
        "Send files directly to the receiver from a browser on the same LAN. After submitting, wait for the receiver to confirm; if auto-accept is enabled, files are saved immediately. Receive PIN, checksum verification, per-file skip/rename and receive history follow the receiver's settings."
    )}</p>
    <div class="drop" id="drop-zone" role="button" tabindex="0">
      <div id="drop-text">${L("点击选择文件，或将文件/文件夹拖拽到页面任意位置", "Click to choose files, or drag files/folders anywhere on the page")}</div>
      <div class="hint" id="drop-hint">${L(
          "可一次选择或拖入多个文件，也支持拖入文件夹或点击下方「选择文件夹」（保留相对路径，最多 2000 个文件）；大文件按 8 MB 分片上传，网络抖动时自动从已接收位置续传；上传过程中可点击「取消上传」中止本次传输。",
          "Select or drop multiple files at once, or drop folders / click Choose Folder below (relative paths preserved, up to 2000 files). Large files are uploaded in 8 MB chunks and resume automatically from the received offset after network interruptions. Click Cancel Upload to stop the transfer."
      )}</div>
    </div>
    <input id="file-input" type="file" multiple hidden>
    <input id="folder-input" type="file" webkitdirectory multiple hidden>
    <div class="row">
      <button id="folder-btn" type="button" class="secondary">${L("选择文件夹", "Choose Folder")}</button>
      <span class="hint">${L("文件夹内的文件会按原目录结构保存到接收方", "Files inside folders keep their relative directory structure on the receiver")}</span>
    </div>
    <div class="files" id="selected"></div>
    <div class="row">
      <input id="pin" type="password" placeholder="${L("接收 PIN（接收方未设置可留空）", "Receive PIN (leave empty if not set)")}" autocomplete="off" maxlength="32">
      <button id="upload-btn" type="button" disabled>${L("开始上传", "Start Upload")}</button>
      <button id="cancel-btn" type="button" class="secondary" hidden>${L("取消上传", "Cancel Upload")}</button>
    </div>
    <div id="status" class="status" role="status" aria-live="polite"></div>
    <div class="files" id="progress-list"></div>
  </div>
  <footer><span>${L("仅限局域网内使用", "For local network use only")}</span>${localSendWebLangSwitch(lang)}</footer>
</div>`;
    const script = `(function () {
  var LANG = ${JSON.stringify(lang)};
  function T(zh, en) { return LANG === "en-US" ? en : zh; }
  var DEVICE_NAME = ${localSendWebJsonLiteral(deviceName)};
  var $ = function (id) { return document.getElementById(id); };
  var deviceEl = $("device-name");
  if (deviceEl) deviceEl.textContent = DEVICE_NAME || T("局域网设备", "LAN Device");
  var dropZone = $("drop-zone");
  var fileInput = $("file-input");
  var folderInput = $("folder-input");
  var folderBtn = $("folder-btn");
  var selectedEl = $("selected");
  var progressEl = $("progress-list");
  var pinEl = $("pin");
  var uploadBtn = $("upload-btn");
  var cancelBtn = $("cancel-btn");
  var statusEl = $("status");
  var MAX_WEB_UPLOAD_FILES = 2000;
  var WEB_UPLOAD_CHUNK_BYTES = ${LAN_TEMP_WEB_UPLOAD_CHUNK_BYTES};
  var selected = [];
  var progressItems = [];
  var busy = false;
  var uploadCancelled = false;
  var currentXhr = null;
  var prepareAbort = null;
  var activeSessionId = "";
  try {
    var urlPin = (new URLSearchParams(location.search).get("pin") || "").trim().slice(0, 32);
    if (urlPin) pinEl.value = urlPin;
  } catch (urlPinErr) { /* 忽略不支持 URLSearchParams 的环境 */ }
  function fmtSize(bytes) {
    var n = Math.max(0, Number(bytes) || 0);
    if (n < 1000) return n + " B";
    if (n < 1000 * 1000) return (n / 1000).toFixed(1) + " KB";
    if (n < 1000 * 1000 * 1000) return (n / 1000 / 1000).toFixed(1) + " MB";
    return (n / 1000 / 1000 / 1000).toFixed(1) + " GB";
  }
  function uploadProgressInfo(loaded, total) {
    var totalSafe = Math.max(0, Number(total) || 0);
    var loadedRaw = Math.max(0, Number(loaded) || 0);
    var loadedSafe = totalSafe > 0 ? Math.min(totalSafe, loadedRaw) : 0;
    if (totalSafe <= 0) return {percent: 0, label: T("上传中…", "Uploading…")};
    var percent = Math.min(100, Math.floor(loadedSafe / totalSafe * 100));
    return {percent: percent, label: T("上传中 ", "Uploading ") + percent + T("%（", "% (") + fmtSize(loadedSafe) + " / " + fmtSize(totalSafe) + T("）", ")")};
  }
  function setStatus(text, cls) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (cls ? " " + cls : "");
  }
  function totalBytes(files) {
    var sum = 0;
    for (var i = 0; i < files.length; i++) sum += Number(files[i].size) || 0;
    return sum;
  }
  function getFingerprint() {
    try {
      var saved = sessionStorage.getItem("syfe.web.fingerprint");
      if (saved) return saved;
      var arr = new Uint8Array(8);
      (window.crypto || window.msCrypto).getRandomValues(arr);
      var hex = "";
      for (var i = 0; i < arr.length; i++) hex += ("0" + arr[i].toString(16)).slice(-2);
      var fp = "web-" + hex;
      sessionStorage.setItem("syfe.web.fingerprint", fp);
      return fp;
    } catch (e) {
      return "web-" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
    }
  }
  function updateButton() {
    uploadBtn.disabled = busy || !selected.length;
    uploadBtn.textContent = busy ? T("正在上传…", "Uploading…") : T("开始上传", "Start Upload");
    if (folderBtn) folderBtn.disabled = busy;
    if (cancelBtn) {
      cancelBtn.hidden = !busy;
      cancelBtn.disabled = !busy || uploadCancelled;
      cancelBtn.textContent = uploadCancelled ? T("正在取消…", "Canceling…") : T("取消上传", "Cancel Upload");
    }
  }
  function renderSelected() {
    selectedEl.innerHTML = "";
    for (var i = 0; i < selected.length; i++) {
      (function (idx) {
        var f = selected[idx];
        var label = f.rel || f.name;
        var row = document.createElement("div");
        row.className = "file";
        var name = document.createElement("div");
        name.className = "name";
        name.textContent = label;
        name.title = label;
        var meta = document.createElement("div");
        meta.className = "meta";
        meta.textContent = fmtSize(f.size);
        var rm = document.createElement("button");
        rm.type = "button";
        rm.className = "secondary";
        rm.textContent = T("移除", "Remove");
        rm.addEventListener("click", function () {
          if (busy) return;
          selected.splice(idx, 1);
          renderSelected();
        });
        row.appendChild(name);
        row.appendChild(meta);
        row.appendChild(rm);
        selectedEl.appendChild(row);
      })(i);
    }
    updateButton();
  }
  function renderProgress() {
    progressEl.innerHTML = "";
    for (var i = 0; i < progressItems.length; i++) {
      var item = progressItems[i];
      var row = document.createElement("div");
      row.className = "file";
      var name = document.createElement("div");
      name.className = "name";
      name.textContent = item.name;
      name.title = item.name;
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = fmtSize(item.size);
      var st = document.createElement("div");
      st.className = "meta";
      st.textContent = item.status;
      row.appendChild(name);
      row.appendChild(meta);
      row.appendChild(st);
      progressEl.appendChild(row);
    }
  }
  function setProgress(idx, text) {
    if (!progressItems[idx]) return;
    progressItems[idx].status = text;
    renderProgress();
  }
  function notifyServerCancel(sessionId) {
    var sid = String(sessionId || "").trim();
    if (!sid) return;
    try {
      fetch("/api/localsend/v2/cancel?sessionId=" + encodeURIComponent(sid), { method: "POST", keepalive: true }).catch(function () {});
    } catch (e) { /* 忽略取消通知失败，接收方会话会按超时自动清理 */ }
  }
  function uploadFileWithProgress(url, blob, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      currentXhr = xhr;
      xhr.open("POST", url, true);
      try { xhr.setRequestHeader("Content-Type", "application/octet-stream"); } catch (e) { /* 忽略 */ }
      if (xhr.upload) {
        xhr.upload.onprogress = function (ev) {
          if (!ev || typeof onProgress !== "function") return;
          onProgress(Number(ev.loaded) || 0, ev.lengthComputable ? Number(ev.total) : 0);
        };
      }
      xhr.onload = function () {
        if (currentXhr === xhr) currentXhr = null;
        resolve({ status: xhr.status, responseText: xhr.responseText || "" });
      };
      xhr.onerror = function () {
        if (currentXhr === xhr) currentXhr = null;
        reject(new Error(T("网络错误", "Network error")));
      };
      xhr.onabort = function () {
        if (currentXhr === xhr) currentXhr = null;
        var err = new Error(T("上传已取消", "Upload canceled"));
        err.aborted = true;
        reject(err);
      };
      xhr.ontimeout = function () {
        if (currentXhr === xhr) currentXhr = null;
        reject(new Error(T("上传超时", "Upload timed out")));
      };
      xhr.send(blob);
    });
  }
  function cancelUpload() {
    if (!busy || uploadCancelled) return;
    uploadCancelled = true;
    updateButton();
    if (prepareAbort) {
      try { prepareAbort.abort(); } catch (e) { /* 忽略 */ }
    }
    if (activeSessionId) {
      var sid = activeSessionId;
      activeSessionId = "";
      notifyServerCancel(sid);
    }
    if (currentXhr) {
      try { currentXhr.abort(); } catch (e) { /* 忽略 */ }
    }
    setStatus(T("正在取消上传，已发送的分片会由接收方丢弃…", "Canceling upload; sent chunks will be discarded by the receiver…"), "");
  }
  function markAllUnuploaded(files, text) {
    for (var i = 0; i < files.length; i++) {
      if (!progressItems[i] || progressItems[i].status === T("等待中", "Waiting") || progressItems[i].status === T("上传中…", "Uploading…")) setProgress(i, text);
    }
  }
  var dragDepth = 0;
  function isFileDrag(e) {
    var dt = e && e.dataTransfer;
    if (!dt || !dt.types) return false;
    if (typeof dt.types.includes === "function") return dt.types.includes("Files");
    for (var i = 0; i < dt.types.length; i++) if (String(dt.types[i] || "").toLowerCase() === "files") return true;
    return false;
  }
  var scanning = false;
  function normalizeWebRel(raw) {
    var parts = String(raw || "").split(String.fromCharCode(92)).join("/").split("/");
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (!p || p === ".") continue;
      if (p === "..") { if (out.length) out.pop(); continue; }
      out.push(p);
    }
    return out.join("/");
  }
  function normalizeWebEntry(item, relFallback) {
    if (item && item.blob && typeof item.rel === "string") return item;
    var blob = item && item.blob ? item.blob : item;
    if (!blob) return null;
    var rawRel = relFallback || (typeof blob.webkitRelativePath === "string" && blob.webkitRelativePath) || blob.name || "file";
    var rel = normalizeWebRel(rawRel) || "file";
    return {
      blob: blob,
      name: rel.split("/").pop() || rel,
      rel: rel,
      size: Number(blob.size) || 0,
      type: String(blob.type || "application/octet-stream"),
      lastModified: Number(blob.lastModified) || 0
    };
  }
  function fileKey(f) { return [(f.rel || f.name), Number(f.size) || 0, Number(f.lastModified) || 0].join("|"); }
  function normalizeAcceptMeta(meta) {
    if (meta && typeof meta === "object") {
      return {
        skippedDirs: Number(meta.skippedDirs) || 0,
        directories: Number(meta.directories) || 0,
        emptyDirs: Number(meta.emptyDirs) || 0,
        unreadable: Number(meta.unreadable) || 0,
        truncated: meta.truncated === true
      };
    }
    return {skippedDirs: Number(meta) || 0, directories: 0, emptyDirs: 0, unreadable: 0, truncated: false};
  }
  function acceptSummary(meta, addedCount, duplicates) {
    var parts = [];
    if (duplicates) parts.push(T("忽略 ", "Ignored ") + duplicates + T(" 个重复文件", " duplicate file(s)"));
    if (meta.emptyDirs) parts.push(T("跳过 ", "Skipped ") + meta.emptyDirs + T(" 个空文件夹", " empty folder(s)"));
    if (meta.unreadable) parts.push(T("跳过 ", "Skipped ") + meta.unreadable + T(" 个无法读取的文件", " unreadable file(s)"));
    if (meta.skippedDirs) parts.push(T("跳过 ", "Skipped ") + meta.skippedDirs + T(" 个无法读取的文件夹", " unreadable folder(s)"));
    if (meta.truncated) parts.push(T("文件数超出上限 ", "File count exceeds ") + MAX_WEB_UPLOAD_FILES + T("，仅保留前 ", ", keeping the first ") + MAX_WEB_UPLOAD_FILES + T(" 个", ""));
    if (addedCount && meta.directories) parts.push(T("已遍历 ", "Scanned ") + meta.directories + T(" 个文件夹", " folder(s)"));
    return parts.length ? T("（", " (") + parts.join(T("，", ", ")) + T("）", ")") : "";
  }
  async function readDroppedEntry(entry, parentRel, out) {
    if (!entry) return;
    if (out.files.length >= MAX_WEB_UPLOAD_FILES) { out.truncated = true; return; }
    var name = String(entry.name || "");
    var rel = normalizeWebRel(entry.fullPath || (parentRel ? parentRel + "/" + name : name));
    if (entry.isFile) {
      var raw = await new Promise(function (resolve) {
        try {
          entry.file(function (f) { resolve(f); }, function () { resolve(null); });
        } catch (e) { resolve(null); }
      });
      if (!raw) { out.unreadable++; return; }
      var norm = normalizeWebEntry(raw, rel || name);
      if (norm) out.files.push(norm); else out.unreadable++;
      return;
    }
    if (entry.isDirectory) {
      out.directories++;
      var before = out.files.length;
      var children = [];
      await new Promise(function (resolve) {
        var reader = null;
        try { reader = entry.createReader(); } catch (e) { resolve(); return; }
        function readBatch() {
          try {
            reader.readEntries(function (batch) {
              if (!batch || !batch.length) { resolve(); return; }
              for (var i = 0; i < batch.length; i++) children.push(batch[i]);
              readBatch();
            }, function () { resolve(); });
          } catch (e) { resolve(); }
        }
        readBatch();
      });
      for (var i = 0; i < children.length; i++) {
        if (out.files.length >= MAX_WEB_UPLOAD_FILES) { out.truncated = true; break; }
        await readDroppedEntry(children[i], rel, out);
      }
      if (out.files.length === before && !out.truncated) out.emptyDirs++;
      return;
    }
    out.unreadable++;
  }
  async function readDroppedFiles(dataTransfer) {
    var out = {files: [], skippedDirs: 0, directories: 0, emptyDirs: 0, unreadable: 0, truncated: false};
    if (!dataTransfer) return out;
    try {
      var items = dataTransfer.items;
      if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === "function") {
        for (var i = 0; i < items.length; i++) {
          var item = items[i];
          if (String(item.kind || "file") !== "file") continue;
          var entry = null;
          try { entry = item.webkitGetAsEntry(); } catch (err) { entry = null; }
          if (entry) {
            await readDroppedEntry(entry, "", out);
          } else {
            var f = typeof item.getAsFile === "function" ? item.getAsFile() : null;
            if (!f) continue;
            if (out.files.length >= MAX_WEB_UPLOAD_FILES) { out.truncated = true; continue; }
            var norm = normalizeWebEntry(f, "");
            if (norm) out.files.push(norm); else out.unreadable++;
          }
        }
        return out;
      }
      var plainFiles = dataTransfer.files || [];
      for (var j = 0; j < plainFiles.length; j++) {
        if (out.files.length >= MAX_WEB_UPLOAD_FILES) { out.truncated = true; break; }
        var norm2 = normalizeWebEntry(plainFiles[j], "");
        if (norm2) out.files.push(norm2);
      }
    } catch (err2) { /* 忽略不可读的 DataTransfer */ }
    return out;
  }
  function acceptFiles(fileList, append, metaArg) {
    var meta = normalizeAcceptMeta(metaArg);
    if (busy) return {accepted: 0, duplicates: 0, skippedDirs: meta.skippedDirs, emptyDirs: meta.emptyDirs, unreadable: meta.unreadable, truncated: meta.truncated, total: selected.length};
    var incoming = [];
    for (var x = 0; x < (fileList ? fileList.length : 0); x++) {
      var norm = normalizeWebEntry(fileList[x], "");
      if (norm) incoming.push(norm);
    }
    if (append) {
      var seen = {};
      for (var s = 0; s < selected.length; s++) seen[fileKey(selected[s])] = true;
      var duplicates = 0;
      var addedCount = 0;
      for (var i = 0; i < incoming.length; i++) {
        var key = fileKey(incoming[i]);
        if (seen[key]) { duplicates++; continue; }
        if (selected.length >= MAX_WEB_UPLOAD_FILES) { meta.truncated = true; break; }
        seen[key] = true;
        selected.push(incoming[i]);
        addedCount++;
      }
      progressItems = [];
      renderProgress();
      renderSelected();
      var extra = acceptSummary(meta, addedCount, duplicates);
      if (addedCount) {
        setStatus(T("已添加 ", "Added ") + addedCount + T(" 个文件，共已选择 ", " file(s), selected ") + selected.length + T(" 个文件（", " file(s) in total (") + fmtSize(totalBytes(selected)) + T("）", ")") + extra + T("。填写 PIN（如需）后点击「开始上传」。", ". Enter PIN if needed, then click Start Upload."), "");
      } else if (meta.truncated) {
        setStatus(T("文件数已达上限 ", "File limit reached: ") + MAX_WEB_UPLOAD_FILES + T(" 个，未添加", ", nothing added") + (duplicates ? T("（忽略 ", " (ignored ") + duplicates + T(" 个重复文件）", " duplicate file(s))") : "") + T("。", "."), "err");
      } else if (duplicates) {
        setStatus(T("拖入的文件已在选择列表中", "Dropped files are already in the selection") + (extra ? extra : "") + T("。", "."), "");
      } else if (meta.emptyDirs || meta.unreadable || meta.skippedDirs) {
        setStatus(T("未发现可上传的文件", "No files available to upload") + extra + T("。请拖入包含文件的文件夹或选择文件。", ". Drop a folder containing files or choose files."), "err");
      } else if (meta.directories) {
        setStatus(T("文件夹内没有可上传的文件。", "The folder contains no files available to upload."), "err");
      }
      return {accepted: addedCount, duplicates: duplicates, skippedDirs: meta.skippedDirs, emptyDirs: meta.emptyDirs, unreadable: meta.unreadable, truncated: meta.truncated, directories: meta.directories, total: selected.length};
    }
    selected = [];
    for (var k = 0; k < incoming.length; k++) {
      if (selected.length >= MAX_WEB_UPLOAD_FILES) { meta.truncated = true; break; }
      selected.push(incoming[k]);
    }
    progressItems = [];
    renderProgress();
    renderSelected();
    var extra2 = acceptSummary(meta, selected.length, 0);
    if (selected.length) {
      setStatus(T("已选择 ", "Selected ") + selected.length + T(" 个文件，共 ", " file(s), total ") + fmtSize(totalBytes(selected)) + T("。", ".") + extra2 + T("填写 PIN（如需）后点击「开始上传」。", "Enter PIN if needed, then click Start Upload."), "");
    } else if (meta.truncated) {
      setStatus(T("文件夹内文件超过上限 ", "Folder contains more than ") + MAX_WEB_UPLOAD_FILES + T(" 个，请减少后重试。", " files, please reduce and try again."), "err");
    } else if (meta.emptyDirs || meta.unreadable || meta.skippedDirs) {
      setStatus(T("未发现可上传的文件", "No files available to upload") + extra2 + T("。请选择包含文件的文件夹或文件。", ". Please choose a folder containing files or individual files."), "err");
    } else {
      setStatus("", "");
    }
    return {accepted: selected.length, duplicates: 0, skippedDirs: meta.skippedDirs, emptyDirs: meta.emptyDirs, unreadable: meta.unreadable, truncated: meta.truncated, directories: meta.directories, total: selected.length};
  }
  async function handleDrop(dataTransfer) {
    if (busy || scanning) {
      var hasAny = false;
      try { hasAny = !!(dataTransfer && ((dataTransfer.items && dataTransfer.items.length) || (dataTransfer.files && dataTransfer.files.length))); } catch (e) { hasAny = false; }
      if (hasAny) setStatus(busy ? T("正在上传，请等待本次上传完成后再拖入新文件。", "Upload in progress. Please wait for it to finish before dropping new files.") : T("正在读取拖入的文件，请稍候…", "Reading dropped files, please wait…"), "err");
      return {accepted: 0, duplicates: 0, skippedDirs: 0, emptyDirs: 0, unreadable: 0, truncated: false, total: selected.length, busy: busy || scanning};
    }
    scanning = true;
    try {
      var res = await readDroppedFiles(dataTransfer);
      if (busy) return {accepted: 0, duplicates: 0, skippedDirs: res.skippedDirs, emptyDirs: res.emptyDirs, unreadable: res.unreadable, truncated: res.truncated, total: selected.length, busy: true};
      return acceptFiles(res.files, true, res);
    } finally {
      scanning = false;
    }
  }
  function setDragOver(active) {
    if (active) dropZone.classList.add("over");
    else dropZone.classList.remove("over");
  }
  dropZone.addEventListener("click", function () { if (!busy) fileInput.click(); });
  dropZone.addEventListener("keydown", function (e) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!busy) fileInput.click(); }
  });
  fileInput.addEventListener("change", function () {
    acceptFiles(fileInput.files, false, 0);
    try { fileInput.value = ""; } catch (err) { /* 忽略 */ }
  });
  if (folderBtn) folderBtn.addEventListener("click", function (e) {
    e.preventDefault();
    e.stopPropagation();
    if (!busy && folderInput) folderInput.click();
  });
  if (folderInput) folderInput.addEventListener("change", function () {
    acceptFiles(folderInput.files, false, 0);
    try { folderInput.value = ""; } catch (err) { /* 忽略 */ }
  });
  document.addEventListener("dragenter", function (e) {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (busy) { try { e.dataTransfer.dropEffect = "none"; } catch (err) {} return; }
    dragDepth++;
    setDragOver(true);
  });
  document.addEventListener("dragover", function (e) {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = busy ? "none" : "copy"; } catch (err) {}
    if (!busy) setDragOver(true);
  });
  document.addEventListener("dragleave", function (e) {
    if (!isFileDrag(e) || dragDepth <= 0) return;
    dragDepth--;
    if (dragDepth === 0) setDragOver(false);
  });
  document.addEventListener("drop", function (e) {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    setDragOver(false);
    try {
      Promise.resolve(handleDrop(e.dataTransfer)).catch(function (err) {
        scanning = false;
        setStatus(T("读取拖入内容失败：", "Failed to read dropped content: ") + (err && err.message ? err.message : err) + T("。请重试或点击选择文件。", ". Please try again or click to choose files."), "err");
      });
    } catch (err) {
      scanning = false;
      setStatus(T("读取拖入内容失败：", "Failed to read dropped content: ") + (err && err.message ? err.message : err) + T("。请重试或点击选择文件。", ". Please try again or click to choose files."), "err");
    }
  });
  pinEl.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); startUploadSafe(); } });
  uploadBtn.addEventListener("click", function () { startUploadSafe(); });
  if (cancelBtn) cancelBtn.addEventListener("click", function () { cancelUpload(); });
  function finishUpload() {
    busy = false;
    uploadCancelled = false;
    currentXhr = null;
    prepareAbort = null;
    activeSessionId = "";
    updateButton();
  }
  async function startUpload() {
    if (busy) return;
    var files = selected.slice();
    if (!files.length) { setStatus(T("请先选择要上传的文件。", "Please choose files to upload first."), "err"); return; }
    busy = true;
    uploadCancelled = false;
    currentXhr = null;
    prepareAbort = null;
    activeSessionId = "";
    updateButton();
    progressItems = files.map(function (f) { return { name: f.rel || f.name, size: f.size, status: T("等待中", "Waiting") }; });
    renderProgress();
    var total = totalBytes(files);
    var pin = pinEl.value.trim();
    var filesDto = {};
    for (var i = 0; i < files.length; i++) {
      var fid = "f" + i;
      filesDto[fid] = {
        id: fid,
        fileName: files[i].rel || files[i].name,
        size: files[i].size,
        fileType: files[i].type || "application/octet-stream",
        metadata: { modified: new Date(files[i].lastModified || Date.now()).toISOString() }
      };
    }
    var info = {
      alias: T("网页浏览器", "Web Browser"),
      version: "2.2",
      deviceModel: "Web Browser",
      deviceType: "web",
      fingerprint: getFingerprint(),
      port: 0,
      protocol: location.protocol.replace(":", ""),
      download: false
    };
    setStatus(T("正在提交文件清单，等待接收方确认…", "Submitting file list, waiting for the receiver to confirm…"), "");
    var prepareBody = JSON.stringify({ info: info, files: filesDto });
    var firstAttempt = true;
    var resp = null;
    while (true) {
      var prepareUrl = "/api/localsend/v2/prepare-upload" + (pin ? "?pin=" + encodeURIComponent(pin) : "");
      var prepareOpts = {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Syfe-WebShare": "upload" },
        body: prepareBody
      };
      if (typeof AbortController === "function") {
        prepareAbort = new AbortController();
        prepareOpts.signal = prepareAbort.signal;
      }
      try {
        resp = await fetch(prepareUrl, prepareOpts);
      } catch (e) {
        if (uploadCancelled) {
          markAllUnuploaded(files, T("已取消", "Canceled"));
          setStatus(T("已取消上传。", "Upload canceled."), "");
          finishUpload();
          return;
        }
        setStatus(T("提交文件清单失败：", "Failed to submit file list: ") + (e && e.message ? e.message : e) + T("（请确认仍在同一局域网且服务未被关闭）", " (make sure you are still on the same LAN and the service is still running)"), "err");
        finishUpload();
        return;
      }
      if (uploadCancelled) {
        markAllUnuploaded(files, T("已取消", "Canceled"));
        setStatus(T("已取消上传。", "Upload canceled."), "");
        finishUpload();
        return;
      }
      if (resp.status === 401) {
        var newPin = "";
        try {
          newPin = window.prompt(T("请输入接收 PIN", "Enter receive PIN") + (firstAttempt ? "" : T("\\nPIN 错误，请重新输入", " - Incorrect PIN, please try again")));
        } catch (promptErr) {
          newPin = null;
        }
        if (!newPin) {
          for (var s = 0; s < files.length; s++) setProgress(s, T("未上传", "Not uploaded"));
          setStatus(T("需要接收 PIN，或 PIN 错误。请输入正确的接收 PIN 后重试。", "Receive PIN required or incorrect. Enter the correct receive PIN and try again."), "err");
          pinEl.focus();
          finishUpload();
          return;
        }
        pin = String(newPin).trim();
        pinEl.value = pin;
        firstAttempt = false;
        for (var sRetry = 0; sRetry < files.length; sRetry++) setProgress(sRetry, T("等待中", "Waiting"));
        setStatus(T("正在提交文件清单，等待接收方确认…", "Submitting file list, waiting for the receiver to confirm…"), "");
        continue;
      }
      if (resp.status === 429) {
        for (var s2 = 0; s2 < files.length; s2++) setProgress(s2, T("未上传", "Not uploaded"));
        setStatus(T("PIN 尝试次数过多，请稍后再试。", "Too many PIN attempts, please try again later."), "err");
        finishUpload();
        return;
      }
      break;
    }
    if (resp.status === 403) {
      var rejMsg = T("接收方拒绝了本次上传。", "The receiver rejected this upload.");
      try {
        var rej = await resp.json();
        if (rej && rej.error === "Timed out") rejMsg = T("等待接收方确认超时，请重试。", "Timed out waiting for the receiver to confirm, please try again.");
        else if (rej && rej.error === "No files provided") rejMsg = T("文件清单为空。", "File list is empty.");
        else if (rej && rej.error === "Rejected") rejMsg = T("接收方拒绝了本次上传。", "The receiver rejected this upload.");
      } catch (e2) { /* 忽略非 JSON 响应 */ }
      for (var s3 = 0; s3 < files.length; s3++) setProgress(s3, T("未上传", "Not uploaded"));
      setStatus(rejMsg, "err");
      finishUpload();
      return;
    }
    if (resp.status === 409) {
      for (var s4 = 0; s4 < files.length; s4++) setProgress(s4, T("未上传", "Not uploaded"));
      setStatus(T("接收方正忙，请稍后重试。", "The receiver is busy, please try again later."), "err");
      finishUpload();
      return;
    }
    if (resp.status === 413) {
      var bigMsg = "";
      try { var big = await resp.json(); bigMsg = big && big.error ? big.error : ""; } catch (e3) { /* 忽略 */ }
      for (var s5 = 0; s5 < files.length; s5++) setProgress(s5, T("未上传", "Not uploaded"));
      setStatus(T("文件超出限制：", "File limit exceeded: ") + (bigMsg || T("文件数量或大小超过接收方上限", "File count or size exceeds the receiver's limit")), "err");
      finishUpload();
      return;
    }
    if (resp.status === 204) {
      for (var s6 = 0; s6 < files.length; s6++) setProgress(s6, T("已跳过", "Skipped"));
      setStatus(T("接收方跳过了全部文件。", "The receiver skipped all files."), "");
      finishUpload();
      return;
    }
    if (!resp.ok) {
      var errMsg = "";
      try { var errJson = await resp.json(); errMsg = errJson && errJson.error ? errJson.error : ""; } catch (e4) { /* 忽略 */ }
      for (var s7 = 0; s7 < files.length; s7++) setProgress(s7, T("未上传", "Not uploaded"));
      setStatus(T("接收方未接受上传（HTTP ", "The receiver did not accept the upload (HTTP ") + resp.status + (errMsg ? T("：", ": ") + errMsg : "") + T("）。", ")."), "err");
      finishUpload();
      return;
    }
    var data = null;
    try {
      data = await resp.json();
    } catch (parseErr) {
      for (var s8 = 0; s8 < files.length; s8++) setProgress(s8, T("未上传", "Not uploaded"));
      setStatus(T("提交文件清单失败：接收方返回了无法解析的响应（HTTP ", "Failed to submit file list: unparseable receiver response (HTTP ") + resp.status + T("）。请重试。", "). Please try again."), "err");
      finishUpload();
      return;
    }
    var sessionId = data && typeof data.sessionId === "string" ? data.sessionId.trim() : "";
    var tokens = data && data.files && typeof data.files === "object" && !Array.isArray(data.files) ? data.files : null;
    if (!sessionId || !tokens) {
      for (var s9 = 0; s9 < files.length; s9++) setProgress(s9, T("未上传", "Not uploaded"));
      setStatus(T("提交文件清单失败：接收方未返回有效上传会话。请重试。", "Failed to submit file list: receiver returned no valid upload session. Please try again."), "err");
      finishUpload();
      return;
    }
    activeSessionId = sessionId;
    if (uploadCancelled) {
      activeSessionId = "";
      notifyServerCancel(sessionId);
      markAllUnuploaded(files, T("已取消", "Canceled"));
      setStatus(T("已取消上传。", "Upload canceled."), "");
      finishUpload();
      return;
    }
    try {
    var doneCount = 0;
    var failCount = 0;
    var skipCount = 0;
    var cancelCount = 0;
    for (var k = 0; k < files.length; k++) {
      if (uploadCancelled) break;
      var fileId = "f" + k;
      var token = tokens[fileId];
      if (!token) {
        skipCount++;
        setProgress(k, T("已跳过", "Skipped"));
        continue;
      }
      setProgress(k, T("上传中…", "Uploading…"));
      setStatus(T("正在上传 ", "Uploading ") + (k + 1) + "/" + files.length + T("：", ": ") + (files[k].rel || files[k].name) + T("（已完成 ", " (completed ") + doneCount + "/" + files.length + T("）", ")"), "");
      try {
        var upDone = false;
        var upLastErr = null;
        var upTotal = Number(files[k].size) || 0;
        var upSource = files[k].blob || files[k];
        for (var upAttempt = 0; upAttempt < 3 && !upDone; upAttempt++) {
          var upOffset = 0;
          var chunkRetries = 0;
          while (!upDone) {
            var upEnd = Math.min(upTotal, upOffset + WEB_UPLOAD_CHUNK_BYTES);
            var upPart = upTotal === 0 ? upSource.slice(0, 0) : upSource.slice(upOffset, upEnd);
            var upUrl = "/api/localsend/v2/upload?sessionId=" + encodeURIComponent(sessionId) + "&fileId=" + encodeURIComponent(fileId) + "&token=" + encodeURIComponent(token) + "&offset=" + encodeURIComponent(String(upOffset));
            var up = null;
            try {
              up = await uploadFileWithProgress(upUrl, upPart, (function (chunkOffset) {
                return function (loaded, sentTotal) {
                  var absoluteLoaded = Math.min(upTotal, chunkOffset + (Number(loaded) || 0));
                  var info = uploadProgressInfo(absoluteLoaded, upTotal);
                  var label = upTotal > 0 && info.percent >= 100 ? T("已发送，等待接收方校验…", "Sent, waiting for receiver verification…") : info.label;
                  if (!progressItems[k] || progressItems[k].status === label) return;
                  setProgress(k, label);
                  setStatus(T("正在上传 ", "Uploading ") + (k + 1) + "/" + files.length + T("：", ": ") + (files[k].rel || files[k].name) + T("（", " (") + label + T("，已完成 ", ", completed ") + doneCount + "/" + files.length + T("）", ")"), "");
                };
              })(upOffset));
            } catch (netErr) {
              if (uploadCancelled || (netErr && netErr.aborted)) throw netErr;
              chunkRetries++;
              if (chunkRetries > 3) throw new Error(T("分片上传失败：", "Chunk upload failed: ") + (netErr && netErr.message ? netErr.message : netErr));
              setProgress(k, T("分片上传中断，将从 ", "Chunk upload interrupted, resuming from ") + fmtSize(upOffset) + T(" 续传重试 ", ", retry ") + chunkRetries + "/3…");
              setStatus(T("正在上传 ", "Uploading ") + (k + 1) + "/" + files.length + T("：", ": ") + (files[k].rel || files[k].name) + T("（网络中断，从 ", " (network interrupted, resuming from ") + fmtSize(upOffset) + T(" 续传重试 ", ", retry ") + chunkRetries + T("/3）", "/3)"), "");
              await new Promise(function (resolve) { setTimeout(resolve, 300 * chunkRetries); });
              continue;
            }
            var upMsg = "";
            var upData = null;
            try { upData = JSON.parse(up.responseText || "null"); upMsg = upData && upData.error ? upData.error : ""; } catch (e5) { /* 忽略 */ }
            if (up.status === 202 && upData && typeof upData.received === "number") {
              var ackReceived = Math.max(0, Math.min(upTotal, Number(upData.received) || 0));
              if (ackReceived > upOffset) {
                upOffset = ackReceived;
                chunkRetries = 0;
              } else {
                chunkRetries++;
                if (chunkRetries > 3) throw new Error(T("分片上传进度停滞", "Chunk upload progress stalled"));
                await new Promise(function (resolve) { setTimeout(resolve, 300 * chunkRetries); });
              }
              continue;
            }
            if (up.status === 409 && upData && typeof upData.received === "number") {
              var resyncOffset = Math.max(0, Math.min(upTotal, Number(upData.received) || 0));
              if (resyncOffset !== upOffset) {
                upOffset = resyncOffset;
                chunkRetries = 0;
              } else {
                chunkRetries++;
                if (chunkRetries > 3) throw new Error(T("分片偏移不一致", "Chunk offset mismatch"));
                await new Promise(function (resolve) { setTimeout(resolve, 300 * chunkRetries); });
              }
              continue;
            }
            if (up.status >= 200 && up.status < 300) {
              upDone = true;
              break;
            }
            if (up.status === 422 && upData && upData.checksumMismatch === true) {
              var srvAttempt = Math.max(1, Number(upData.attempt) || (upAttempt + 1));
              var srvMax = Math.max(srvAttempt, Number(upData.maxAttempts) || 3);
              if (srvAttempt < srvMax) {
                upLastErr = new Error("Checksum mismatch");
                setProgress(k, T("校验不一致，重试 ", "Checksum mismatch, retrying ") + (srvAttempt + 1) + "/" + srvMax + "…");
                setStatus(T("正在上传 ", "Uploading ") + (k + 1) + "/" + files.length + T("：", ": ") + (files[k].rel || files[k].name) + T("（校验不一致，自动重试 ", " (checksum mismatch, auto retry ") + (srvAttempt + 1) + "/" + srvMax + T("）", ")"), "");
                break;
              }
            }
            throw new Error("HTTP " + up.status + (upMsg ? T("：", ": ") + upMsg : ""));
          }
        }
        if (!upDone) throw upLastErr || new Error(T("上传未完成", "Upload incomplete"));
        doneCount++;
        setProgress(k, T("已完成", "Completed"));
      } catch (e6) {
        if (uploadCancelled || (e6 && e6.aborted)) {
          cancelCount++;
          setProgress(k, T("已取消", "Canceled"));
          break;
        }
        failCount++;
        setProgress(k, T("失败：", "Failed: ") + (e6 && e6.message ? e6.message : e6));
      }
    }
    if (uploadCancelled) {
      for (var c = 0; c < files.length; c++) {
        if (progressItems[c] && progressItems[c].status === T("等待中", "Waiting")) {
          cancelCount++;
          setProgress(c, T("已取消", "Canceled"));
        }
      }
      if (cancelCount > 0 && activeSessionId) {
        var cancelledSid = activeSessionId;
        activeSessionId = "";
        notifyServerCancel(cancelledSid);
      }
    }
    if (uploadCancelled && cancelCount > 0) {
      setStatus(T("已取消上传：已完成 ", "Upload canceled: completed ") + doneCount + T(" 个", "") + (cancelCount ? T("，取消 ", ", canceled ") + cancelCount + T(" 个", "") : "") + (skipCount ? T("，跳过 ", ", skipped ") + skipCount + T(" 个", "") : "") + T("。", "."), "");
    } else if (!failCount && !skipCount) {
      setStatus(T("上传完成：", "Upload complete: ") + doneCount + T(" 个文件，共 ", " file(s), total ") + fmtSize(total) + T("。", "."), "ok");
    } else if (!failCount) {
      setStatus(T("上传完成：", "Upload complete: ") + doneCount + T(" 个文件", " file(s)") + (skipCount ? T("，跳过 ", ", skipped ") + skipCount + T(" 个", "") : "") + T("。", "."), "ok");
    } else {
      setStatus(T("上传结束：成功 ", "Upload finished: succeeded ") + doneCount + T(" 个，失败 ", " file(s), failed ") + failCount + T(" 个", "") + (skipCount ? T("，跳过 ", ", skipped ") + skipCount + T(" 个", "") : "") + T("。", "."), "err");
    }
    } catch (e7) {
      setStatus(T("上传过程发生异常：", "Upload exception: ") + (e7 && e7.message ? e7.message : e7) + T("。请重试。", ". Please try again."), "err");
    } finally {
      finishUpload();
    }
  }
  function startUploadSafe() {
    try {
      Promise.resolve(startUpload()).catch(function (err) {
        setStatus(T("上传失败：", "Upload failed: ") + (err && err.message ? err.message : err) + T("。请重试。", ". Please try again."), "err");
        if (busy) finishUpload();
      });
    } catch (err2) {
      setStatus(T("上传失败：", "Upload failed: ") + (err2 && err2.message ? err2.message : err2) + T("。请重试。", ". Please try again."), "err");
      if (busy) finishUpload();
    }
  }
  window.__syfeWebShareUpload = {
    start: startUploadSafe,
    cancel: cancelUpload,
    acceptFiles: acceptFiles,
    readDroppedFiles: readDroppedFiles,
    handleDrop: handleDrop,
    isFileDrag: isFileDrag,
    getState: function () {
      return {
        selected: selected.map(function (f) { return f.rel || f.name; }),
        busy: busy,
        cancelled: uploadCancelled,
        cancelVisible: !!(cancelBtn && !cancelBtn.hidden),
        progress: progressItems.map(function (it) { return { name: it.name, status: it.status }; }),
        scanning: scanning,
        dragDepth: dragDepth,
        dragOver: dropZone.classList.contains("over"),
        status: statusEl.textContent,
        statusClass: statusEl.className
      };
    },
    reset: function () {
      selected = [];
      progressItems = [];
      busy = false;
      uploadCancelled = false;
      currentXhr = null;
      prepareAbort = null;
      activeSessionId = "";
      scanning = false;
      dragDepth = 0;
      setDragOver(false);
      setStatus("", "");
      pinEl.value = "";
      renderProgress();
      renderSelected();
      updateButton();
    }
  };
})();`;
    return localSendWebShell(L("局域网互传 · 网页上传", "LAN Transfer · Web Upload"), body, script, lang);
}

function buildLocalSendWebDownloadHtml(plugin: any, lang: LocalSendWebLang = "zh-CN"): string {
    const en = lang === "en-US";
    const L = (zhText: string, enText: string): string => en ? enText : zhText;
    const deviceName = lanDeviceDisplayName(plugin);
    const uploadLink = lanTempReceiveEnabled(plugin)
        ? `<footer><a href="/?mode=upload">${L("改用网页上传文件给接收方", "Upload files to the receiver instead")}</a><span>${L("仅限局域网内使用", "For local network use only")}</span>${localSendWebLangSwitch(lang)}</footer>`
        : `<footer><span>${L("仅限局域网内使用", "For local network use only")}</span>${localSendWebLangSwitch(lang)}</footer>`;
    const body = `<div class="page">
  <div class="card">
    <h1>${L("局域网互传", "LAN Transfer")}</h1>
    <div class="device">${L("共享方：", "Sharer: ")}<span id="device-name"></span></div>
    <p class="hint">${L(
        "从接收方共享的文件列表中选择要下载的文件。若共享方设置了接收 PIN，请输入正确的 PIN 后刷新列表。",
        "Choose files to download from the list shared by the sharer. If the sharer set a receive PIN, enter the correct PIN and reload the list."
    )}</p>
    <form id="download-form" class="row" autocomplete="off">
      <input id="pin" type="password" placeholder="${L("接收 PIN（共享方未设置可留空）", "Receive PIN (leave empty if not set)")}" maxlength="32" autocomplete="off">
      <button id="load-btn" type="submit">${L("加载共享文件", "Load Shared Files")}</button>
    </form>
    <div id="status" class="status" role="status" aria-live="polite">${L("正在连接共享方…", "Connecting to the sharer…")}</div>
    <div id="text-preview" class="preview" hidden>
      <div class="preview-head"><span>${L("文本预览", "Text Preview")}</span><button id="copy-preview" type="button" class="secondary">${L("复制文本", "Copy Text")}</button></div>
      <pre id="preview-text" class="preview-text"></pre>
    </div>
    <div id="file-list" class="files"></div>
  </div>
  ${uploadLink}
</div>`;
    const script = `(function () {
  var LANG = ${JSON.stringify(lang)};
  function T(zh, en) { return LANG === "en-US" ? en : zh; }
  var DEVICE_NAME = ${localSendWebJsonLiteral(deviceName)};
  var $ = function (id) { return document.getElementById(id); };
  var deviceEl = $("device-name");
  if (deviceEl) deviceEl.textContent = DEVICE_NAME || T("局域网设备", "LAN Device");
  var form = $("download-form");
  var pinEl = $("pin");
  var loadBtn = $("load-btn");
  var statusEl = $("status");
  var listEl = $("file-list");
  var previewBox = $("text-preview");
  var previewText = $("preview-text");
  var copyPreviewBtn = $("copy-preview");
  var busy = false;
  var sessionId = "";
  try { sessionId = sessionStorage.getItem("syfe.web.download.session") || ""; } catch (e) { sessionId = ""; }
  function saveSession(id) {
    sessionId = id || "";
    try {
      if (sessionId) sessionStorage.setItem("syfe.web.download.session", sessionId);
      else sessionStorage.removeItem("syfe.web.download.session");
    } catch (e) { /* 忽略隐私模式限制 */ }
  }
  try {
    var params = new URLSearchParams(location.search);
    var pinFromUrl = params.get("pin");
    if (pinFromUrl) pinEl.value = pinFromUrl;
  } catch (e2) { /* 忽略 */ }
  function fmtSize(bytes) {
    var n = Math.max(0, Number(bytes) || 0);
    if (n < 1000) return n + " B";
    if (n < 1000 * 1000) return (n / 1000).toFixed(1) + " KB";
    if (n < 1000 * 1000 * 1000) return (n / 1000 / 1000).toFixed(1) + " MB";
    return (n / 1000 / 1000 / 1000).toFixed(1) + " GB";
  }
  function setStatus(text, cls) {
    statusEl.textContent = text || "";
    statusEl.className = "status" + (cls ? " " + cls : "");
  }
  function setPreviewText(text) {
    var value = typeof text === "string" ? text : "";
    if (previewText) previewText.textContent = value;
    if (previewBox) previewBox.hidden = !value;
    if (copyPreviewBtn) copyPreviewBtn.textContent = T("复制文本", "Copy Text");
  }
  function fallbackCopyText(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    } catch (e) { /* 忽略复制失败 */ }
  }
  function copyPreviewText() {
    var text = previewText ? (previewText.textContent || "") : "";
    if (!text) return;
    var done = function () {
      if (!copyPreviewBtn) return;
      copyPreviewBtn.textContent = T("已复制", "Copied");
      setTimeout(function () { if (copyPreviewBtn) copyPreviewBtn.textContent = T("复制文本", "Copy Text"); }, 1500);
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(done, function () { fallbackCopyText(text); done(); });
    } else {
      fallbackCopyText(text);
      done();
    }
  }
  if (copyPreviewBtn) copyPreviewBtn.addEventListener("click", copyPreviewText);
  function renderFiles(filesObj) {
    listEl.innerHTML = "";
    var ids = Object.keys(filesObj || {});
    if (!ids.length) {
      setPreviewText("");
      setStatus(T("共享方的文件列表为空。", "The sharer's file list is empty."), "");
      return;
    }
    var singlePreview = "";
    if (ids.length === 1) {
      var singleFile = filesObj[ids[0]] || {};
      if (typeof singleFile.preview === "string" && singleFile.preview.length > 0) singlePreview = singleFile.preview;
    }
    setPreviewText(singlePreview);
    var total = 0;
    for (var i = 0; i < ids.length; i++) {
      var fid = ids[i];
      var f = filesObj[fid] || {};
      var size = Math.max(0, Number(f.size) || 0);
      total += size;
      var row = document.createElement("div");
      row.className = "file";
      var name = document.createElement("div");
      name.className = "name";
      name.textContent = f.fileName || fid;
      name.title = f.fileName || fid;
      var meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = fmtSize(size);
      var link = document.createElement("a");
      link.className = "btn";
      link.textContent = T("下载", "Download");
      link.href = "/api/localsend/v2/download?sessionId=" + encodeURIComponent(sessionId) + "&fileId=" + encodeURIComponent(fid);
      link.setAttribute("download", f.fileName || "");
      row.appendChild(name);
      row.appendChild(meta);
      row.appendChild(link);
      listEl.appendChild(row);
    }
    setStatus(T("共 ", "Total ") + ids.length + T(" 个共享文件，合计 ", " shared file(s), ") + fmtSize(total) + T("。", "."), "ok");
  }
  async function prepare() {
    if (busy) return;
    busy = true;
    loadBtn.disabled = true;
    loadBtn.textContent = T("等待确认…", "Waiting for confirmation…");
    setStatus(T("正在等待共享方确认下载请求…（共享方开启自动接受时会直接加载）", "Waiting for the sharer to confirm the download request… (loads directly if auto-accept is enabled)"), "");
    var qs = [];
    if (sessionId) qs.push("sessionId=" + encodeURIComponent(sessionId));
    var pin = pinEl.value.trim();
    if (pin) qs.push("pin=" + encodeURIComponent(pin));
    var url = "/api/localsend/v2/prepare-download" + (qs.length ? "?" + qs.join("&") : "");
    try {
      var res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (res.status === 401) {
        saveSession("");
        listEl.innerHTML = "";
        setPreviewText("");
        setStatus(T("需要接收 PIN，或 PIN 错误。请输入正确的接收 PIN 后重试。", "Receive PIN required or incorrect. Enter the correct receive PIN and try again."), "err");
        pinEl.focus();
        return;
      }
      if (res.status === 429) {
        saveSession("");
        listEl.innerHTML = "";
        setPreviewText("");
        setStatus(T("PIN 尝试次数过多，请稍后再试。", "Too many PIN attempts, please try again later."), "err");
        return;
      }
      if (res.status === 403) {
        saveSession("");
        listEl.innerHTML = "";
        setPreviewText("");
        var errText = "";
        try { var j = await res.json(); errText = j && j.error ? j.error : ""; } catch (e3) { /* 忽略 */ }
        if (errText === "Web download not initialized.") {
          setStatus(T("共享方当前没有共享文件；请在对方设备点击「开始共享下载」后刷新本页。", "The sharer currently has no shared files. Click Start sharing downloads on the other device and refresh this page."), "err");
        } else if (errText === "File transfer rejected.") {
          setStatus(T("共享方拒绝了本次下载请求；可稍后重试或请对方接受。", "The sharer rejected this download request. Try again later or ask them to accept."), "err");
        } else {
          setStatus(T("下载请求被拒绝，请稍后重试。", "Download request was rejected, please try again later."), "err");
        }
        return;
      }
      if (!res.ok) {
        listEl.innerHTML = "";
        setPreviewText("");
        var failText = "";
        try { var j2 = await res.json(); failText = j2 && j2.error ? j2.error : ""; } catch (e4) { /* 忽略 */ }
        setStatus(T("获取共享文件失败（HTTP ", "Failed to fetch shared files (HTTP ") + res.status + (failText ? T("：", ": ") + failText : "") + T("）。", ")."), "err");
        return;
      }
      var data = await res.json();
      if (data && data.sessionId) saveSession(data.sessionId);
      renderFiles((data && data.files) || {});
    } catch (e5) {
      listEl.innerHTML = "";
      setPreviewText("");
      setStatus(T("获取共享文件失败：", "Failed to fetch shared files: ") + (e5 && e5.message ? e5.message : e5) + T("（请确认仍在同一局域网且服务未被关闭）", " (make sure you are still on the same LAN and the service is still running)"), "err");
    } finally {
      busy = false;
      loadBtn.disabled = false;
      loadBtn.textContent = T("刷新文件列表", "Refresh File List");
    }
  }
  form.addEventListener("submit", function (e) { e.preventDefault(); prepare(); });
  window.__syfeWebShareDownload = { refresh: prepare };
  prepare();
})();`;
    return localSendWebShell(L("局域网互传 · 网页下载", "LAN Transfer · Web Download"), body, script, lang);
}

const LOCALSEND_WEB_SECURITY_HEADERS: Record<string, string> = {
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function writeLocalSendWebJson(res: any, status: number, payload: Record<string, any>, extraHeaders: Record<string, string> = {}): void {
    const body = JSON.stringify(payload);
    try {
        res.writeHead(status, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(Buffer.byteLength(body)),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            ...extraHeaders,
            ...LOCALSEND_WEB_SECURITY_HEADERS,
        });
        res.end(body);
    } catch { /* 连接可能已关闭 */ }
}

function writeLocalSendWebHtml(
    res: any,
    status: number,
    html: string,
    headOnly = false,
    lang?: LocalSendWebLang,
    setLangCookie = false,
): void {
    const headers: Record<string, string> = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };
    if (lang) {
        headers["Content-Language"] = lang;
        headers["Vary"] = "Accept-Language, Cookie";
        if (setLangCookie) {
            headers["Set-Cookie"] = `${LOCAL_SEND_WEB_LANG_COOKIE}=${lang}; Path=/; Max-Age=31536000; SameSite=Lax`;
        }
    }
    try {
        res.writeHead(status, {
            ...headers,
            ...LOCALSEND_WEB_SECURITY_HEADERS,
        });
        res.end(headOnly ? undefined : html);
    } catch { /* 连接可能已关闭 */ }
}

function writeLocalSendWebAsset(
    res: any,
    status: number,
    body: string | Buffer,
    contentType: string,
    cacheControl: string,
    headOnly = false,
    extraHeaders: Record<string, string> = {},
): void {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    try {
        res.writeHead(status, {
            "Content-Type": contentType,
            "Content-Length": String(buf.length),
            "Cache-Control": cacheControl,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            ...extraHeaders,
            ...LOCALSEND_WEB_SECURITY_HEADERS,
        });
        res.end(headOnly ? undefined : buf);
    } catch { /* 连接可能已关闭 */ }
}

/** GET /、/index.html、/i18n.json、/favicon.ico、/manifest(.webmanifest)、/sw.js、/icons/*：网页互传页面、翻译与 PWA 资源。 */
function handleLocalSendWebRequest(plugin: any, req: any, res: any, pathname: string, query: URLSearchParams): void {
    const method = String(req.method || "GET").toUpperCase();
    const headOnly = method === "HEAD";
    if (pathname === "/favicon.ico") {
        try {
            res.writeHead(204, {"Cache-Control": "no-store"});
            res.end();
        } catch { /* 忽略 */ }
        return;
    }
    if (method !== "GET" && method !== "HEAD") {
        writeLocalSendWebJson(res, 405, {error: "Method not allowed"});
        return;
    }
    // PWA 清单/图标/Service Worker 为静态资源，网页互传关闭时也可访问（安装后的离线壳能展示关闭原因页）。
    if (pathname === LOCAL_SEND_WEB_PWA_MANIFEST_PATH || pathname === LOCAL_SEND_WEB_PWA_MANIFEST_ALIAS_PATH) {
        writeLocalSendWebAsset(res, 200, buildLocalSendWebManifest(), "application/manifest+json; charset=utf-8", "public, max-age=3600", headOnly);
        return;
    }
    if (pathname === LOCAL_SEND_WEB_PWA_ICON_192_PATH) {
        writeLocalSendWebAsset(res, 200, Buffer.from(LOCAL_SEND_WEB_PWA_ICON_192_B64, "base64"), "image/png", "public, max-age=86400", headOnly);
        return;
    }
    if (pathname === LOCAL_SEND_WEB_PWA_ICON_512_PATH) {
        writeLocalSendWebAsset(res, 200, Buffer.from(LOCAL_SEND_WEB_PWA_ICON_512_B64, "base64"), "image/png", "public, max-age=86400", headOnly);
        return;
    }
    if (pathname === LOCAL_SEND_WEB_PWA_SW_PATH) {
        writeLocalSendWebAsset(res, 200, buildLocalSendWebServiceWorker(), "application/javascript; charset=utf-8", "no-cache, no-store, must-revalidate", headOnly, {"Service-Worker-Allowed": "/"});
        return;
    }
    const enabled = lanTempWebShareEnabled(plugin);
    const {lang: webLang, explicit: langExplicit} = resolveLocalSendWebLang(req, query);
    const webLangHeaders: Record<string, string> = {
        "Content-Language": webLang,
        "Vary": "Accept-Language, Cookie",
        ...(langExplicit ? {"Set-Cookie": `${LOCAL_SEND_WEB_LANG_COOKIE}=${webLang}; Path=/; Max-Age=31536000; SameSite=Lax`} : {}),
    };
    if (pathname === "/i18n.json") {
        if (!enabled) {
            writeLocalSendWebJson(res, 403, {error: webLang === "en-US" ? "Web sharing is disabled" : "网页互传未开启"}, webLangHeaders);
            return;
        }
        writeLocalSendWebJson(res, 200, LOCAL_SEND_WEB_I18N_BY_LANG[webLang], webLangHeaders);
        return;
    }
    if (!enabled) {
        // 参考 LocalSend 1.18.2：关闭网页互传时仍优先使用自定义 error-403.html 模板。
        const customError403 = loadLocalSendCustomWebPages(plugin).content.error403;
        const html = typeof customError403 === "string"
            ? customError403
            : buildLocalSendWebForbiddenHtml(plugin, webLang === "en-US" ? "Web sharing is disabled." : "网页互传未开启。", webLang);
        writeLocalSendWebHtml(res, 403, html, headOnly, webLang, langExplicit);
        return;
    }
    const mode = String(query.get("mode") || "").trim().toLowerCase();
    const receive = lanTempReceiveEnabled(plugin);
    const shareActive = isLanTempDownloadShareActive();
    // 参考 LocalSend deab2010：优先使用局域网同步数据目录/web 下的自定义模板，缺失时回退内嵌页面。
    const customPages = loadLocalSendCustomWebPages(plugin).content;
    const customPage = (kind: LanTempWebPageKind, fallback: () => string): string => {
        const text = customPages[kind];
        return typeof text === "string" ? text : fallback();
    };
    let status = 200;
    let html = "";
    if (mode === "upload") {
        if (receive) html = customPage("upload", () => buildLocalSendWebUploadHtml(plugin, webLang));
        else {
            status = 403;
            const reason = webLang === "en-US"
                ? "Allow nearby devices to send files to this device is not enabled on this device, so web uploads are temporarily unavailable."
                : "本机尚未开启「允许附近设备临时发送文件到本机」，暂时不能通过网页上传文件。";
            html = customPage("error403", () => buildLocalSendWebForbiddenHtml(plugin, reason, webLang));
        }
    } else if (mode === "download") {
        html = customPage("download", () => buildLocalSendWebDownloadHtml(plugin, webLang));
    } else if (shareActive) {
        html = customPage("download", () => buildLocalSendWebDownloadHtml(plugin, webLang));
    } else if (receive) {
        html = customPage("upload", () => buildLocalSendWebUploadHtml(plugin, webLang));
    } else {
        status = 403;
        const reason = webLang === "en-US"
            ? "Web sharing is enabled, but neither temporary receive nor shared downloads are currently active."
            : "网页互传已开启，但当前既没有开启临时接收，也没有共享中的下载文件。";
        html = customPage("error403", () => buildLocalSendWebForbiddenHtml(plugin, reason, webLang));
    }
    writeLocalSendWebHtml(res, status, html, headOnly, webLang, langExplicit);
}

export interface LocalSendRegisterDialBackTarget {
    deviceId: string;
    host: string;
    port: number;
    tls: boolean;
    expectedFingerprint?: string;
}

/**
 * 对端 /register 登记后若该通道只有入站、出站尚未测试，则后台回拨一次 register 探测（参考 LocalSend ef257891 dial_back）。
 * 只在通道 outbound === "untested" 时触发；探测结果由 localSendRawRequest 写入发现记录，成功/失败后不会反复回拨，避免两端循环。
 */
export function scheduleLocalSendRegisterDialBack(target: LocalSendRegisterDialBackTarget): boolean {
    const deviceId = String(target?.deviceId || "").trim();
    const host = String(target?.host || "").trim();
    const port = Math.max(0, Math.floor(Number(target?.port) || 0));
    const protocol = target?.tls ? "https" : "http";
    if (!deviceId || !host || !port) return false;
    const channel = getLanDeviceChannel(deviceId, protocol, host, port);
    if (!channel || channel.outbound !== "untested" || !channel.inboundAt) return false;
    const key = `${deviceId}|${protocol}|${formatLanHostForUrl(host)}:${port}`;
    if (localSendRegisterDialBackInFlight.has(key)) return true;
    localSendRegisterDialBackInFlight.add(key);
    const base = `${protocol}://${formatLanHostForUrl(host)}:${port}`;
    const expectedFp = target.tls ? String(target.expectedFingerprint || "").trim() : "";
    const timer = setTimeout(() => {
        void (async () => {
            try {
                await lanTempLocalSendRegister(base, LOCALSEND_PINNED_CONNECT_TIMEOUT_MS, undefined, expectedFp || undefined);
            } catch {
                // 网络失败/HTTP 业务错误的结果已由 localSendRawRequest 写入发现记录；这里只防止未处理拒绝。
            } finally {
                localSendRegisterDialBackInFlight.delete(key);
            }
        })();
    }, 20);
    try { (timer as any).unref?.(); } catch { /* 忽略 */ }
    return true;
}

/** LocalSend v2 兼容接收路由（无插件临时令牌；由局域网服务入口直接放行到本函数）。 */
export async function handleLocalSendRequest(
    plugin: Plugin,
    req: any,
    res: any,
    pathname: string,
    query: URLSearchParams,
    io: LanTempRequestIo,
): Promise<void> {
    const {json} = io;
    const method = String(req.method || "GET").toUpperCase();
    const remoteAddr = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
    // 参考 Syncthing 9da9c11ef magic token：一次性登录令牌消费后签发会话 Cookie，并 307 重定向去除 URL 中的 token，
    // 避免令牌留在地址栏、历史记录或 Referer 中；无效/过期/重复令牌同样只做去 token 重定向（随后按原流程要求 PIN）。
    // 仅拦截网页互传页面（GET/HEAD / 或 /index.html）的 ?token=：LocalSend v2 /upload 的 token 是会话内文件上传令牌，不能误拦截。
    if ((method === "GET" || method === "HEAD") && (pathname === "/" || pathname === "/index.html") && query.get("token") !== null) {
        try {
            applyLanTempWebLoginToken(plugin, req, res, query.get("token"));
        } catch { /* 会话签发失败不影响去 token 重定向 */ }
        const restQuery = new URLSearchParams(query);
        restQuery.delete("token");
        const restText = restQuery.toString();
        const location = `${pathname || "/"}${restText ? `?${restText}` : ""}`;
        try {
            res.writeHead(307, {
                "Location": location,
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            });
            res.end();
        } catch { /* 连接可能已关闭 */ }
        return;
    }
    // 网页互传：GET /、/i18n.json、/favicon.ico 及 PWA 清单/图标/Service Worker 在兼容开关之前路由（未开启网页互传时页面返回 403 页面）
    if (
        pathname === "/" || pathname === "/index.html" || pathname === "/i18n.json" || pathname === "/favicon.ico"
        || pathname === LOCAL_SEND_WEB_PWA_MANIFEST_PATH || pathname === LOCAL_SEND_WEB_PWA_MANIFEST_ALIAS_PATH
        || pathname === LOCAL_SEND_WEB_PWA_SW_PATH || pathname === LOCAL_SEND_WEB_PWA_ICON_192_PATH || pathname === LOCAL_SEND_WEB_PWA_ICON_512_PATH
    ) {
        handleLocalSendWebRequest(plugin, req, res, pathname, query);
        return;
    }
    // 网页互传开启后即使关闭第三方客户端兼容，也放行网页页面依赖的本地 v2 接口；两者都关闭才返回 404
    if (!lanTempLocalSendCompatEnabled(plugin) && !lanTempWebShareEnabled(plugin)) {
        json(res, 404, {error: "未启用局域网互传客户端兼容接收"});
        return;
    }
    // 取消通知与会话状态/接收开关无关：官方 LocalSend 客户端取消正在接收的会话时，
    // 会按发送端 info.port 回 POST /v2/cancel 到本机服务端；只发送不接收时也必须能中止上传。
    if (method === "POST" && pathname === "/api/localsend/v2/cancel") {
        handleLocalSendCancelNotification(plugin, String(query.get("sessionId") || ""), remoteAddr);
        localSendEmpty(res, 200);
        return;
    }
    const downloadActive = isLanTempDownloadShareActive();
    // 参考 LocalSend v3/server（v3/nonce、v3/register）：为后续 v3 协议客户端预留握手与设备信息端点；
    // 仍受第三方客户端兼容开关与「临时接收/共享下载」可用性约束，避免仅开启网页互传时暴露客户端接口。
    if (pathname === "/api/localsend/v3/nonce" || pathname === "/api/localsend/v3/register") {
        if (!lanTempLocalSendCompatEnabled(plugin)) {
            json(res, 404, {error: "未启用局域网互传客户端兼容接收"});
            return;
        }
        if (method !== "POST") {
            json(res, 405, {error: "Method not allowed"});
            return;
        }
        if (!lanTempReceiveEnabled(plugin) && !downloadActive) {
            json(res, 403, {error: "本机未开启临时接收"});
            return;
        }
        if (pathname === "/api/localsend/v3/nonce") {
            await handleLocalSendV3NonceExchange(req, res, remoteAddr, json);
            return;
        }
        await handleLocalSendV3Register(plugin, req, res, json);
        return;
    }
    const isInfo = method === "GET" && (pathname === "/api/localsend/v1/info" || pathname === "/api/localsend/v2/info");
    // 共享下载接口在仅共享下载（未开启临时接收）时也应可用；/v2/info 用于让对方探测 download:true。
    if (isInfo) {
        if (!lanTempReceiveEnabled(plugin) && !downloadActive) {
            json(res, 403, {error: "本机未开启临时接收"});
            return;
        }
        json(res, 200, localSendDeviceInfo(plugin, localSendRequestTlsState(req).tls));
        return;
    }
    if (method === "POST" && pathname === "/api/localsend/v2/prepare-download") {
        await handleLocalSendPrepareDownload(plugin, req, res, query, remoteAddr, json);
        return;
    }
    if (method === "GET" && pathname === "/api/localsend/v2/download") {
        handleLocalSendDownloadFile(plugin, req, res, query, remoteAddr, json);
        return;
    }
    if (!lanTempReceiveEnabled(plugin)) {
        json(res, 403, {error: "本机未开启临时接收"});
        return;
    }
    pruneTempIncoming();

    if (method === "POST" && pathname === "/api/localsend/v2/register") {
        let body: any;
        try {
            body = await readLocalSendJsonBody(req, LOCALSEND_SMALL_JSON_BODY_LIMIT, "注册");
        } catch (e) {
            const status = Number((e as any)?.status) || 400;
            json(res, status, {error: (e as Error)?.message || String(e)});
            return;
        }
        const regAlias = normalizeLanRemoteAlias(body?.alias, "未知设备");
        const regTlsState = localSendRequestTlsState(req);
        recordLanDiscoveryDebugLog(`[TCP] 收到 /register 请求：${regAlias}（${remoteAddr}）`);
        const regTlsFp = regTlsState.peerFp;
        const regClaimFp = String(body?.fingerprint || "").trim().toUpperCase();
        const regIdentityFp = resolveLocalSendSenderIdentity(regTlsState.tls, regTlsState.verified, regTlsState.peerFp, regClaimFp);
        if (regTlsState.verified && regTlsFp && regClaimFp !== regTlsFp) {
            // 参考 LocalSend v2 register：TLS 下只信任与客户端证书一致的声明，仍返回本机 info 但不记录该设备
            recordLanVerbose("server", `局域网互传客户端注册指纹与证书不一致，已忽略声明 ${regAlias}`, {from: remoteAddr});
        } else if (regTlsState.tls && !regTlsState.verified) {
            // 参考 LocalSend 0d9060ee：HTTPS 未提供客户端证书的匿名发送者不信任声明指纹，不登记设备也不回拨。
            recordLanVerbose("server", `局域网互传 HTTPS 注册未提供客户端证书，已忽略匿名声明 ${regAlias}`, {from: remoteAddr});
        } else {
            recordLanVerbose("server", `局域网互传客户端注册 ${regAlias}`, {from: remoteAddr, fingerprint: regIdentityFp || regClaimFp});
            const regFp = regIdentityFp;
            const regPort = Math.max(0, Number(body?.port) || 0);
            const regIsTls = regTlsState.tls || String(body?.protocol || "").toLowerCase() === "https";
            if (regFp && !isOwnLocalSendFingerprint(plugin, regFp)) {
                const deviceId = `localsend:${regFp}`;
                const inbound = recordLanDeviceInbound({
                    deviceId,
                    fingerprint: String(regTlsState.verified ? regTlsFp : (body?.fingerprint || regFp)).trim(),
                    certFingerprint: regTlsState.verified ? regTlsFp : undefined,
                    alias: normalizeLanRemoteAlias(body?.alias),
                    protocol: "localsend",
                    address: remoteAddr,
                    port: regPort,
                    tls: regIsTls,
                    tlsVerified: regTlsState.verified,
                    protocolVersion: String(body?.version || ""),
                    deviceModel: String(body?.deviceModel || ""),
                    download: body?.download === true,
                });
                if (!inbound.ignored) {
                    // 参考 LocalSend ef257891：/register 只确认入站方向；该通道出站未测试时后台回拨一次 register 探测。
                    scheduleLocalSendRegisterDialBack({
                        deviceId,
                        host: remoteAddr,
                        port: regPort,
                        tls: regIsTls,
                        expectedFingerprint: regTlsState.verified ? regTlsFp : regFp,
                    });
                }
            }
        }
        json(res, 200, localSendDeviceInfo(plugin, localSendRequestTlsState(req).tls));
        return;
    }

    if (method === "POST" && pathname === "/api/localsend/v2/prepare-upload") {
        const pin = normalizeLanTempPin(query.get("pin") || req.headers["x-localsend-pin"] || "");
        const pinErr = authorizeLanTempWebSharePin(plugin, req, res, pin, remoteAddr);
        if (pinErr) {
            json(res, pinErr.status, {error: pinErr.error, pinRequired: pinErr.pinRequired === true});
            return;
        }
        let body: any;
        try {
            body = await readLocalSendJsonBody(req, LOCALSEND_PREPARE_UPLOAD_BODY_LIMIT, "上传清单");
        } catch (e) {
            const status = Number((e as any)?.status) || 400;
            json(res, status, {error: (e as Error)?.message || String(e)});
            return;
        }
        const checked = validateLocalSendPrepareUploadEnvelope(body);
        if (!checked.ok) {
            json(res, checked.status, {error: checked.error});
            return;
        }
        const {fileIds, rawFiles, info} = checked;
        const used = new Set<string>();
        const files: LanTempFileEntry[] = [];
        let totalBytes = 0;
        for (const fid of fileIds) {
            const dto: any = rawFiles[fid];
            let rel: string;
            try {
                rel = cleanTempRel(String(dto?.fileName || dto?.file_name || fid || "file").normalize("NFC").replace(/\\/g, "/"));
            } catch (e) {
                json(res, 400, {error: (e as Error)?.message || String(e)});
                return;
            }
            const size = Number(dto.size);
            if (size > LAN_TEMP_MAX_FILE_BYTES) {
                json(res, 413, {error: `文件「${rel}」超过单文件上限 ${Math.round(LAN_TEMP_MAX_FILE_BYTES / 1024 / 1024 / 1024)}GB`});
                return;
            }
            const sha = normalizeLanTempSha256(dto?.sha256);
            if (sha === null) {
                json(res, 400, {error: `文件校验和格式无效: ${rel}`});
                return;
            }
            totalBytes += size;
            if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) {
                json(res, 413, {error: `文件总量超过上限 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB`});
                return;
            }
            const ts = normalizeLocalSendFileTimestamps(dto?.metadata);
            const mtimeMs = ts.modifiedMs ?? Date.now();
            const unique = dedupeTempRel(rel, used);
            files.push({
                rel: unique, originalRel: unique, size, mtimeMs,
                ...(ts.modifiedNs ? {mtimeNs: ts.modifiedNs} : {}),
                ...(ts.accessedMs ? {atimeMs: ts.accessedMs} : {}),
                ...(ts.accessedNs ? {atimeNs: ts.accessedNs} : {}),
                ...(sha ? {sha256: sha} : {}),
            });
        }
        // 参考 LocalSend FileDto.preview / message_preview.dart / cli message_of / 1f36be75：
        // 单文件文本类型（MIME text/* 或旧版枚举 fileType="text"）且带 preview 即为文本消息请求
        // （即使旧版客户端的 preview 超 16 KiB 不内联展示，也须人工确认、不自动接收）；
        // 仅当 preview 非空、不含 NUL 且 preview 与 size 均不超 16 KiB 时才作为内联文本消息直接展示、不落盘。
        const messageInfo = inspectLocalSendMessageRequest(fileIds, rawFiles);
        const messageRequest = messageInfo.messageRequest;
        const messagePreview = messageInfo.messagePreview;
        const tlsState = localSendRequestTlsState(req);
        const tlsVerified = tlsState.verified;
        const tlsPeerFp = tlsState.peerFp;
        const claimedFp = String(info?.fingerprint || "").trim().toUpperCase();
        // 参考 LocalSend v2.rs prepare-upload：带客户端证书的发送端必须如实声明证书指纹，防止冒充其他设备
        if (tlsVerified && tlsPeerFp && claimedFp !== tlsPeerFp) {
            json(res, 403, {error: "Fingerprint does not match the client certificate"});
            return;
        }
        // 参考 LocalSend 0d9060ee：HTTPS 未带客户端证书（例如浏览器网页互传）是匿名发送者，
        // 不信任声明指纹、不登记设备，也不会命中「仅收藏设备自动接收」。
        const senderAnonymous = tlsState.tls && !tlsVerified;
        const senderIdentityFp = resolveLocalSendSenderIdentity(tlsState.tls, tlsVerified, tlsPeerFp, claimedFp);
        if (!senderAnonymous && senderIdentityFp && !isOwnLocalSendFingerprint(plugin, senderIdentityFp)) {
            recordLanDeviceInbound({
                deviceId: `localsend:${senderIdentityFp}`,
                fingerprint: String(tlsVerified ? tlsPeerFp : (info?.fingerprint || senderIdentityFp)).trim(),
                certFingerprint: tlsVerified ? tlsPeerFp : undefined,
                alias: normalizeLanRemoteAlias(info?.alias),
                protocol: "localsend",
                address: remoteAddr,
                port: Math.max(0, Number(info?.port) || 0),
                tls: tlsState.tls || String(info?.protocol || "").toLowerCase() === "https",
                tlsVerified,
                protocolVersion: String(info?.version || ""),
                deviceModel: String(info?.deviceModel || ""),
                download: info?.download === true,
            });
        }
        // 参考 LocalSend v2.rs 单会话槽位：同一时间只允许一个待确认/接收中的 v2 会话，其余返回 409
        const busyV2 = Array.from(incomingTransfers.values()).find(t =>
            t.v2Mode === true && (t.status === "pending" || t.status === "accepted" || t.status === "receiving"));
        if (busyV2) {
            json(res, 409, {error: "Blocked by another session"});
            return;
        }
        const receiveDir = resolveLanTempReceiveDir(plugin);
        const diskPrecheck = lanTempReceiveDiskSpaceCheck(plugin, receiveDir, totalBytes);
        if (!diskPrecheck.ok) {
            json(res, 507, {error: diskPrecheck.message});
            return;
        }
        const now = Date.now();
        const sessionId = "ls" + now.toString(36) + (++tempSeq).toString(36) + Math.random().toString(36).slice(2, 8);
        let stagingDir = "";
        try {
            const {path: pathMod} = readNodeFs();
            stagingDir = pathMod.join(receiveDir, ".syfe-temp-" + sessionId);
        } catch (e) {
            json(res, 500, {error: (e as Error)?.message || String(e)});
            return;
        }
        const senderId = senderAnonymous ? "" : (senderIdentityFp || remoteAddr);
        const state: LanTempIncomingState = {
            id: sessionId,
            senderId,
            senderName: normalizeLanRemoteAlias(info?.alias, "局域网互传客户端"),
            senderAddress: remoteAddr,
            message: messageRequest ? "文本消息" : "第三方局域网互传客户端发送",
            ...(messagePreview !== undefined ? {messagePreview} : {}),
            ...(messageRequest ? {messageRequest: true} : {}),
            files,
            totalBytes,
            receivedBytes: 0,
            createdAt: now,
            updatedAt: now,
            status: "pending",
            autoAccepted: false,
            autoAcceptedFromFavorite: false,
            savedDir: receiveDir,
            savedFiles: [],
            error: "",
            stagingDir,
            fileWritten: files.map(() => 0),
            doneFiles: files.map(() => false),
            hashes: [],
            fileVerified: files.map(() => false),
            verifyChecksums: lanTempVerifyChecksumsEnabled(plugin) && files.some(f => !!f.sha256),
            v2FileIds: fileIds,
            v2Tokens: Object.create(null) as Record<string, string>,
            v2Mode: true,
            v2SenderPort: Math.max(0, Number(info?.port) || 0),
            v2SenderProtocol: tlsState.tls ? "https" : String(info?.protocol || "http").toLowerCase(),
            v2SenderFingerprint: tlsVerified && tlsPeerFp ? tlsPeerFp : undefined,
            v2UploadAttempts: files.map(() => 0),
        };
        incomingTransfers.set(sessionId, state);
        const webShareUploadAutoAccept = lanTempWebShareUploadShouldAutoAccept(plugin, req?.headers);
        // 文本消息请求不自动接收（含旧版超大预览请求）：参考 LocalSend 消息请求需在接收页人工确认；仅在 allowlist 规则下才自动接收普通文件。
        if (!messageRequest && (lanTempShouldAutoAccept(plugin, senderId) || webShareUploadAutoAccept)) {
            const favoritesMode = lanTempAutoAcceptMode(plugin) === "favorites" && !webShareUploadAutoAccept;
            acceptLanTempTransfer(plugin, sessionId);
            state.autoAccepted = state.status === "accepted" || state.status === "completed";
            state.autoAcceptedFromFavorite = state.autoAccepted && favoritesMode;
            state.autoAcceptedFromWebShare = state.autoAccepted && webShareUploadAutoAccept;
        }
        scheduleIncomingPendingExpiry(plugin, state);
        emitTempChanged(plugin, sessionId, "offer", state);

        // 与 LocalSend prepare-upload 语义一致：在用户确认前保持该 HTTP 请求挂起，确认后返回令牌或 403/204。
        const deadline = now + Math.min(TEMP_PENDING_TTL_MS, 10 * 60 * 1000);
        for (;;) {
            if (res?.destroyed || res?.writableEnded) {
                if (state.status === "pending") cancelLanTempTransfer(plugin, sessionId, {notifySender: false});
                return;
            }
            const cur = incomingTransfers.get(sessionId);
            if (!cur) {
                json(res, 403, {error: "Rejected"});
                return;
            }
            if (cur.status === "pending") {
                if (Date.now() > deadline) {
                    rejectLanTempTransfer(plugin, sessionId);
                    json(res, 403, {error: "Timed out"});
                    return;
                }
                await new Promise(r => setTimeout(r, 120));
                continue;
            }
            if (cur.status === "rejected" || cur.status === "cancelled" || cur.status === "expired") {
                json(res, 403, {error: cur.status === "rejected" ? "Rejected" : (cur.error || cur.status)});
                return;
            }
            if (cur.status === "failed") {
                json(res, 500, {error: cur.error || "接收失败"});
                return;
            }
            // 文本消息确认后无需上传文件令牌：直接 204 表示已接收完成（参考 LocalSend send_provider.dart 对 204 的处理）。
            if (typeof cur.messagePreview === "string") {
                if (cur.status === "completed" || cur.status === "accepted" || cur.status === "receiving") {
                    localSendEmpty(res, 204);
                    return;
                }
                json(res, 403, {error: "Rejected"});
                return;
            }
            const kept: number[] = [];
            for (let i = 0; i < cur.files.length; i++) {
                if (cur.files[i].skipped !== true) kept.push(i);
            }
            if (!kept.length) {
                localSendEmpty(res, 204);
                return;
            }
            if (!cur.v2Tokens) cur.v2Tokens = Object.create(null) as Record<string, string>;
            const tokens: Record<string, string> = Object.create(null) as Record<string, string>;
            for (const i of kept) {
                const fid = cur.v2FileIds?.[i] || String(i);
                if (!cur.v2Tokens[fid]) {
                    cur.v2Tokens[fid] = "lst" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
                }
                tokens[fid] = cur.v2Tokens[fid];
            }
            json(res, 200, {sessionId, files: tokens});
            return;
        }
    }

    if (method === "POST" && pathname === "/api/localsend/v2/upload") {
        const sessionId = String(query.get("sessionId") || "");
        const fileId = String(query.get("fileId") || "");
        const token = String(query.get("token") || "");
        if (!sessionId || !fileId || !token) {
            json(res, 400, {error: "Missing parameters"});
            return;
        }
        if (sessionId.length > 128 || fileId.length > LOCALSEND_FILE_ID_MAX_CHARS || token.length > 256) {
            json(res, 400, {error: "Invalid parameters"});
            return;
        }
        const state = incomingTransfers.get(sessionId);
        const invalidToken = (): void => { json(res, 403, {error: "Invalid token"}); };
        if (!state || !state.v2Mode) {
            invalidToken();
            return;
        }
        if (state.senderAddress !== remoteAddr) {
            invalidToken();
            return;
        }
        const index = (state.v2FileIds || []).indexOf(fileId);
        if (index < 0 || index >= state.files.length) {
            invalidToken();
            return;
        }
        if (!state.v2Tokens || !state.v2Tokens[fileId] || state.v2Tokens[fileId] !== token) {
            invalidToken();
            return;
        }
        const entry = state.files[index];
        if (entry.skipped === true) {
            invalidToken();
            return;
        }
        // 0.6.660 网页互传分片上传：仅当请求显式携带 offset 时启用；传统整文件上传保持原行为不变。
        const offsetRaw = query.get("offset");
        const chunkMode = offsetRaw !== null;
        let chunkOffset = 0;
        if (chunkMode) {
            if (!/^\d{1,12}$/.test(String(offsetRaw || ""))) {
                json(res, 400, {error: "Invalid offset"});
                return;
            }
            chunkOffset = Number(offsetRaw);
            if (!Number.isSafeInteger(chunkOffset) || chunkOffset < 0 || chunkOffset > entry.size) {
                json(res, 400, {error: "Invalid offset"});
                return;
            }
        }
        // 同一会话同一 fileId 在文件完成后再次上传（响应丢失、发送端幂等重试）：
        // 只要令牌/来源匹配，按首次保存的原路径覆盖并返回 200，不再生成 (1) 副本（参考 LocalSend c493a4fa）。
        const alreadyDone = state.doneFiles[index] === true;
        if (alreadyDone) {
            if (!state.v2SavedTargets?.[index] || (state.status !== "completed" && state.status !== "receiving" && state.status !== "accepted")) {
                invalidToken();
                return;
            }
        } else if (state.status !== "accepted" && state.status !== "receiving") {
            invalidToken();
            return;
        }
        if (!state.v2UploadAttempts) state.v2UploadAttempts = state.files.map(() => 0);
        // 分片上传的后续分片不重复计入“上传尝试次数”，否则大文件拆成多片会提前耗尽校验重试上限。
        const priorAttempts = Math.max(0, Number(state.v2UploadAttempts[index]) || 0);
        const uploadAttempt = alreadyDone ? 1 : (chunkMode && chunkOffset > 0 && priorAttempts > 0 ? priorAttempts : priorAttempts + 1);
        if (!alreadyDone) state.v2UploadAttempts[index] = uploadAttempt;
        const maxUploadAttempts = 3;
        const {fs, path: pathMod} = readNodeFs();
        let partAbs = "";
        const unregisterUpload = registerTempIncomingUpload(state.id, req);
        // 参考 LocalSend 0b4639ad：取消/关闭会话时中断中的上传不得继续落盘，也不得把已取消会话改写成失败。
        // 已完成文件的幂等重传本身处于 completed 状态，不属于取消；只有会话被移除、取消或转为其他终态才丢弃本次暂存。
        const discardCancelledUpload = (): boolean => {
            const registered = incomingTransfers.get(state.id) === state;
            const sessionLive = registered && (
                state.status === "accepted"
                || state.status === "receiving"
                || (alreadyDone && state.status === "completed")
            );
            if (sessionLive) return false;
            try { if (partAbs) fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
            removeDirQuiet(state.stagingDir);
            return true;
        };
        const respondIfOpen = (status: number, payload: any): void => {
            if (res?.destroyed || res?.writableEnded) return;
            try { json(res, status, payload); } catch { /* 连接可能已随取消关闭 */ }
        };
        try {
            tempDirReady(state);
            if (!alreadyDone && state.status === "accepted") {
                state.status = "receiving";
                state.updatedAt = Date.now();
                emitTempChanged(plugin, state.id, "receiving", state);
            }
            partAbs = pathMod.join(state.stagingDir, `${index}.part`);
            lanTempAssertNativePathWithinRoot(state.savedDir, state.stagingDir, "临时暂存目录", fs, pathMod);
            lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
            const diskCheck = lanTempCheckIncomingDiskSpace(plugin, state);
            if (!diskCheck.ok) {
                if (!alreadyDone) failTempState(state, diskCheck.message, plugin);
                respondIfOpen(507, {error: diskCheck.message});
                return;
            }
            const verifyHash = state.verifyChecksums === true && !!entry.sha256;
            let streamed: {received: number; sha256?: string; complete?: boolean};
            try {
                streamed = chunkMode
                    ? await streamLocalSendUploadChunk(req, partAbs, fs, chunkOffset, entry.size, verifyHash)
                    : await streamLocalSendUpload(req, partAbs, fs, entry.size, verifyHash);
            } catch (e) {
                if ((e as any)?.offsetMismatch === true) {
                    if (discardCancelledUpload()) {
                        respondIfOpen(409, {error: "Transfer cancelled"});
                        return;
                    }
                    respondIfOpen(409, {error: "Offset mismatch", received: Math.max(0, Number((e as any).received) || 0)});
                    return;
                }
                if (chunkMode) {
                    // 分片上传中断时保留 .part 暂存：浏览器会按同一 offset 重试（服务端会截断回 offset 再写），不把整个会话判失败。
                    if (discardCancelledUpload()) {
                        respondIfOpen(409, {error: "Transfer cancelled"});
                        return;
                    }
                    const partialReceived = Math.max(0, Math.min(entry.size, Number((e as any)?.received) || chunkOffset));
                    if (!alreadyDone) {
                        state.fileWritten[index] = partialReceived;
                        state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
                        state.updatedAt = Date.now();
                        emitTempChanged(plugin, state.id, "progress", state);
                    }
                    respondIfOpen(400, {error: (e as Error)?.message || "上传失败", received: partialReceived});
                    return;
                }
                try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
                if (discardCancelledUpload()) {
                    respondIfOpen(409, {error: "Transfer cancelled"});
                    return;
                }
                if (!alreadyDone) failTempState(state, `上传失败: ${(e as Error)?.message || "连接中断"}`, plugin);
                respondIfOpen(400, {error: (e as Error)?.message || "上传失败"});
                return;
            }
            if (discardCancelledUpload()) {
                respondIfOpen(409, {error: "Transfer cancelled"});
                return;
            }
            if (chunkMode && streamed.complete === false) {
                if (!alreadyDone) {
                    state.fileWritten[index] = streamed.received;
                    state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
                    state.updatedAt = Date.now();
                    emitTempChanged(plugin, state.id, "progress", state);
                }
                respondIfOpen(202, {received: streamed.received, complete: false});
                return;
            }
            if (streamed.received !== entry.size) {
                try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
                if (!alreadyDone) failTempState(state, `文件大小与清单不一致: ${entry.rel}`, plugin);
                respondIfOpen(400, {error: "文件大小与清单不一致"});
                return;
            }
            let verified = false;
            if (verifyHash && entry.sha256) {
                const actual = entry.size === 0 ? TEMP_SHA256_EMPTY : String(streamed.sha256 || TEMP_SHA256_EMPTY);
                if (actual !== entry.sha256.toLowerCase()) {
                    try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
                    if (discardCancelledUpload()) {
                        respondIfOpen(409, {error: "Transfer cancelled"});
                        return;
                    }
                    if (alreadyDone) {
                        // 已完成文件的重传校验失败：保留首次已保存好的文件与会话终态，直接告诉发送端本次重传失败且不再重试。
                        recordLanVerbose("server", `局域网互传已完成文件的重传校验失败，保留原文件: ${entry.rel}`, {
                            sessionId: state.id,
                            fileId,
                        });
                        respondIfOpen(422, {error: "Checksum mismatch", checksumMismatch: true, attempt: maxUploadAttempts, maxAttempts: maxUploadAttempts});
                        return;
                    }
                    // 参考 LocalSend v2.rs MAX_UPLOAD_ATTEMPTS：校验不一致最多允许同一 token 重试 3 次
                    if (uploadAttempt < maxUploadAttempts) {
                        state.fileWritten[index] = 0;
                        state.doneFiles[index] = false;
                        state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
                        state.status = "receiving";
                        state.error = "";
                        state.updatedAt = Date.now();
                        recordLanVerbose("server", `局域网互传文件校验失败，保留会话等待重试 ${uploadAttempt}/${maxUploadAttempts}: ${entry.rel}`, {
                            sessionId: state.id,
                            fileId,
                        });
                        emitTempChanged(plugin, state.id, "progress", state);
                        respondIfOpen(422, {error: "Checksum mismatch", attempt: uploadAttempt, maxAttempts: maxUploadAttempts});
                        return;
                    }
                    failTempState(state, `文件校验失败（SHA-256 不匹配，已重试 ${maxUploadAttempts} 次）: ${entry.rel}`, plugin);
                    respondIfOpen(422, {error: "Checksum mismatch", attempt: uploadAttempt, maxAttempts: maxUploadAttempts});
                    return;
                }
                verified = true;
            }
            if (discardCancelledUpload()) {
                respondIfOpen(409, {error: "Transfer cancelled"});
                return;
            }
            const reused = alreadyDone ? state.v2SavedTargets?.[index] : undefined;
            if (!alreadyDone) {
                state.savedDir = state.destDir || resolveLanTempReceiveDir(plugin);
                fs.mkdirSync(state.savedDir, {recursive: true});
                lanTempAssertNativePathWithinRoot(state.savedDir, state.stagingDir, "临时暂存目录", fs, pathMod);
            }
            lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
            const dest = reused
                ? {abs: reused.path, rel: reused.rel, overwrite: true}
                : pickDestinationAbs(state.savedDir, entry.rel, fs, pathMod, lanTempOverwriteEnabled(plugin));
            if (!reused) fs.mkdirSync(pathMod.dirname(dest.abs), {recursive: true});
            lanTempAssertNativePathWithinRoot(state.savedDir, dest.abs, dest.rel, fs, pathMod);
            lanTempAssertNativePathWithinRoot(state.stagingDir, partAbs, `${index}.part`, fs, pathMod);
            moveIntoPlaceAbs(partAbs, dest.abs, dest.overwrite, fs);
            applyTempMtimeAbs(fs, dest.abs, entry.mtimeMs, entry.atimeMs, entry.mtimeNs, entry.atimeNs);
            if (!alreadyDone) {
                const savedFile: LanTempSavedFile = {
                    rel: dest.rel, path: dest.abs, size: entry.size,
                    ...(entry.sha256 ? {sha256: entry.sha256} : {}),
                    ...(verified ? {verified: true} : {}),
                };
                state.savedFiles.push(savedFile);
                if (!state.v2SavedTargets) state.v2SavedTargets = [];
                state.v2SavedTargets[index] = {path: dest.abs, rel: dest.rel};
                if (state.fileVerified) state.fileVerified[index] = verified;
                state.fileWritten[index] = entry.size;
                state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
                recordTempHistory(plugin, state, savedFile);
                state.doneFiles[index] = true;
                state.updatedAt = Date.now();
                const allDone = state.doneFiles.every(Boolean);
                if (allDone) {
                    state.status = "completed";
                    state.error = "";
                    removeDirQuiet(state.stagingDir);
                    emitTempChanged(plugin, state.id, "completed", state);
                } else {
                    emitTempChanged(plugin, state.id, "progress", state);
                }
            } else {
                // 幂等重传成功：内容已按原路径覆盖，savedFiles/接收历史/进度保持不变。
                state.updatedAt = Date.now();
            }
            localSendEmpty(res, 200);
        } catch (e) {
            if (discardCancelledUpload()) {
                respondIfOpen(409, {error: "Transfer cancelled"});
                return;
            }
            if (!alreadyDone) {
                failTempState(state, `保存文件失败: ${(e as Error)?.message || e}`, plugin);
                respondIfOpen(500, {error: state.error});
            } else {
                respondIfOpen(500, {error: (e as Error)?.message || "重复上传保存失败"});
            }
        } finally {
            unregisterUpload();
        }
        return;
    }

    json(res, 404, {error: "未知兼容接收端点"});
}

// ===== 移动端接收端(经设备隧道 agent 执行) =====
// 移动端没有 Node HTTP 服务,无法直接监听端口;已配对的电脑端服务端把
// /api/lan-sync/temp/* 请求通过 agent WebSocket 转发到这里执行,文件通过
// Android 共享存储桥接写入共享文件夹(默认 shared://Download)。

function tempAgentError(status: number, error: string): Record<string, unknown> {
    return {__status: status, error};
}

function tempJoinVPath(dir: string, rel: string): string {
    return dir.replace(/\/+$/, "") + "/" + rel.replace(/^\/+/, "");
}

function resolveAgentReceiveDir(plugin: any): string {
    const dir = resolveLanTempReceiveDir(plugin).replace(/\/+$/, "");
    if (!isSharedStoragePath(dir) || !dir.replace(/^shared:\/\//i, "").replace(/\/+$/, "")) {
        throw new Error("移动端临时接收目录需为共享文件夹路径（如 shared://Download）");
    }
    return dir;
}

/** 共享存储版父级目录段冲突防护：父段已存在且不是目录时改写为 `名称 (1)`…，已有目录复用。 */
async function resolveParentRelShared(receiveDir: string, rel: string): Promise<string> {
    const segs = rel.split("/");
    segs.pop();
    const resolved: string[] = [];
    for (const seg of segs) {
        let chosen = seg;
        const checkPath = (name: string): string => tempJoinVPath(receiveDir, [...resolved, name].join("/"));
        const st = await sharedStat(checkPath(seg));
        if (st && !st.isDir) {
            let picked = false;
            for (let n = 1; n < 100000; n++) {
                const candidate = lanTempNameWithCount(seg, n);
                const cst = await sharedStat(checkPath(candidate));
                if (!cst || cst.isDir) {
                    chosen = candidate;
                    picked = true;
                    break;
                }
            }
            if (!picked) throw new Error("同名目录过多，无法保存");
        }
        resolved.push(chosen);
    }
    return [...resolved, rel.slice(rel.lastIndexOf("/") + 1)].join("/");
}

async function uniqueDestinationShared(receiveDir: string, rel: string): Promise<{vpath: string; rel: string}> {
    const exists = async (candidateRel: string): Promise<boolean> => {
        const st = await sharedStat(tempJoinVPath(receiveDir, candidateRel));
        return !!st;
    };
    const parentRel = await resolveParentRelShared(receiveDir, rel);
    if (!(await exists(parentRel))) return {vpath: tempJoinVPath(receiveDir, parentRel), rel: parentRel};
    const slash = parentRel.lastIndexOf("/");
    const dir = slash >= 0 ? parentRel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? parentRel.slice(slash + 1) : parentRel;
    for (let n = 1; n < 100000; n++) {
        const candidateRel = `${dir}${lanTempNameWithCount(name, n)}`;
        if (!(await exists(candidateRel))) return {vpath: tempJoinVPath(receiveDir, candidateRel), rel: candidateRel};
    }
    throw new Error("同名文件过多，无法保存");
}

/** 移动端共享存储版本的 pickDestinationAbs：目标是普通文件且开启覆盖时沿用原名，目录/父级普通文件冲突则自动改名。 */
async function pickDestinationShared(receiveDir: string, rel: string, overwrite: boolean): Promise<{vpath: string; rel: string; overwrite: boolean}> {
    const parentRel = await resolveParentRelShared(receiveDir, rel);
    if (overwrite) {
        try {
            const target = tempJoinVPath(receiveDir, parentRel);
            const st = await sharedStat(target);
            if (st && !st.isDir) return {vpath: target, rel: parentRel, overwrite: true};
        } catch { /* 无法 stat 时按自动改名处理 */ }
    }
    return {...(await uniqueDestinationShared(receiveDir, parentRel)), overwrite: false};
}

async function moveIntoPlaceShared(partVPath: string, destVPath: string, overwrite: boolean): Promise<void> {
    if (!overwrite) {
        await sharedRename(partVPath, destVPath);
        return;
    }
    try {
        await sharedRename(partVPath, destVPath);
    } catch {
        try { await sharedRemove(destVPath); } catch { /* 忽略 */ }
        await sharedRename(partVPath, destVPath);
    }
}

async function ensureSharedParent(vpath: string): Promise<void> {
    const parent = sharedStorageParent(vpath);
    if (isSharedStoragePath(parent)) await sharedMkdir(parent);
}

export async function handleLanAgentTempOp(plugin: any, op: string, args: any): Promise<any> {
    pruneTempIncoming();
    if (op === "tempPing") {
        if (!lanTempReceiveEnabled(plugin)) return tempAgentError(403, "本机未开启临时接收");
        return {
            ok: true,
            name: lanDeviceDisplayName(plugin),
            pinRequired: lanTempPinRequired(plugin),
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            maxTotalBytes: LAN_TEMP_MAX_TOTAL_BYTES,
            maxFiles: LAN_TEMP_MAX_FILES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        };
    }
    if (!lanTempReceiveEnabled(plugin)) return tempAgentError(403, "本机未开启临时接收");
    if (op === "tempOffer") {
        const pinErr = verifyLanTempPin(plugin, args?.pin, String(args?.senderAddress || ""));
        if (pinErr) {
            return {
                __status: pinErr.status,
                error: pinErr.error,
                ...(pinErr.pinRequired ? {pinRequired: true} : {}),
            };
        }
        const rawFiles = Array.isArray(args?.files) ? args.files : [];
        if (!rawFiles.length) return tempAgentError(400, "文件清单为空");
        if (rawFiles.length > LAN_TEMP_MAX_FILES) return tempAgentError(413, `文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
        const used = new Set<string>();
        const files: LanTempFileEntry[] = [];
        let totalBytes = 0;
        for (const f of rawFiles) {
            let rel: string;
            try {
                rel = cleanTempRel(f?.rel);
            } catch (e) {
                return tempAgentError(400, (e as Error)?.message || String(e));
            }
            const size = Number(f?.size) || 0;
            if (!Number.isFinite(size) || size < 0) return tempAgentError(400, `文件大小无效: ${rel}`);
            if (size > LAN_TEMP_MAX_FILE_BYTES) {
                return tempAgentError(413, `文件「${rel}」超过单文件上限 ${Math.round(LAN_TEMP_MAX_FILE_BYTES / 1024 / 1024 / 1024)}GB`);
            }
            const sha = normalizeLanTempSha256(f?.sha256);
            if (sha === null) return tempAgentError(400, `文件校验和格式无效: ${rel}`);
            totalBytes += size;
            if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) {
                return tempAgentError(413, `文件总量超过上限 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB`);
            }
            const unique = dedupeTempRel(rel, used);
            const mtimeNs = normalizeTempTimestampNs(f?.mtimeNs);
            const atimeNs = normalizeTempTimestampNs(f?.atimeNs);
            const mtimeMs = mtimeNs ? Number(BigInt(mtimeNs) / BigInt(1_000_000)) : (Number(f?.mtimeMs) || Date.now());
            const atimeMsRaw = atimeNs ? Number(BigInt(atimeNs) / BigInt(1_000_000)) : Number(f?.atimeMs);
            const atimeMs = Number.isFinite(atimeMsRaw) && atimeMsRaw > 0 ? atimeMsRaw : undefined;
            files.push({
                rel: unique, originalRel: unique, size, mtimeMs,
                ...(mtimeNs ? {mtimeNs} : {}),
                ...(atimeMs !== undefined ? {atimeMs} : {}),
                ...(atimeNs ? {atimeNs} : {}),
                ...(sha ? {sha256: sha} : {}),
            });
        }
        let receiveDir: string;
        try {
            receiveDir = resolveAgentReceiveDir(plugin);
        } catch (e) {
            return tempAgentError(400, (e as Error)?.message || String(e));
        }
        const now = Date.now();
        const id = "tmp" + now.toString(36) + (++tempSeq).toString(36) + Math.random().toString(36).slice(2, 6);
        const senderId = String(args?.senderId || "").slice(0, 120);
        const state: LanTempIncomingState = {
            id,
            senderId,
            senderName: normalizeLanRemoteAlias(args?.senderName, "局域网设备"),
            senderAddress: String(args?.senderAddress || "").slice(0, 120),
            message: sanitizeLanRemoteSingleLineText(args?.message).slice(0, 1000),
            files,
            totalBytes,
            receivedBytes: 0,
            createdAt: now,
            updatedAt: now,
            status: "pending",
            autoAccepted: false,
            autoAcceptedFromFavorite: false,
            savedDir: receiveDir,
            savedFiles: [],
            error: "",
            stagingDir: tempJoinVPath(receiveDir, ".syfe-temp-" + id),
            fileWritten: files.map(() => 0),
            doneFiles: files.map(() => false),
            hashes: [],
            fileVerified: files.map(() => false),
            verifyChecksums: lanTempVerifyChecksumsEnabled(plugin) && files.some(f => !!f.sha256),
            uploadAttempts: files.map(() => 0),
        };
        incomingTransfers.set(id, state);
        if (lanTempShouldAutoAccept(plugin, senderId)) {
            const favoritesMode = lanTempAutoAcceptMode(plugin) === "favorites";
            acceptLanTempTransfer(plugin, id);
            state.autoAccepted = state.status === "accepted";
            state.autoAcceptedFromFavorite = state.autoAccepted && favoritesMode;
        }
        scheduleIncomingPendingExpiry(plugin, state);
        emitTempChanged(plugin, id, "offer", state);
        return {
            id,
            status: state.status,
            files,
            expiresAt: now + TEMP_PENDING_TTL_MS,
            autoAccepted: state.autoAccepted,
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        };
    }
    if (op === "tempStatus") {
        const state = incomingTransfers.get(String(args?.id || ""));
        if (!state) return tempAgentError(404, "临时传送不存在或已过期");
        return tempStatusPayload(state);
    }
    if (op === "tempUpload") {
        const state = incomingTransfers.get(String(args?.id || ""));
        if (!state) return tempAgentError(404, "临时传送不存在或已取消");
        if (state.status === "completed") {
            return {done: true, status: state.status, receivedBytes: state.receivedBytes};
        }
        if (state.status !== "accepted" && state.status !== "receiving") {
            return tempAgentError(409, state.error || `当前状态不可上传: ${state.status}`);
        }
        const index = Number(args?.index);
        if (!Number.isInteger(index) || index < 0 || index >= state.files.length) return tempAgentError(400, "文件序号无效");
        const entry = state.files[index];
        const offset = Number(args?.offset);
        if (!Number.isInteger(offset) || offset < 0 || offset > entry.size) return tempAgentError(400, "分片偏移无效");
        if (args?.total !== undefined && Number(args.total) !== entry.size) return tempAgentError(400, "文件大小与清单不一致");
        const dataB64 = typeof args?.data === "string" ? args.data : "";
        let chunk: Uint8Array;
        try {
            chunk = decodeBase64(dataB64);
        } catch {
            return tempAgentError(400, "分片数据无效");
        }
        if (chunk.length > LAN_TEMP_CHUNK_BYTES) return tempAgentError(413, "分片过大");
        if (offset + chunk.length > entry.size) return tempAgentError(400, "分片超过文件大小");
        if (offset === entry.size && entry.size > 0) return tempAgentError(400, "文件已接收完成");
        try {
            if (state.status === "accepted") {
                await sharedMkdir(state.stagingDir);
                await sharedMkdir(state.savedDir);
                state.status = "receiving";
                state.updatedAt = Date.now();
                emitTempChanged(plugin, state.id, "receiving", state);
            }
            const partVPath = tempJoinVPath(state.stagingDir, `${index}.part`);
            const currentSize = state.fileWritten[index] || 0;
            if (offset < currentSize) {
                // 幂等重试：整段已收到则直接回报当前进度
                if (offset + chunk.length <= currentSize) {
                    return {
                        done: false,
                        status: state.status,
                        receivedBytes: state.receivedBytes,
                        fileDone: state.doneFiles[index] === true,
                    };
                }
                return {__status: 409, error: "分片偏移不一致", expectedOffset: currentSize, receivedBytes: state.receivedBytes};
            }
            if (offset > currentSize) {
                return {__status: 409, error: "分片偏移不一致", expectedOffset: currentSize, receivedBytes: state.receivedBytes};
            }
            if (chunk.length > 0) {
                await throttleTempBytes(plugin, "recv", chunk.length, undefined, state.senderAddress);
                await sharedMkdir(state.stagingDir);
                await sharedWriteRange(partVPath, offset, chunk, 0);
                if (state.verifyChecksums === true && entry.sha256) {
                    if (!state.hashes) state.hashes = [];
                    if (!state.hashes[index]) state.hashes[index] = createTempSha256();
                    state.hashes[index]!.update(chunk);
                }
            }
            const newSize = currentSize + chunk.length;
            state.fileWritten[index] = newSize;
            state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
            state.updatedAt = Date.now();
            let fileDone = state.doneFiles[index] === true;
            if (newSize === entry.size) {
                let verified = false;
                if (state.verifyChecksums === true && entry.sha256) {
                    const actual = entry.size === 0
                        ? TEMP_SHA256_EMPTY
                        : String(state.hashes?.[index]?.hex() || TEMP_SHA256_EMPTY);
                    if (actual !== entry.sha256.toLowerCase()) {
                        try { await sharedRemove(partVPath); } catch { /* 忽略 */ }
                        failTempState(state, `文件校验失败（SHA-256 不匹配）: ${entry.rel}`, plugin);
                        return {...tempAgentError(422, state.error), checksumMismatch: true};
                    }
                    verified = true;
                }
                state.savedDir = state.destDir || resolveAgentReceiveDir(plugin);
                await sharedMkdir(state.savedDir);
                const dest = await pickDestinationShared(state.savedDir, entry.rel, lanTempOverwriteEnabled(plugin));
                await ensureSharedParent(dest.vpath);
                if (entry.size === 0) {
                    const partSt = await sharedStat(partVPath);
                    if (!partSt) {
                        await sharedMkdir(state.stagingDir);
                        await sharedWriteRange(partVPath, 0, new Uint8Array(0), 0);
                    }
                }
                await moveIntoPlaceShared(partVPath, dest.vpath, dest.overwrite);
                await applyTempMtimeShared(dest.vpath, entry.size, entry.mtimeMs);
                const savedFile: LanTempSavedFile = {
                    rel: dest.rel, path: dest.vpath, size: entry.size,
                    ...(entry.sha256 ? {sha256: entry.sha256} : {}),
                    ...(verified ? {verified: true} : {}),
                };
                state.savedFiles.push(savedFile);
                if (state.fileVerified) state.fileVerified[index] = verified;
                recordTempHistory(plugin, state, savedFile);
                state.doneFiles[index] = true;
                fileDone = true;
            }
            const allDone = state.doneFiles.every(Boolean);
            if (allDone) {
                state.status = "completed";
                state.error = "";
                state.updatedAt = Date.now();
                removeDirQuiet(state.stagingDir);
                emitTempChanged(plugin, state.id, "completed", state);
            } else {
                emitTempChanged(plugin, state.id, "progress", state);
            }
            return {
                done: allDone,
                status: state.status,
                receivedBytes: state.receivedBytes,
                fileDone,
                savedName: fileDone ? state.savedFiles[state.savedFiles.length - 1]?.rel : undefined,
            };
        } catch (e) {
            failTempState(state, `保存文件失败: ${(e as Error)?.message || e}`, plugin);
            return tempAgentError(500, state.error);
        }
    }
    if (op === "tempCancel") {
        const state = incomingTransfers.get(String(args?.id || ""));
        if (!state) return tempAgentError(404, "临时传送不存在");
        if (!isTerminalTempStatus(state.status)) {
            state.status = "cancelled";
            state.error = String(args?.reason || "发送方已取消").slice(0, 200);
            state.updatedAt = Date.now();
            removeDirQuiet(state.stagingDir);
            emitTempChanged(plugin, state.id, "cancelled", state);
        }
        return tempStatusPayload(state);
    }
    return tempAgentError(404, "未知临时传送操作");
}

// ===== 发送端客户端 =====

/**
 * 清理 HTTP 错误文本中的 URL 查询串与 PIN（参考 LocalSend 025f950e：请求 URL 可能带 ?pin=...，
 * 传输层错误回显 URL 时不能把 PIN 暴露到界面、日志或发现记录）。
 */
export function redactLanTempHttpErrorText(raw: unknown): string {
    let text = String(raw ?? "");
    if (!text) return "";
    text = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) => {
        const trailingMatch = /[)\]},.;:!?]+$/.exec(url);
        const trailing = trailingMatch ? trailingMatch[0] : "";
        const core = trailing ? url.slice(0, url.length - trailing.length) : url;
        try {
            const u = new URL(core);
            u.username = "";
            u.password = "";
            u.search = "";
            u.hash = "";
            return u.toString() + trailing;
        } catch {
            return core.replace(/[?#].*$/, "") + trailing;
        }
    });
    text = text.replace(/([?&])pin=[^&#\s"'<>]*/gi, "$1pin=***");
    text = text.replace(/\bpin=[^&#\s"'<>]*/gi, "pin=***");
    return text;
}

function tempNormalizeBase(raw: string): string {
    let s = String(raw || "").trim().replace(/\/+$/, "");
    if (!s) throw new Error("请填写对端地址");
    s = s.replace(/^syfe-(?:temp|lan):\/\//i, "http://");
    if (!/^https?:\/\//i.test(s)) s = "http://" + s;
    return s;
}

async function tempRequest(
    conn: LanTempConnection,
    pathQuery: string,
    method: "GET" | "POST",
    body: any | undefined,
    timeoutMs = 15000,
    signal?: AbortSignal,
): Promise<any> {
    if (signal?.aborted) throw tempAbortError();
    const baseUrl = tempNormalizeBase(conn.baseUrl);
    const token = String(conn.token || "").trim();
    if (!token) throw new Error("缺少临时传送令牌（请重新从连接码或附近设备获取）");
    const headers: Record<string, string> = {"x-lansync-temp-token": token};
    // 供接收端把这次请求记入设备发现记录的入站通道（参考 LocalSend discovery/store.rs ReachedUs）
    try {
        headers["x-lansync-client-id"] = lanLocalDeviceId();
        headers["x-lansync-client-name"] = encodeURIComponent(lanDeviceDisplayName());
        headers["x-lansync-client-port"] = String(Math.max(0, Number(configOf((globalThis as any)?.syfePlugin)?.lanSyncPort) || 39099));
    } catch { /* 忽略 */ }
    // 所有局域网临时互传出站请求统一带产品 User-Agent；桌面端显式 Connection: close，避免复用已失效的 keep-alive 连接。
    const requestHeaders = withLanOutgoingHeaders(headers, {close: !!getNativeRequire()});
    let payload: string | null = null;
    if (body !== undefined) {
        requestHeaders["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
    }
    const urlPath = appendLanTempPinQuery(pathQuery, conn.pin);
    const logStartedAt = Date.now();
    const logPeer = (() => { try { const u = new URL(baseUrl); return u.host; } catch { return baseUrl; } })();
    let resp: any;
    try {
        resp = await localHttp(baseUrl + urlPath, method, requestHeaders, payload, timeoutMs, {
            maxResponseBytes: LAN_TEMP_PRIVATE_JSON_MAX_RESPONSE_BYTES,
            signal,
        });
    } catch (e) {
        const aborted = signal?.aborted === true || String((e as any)?.name || "") === "AbortError";
        const safeErr = aborted ? "已取消" : redactLanTempHttpErrorText((e as Error)?.message || e);
        try { recordLanHttpLog({direction: "out", source: "temp", method, path: urlPath, status: 0, ms: Date.now() - logStartedAt, bytes: 0, peer: logPeer, tls: /^https:/i.test(baseUrl)}); } catch { /* 忽略 */ }
        recordLanDeviceOutbound({peerId: conn.peerId, baseUrl, ok: false, error: safeErr});
        if (aborted) throw tempAbortError();
        const bounded = /响应体过大|响应不完整|响应被截断/.test(safeErr);
        throw new Error(`${bounded ? "临时传送响应异常" : `无法连接 ${redactLanTempHttpErrorText(baseUrl)}`}: ${safeErr}`);
    }
    try {
        recordLanHttpLog({
            direction: "out",
            source: "temp",
            method,
            path: urlPath,
            status: Number(resp?.status) || 0,
            ms: Date.now() - logStartedAt,
            bytes: Number(resp?.bytes?.length) || 0,
            peer: logPeer,
            tls: /^https:/i.test(baseUrl),
        });
    } catch { /* 忽略 */ }
    // 收到 HTTP 响应即视为通道可达（即使业务状态为 4xx/5xx）
    recordLanDeviceOutbound({peerId: conn.peerId, baseUrl, ok: true});
    const text = new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes));
    let data: any = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch { /* 非 JSON */ }
    if (resp.status < 200 || resp.status >= 300) {
        const err: any = new Error(redactLanTempHttpErrorText(data?.error || `请求失败: HTTP ${resp.status}`));
        err.status = resp.status;
        err.data = data;
        throw err;
    }
    return data;
}

/** 解析手动输入的 LocalSend v2 目标地址（裸 IP / ip:port / http(s)://host:port；未写端口时默认 53317）。 */
export function parseLanTempLocalSendAddress(text: string): {baseUrl: string} | null {
    let value = String(text || "").trim();
    if (!value || /^syfe-(?:temp|lan):\/\//i.test(value)) return null;
    if (!/^https?:\/\//i.test(value)) {
        if (!/^[^\s/]+(?::\d+)?(?:\/|$)/.test(value)) return null;
        value = "http://" + value;
    }
    try {
        const url = new URL(value);
        if (!url.hostname) return null;
        const port = url.port || String(LOCALSEND_DEFAULT_PORT);
        return {baseUrl: `${url.protocol}//${url.hostname}:${port}`};
    } catch {
        return null;
    }
}

function normalizeLocalSendBase(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) s = "http://" + s;
    try {
        const url = new URL(s);
        if (!url.hostname) return "";
        const port = url.port || String(LOCALSEND_DEFAULT_PORT);
        return `${url.protocol}//${url.hostname}:${port}`;
    } catch {
        return "";
    }
}

function localSendAbortError(): Error {
    const err: any = new Error("已取消");
    err.name = "AbortError";
    return err;
}

/** 移动端经内核代理上传单个第三方互传文件的内存上限（整文件需一次交由 fetch 发送）。 */
const LOCALSEND_MOBILE_SINGLE_FILE_MAX_BYTES = 64 * 1024 * 1024;
const LOCALSEND_MOBILE_HTTPS_UNSUPPORTED = "移动端暂不支持 HTTPS 第三方互传（自签证书固定需桌面端）；请关闭对端 HTTPS 或改用思源桌面端";

function localSendParseJson(bytes: Uint8Array): any {
    try {
        const text = new TextDecoder().decode(bytes).trim();
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
}

interface LocalSendEndpointInfo {
    baseUrl: string;
    hostname: string;
    urlHostname: string;
    dialHost: string;
    scoped: boolean;
    port: number;
    tls: boolean;
}

function localSendEndpointInfo(baseUrl: string): LocalSendEndpointInfo {
    let url: URL;
    try {
        url = new URL(baseUrl);
    } catch {
        throw new Error("无法识别目标地址");
    }
    const protocol = url.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") throw new Error("无法识别目标地址");
    const urlHostname = url.hostname.replace(/^\[|\]$/g, "");
    if (!urlHostname) throw new Error("无法识别目标地址");
    // 参考 LocalSend scoped_host：URL 中只放合成主机名，实际拨号和日志仍用 fe80::1%scope。
    const scopedHost = decodeLanScopedIpv6Host(urlHostname);
    const hostname = scopedHost || urlHostname;
    const tls = protocol === "https:";
    const port = Number(url.port) || (tls ? 443 : 80);
    return {
        baseUrl: `${protocol}//${url.hostname}:${port}`,
        hostname,
        urlHostname,
        dialHost: hostname,
        scoped: !!scopedHost,
        port,
        tls,
    };
}

/** 0.6.663 自检：LocalSend 客户端对 scoped IPv6 合成主机名的解析、Host 头与拨号地址。 */
export function lanTempScopedHost0663ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    const synthetic = "fe80--1s3.scoped.localsend.internal";
    const scoped = localSendEndpointInfo(`http://${synthetic}:53390/api/localsend/v2/info`);
    add("scoped_endpoint_decode",
        scoped.hostname === "fe80::1%3" && scoped.urlHostname === synthetic
        && scoped.dialHost === "fe80::1%3" && scoped.scoped === true
        && scoped.port === 53390 && scoped.tls === false,
        JSON.stringify(scoped));
    add("scoped_host_header", localSendHostHeader(scoped) === `${synthetic}:53390`, localSendHostHeader(scoped));
    const plain = localSendEndpointInfo("http://[fe80::1]:53390/api/localsend/v2/info");
    add("plain_ipv6_endpoint_unchanged",
        plain.hostname === "fe80::1" && plain.urlHostname === "fe80::1"
        && plain.dialHost === "fe80::1" && plain.scoped === false
        && localSendHostHeader(plain) === "[fe80::1]:53390",
        JSON.stringify(plain));
    const tlsScoped = localSendEndpointInfo(`https://${synthetic}:53391/`);
    add("scoped_https_endpoint",
        tlsScoped.tls === true && tlsScoped.scoped === true
        && tlsScoped.baseUrl === `https://${synthetic}:53391`
        && localSendHostHeader(tlsScoped) === `${synthetic}:53391`,
        JSON.stringify(tlsScoped));
    const invalid = localSendEndpointInfo("http://fe80--1sx.scoped.localsend.internal:53390/");
    add("invalid_scoped_name_not_decoded", invalid.scoped === false && invalid.dialHost === "fe80--1sx.scoped.localsend.internal",
        JSON.stringify(invalid));
    const failed = checks.filter(item => !item.pass).map(item => item.name);
    return {
        name: "lanTempScopedHost0663",
        passed: failed.length === 0,
        total: checks.length,
        failed,
        checks,
    };
}

/** 0.6.664 自检：LocalSend filename.rs char::is_control() 对齐，补齐 C1 控制字符（U+0080–009F）处理。 */
export function lanTempUnicodeControl0664ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    try {
        const seg1 = sanitizeLanTempRelSegment("bad\u0085name\u009f.txt\u007f");
        const seg2 = sanitizeLanTempRelSegment("a\u0001b\u0085c\u007fd\u009fe.txt");
        add("sanitize_segment_replaces_c0_c1_del",
            seg1 === "bad_name_.txt_" && seg2 === "a_b_c_d_e.txt" && hasLanTempControlChar("\u0085") && !hasLanTempControlChar("正常📁.txt"),
            {seg1, seg2});
    } catch (e: any) {
        add("sanitize_segment_replaces_c0_c1_del", false, String(e?.stack || e));
    }
    try {
        const rel = sanitizeLanTempRelPath("./dir/\u009b31mreport\u0085.txt");
        add("sanitize_path_replaces_c1_keeps_separator", rel === "dir/_31mreport_.txt", rel);
    } catch (e: any) {
        add("sanitize_path_replaces_c1_keeps_separator", false, String(e?.stack || e));
    }
    try {
        const c1 = validateLanTempSingleFileName("ok.txt", "bad\u0085.txt");
        const del = validateLanTempSingleFileName("ok.txt", "bad\u007f.txt");
        const okFile = validateLanTempSingleFileName("ok.txt", "正常-文件😀.txt");
        add("rename_validation_rejects_unicode_controls",
            !c1.ok && !del.ok && okFile.ok === true && okFile.rel === "正常-文件😀.txt",
            {c1, del, okFile});
    } catch (e: any) {
        add("rename_validation_rejects_unicode_controls", false, String(e?.stack || e));
    }
    try {
        const c1Err = validateLanTempQuickRenamePrefix("前缀\u0085-");
        const delErr = validateLanTempQuickRenamePrefix("前缀\u007f-");
        const okErr = validateLanTempQuickRenamePrefix("前缀-");
        add("rename_prefix_rejects_c1_and_del",
            !!c1Err && !!delErr && okErr === "" && c1Err === delErr,
            {c1Err, delErr, okErr});
    } catch (e: any) {
        add("rename_prefix_rejects_c1_and_del", false, String(e?.stack || e));
    }
    try {
        const header = localSendDownloadContentDisposition('报告\u0085"\u009f.txt');
        add("download_disposition_cleans_c1",
            !hasLanTempControlChar(header)
            && header === "attachment; filename=\"_____.txt\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A___.txt",
            header);
    } catch (e: any) {
        add("download_disposition_cleans_c1", false, String(e?.stack || e));
    }
    try {
        const bad = validateLocalSendPrepareUploadEnvelope({files: {"bad\u0085id": {fileName: "a.txt", size: 1}}, info: {}});
        const good = validateLocalSendPrepareUploadEnvelope({files: {"id-1": {fileName: "a.txt", size: 1}}, info: {}});
        add("prepare_upload_file_id_rejects_c1",
            bad.ok === false && bad.status === 400 && bad.error === "文件编号无效" && good.ok === true && good.fileIds[0] === "id-1",
            {bad, goodOk: good.ok});
    } catch (e: any) {
        add("prepare_upload_file_id_rejects_c1", false, String(e?.stack || e));
    }
    try {
        const link = parseLanTempMessageLink("mailto:a\u0085b@example.com");
        const okLink = parseLanTempMessageLink("https://example.com/ok");
        add("message_link_rejects_c1",
            link === null && okLink?.isWeb === true && okLink?.url === "https://example.com/ok",
            {link, okLink});
    } catch (e: any) {
        add("message_link_rejects_c1", false, String(e?.stack || e));
    }
    const failed = checks.filter(item => !item.pass).map(item => item.name);
    return {
        name: "lanTempUnicodeControl0664",
        passed: failed.length === 0,
        total: checks.length,
        failed,
        checks,
    };
}

/** 0.6.665 自检：LocalSend 文本消息旧版 fileType="text" 识别与发送清单 256 字节 UTF-8 标签截断。 */
export function lanTempMessageText0665ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    const hasPreview = (value: any): boolean => !!value && Object.prototype.hasOwnProperty.call(value, "messagePreview");
    try {
        const accepted = ["text", "TEXT", " text/plain ", "text/markdown"].every(v => isLocalSendTextFileType(v));
        const rejected = ["texture/plain", "application/json", "", null, undefined].every(v => !isLocalSendTextFileType(v));
        add("text_type_alias_accepts_legacy_and_mime", accepted && rejected, {accepted, rejected});
    } catch (e: any) {
        add("text_type_alias_accepts_legacy_and_mime", false, String(e?.stack || e));
    }
    try {
        const legacy = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 5, preview: "hello"}});
        const legacyUpper = inspectLocalSendMessageRequest(["f0"], {f0: {file_type: " TEXT ", size: 11, preview: "你好 👋"}});
        add("legacy_text_message_inlined",
            legacy.messageRequest === true && legacy.messagePreview === "hello"
            && legacyUpper.messageRequest === true && legacyUpper.messagePreview === "你好 👋",
            {legacy, legacyUpper});
    } catch (e: any) {
        add("legacy_text_message_inlined", false, String(e?.stack || e));
    }
    try {
        const mime = inspectLocalSendMessageRequest(["f1"], {f1: {fileType: "text/plain", size: 12, preview: "web 消息 👋"}});
        add("mime_text_message_inlined", mime.messageRequest === true && mime.messagePreview === "web 消息 👋", mime);
    } catch (e: any) {
        add("mime_text_message_inlined", false, String(e?.stack || e));
    }
    try {
        const noPreview = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 3}});
        const nullPreview = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 3, preview: null}});
        add("text_without_preview_not_message", noPreview.messageRequest === false && nullPreview.messageRequest === false, {noPreview, nullPreview});
    } catch (e: any) {
        add("text_without_preview_not_message", false, String(e?.stack || e));
    }
    try {
        const multi = inspectLocalSendMessageRequest(["f0", "f1"], {
            f0: {fileType: "text", size: 3, preview: "one"},
            f1: {fileType: "text", size: 3, preview: "two"},
        });
        const nonText = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "texture/plain", size: 3, preview: "no"}});
        const image = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "image/png", size: 3, preview: "no"}});
        add("multi_and_non_text_not_message",
            multi.messageRequest === false && nonText.messageRequest === false && image.messageRequest === false,
            {multi, nonText, image});
    } catch (e: any) {
        add("multi_and_non_text_not_message", false, String(e?.stack || e));
    }
    try {
        const bigAscii = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 10, preview: "a".repeat(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES + 1)}});
        const bigCjk = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 10, preview: "中".repeat(6000)}});
        const exact = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 16, preview: "a".repeat(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES)}});
        add("oversized_preview_manual_only",
            bigAscii.messageRequest === true && !hasPreview(bigAscii)
            && bigCjk.messageRequest === true && !hasPreview(bigCjk)
            && exact.messageRequest === true && exact.messagePreview === "a".repeat(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES),
            {bigAscii, bigCjk, exactLen: exact.messagePreview?.length});
    } catch (e: any) {
        add("oversized_preview_manual_only", false, String(e?.stack || e));
    }
    try {
        const bigFile = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES + 1, preview: "hi"}});
        add("large_file_short_preview_manual_only", bigFile.messageRequest === true && !hasPreview(bigFile), bigFile);
    } catch (e: any) {
        add("large_file_short_preview_manual_only", false, String(e?.stack || e));
    }
    try {
        const empty = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 0, preview: ""}});
        add("empty_preview_inline_message",
            empty.messageRequest === true && hasPreview(empty) && empty.messagePreview === "",
            {messageRequest: empty.messageRequest, hasPreview: hasPreview(empty), preview: empty.messagePreview});
    } catch (e: any) {
        add("empty_preview_inline_message", false, String(e?.stack || e));
    }
    try {
        const nul = inspectLocalSendMessageRequest(["f0"], {f0: {fileType: "text", size: 3, preview: "a\u0000b"}});
        add("nul_preview_not_inlined", nul.messageRequest === true && !hasPreview(nul), nul);
    } catch (e: any) {
        add("nul_preview_not_inlined", false, String(e?.stack || e));
    }
    try {
        const short = "Hello 你好 👋\nhttps://localsend.org";
        add("label_short_unchanged", buildLanTempMessageLabel(short) === short, buildLanTempMessageLabel(short));
    } catch (e: any) {
        add("label_short_unchanged", false, String(e?.stack || e));
    }
    try {
        const cjk255 = "中".repeat(85);
        const empty = buildLanTempMessageLabel("");
        const nil = buildLanTempMessageLabel(null);
        const under = buildLanTempMessageLabel(cjk255);
        add("label_255_bytes_unchanged", empty === "" && nil === "" && under === cjk255, {empty, nil, underLen: under.length});
    } catch (e: any) {
        add("label_255_bytes_unchanged", false, String(e?.stack || e));
    }
    try {
        const exact = "a".repeat(LAN_TEMP_MESSAGE_LABEL_MAX_BYTES);
        const a = buildLanTempMessageLabel("a".repeat(100000));
        const exactLabel = buildLanTempMessageLabel(exact);
        const over = buildLanTempMessageLabel(exact + "b");
        add("label_ascii_256_byte_limit",
            a === exact + "…" && exactLabel === exact && over === exact + "…",
            {aTail: a.slice(-3), exactLen: exactLabel.length, overTail: over.slice(-3)});
    } catch (e: any) {
        add("label_ascii_256_byte_limit", false, String(e?.stack || e));
    }
    try {
        const c = buildLanTempMessageLabel("中".repeat(1000));
        const boundary = buildLanTempMessageLabel("a".repeat(255) + "中");
        add("label_cjk_boundary",
            c === "中".repeat(85) + "…" && boundary === "a".repeat(255) + "…" && !boundary.includes("\ufffd"),
            {cLen: c.length, boundaryTail: boundary.slice(-2)});
    } catch (e: any) {
        add("label_cjk_boundary", false, String(e?.stack || e));
    }
    try {
        const emoji = buildLanTempMessageLabel("a".repeat(254) + "👋");
        add("label_emoji_boundary", emoji === "a".repeat(254) + "…" && !emoji.includes("\ufffd"), emoji.slice(-3));
    } catch (e: any) {
        add("label_emoji_boundary", false, String(e?.stack || e));
    }
    const failed = checks.filter(item => !item.pass).map(item => item.name);
    return {
        name: "lanTempMessageText0665",
        passed: failed.length === 0,
        total: checks.length,
        failed,
        checks,
    };
}

/**
 * 0.6.672 自检：网页互传会话 Cookie（参考 Syncthing 987e63117 SessionCookiePath / SessionCookieDuration）。
 * 纯逻辑在桌面/移动端均执行；桌面端额外起本机 HTTP 服务真实校验 prepare-upload 的 Pin -> Set-Cookie -> Cookie 复用链路。
 */
export async function lanTempWebSession0672ForTest(pluginOverride?: any): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const makePlugin = (over: any = {}): any => ({
        config: {
            lanSyncDeviceName: "web-session-check",
            lanTempReceiveEnabled: true,
            lanTempWebShareEnabled: true,
            lanTempLocalSendCompat: true,
            lanTempReceivePin: "2468",
            lanTempWebSharePin: "",
            lanTempWebSessionCookiePath: "/",
            lanTempWebSessionDurationSec: 60,
            lanTempVerifyChecksums: false,
            lanTempSaveHistory: false,
            lanTempWebShareDownloadAutoAccept: false,
            ...over,
        },
    });
    const makeReq = (cookie = "", secure = false): any => ({
        headers: cookie ? {cookie} : {},
        socket: secure ? {encrypted: true} : {},
    });
    const makeRes = (): any => {
        const headers: Record<string, any> = {};
        return {
            headers,
            headersSent: false,
            setHeader(k: string, v: any): void { headers[String(k).toLowerCase()] = v; },
            getHeader(k: string): any { return headers[String(k).toLowerCase()]; },
        };
    };
    const setCookieText = (res: any): string => {
        const raw = res?.headers?.["set-cookie"];
        return Array.isArray(raw) ? raw.join(", ") : String(raw || "");
    };

    try {
        resetLanTempPinFailures();
        const paths = [
            normalizeLanTempWebSessionCookiePath(undefined),
            normalizeLanTempWebSessionCookiePath(null),
            normalizeLanTempWebSessionCookiePath(""),
            normalizeLanTempWebSessionCookiePath("   "),
            normalizeLanTempWebSessionCookiePath("gui"),
            normalizeLanTempWebSessionCookiePath(" /api/localsend "),
            normalizeLanTempWebSessionCookiePath("/a;b"),
            normalizeLanTempWebSessionCookiePath("/a b"),
            normalizeLanTempWebSessionCookiePath("/a?#"),
            normalizeLanTempWebSessionCookiePath("/" + "a".repeat(600)),
        ];
        const durations = [
            normalizeLanTempWebSessionDurationSec(undefined),
            normalizeLanTempWebSessionDurationSec(null),
            normalizeLanTempWebSessionDurationSec(""),
            normalizeLanTempWebSessionDurationSec("abc"),
            normalizeLanTempWebSessionDurationSec(0),
            normalizeLanTempWebSessionDurationSec(" 120 "),
            normalizeLanTempWebSessionDurationSec(2.9),
            normalizeLanTempWebSessionDurationSec(-5),
            normalizeLanTempWebSessionDurationSec(-1),
            normalizeLanTempWebSessionDurationSec(999999999999),
        ];
        const normOk = paths[0] === "/" && paths[1] === "/" && paths[2] === "/" && paths[3] === "/"
            && paths[4] === "/gui" && paths[5] === "/api/localsend"
            && paths[6] === "/" && paths[7] === "/" && paths[8] === "/" && paths[9] === "/"
            && durations.slice(0, 5).every(v => v === LAN_TEMP_WEB_SESSION_DEFAULT_DURATION_SEC)
            && durations[5] === 120 && durations[6] === 2 && durations[7] === -1 && durations[8] === -1
            && durations[9] === LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY;
        rec("normalize_path_and_duration", normOk, {paths, durations});
    } catch (e: any) {
        rec("normalize_path_and_duration", false, String(e?.stack || e));
    }

    try {
        const normal = buildLanTempWebSessionCookieHeader("abc123", "/api/localsend", 604800, false);
        const secure = buildLanTempWebSessionCookieHeader("abc123", "/", -1, true);
        const parsed1 = parseLanTempCookieHeader("a=1; syfe_web_session=abc123; b=2");
        const parsed2 = parseLanTempCookieHeader('syfe_web_session="quoted-token"; other=x');
        const ok = normal.includes(`${LAN_TEMP_WEB_SESSION_COOKIE}=abc123`) && normal.includes("Path=/api/localsend")
            && normal.includes("Max-Age=604800") && normal.includes("HttpOnly") && normal.includes("SameSite=Lax")
            && !normal.includes("; Secure")
            && secure.includes("Path=/") && secure.includes(`Max-Age=${LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY}`) && secure.includes("; Secure")
            && parsed1[LAN_TEMP_WEB_SESSION_COOKIE] === "abc123" && parsed2[LAN_TEMP_WEB_SESSION_COOKIE] === "quoted-token"
            && parseLanTempCookieHeader("badcookie; syfe_web_session=")[LAN_TEMP_WEB_SESSION_COOKIE] === "";
        rec("cookie_parse_serialize_attributes", ok, {normal, secure, parsed1, parsed2});
    } catch (e: any) {
        rec("cookie_parse_serialize_attributes", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 1_000_000;
        const tp = makePlugin();
        const res1 = makeRes();
        const err1 = authorizeLanTempWebSharePin(tp, makeReq(), res1, "2468", "127.0.0.1");
        const sc1 = setCookieText(res1);
        const pair1 = String(sc1.split(";")[0] || "");
        const token1 = pair1.split("=")[1] || "";
        const res2 = makeRes();
        const err2 = authorizeLanTempWebSharePin(tp, makeReq(pair1), res2, "", "127.0.0.1");
        const res3 = makeRes();
        const err3 = authorizeLanTempWebSharePin(tp, makeReq(pair1), res3, "2468", "127.0.0.1");
        const res4 = makeRes();
        const err4 = authorizeLanTempWebSharePin(tp, makeReq(pair1), res4, "0000", "127.0.0.1");
        resetLanTempPinFailures();
        const stats1 = getLanTempWebSessionStats(tp);
        const res5 = makeRes();
        const err5 = authorizeLanTempWebSharePin(tp, makeReq("", true), res5, "2468", "127.0.0.1");
        const sc5 = setCookieText(res5);
        clearLanTempWebSessions();
        const err6 = authorizeLanTempWebSharePin(tp, makeReq(pair1), makeRes(), "", "127.0.0.1");
        clearLanTempWebSessions();
        const ok = err1 === null && /^[a-f0-9]{64}$/.test(token1)
            && sc1.includes(`${LAN_TEMP_WEB_SESSION_COOKIE}=${token1}`) && sc1.includes("Path=/") && sc1.includes("Max-Age=60")
            && sc1.includes("HttpOnly") && sc1.includes("SameSite=Lax")
            && err2 === null && !setCookieText(res2)
            && err3 === null && !setCookieText(res3) && stats1.activeSessions === 1
            && err4?.status === 401
            && err5 === null && sc5.includes("; Secure")
            && err6?.status === 401;
        rec("pin_success_issues_session_cookie_and_reuses", ok,
            {err1, err2, err3, err4: err4?.status, err5, err6: err6?.status, stats1, sc1, sc5});
    } catch (e: any) {
        rec("pin_success_issues_session_cookie_and_reuses", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 1_000_000;
        const tp = makePlugin();
        const issueRes = makeRes();
        const issueErr = authorizeLanTempWebSharePin(tp, makeReq(), issueRes, "2468", "127.0.0.1");
        const pair = String(setCookieText(issueRes).split(";")[0] || "");
        tempWebSessionNowForTest += 50_000;
        const at50 = authorizeLanTempWebSharePin(tp, makeReq(pair), makeRes(), "", "127.0.0.1");
        tempWebSessionNowForTest += 50_000;
        const at100 = authorizeLanTempWebSharePin(tp, makeReq(pair), makeRes(), "", "127.0.0.1");
        tempWebSessionNowForTest += 60_001;
        const atExpired = authorizeLanTempWebSharePin(tp, makeReq(pair), makeRes(), "", "127.0.0.1");
        clearLanTempWebSessions();
        tp.config.lanTempWebSessionDurationSec = -1;
        tempWebSessionNowForTest = 1_500_000;
        const noExpRes = makeRes();
        const noExpErr = authorizeLanTempWebSharePin(tp, makeReq(), noExpRes, "2468", "127.0.0.1");
        const noExpCookie = setCookieText(noExpRes);
        const noExpPair = String(noExpCookie.split(";")[0] || "");
        tempWebSessionNowForTest += 365 * 24 * 3600 * 1000;
        const noExpLater = authorizeLanTempWebSharePin(tp, makeReq(noExpPair), makeRes(), "", "127.0.0.1");
        clearLanTempWebSessions();
        const ok = issueErr === null && pair.length > 0
            && at50 === null && at100 === null && atExpired?.status === 401
            && noExpErr === null && noExpCookie.includes(`Max-Age=${LAN_TEMP_WEB_SESSION_MAX_AGE_NO_EXPIRY}`)
            && noExpLater === null;
        rec("session_expiry_sliding_and_never_expire", ok,
            {at50, at100, atExpired: atExpired?.status, noExpLater, noExpCookie});
    } catch (e: any) {
        rec("session_expiry_sliding_and_never_expire", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 2_000_000;
        const tp = makePlugin();
        const tokens: string[] = [];
        for (let i = 0; i < LAN_TEMP_WEB_SESSION_MAX_ACTIVE + 5; i++) {
            const res = makeRes();
            const err = authorizeLanTempWebSharePin(tp, makeReq(), res, "2468", "127.0.0.1");
            if (err !== null) break;
            tokens.push(String(setCookieText(res).split(";")[0] || ""));
        }
        const stats = getLanTempWebSessionStats(tp);
        const oldest = authorizeLanTempWebSharePin(tp, makeReq(tokens[0]), makeRes(), "", "127.0.0.1");
        const oldestSurviving = authorizeLanTempWebSharePin(tp, makeReq(tokens[5]), makeRes(), "", "127.0.0.1");
        const newest = authorizeLanTempWebSharePin(tp, makeReq(tokens[tokens.length - 1]), makeRes(), "", "127.0.0.1");
        const countOk = stats.activeSessions === LAN_TEMP_WEB_SESSION_MAX_ACTIVE && tokens.length === LAN_TEMP_WEB_SESSION_MAX_ACTIVE + 5;
        const ok = countOk && oldest?.status === 401 && oldestSurviving === null && newest === null;
        rec("max_active_sessions_evict_oldest", ok, {active: stats.activeSessions, issued: tokens.length, oldest: oldest?.status, oldestSurviving, newest});
        clearLanTempWebSessions();
    } catch (e: any) {
        rec("max_active_sessions_evict_oldest", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 3_000_000;
        const tp = makePlugin();
        const res1 = makeRes();
        const err1 = authorizeLanTempWebSharePin(tp, makeReq(), res1, "2468", "127.0.0.1");
        const pair1 = String(setCookieText(res1).split(";")[0] || "");
        tp.config.lanTempReceivePin = "1357";
        const afterPinChange = authorizeLanTempWebSharePin(tp, makeReq(pair1), makeRes(), "", "127.0.0.1");
        tp.config.lanTempReceivePin = "2468";
        resetLanTempPinFailures();
        const res2 = makeRes();
        const err2 = authorizeLanTempWebSharePin(tp, makeReq(), res2, "2468", "127.0.0.1");
        const pair2 = String(setCookieText(res2).split(";")[0] || "");
        tp.config.lanTempWebShareEnabled = false;
        const whileDisabled = authorizeLanTempWebSharePin(tp, makeReq(pair2), makeRes(), "", "127.0.0.1");
        const disabledRes = makeRes();
        const disabledExplicit = authorizeLanTempWebSharePin(tp, makeReq(), disabledRes, "2468", "127.0.0.1");
        tp.config.lanTempWebShareEnabled = true;
        const afterReenableOld = authorizeLanTempWebSharePin(tp, makeReq(pair2), makeRes(), "", "127.0.0.1");
        clearLanTempWebSessions();
        const ok = err1 === null && err2 === null && afterPinChange?.status === 401
            && whileDisabled?.status === 401 && disabledExplicit === null && !setCookieText(disabledRes)
            && afterReenableOld?.status === 401;
        rec("pin_change_and_disable_invalidate_session", ok,
            {err1, err2, afterPinChange: afterPinChange?.status, whileDisabled: whileDisabled?.status, disabledExplicit, afterReenableOld: afterReenableOld?.status});
    } catch (e: any) {
        rec("pin_change_and_disable_invalidate_session", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 4_000_000;
        const tp = makePlugin({lanTempWebSessionCookiePath: "/api/localsend", lanTempWebSessionDurationSec: 120});
        const res = makeRes();
        const err = authorizeLanTempWebSharePin(tp, makeReq(), res, "2468", "127.0.0.1");
        const sc = setCookieText(res);
        const pair = String(sc.split(";")[0] || "");
        const stats = getLanTempWebSessionStats(tp);
        clearLanTempWebSessions();
        const afterClear = authorizeLanTempWebSharePin(tp, makeReq(pair), makeRes(), "", "127.0.0.1");
        const statsAfter = getLanTempWebSessionStats(tp);
        const ok = err === null && sc.includes("Path=/api/localsend") && sc.includes("Max-Age=120")
            && stats.cookieName === LAN_TEMP_WEB_SESSION_COOKIE && stats.path === "/api/localsend" && stats.durationSec === 120
            && stats.activeSessions === 1 && stats.maxActiveSessions === LAN_TEMP_WEB_SESSION_MAX_ACTIVE
            && stats.webShareEnabled === true && stats.pinRequired === true && stats.noExpiry === false
            && afterClear?.status === 401 && statsAfter.activeSessions === 0;
        rec("stats_and_clear_sessions", ok, {sc, stats, statsAfter, afterClear: afterClear?.status});
    } catch (e: any) {
        rec("stats_and_clear_sessions", false, String(e?.stack || e));
    }

    const nativeReq = getNativeRequire();
    if (!nativeReq) {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        return {skipped: true, ok: checks.length === 7 && checks.every(c => c.pass), platform: isMobileFrontend() ? "mobile" : "desktop", checks};
    }

    let fs: any = null;
    let pathMod: any = null;
    let os: any = null;
    let http: any = null;
    let tmpDir = "";
    let server: any = null;
    try {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        fs = nativeReq("fs");
        pathMod = nativeReq("path");
        os = nativeReq("os");
        http = nativeReq("http");
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-websession0672-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        const testPlugin = makePlugin({lanTempReceiveDir: recvDir});
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(testPlugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (pathName: string, headers: Record<string, string> = {}, body = "{}"): Promise<{status: number; headers: Record<string, string>; text: string}> => new Promise((resolve, reject) => {
            const hdrs: Record<string, string> = {"Content-Type": "application/json", "Content-Length": String(tempUtf8ByteLength(body)), ...headers};
            const r = http.request({host: "127.0.0.1", port, path: pathName, method: "POST", headers: hdrs}, (resp: any) => {
                const chunks: any[] = [];
                resp.on("data", (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const buf = Buffer.concat(chunks);
                    const hdrOut: Record<string, string> = {};
                    for (const [k, v] of Object.entries(resp.headers || {})) hdrOut[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
                    resolve({status: Number(resp.statusCode) || 0, headers: hdrOut, text: buf.toString("utf8")});
                });
            });
            r.on("error", reject);
            r.end(body);
        });
        const prepare = "/api/localsend/v2/prepare-upload";
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        const r1 = await call(`${prepare}?pin=2468`);
        const sc1 = String(r1.headers["set-cookie"] || "");
        const pair1 = String(sc1.split(";")[0] || "");
        const r2 = await call(prepare, {Cookie: pair1});
        const r3 = await call(prepare);
        const r4 = await call(`${prepare}?pin=0000`, {Cookie: pair1});
        resetLanTempPinFailures();
        testPlugin.config.lanTempWebSessionCookiePath = "/api/localsend";
        clearLanTempWebSessions();
        const r5 = await call(`${prepare}?pin=2468`);
        const sc5 = String(r5.headers["set-cookie"] || "");
        const pair5 = String(sc5.split(";")[0] || "");
        const r6 = await call(prepare, {Cookie: pair5});
        const ok = r1.status === 400 && sc1.includes(`${LAN_TEMP_WEB_SESSION_COOKIE}=`) && sc1.includes("HttpOnly")
            && sc1.includes("SameSite=Lax") && sc1.includes("Path=/") && sc1.includes("Max-Age=60")
            && pair1.includes(`${LAN_TEMP_WEB_SESSION_COOKIE}=`)
            && r2.status === 400 && !String(r2.headers["set-cookie"] || "")
            && r3.status === 401 && r3.text.includes("pinRequired")
            && r4.status === 401
            && r5.status === 400 && sc5.includes("Path=/api/localsend")
            && r6.status === 400 && !String(r6.headers["set-cookie"] || "");
        rec("http_prepare_upload_cookie_roundtrip", ok,
            {r1: [r1.status, sc1], r2: [r2.status, r2.headers["set-cookie"] || ""], r3: [r3.status, r3.text], r4: r4.status, r5: [r5.status, sc5], r6: [r6.status, r6.headers["set-cookie"] || ""]});
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        try { if (tmpDir && fs) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        skipped: false,
        ok: checks.length === 8 && checks.every(c => c.pass),
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/**
 * 0.6.673 自检：网页互传一次性免 PIN 登录令牌（参考 Syncthing 9da9c11ef magic token）。
 * 纯逻辑在桌面/移动端均执行；桌面端额外起本机 HTTP 服务验证 307 去 token 重定向、会话 Cookie 签发/复用与 prepare-upload 鉴权。
 */
export async function lanTempWebLoginToken0673ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 600) : JSON.stringify(detail).slice(0, 600)});
    };
    const makePlugin = (over: any = {}): any => ({
        config: {
            lanSyncDeviceName: "web-login-token-check",
            lanTempReceiveEnabled: true,
            lanTempWebShareEnabled: true,
            lanTempLocalSendCompat: true,
            lanTempReceivePin: "2468",
            lanTempWebSharePin: "",
            lanTempWebSessionCookiePath: "/",
            lanTempWebSessionDurationSec: 60,
            lanTempVerifyChecksums: false,
            lanTempSaveHistory: false,
            lanTempWebShareDownloadAutoAccept: false,
            ...over,
        },
    });
    const makeReq = (cookie = "", secure = false): any => ({
        headers: cookie ? {cookie} : {},
        socket: secure ? {encrypted: true} : {},
    });
    const makeRes = (): any => {
        const headers: Record<string, any> = {};
        return {
            headers,
            headersSent: false,
            setHeader(k: string, v: any): void { headers[String(k).toLowerCase()] = v; },
            getHeader(k: string): any { return headers[String(k).toLowerCase()]; },
        };
    };
    const setCookieText = (res: any): string => {
        const raw = res?.headers?.["set-cookie"];
        return Array.isArray(raw) ? raw.join(", ") : String(raw || "");
    };

    try {
        clearLanTempWebSessions();
        tempWebSessionNowForTest = 5_000_000;
        const tp = makePlugin();
        const tokens = Array.from({length: LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE + 2}, () => issueLanTempWebLoginToken(tp));
        const stats = getLanTempWebSessionStats(tp);
        const formatOk = tokens.length === 7 && tokens.every(t => /^[a-f0-9]{64}$/.test(t)) && new Set(tokens).size === 7;
        const oldestEvicted = consumeLanTempWebLoginToken(tp, tokens[0]) === false
            && consumeLanTempWebLoginToken(tp, tokens[1]) === false;
        const newestKept = consumeLanTempWebLoginToken(tp, tokens[6]) === true;
        const after = getLanTempWebSessionStats(tp);
        const ok = formatOk && oldestEvicted && newestKept
            && stats.activeLoginTokens === LAN_TEMP_WEB_LOGIN_TOKEN_MAX_ACTIVE
            && stats.maxLoginTokens === 5 && stats.loginTokenTtlMs === 10_000
            && after.activeLoginTokens === 4;
        rec("token_format_ttl_and_max_eviction", ok, {formatOk, oldestEvicted, newestKept, stats, after});
    } catch (e: any) {
        rec("token_format_ttl_and_max_eviction", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        tempWebSessionNowForTest = 6_000_000;
        const tp = makePlugin();
        const t1 = issueLanTempWebLoginToken(tp);
        const first = consumeLanTempWebLoginToken(tp, t1);
        const replay = consumeLanTempWebLoginToken(tp, t1);
        const tBefore = issueLanTempWebLoginToken(tp);
        tempWebSessionNowForTest += 9_999;
        const beforeExpiry = consumeLanTempWebLoginToken(tp, tBefore);
        const tAt = issueLanTempWebLoginToken(tp);
        tempWebSessionNowForTest += 10_000;
        const atExpiry = consumeLanTempWebLoginToken(tp, tAt);
        const tPin = issueLanTempWebLoginToken(tp);
        tp.config.lanTempReceivePin = "1357";
        const afterPinChange = consumeLanTempWebLoginToken(tp, tPin);
        tp.config.lanTempReceivePin = "2468";
        const tDis = issueLanTempWebLoginToken(tp);
        tp.config.lanTempWebShareEnabled = false;
        const afterDisable = consumeLanTempWebLoginToken(tp, tDis);
        const issueDisabled = issueLanTempWebLoginToken(tp) === "";
        const noPin = makePlugin({lanTempReceivePin: "", lanTempWebSharePin: ""});
        const issueNoPin = issueLanTempWebLoginToken(noPin) === "";
        const ok = /^[a-f0-9]{64}$/.test(t1) && first === true && replay === false
            && beforeExpiry === true && atExpiry === false && afterPinChange === false
            && afterDisable === false && issueDisabled && issueNoPin;
        rec("token_single_use_expiry_and_pin_binding", ok,
            {first, replay, beforeExpiry, atExpiry, afterPinChange, afterDisable, issueDisabled, issueNoPin});
    } catch (e: any) {
        rec("token_single_use_expiry_and_pin_binding", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        tempWebSessionNowForTest = 7_000_000;
        const tp = makePlugin();
        const base = "http://192.168.1.20:39099/?mode=download&keep=1#frag";
        const built = buildLanTempWebLoginUrl(base, "abc123");
        const builtUrl = built ? new URL(built) : null;
        const replaced = buildLanTempWebLoginUrl("http://127.0.0.1:39099/?token=old&mode=upload", "newtok");
        const replacedUrl = replaced ? new URL(replaced) : null;
        const firstLogin = createLanTempWebShareLoginUrl(tp, "http://127.0.0.1:39099/");
        const firstUrl = firstLogin ? new URL(firstLogin) : null;
        const secondLogin = createLanTempWebShareLoginUrl(tp, "http://127.0.0.1:39099/");
        const statsAfter = getLanTempWebSessionStats(tp);
        const noPinBase = "http://127.0.0.1:39099/?mode=upload";
        const noPinUrl = createLanTempWebShareLoginUrl(makePlugin({lanTempReceivePin: "", lanTempWebSharePin: ""}), noPinBase);
        const disabledUrl = createLanTempWebShareLoginUrl(makePlugin({lanTempWebShareEnabled: false}), noPinBase);
        const statsNoPin = getLanTempWebSessionStats(makePlugin({lanTempReceivePin: "", lanTempWebSharePin: ""}));
        const ok = !!builtUrl && builtUrl.searchParams.get("mode") === "download"
            && builtUrl.searchParams.get("keep") === "1" && builtUrl.searchParams.get("token") === "abc123"
            && builtUrl.hash === "#frag" && (built.match(/token=/g) || []).length === 1
            && buildLanTempWebLoginUrl("", "x") === "" && buildLanTempWebLoginUrl(base, "") === ""
            && !!replacedUrl && replacedUrl.searchParams.get("token") === "newtok" && replacedUrl.searchParams.get("mode") === "upload"
            && !replaced.includes("old")
            && !!firstUrl && /^[a-f0-9]{64}$/.test(firstUrl.searchParams.get("token") || "")
            && secondLogin !== firstLogin && statsAfter.activeLoginTokens === 2
            && noPinUrl === noPinBase && disabledUrl === noPinBase && statsNoPin.activeLoginTokens === 0;
        rec("login_url_appends_strips_token_and_requires_pin", ok,
            {built, replaced, firstLogin, secondLogin, noPinUrl, disabledUrl, statsAfter, statsNoPin});
    } catch (e: any) {
        rec("login_url_appends_strips_token_and_requires_pin", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        tempWebSessionNowForTest = 8_000_000;
        const tp = makePlugin();
        const badRes = makeRes();
        const badOk = applyLanTempWebLoginToken(tp, makeReq(), badRes, "bogus");
        const badStats = getLanTempWebSessionStats(tp);
        const tok1 = issueLanTempWebLoginToken(tp);
        const res1 = makeRes();
        const ok1 = applyLanTempWebLoginToken(tp, makeReq(), res1, tok1);
        const sc1 = setCookieText(res1);
        const pair1 = String(sc1.split(";")[0] || "");
        const stats1 = getLanTempWebSessionStats(tp);
        const authWithCookie = authorizeLanTempWebSharePin(tp, makeReq(pair1), makeRes(), "", "127.0.0.1");
        const tok2 = issueLanTempWebLoginToken(tp);
        const res2 = makeRes();
        const ok2 = applyLanTempWebLoginToken(tp, makeReq(pair1), res2, tok2);
        const stats2 = getLanTempWebSessionStats(tp);
        const replay = applyLanTempWebLoginToken(tp, makeReq(pair1), makeRes(), tok2);
        const tok3 = issueLanTempWebLoginToken(tp);
        const res3 = makeRes();
        const ok3 = applyLanTempWebLoginToken(tp, makeReq("", true), res3, tok3);
        const sc3 = setCookieText(res3);
        const ok = badOk === false && !setCookieText(badRes) && badStats.activeSessions === 0 && badStats.activeLoginTokens === 0
            && ok1 === true && /^[a-f0-9]{64}$/.test(pair1.split("=")[1] || "")
            && sc1.includes("Path=/") && sc1.includes("Max-Age=60") && sc1.includes("HttpOnly") && sc1.includes("SameSite=Lax")
            && stats1.activeSessions === 1 && stats1.activeLoginTokens === 0 && authWithCookie === null
            && ok2 === true && !setCookieText(res2) && stats2.activeSessions === 1
            && replay === false && ok3 === true && sc3.includes("; Secure");
        rec("session_cookie_issued_and_existing_session_reused", ok,
            {badOk, ok1, ok2, replay, ok3, sc1, sc3, stats1, stats2, authWithCookie});
    } catch (e: any) {
        rec("session_cookie_issued_and_existing_session_reused", false, String(e?.stack || e));
    }

    try {
        clearLanTempWebSessions();
        tempWebSessionNowForTest = 9_000_000;
        const tp = makePlugin();
        const t1 = issueLanTempWebLoginToken(tp);
        issueLanTempWebLoginToken(tp);
        const stats = getLanTempWebSessionStats(tp);
        clearLanTempWebSessions();
        const afterClear = getLanTempWebSessionStats(tp);
        const consumeAfterClear = consumeLanTempWebLoginToken(tp, t1);
        const noPin = makePlugin({lanTempReceivePin: "", lanTempWebSharePin: ""});
        const noPinStats = getLanTempWebSessionStats(noPin);
        const disabled = makePlugin({lanTempWebShareEnabled: false});
        const disabledStats = getLanTempWebSessionStats(disabled);
        const ok = stats.activeLoginTokens === 2 && stats.maxLoginTokens === 5 && stats.loginTokenTtlMs === 10_000
            && stats.cookieName === LAN_TEMP_WEB_SESSION_COOKIE && stats.path === "/" && stats.durationSec === 60
            && stats.webShareEnabled === true && stats.pinRequired === true
            && afterClear.activeLoginTokens === 0 && consumeAfterClear === false
            && noPinStats.activeLoginTokens === 0 && noPinStats.pinRequired === false
            && disabledStats.activeLoginTokens === 0 && disabledStats.webShareEnabled === false
            && issueLanTempWebLoginToken(disabled) === "";
        rec("stats_clear_disable_and_no_pin", ok, {stats, afterClear, consumeAfterClear, noPinStats, disabledStats});
    } catch (e: any) {
        rec("stats_clear_disable_and_no_pin", false, String(e?.stack || e));
    }

    const nativeReq = getNativeRequire();
    if (!nativeReq) {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        return {skipped: true, ok: checks.length === 5 && checks.every(c => c.pass), platform: isMobileFrontend() ? "mobile" : "desktop", checks};
    }

    let fs: any = null;
    let pathMod: any = null;
    let os: any = null;
    let http: any = null;
    let tmpDir = "";
    let server: any = null;
    try {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        fs = nativeReq("fs");
        pathMod = nativeReq("path");
        os = nativeReq("os");
        http = nativeReq("http");
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-weblogin0673-"));
        const recvDir = pathMod.join(tmpDir, "recv");
        fs.mkdirSync(recvDir, {recursive: true});
        const testPlugin = makePlugin({lanTempReceiveDir: recvDir});
        const sendJson = (res: any, status: number, obj: any): void => {
            if (!res || res.writableEnded || res.destroyed) return;
            try { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); } catch { /* 忽略 */ }
        };
        server = http.createServer((request: any, res: any) => {
            let u: URL;
            try { u = new URL(request.url || "/", "http://127.0.0.1"); } catch { res.statusCode = 400; res.end(); return; }
            void handleLocalSendRequest(testPlugin, request, res, u.pathname, u.searchParams, {json: sendJson}).catch((e: any) => {
                sendJson(res, 500, {error: String(e?.message || e)});
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => resolve());
        });
        const port = Number(server.address?.().port) || 0;
        const call = (method: string, pathName: string, headers: Record<string, string> = {}, body = ""): Promise<{status: number; headers: Record<string, string>; text: string}> => new Promise((resolve, reject) => {
            const hdrs: Record<string, string> = {"Content-Type": "application/json", "Content-Length": String(tempUtf8ByteLength(body)), ...headers};
            const r = http.request({host: "127.0.0.1", port, path: pathName, method, headers: hdrs}, (resp: any) => {
                const chunks: any[] = [];
                resp.on("data", (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
                resp.on("end", () => {
                    const buf = Buffer.concat(chunks);
                    const hdrOut: Record<string, string> = {};
                    for (const [k, v] of Object.entries(resp.headers || {})) hdrOut[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
                    resolve({status: Number(resp.statusCode) || 0, headers: hdrOut, text: buf.toString("utf8")});
                });
            });
            r.on("error", reject);
            r.end(body);
        });
        const prepare = "/api/localsend/v2/prepare-upload";
        const tok1 = issueLanTempWebLoginToken(testPlugin);
        const g1 = await call("GET", `/?mode=upload&keep=1&token=${tok1}`);
        const sc1 = String(g1.headers["set-cookie"] || "");
        const pair1 = String(sc1.split(";")[0] || "");
        const postWithCookie = await call("POST", prepare, {Cookie: pair1}, "{}");
        const postNoCookie = await call("POST", prepare, {}, "{}");
        const replay = await call("GET", `/?token=${tok1}`);
        const invalid = await call("GET", "/?mode=download&token=bogus");
        const tok2 = issueLanTempWebLoginToken(testPlugin);
        const existing = await call("GET", `/?token=${tok2}`, {Cookie: pair1});
        // LocalSend v2 /upload 的 token 是会话内上传令牌，不得被网页互传 magic token 重定向拦截。
        const uploadTokenReq = await call("POST", "/api/localsend/v2/upload?sessionId=s&fileId=f1&token=local-upload-token", {}, "");
        const stats = getLanTempWebSessionStats(testPlugin);
        const ok = g1.status === 307 && g1.headers["location"] === "/?mode=upload&keep=1"
            && !String(g1.headers["location"] || "").includes("token")
            && g1.headers["cache-control"] === "no-store" && g1.headers["referrer-policy"] === "no-referrer"
            && sc1.includes(`${LAN_TEMP_WEB_SESSION_COOKIE}=`) && sc1.includes("HttpOnly") && sc1.includes("SameSite=Lax")
            && sc1.includes("Path=/") && sc1.includes("Max-Age=60")
            && postWithCookie.status === 400 && postNoCookie.status === 401
            && replay.status === 307 && replay.headers["location"] === "/" && !String(replay.headers["set-cookie"] || "")
            && invalid.status === 307 && invalid.headers["location"] === "/?mode=download" && !String(invalid.headers["set-cookie"] || "")
            && existing.status === 307 && existing.headers["location"] === "/" && !String(existing.headers["set-cookie"] || "")
            && uploadTokenReq.status !== 307
            && stats.activeSessions === 1 && stats.activeLoginTokens === 0;
        rec("http_magic_token_redirect_cookie_roundtrip", ok, {
            g1: [g1.status, g1.headers["location"], sc1],
            postWithCookie: postWithCookie.status, postNoCookie: postNoCookie.status,
            replay: [replay.status, replay.headers["location"], replay.headers["set-cookie"] || ""],
            invalid: [invalid.status, invalid.headers["location"], invalid.headers["set-cookie"] || ""],
            existing: [existing.status, existing.headers["location"], existing.headers["set-cookie"] || ""],
            uploadTokenReq: uploadTokenReq.status,
            stats,
        });
    } catch (e: any) {
        rec("setup_failed", false, String(e?.stack || e));
    } finally {
        tempWebSessionNowForTest = null;
        clearLanTempWebSessions();
        resetLanTempPinFailures();
        try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
        try { server?.close?.(); } catch { /* 忽略 */ }
        try { if (tmpDir && fs) fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {
        skipped: false,
        ok: checks.length === 6 && checks.every(c => c.pass),
        platform: isMobileFrontend() ? "mobile" : "desktop",
        checks,
    };
}

/** 0.6.666 自检：网页互传 / LocalSend v2 独立 PIN（参考 LocalSend WebShareDownload.pin / setWebPin）与接收 PIN 隔离。 */
export function lanTempWebSharePin0666ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: pass === true, detail});
    };
    const cfg = (over: any = {}): any => ({
        config: {
            lanTempReceivePin: "1111",
            lanTempWebShareEnabled: true,
            lanTempWebSharePin: " 2222 ",
            ...over,
        },
    });
    try {
        resetLanTempPinFailures();
        const p = cfg();
        const pin = lanTempWebSharePin(p);
        const independent = lanTempWebShareHasIndependentPin(p);
        add("web_pin_priority_and_trim", pin === "2222" && independent === true, {pin, independent});
    } catch (e: any) {
        add("web_pin_priority_and_trim", false, String(e?.stack || e));
    }
    try {
        const blank = cfg({lanTempWebSharePin: "   "});
        const nil = cfg({lanTempWebSharePin: undefined});
        add("web_pin_fallback_receive",
            lanTempWebSharePin(blank) === "1111" && lanTempWebSharePin(nil) === "1111"
            && lanTempWebShareHasIndependentPin(blank) === false && lanTempWebShareHasIndependentPin(nil) === false,
            {blank: lanTempWebSharePin(blank), nil: lanTempWebSharePin(nil)});
    } catch (e: any) {
        add("web_pin_fallback_receive", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const disabled = cfg({lanTempWebShareEnabled: false});
        const pin = lanTempWebSharePin(disabled);
        const okReceive = verifyLanTempPin(disabled, "1111", "10.0.0.1", "web");
        const badCustom = verifyLanTempPin(disabled, "2222", "10.0.0.1", "web");
        add("web_pin_disabled_falls_back",
            pin === "1111" && lanTempWebShareHasIndependentPin(disabled) === false
            && okReceive === null && badCustom?.status === 401,
            {pin, okReceive, badCustom});
    } catch (e: any) {
        add("web_pin_disabled_falls_back", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const p = cfg();
        const okReceive = verifyLanTempPin(p, "1111", "10.0.0.2");
        const badReceive = verifyLanTempPin(p, "2222", "10.0.0.2");
        const okWeb = verifyLanTempPin(p, "2222", "10.0.0.3", "web");
        const badWeb = verifyLanTempPin(p, "1111", "10.0.0.3", "web");
        add("native_and_web_verify_separate",
            okReceive === null && badReceive?.status === 401
            && okWeb === null && badWeb?.status === 401,
            {okReceive, badReceive: badReceive?.status, okWeb, badWeb: badWeb?.status});
    } catch (e: any) {
        add("native_and_web_verify_separate", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const p = cfg({lanTempReceivePin: "", lanTempWebSharePin: "3333"});
        const receiveNoPin = verifyLanTempPin(p, "", "10.0.0.4");
        const webNoPin = verifyLanTempPin(p, "", "10.0.0.5", "web");
        const webWrong = verifyLanTempPin(p, "0000", "10.0.0.5", "web");
        const webRight = verifyLanTempPin(p, "3333", "10.0.0.5", "web");
        add("web_pin_without_receive_pin",
            lanTempWebSharePin(p) === "3333" && receiveNoPin === null
            && webNoPin?.status === 401 && webWrong?.status === 401 && webRight === null,
            {receiveNoPin, webNoPin: webNoPin?.status, webWrong: webWrong?.status, webRight});
    } catch (e: any) {
        add("web_pin_without_receive_pin", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const p = cfg({lanTempWebSharePin: "  " + "A".repeat(40) + "  "});
        const truncated = "A".repeat(32);
        const pin = lanTempWebSharePin(p);
        const ok = verifyLanTempPin(p, truncated, "10.0.0.6", "web");
        const wrong = verifyLanTempPin(p, "A".repeat(31), "10.0.0.6", "web");
        add("pin_max_length_truncated", pin === truncated && ok === null && wrong?.status === 401, {len: pin.length, ok, wrong: wrong?.status});
    } catch (e: any) {
        add("pin_max_length_truncated", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const p = cfg();
        const ip = "10.9.8.7";
        const wrongs = [verifyLanTempPin(p, "0000", ip, "web"), verifyLanTempPin(p, "0001", ip, "web"), verifyLanTempPin(p, "0002", ip, "web")];
        const lockedWeb = verifyLanTempPin(p, "2222", ip, "web");
        const nativeStillOk = verifyLanTempPin(p, "1111", ip);
        add("web_failure_counter_isolated",
            wrongs.every(r => r?.status === 401) && lockedWeb?.status === 429 && nativeStillOk === null,
            {wrongs: wrongs.map(r => r?.status), lockedWeb: lockedWeb?.status, nativeStillOk});
    } catch (e: any) {
        add("web_failure_counter_isolated", false, String(e?.stack || e));
    }
    try {
        resetLanTempPinFailures();
        const p = cfg();
        const okTexts = verifyLanTempPin(p, "2222", "10.9.8.8", "receive");
        const webMissing = verifyLanTempPin(p, "", "10.9.8.8", "web");
        const webWrong = verifyLanTempPin(p, "1111", "10.9.8.8", "web");
        resetLanTempPinFailures();
        const webAfterReset = verifyLanTempPin(p, "2222", "10.9.8.8", "web");
        add("web_error_messages_and_reset",
            okTexts?.status === 401 && okTexts?.error === "接收 PIN 错误"
            && webMissing?.status === 401 && webMissing?.error === "需要网页互传 PIN"
            && webWrong?.status === 401 && webWrong?.error === "网页互传 PIN 错误"
            && webAfterReset === null,
            {okTexts, webMissing, webWrong, webAfterReset});
    } catch (e: any) {
        add("web_error_messages_and_reset", false, String(e?.stack || e));
    }
    resetLanTempPinFailures();
    const failed = checks.filter(item => !item.pass).map(item => item.name);
    return {
        name: "lanTempWebSharePin0666",
        passed: failed.length === 0,
        total: checks.length,
        failed,
        checks,
    };
}

function hasLocalSendNativeHttp(): boolean {
    try { return !!getNativeRequire()?.("http"); } catch { return false; }
}

/** 与 LocalSend 客户端一致：先以本机自签证书（同时作客户端证书）完成 mTLS 握手，
 *  在发送任何 HTTP 字节前校验对端自签证书签名/有效期，并按发现公告的指纹 pin。 */
function openLocalSendTlsSocket(
    ep: LocalSendEndpointInfo,
    expectedFingerprint: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<{socket: any; fingerprint: string}> {
    const nodeReq = getNativeRequire();
    const tlsMod = nodeReq?.("tls");
    if (!tlsMod) return Promise.reject(new Error("第三方互传 HTTPS 需要思源桌面端"));
    const identity = getLocalSendIdentity((globalThis as any)?.syfePlugin);
    if (!identity) return Promise.reject(new Error("无法读取本机局域网互传 HTTPS 证书"));
    return new Promise((resolve, reject) => {
        let settled = false;
        let socket: any = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const onAbort = (): void => fail(localSendAbortError());
        const cleanup = (): void => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            signal?.removeEventListener("abort", onAbort);
        };
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            cleanup();
            fn();
        };
        const fail = (err: unknown): void => {
            finish(() => reject(err instanceof Error ? err : new Error(String(err))));
            try { socket?.destroy(); } catch { /* 忽略 */ }
        };
        if (signal?.aborted) {
            fail(localSendAbortError());
            return;
        }
        signal?.addEventListener("abort", onAbort, {once: true});
        timer = setTimeout(() => {
            const err: any = new Error("TLS 握手超时");
            err.name = "TimeoutError";
            fail(err);
        }, Math.max(300, timeoutMs));
        try {
            socket = tlsMod.connect({
                host: ep.dialHost,
                port: ep.port,
                key: identity.keyPem,
                cert: identity.certPem,
                rejectUnauthorized: false,
                minVersion: lanTempTlsMinVersion((globalThis as any)?.syfePlugin),
            });
        } catch (e) {
            fail(e);
            return;
        }
        socket.once("error", (e: any) => fail(e));
        socket.once("secureConnect", () => {
            if (settled) return;
            try {
                const peer = socket.getPeerCertificate?.(true);
                if (!peer?.raw) throw new Error("对方未提供 TLS 证书");
                const checked = verifyLocalSendSelfSignedCert(peer.raw);
                if (!checked.ok || !checked.fingerprint) throw new Error(`对方证书无效：${checked.error || "未知原因"}`);
                const verifiedFingerprint = checked.fingerprint;
                const expected = String(expectedFingerprint || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
                if (expected && expected !== verifiedFingerprint) throw new Error("对方证书指纹不匹配");
                finish(() => resolve({socket: socket, fingerprint: verifiedFingerprint}));
                // 交由 HTTP 客户端接管后保持一个空错误监听，避免延时错误触发未捕获异常
                socket.on("error", () => undefined);
            } catch (e) {
                fail(e);
            }
        });
    });
}

function localSendHostHeader(ep: LocalSendEndpointInfo): string {
    return `${ep.urlHostname.includes(":") ? `[${ep.urlHostname}]` : ep.urlHostname}:${ep.port}`;
}

/** 读取 Node HTTP 响应并限制字节数与截断（LocalSend 互传 JSON 响应共用）。 */
function collectBoundedNodeResponse(res: any, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : LAN_LOCALSEND_JSON_MAX_RESPONSE_BYTES;
        const rawLength = res?.headers?.["content-length"];
        const rawLengthText = String(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? "")).trim();
        const declaredNum = rawLengthText ? Number(rawLengthText) : NaN;
        const declared = Number.isSafeInteger(declaredNum) && declaredNum >= 0 ? declaredNum : -1;
        const limitErr = (): Error => new Error(`响应体过大（上限 ${Math.max(0, Math.round(limit / 1024))} KiB）`);
        if (declared > limit) {
            try { res.destroy(); } catch { /* 忽略 */ }
            reject(limitErr());
            return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        let ended = false;
        const fail = (e: Error): void => {
            if (settled) return;
            settled = true;
            try { res.destroy(); } catch { /* 忽略 */ }
            reject(e);
        };
        res.on("data", (c: Buffer) => {
            if (settled) return;
            const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
            total += chunk.length;
            if (total > limit) {
                fail(limitErr());
                return;
            }
            chunks.push(chunk);
        });
        res.on("end", () => {
            if (settled) return;
            settled = true;
            ended = true;
            if (declared >= 0 && total !== declared) {
                reject(new Error(`响应不完整：期望 ${declared} 字节，实际 ${total} 字节`));
                return;
            }
            resolve(Buffer.concat(chunks, total));
        });
        res.on("aborted", () => fail(new Error("响应被截断或连接中断")));
        res.on("error", (e: Error) => fail(e instanceof Error ? e : new Error(String(e))));
        res.on("close", () => {
            if (!settled && !ended) fail(new Error("响应被截断或连接中断"));
        });
    });
}

/** 无流式请求体的 LocalSend v2 HTTP(S) 请求（支持 AbortSignal；不经过 private 临时令牌）。 */
export async function localSendRawRequest(
    baseUrl: string,
    pathQuery: string,
    method: "GET" | "POST",
    headers: Record<string, string>,
    body: string | Uint8Array | null,
    timeoutMs: number,
    signal?: AbortSignal,
    expectedFingerprint?: string,
    opts?: {maxResponseBytes?: number},
): Promise<{status: number; bytes: Uint8Array; fingerprint?: string}> {
    const ep = localSendEndpointInfo(baseUrl);
    const reqMod = hasLocalSendNativeHttp() ? getNativeRequire()?.("http") : null;
    const logStartedAt = Date.now();
    const logPeer = `${ep.hostname.includes(":") ? `[${ep.hostname}]` : ep.hostname}:${ep.port}`;
    const recordRequestLog = (status: number, bytes: number, aborted = false): void => {
        try {
            recordLanHttpLog({
                direction: "out",
                source: "localsend",
                method,
                path: pathQuery,
                status,
                ms: Date.now() - logStartedAt,
                bytes,
                peer: logPeer,
                tls: ep.tls,
                aborted,
            });
        } catch { /* 日志失败不影响请求 */ }
    };
    if (!reqMod) {
        if (ep.scoped) throw new Error("IPv6 链路本地作用域地址需要思源桌面端直连支持");
        if (ep.tls) throw new Error(LOCALSEND_MOBILE_HTTPS_UNSUPPORTED);
        if (signal?.aborted) throw localSendAbortError();
        const mobileHeaders = withLanOutgoingHeaders(headers, {close: false});
        if (body !== null) delete mobileHeaders["Content-Length"];
        let resp: {status: number; bytes: ArrayBuffer};
        try {
            resp = await localHttp(ep.baseUrl + pathQuery, method, mobileHeaders, body, timeoutMs, {
                maxResponseBytes: opts?.maxResponseBytes ?? LAN_LOCALSEND_JSON_MAX_RESPONSE_BYTES,
                signal,
            });
        } catch (e) {
            const aborted = signal?.aborted === true || String((e as any)?.name || "") === "AbortError";
            recordRequestLog(0, 0, aborted);
            if (!aborted) {
                recordLanDeviceOutbound({
                    baseUrl,
                    protocol: "http",
                    host: ep.hostname,
                    port: ep.port,
                    fingerprint: expectedFingerprint || "",
                    ok: false,
                    error: redactLanTempHttpErrorText((e as Error)?.message || e),
                });
            }
            if (signal?.aborted) throw localSendAbortError();
            throw e instanceof Error ? e : new Error(String(e));
        }
        const bytes = new Uint8Array(resp.bytes);
        recordRequestLog(resp.status, bytes.length);
        recordLanDeviceOutbound({
            baseUrl,
            protocol: "http",
            host: ep.hostname,
            port: ep.port,
            fingerprint: expectedFingerprint || "",
            ok: true,
        });
        return {status: resp.status, bytes};
    }
    const payload = body == null ? null : (typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body));
    const reqHeaders: Record<string, string | number> = {...withLanOutgoingHeaders(headers, {close: true})};
    if (payload) reqHeaders["Content-Length"] = payload.length;
    else if (method === "POST") reqHeaders["Content-Length"] = 0;
    let tlsSocket: any = null;
    let tlsFingerprint = "";
    if (ep.tls) {
        try {
            const connectTimeoutMs = expectedFingerprint
                ? Math.min(Math.max(300, timeoutMs), LOCALSEND_PINNED_CONNECT_TIMEOUT_MS)
                : Math.min(Math.max(300, timeoutMs), 12000);
            const opened = await openLocalSendTlsSocket(ep, expectedFingerprint, connectTimeoutMs, signal);
            tlsSocket = opened.socket;
            tlsFingerprint = opened.fingerprint;
        } catch (e) {
            recordRequestLog(0, 0, signal?.aborted === true);
            if (!signal?.aborted) {
                recordLanDeviceOutbound({
                    baseUrl,
                    protocol: "https",
                    host: ep.hostname,
                    port: ep.port,
                    fingerprint: expectedFingerprint || "",
                    ok: false,
                    error: redactLanTempHttpErrorText((e as Error)?.message || e),
                });
            }
            throw e;
        }
        if (signal?.aborted) {
            try { tlsSocket.destroy(); } catch { /* 忽略 */ }
            recordRequestLog(0, 0, true);
            throw localSendAbortError();
        }
    }
    return await new Promise((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let req: any = null;
        const destroyTls = (): void => {
            if (!tlsSocket) return;
            try { tlsSocket.destroy(); } catch { /* 忽略 */ }
        };
        const cleanup = (): void => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            signal?.removeEventListener("abort", onAbort);
        };
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            cleanup();
            fn();
        };
        const onAbort = (): void => {
            finish(() => reject(localSendAbortError()));
            try { req?.destroy(); } catch { /* 忽略 */ }
            destroyTls();
        };
        try {
            const options: any = {
                host: ep.dialHost,
                port: ep.port,
                path: pathQuery,
                method,
                headers: {...reqHeaders, Host: localSendHostHeader(ep), Connection: "close"},
            };
            if (ep.tls) options.createConnection = () => tlsSocket;
            req = reqMod.request(options, (res: any) => {
                const status = Number(res.statusCode) || 0;
                collectBoundedNodeResponse(res, opts?.maxResponseBytes ?? LAN_LOCALSEND_JSON_MAX_RESPONSE_BYTES).then((bytes) => {
                    const out: {status: number; bytes: Buffer; fingerprint?: string} = {status, bytes};
                    if (ep.tls) out.fingerprint = tlsFingerprint;
                    recordRequestLog(out.status, out.bytes.length);
                    recordLanDeviceOutbound({
                        baseUrl,
                        protocol: ep.tls ? "https" : "http",
                        host: ep.hostname,
                        port: ep.port,
                        fingerprint: expectedFingerprint || tlsFingerprint || "",
                        ok: true,
                    });
                    finish(() => resolve(out));
                    destroyTls();
                }, (e: Error) => {
                    if (settled) return;
                    recordRequestLog(status, 0);
                    recordLanDeviceOutbound({
                        baseUrl,
                        protocol: ep.tls ? "https" : "http",
                        host: ep.hostname,
                        port: ep.port,
                        fingerprint: expectedFingerprint || tlsFingerprint || "",
                        ok: false,
                        error: redactLanTempHttpErrorText(e?.message || e),
                    });
                    finish(() => reject(e instanceof Error ? e : new Error(String(e))));
                    destroyTls();
                });
            });
        } catch (e) {
            recordRequestLog(0, 0, signal?.aborted === true);
            destroyTls();
            reject(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        req.on("error", (e: Error) => {
            if (settled) return;
            recordRequestLog(0, 0, signal?.aborted === true);
            if (signal?.aborted) finish(() => reject(localSendAbortError()));
            else {
                recordLanDeviceOutbound({
                    baseUrl,
                    protocol: ep.tls ? "https" : "http",
                    host: ep.hostname,
                    port: ep.port,
                    fingerprint: expectedFingerprint || tlsFingerprint || "",
                    ok: false,
                    error: redactLanTempHttpErrorText(e?.message || e),
                });
                finish(() => reject(e));
            }
            destroyTls();
        });
        timer = setTimeout(() => {
            recordRequestLog(0, 0);
            recordLanDeviceOutbound({
                baseUrl,
                protocol: ep.tls ? "https" : "http",
                host: ep.hostname,
                port: ep.port,
                fingerprint: expectedFingerprint || tlsFingerprint || "",
                ok: false,
                error: "请求超时",
            });
            finish(() => {
                const err: any = new Error("请求超时");
                err.name = "TimeoutError";
                reject(err);
            });
            try { req.destroy(); } catch { /* 忽略 */ }
            destroyTls();
        }, Math.max(300, timeoutMs));
        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener("abort", onAbort, {once: true});
        }
        try {
            if (payload && payload.length > 0) req.write(payload);
            req.end();
        } catch (e) {
            finish(() => reject(e instanceof Error ? e : new Error(String(e))));
            destroyTls();
        }
    });
}

/** 流式上传文件到 LocalSend v2 upload 端点：按 4MB 读取、应用全局限速，不把整文件读进内存。 */
async function localSendUploadFile(
    baseUrl: string,
    pathQuery: string,
    absPath: string,
    size: number,
    opts: {signal?: AbortSignal; onBytes?: (n: number) => void; expectedFingerprint?: string; label?: string; timeoutMs?: number},
): Promise<{status: number; bytes: Buffer}> {
    const ep = localSendEndpointInfo(baseUrl);
    const reqMod = getNativeRequire()?.("http");
    if (!reqMod) throw new Error("第三方互传 v2 直连发送需要思源桌面端");
    const {fs} = readNodeFs();
    const label = String(opts.label || absPath);
    // 参考 LocalSend 5db88c63：发送时源文件不可读/已消失必须报真实错误，绝不能把空内容当作完整文件上传。
    await assertTempDiskSourceReadableAsync(fs, absPath, size, label, opts.signal);
    const signal = opts.signal;
    let tlsSocket: any = null;
    if (ep.tls) {
        try {
            const connectTimeoutMs = opts.expectedFingerprint
                ? Math.min(12000, LOCALSEND_PINNED_CONNECT_TIMEOUT_MS)
                : 12000;
            const opened = await openLocalSendTlsSocket(ep, opts.expectedFingerprint, connectTimeoutMs, signal);
            tlsSocket = opened.socket;
        } catch (e) {
            if (!signal?.aborted) {
                recordLanDeviceOutbound({
                    baseUrl,
                    protocol: "https",
                    host: ep.hostname,
                    port: ep.port,
                    fingerprint: opts.expectedFingerprint || "",
                    ok: false,
                    error: redactLanTempHttpErrorText((e as Error)?.message || e),
                });
            }
            throw e;
        }
        if (signal?.aborted) {
            try { tlsSocket.destroy(); } catch { /* 忽略 */ }
            throw localSendAbortError();
        }
    }
    const timeoutMs = Math.max(50, Math.floor(Number(opts.timeoutMs) || LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS));
    const timeoutLabel = timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} 秒` : `${timeoutMs} 毫秒`;
    return await new Promise((resolve, reject) => {
        let settled = false;
        let req: any = null;
        let stopUpload: () => void = () => { /* 忽略 */ };
        const uploadStopped = new Promise<void>(resolveStop => { stopUpload = resolveStop; });
        const destroyTls = (): void => {
            if (!tlsSocket) return;
            try { tlsSocket.destroy(); } catch { /* 忽略 */ }
        };
        const cleanup = (): void => {
            signal?.removeEventListener("abort", onAbort);
        };
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            cleanup();
            try { stopUpload(); } catch { /* 忽略 */ }
            fn();
        };
        const recordUploadFailure = (message: string): void => {
            recordLanDeviceOutbound({
                baseUrl,
                protocol: ep.tls ? "https" : "http",
                host: ep.hostname,
                port: ep.port,
                fingerprint: opts.expectedFingerprint || "",
                ok: false,
                error: redactLanTempHttpErrorText(message),
            });
        };
        const onAbort = (): void => {
            finish(() => reject(localSendAbortError()));
            try { req?.destroy(); } catch { /* 忽略 */ }
            destroyTls();
        };
        const onTimeout = (): void => {
            if (settled) return;
            const err = new Error(`上传请求超时（${timeoutLabel}无响应）`);
            recordUploadFailure(err.message);
            finish(() => reject(err));
            try { req?.destroy(); } catch { /* 忽略 */ }
            destroyTls();
        };
        try {
            const headers: Record<string, string> = withLanOutgoingHeaders({
                "Content-Type": "application/octet-stream",
                "Content-Length": String(Math.max(0, size)),
                Host: localSendHostHeader(ep),
            }, {close: true});
            const options: any = {
                host: ep.dialHost,
                port: ep.port,
                path: pathQuery,
                method: "POST",
                headers,
            };
            if (ep.tls) options.createConnection = () => tlsSocket;
            req = reqMod.request(options, (res: any) => {
                const status = Number(res.statusCode) || 0;
                collectBoundedNodeResponse(res, LAN_LOCALSEND_UPLOAD_MAX_RESPONSE_BYTES).then((bytes) => {
                    recordLanDeviceOutbound({
                        baseUrl,
                        protocol: ep.tls ? "https" : "http",
                        host: ep.hostname,
                        port: ep.port,
                        fingerprint: opts.expectedFingerprint || "",
                        ok: true,
                    });
                    finish(() => resolve({status, bytes}));
                    // 对端可能在上传正文未发完时就返回 403/409/422：响应收完立即释放请求并停掉发送循环。
                    try { req?.destroy(); } catch { /* 忽略 */ }
                    destroyTls();
                }, (e: Error) => {
                    if (settled) return;
                    recordUploadFailure(String((e as any)?.message || e));
                    finish(() => reject(e instanceof Error ? e : new Error(String(e))));
                    try { req?.destroy(); } catch { /* 忽略 */ }
                    destroyTls();
                });
            });
        } catch (e) {
            destroyTls();
            reject(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        req.setTimeout(timeoutMs);
        req.on("timeout", onTimeout);
        req.on("error", (e: Error) => {
            // 已正常完成响应后主动 destroy 请求/连接可能补发 error，不能让迟到事件把成功覆盖成失败。
            if (settled) return;
            if (signal?.aborted) finish(() => reject(localSendAbortError()));
            else {
                recordUploadFailure(String((e as any)?.message || e));
                finish(() => reject(e));
            }
            destroyTls();
        });
        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener("abort", onAbort, {once: true});
        }
        void (async () => {
            try {
                const sendPlugin = (globalThis as any)?.syfePlugin;
                if (size <= 0) {
                    if (!settled) req.end();
                    return;
                }
                let offset = 0;
                while (offset < size) {
                    checkAbort(signal);
                    if (settled) return;
                    const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
                    await throttleTempBytes(sendPlugin, "send", length, signal, baseUrl);
                    checkAbort(signal);
                    if (settled) return;
                    const chunk = await readFileChunkAsync(fs, absPath, offset, length, label, signal);
                    // 响应已返回或已取消时不再继续读盘/写入；Promise.race 也用于唤醒卡在背压里的 write 回调。
                    await Promise.race([
                        new Promise<void>((resolveWrite, rejectWrite) => {
                            if (settled) {
                                resolveWrite();
                                return;
                            }
                            if (signal?.aborted) {
                                rejectWrite(localSendAbortError());
                                return;
                            }
                            try {
                                req.write(chunk, (werr?: Error | null) => {
                                    if (werr) rejectWrite(werr);
                                    else resolveWrite();
                                });
                            } catch (e) {
                                rejectWrite(e instanceof Error ? e : new Error(String(e)));
                            }
                        }),
                        uploadStopped,
                    ]);
                    if (settled) return;
                    offset += length;
                    try { opts.onBytes?.(length); } catch { /* 忽略进度回调异常 */ }
                }
                if (!settled) req.end();
            } catch (e) {
                if (settled) return;
                try { req.destroy(); } catch { /* 忽略 */ }
                destroyTls();
                finish(() => reject(e instanceof Error ? e : new Error(String(e))));
            }
        })();
    });
}

/** 读取内存/共享目录源文件为单块字节（移动端经内核代理上传 LocalSend v2 单文件时使用）。 */
async function localSendReadEntryBytes(
    entry: TempSendScanEntry,
    signal?: AbortSignal,
    onBytes?: (n: number) => void,
): Promise<Uint8Array> {
    const size = Math.max(0, Number(entry.size) || 0);
    if (entry.bytes) {
        if (entry.bytes.length !== size) throw new Error(`读取源文件失败：${entry.rel}（大小不一致）`);
        return entry.bytes;
    }
    if (!hasLocalSendNativeHttp() && size > LOCALSEND_MOBILE_SINGLE_FILE_MAX_BYTES) {
        throw new Error(`移动端第三方互传暂不支持超过 64 MB 的单文件（${entry.rel}）；请使用思源设备间临时传送或桌面端`);
    }
    const out = new Uint8Array(size);
    let offset = 0;
    if (isSharedStoragePath(entry.absPath)) {
        while (offset < size) {
            checkAbort(signal);
            const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
            let part: any;
            try {
                part = await sharedReadRange(entry.absPath, offset, length);
            } catch (e) {
                throw tempReadableFileError(entry.rel, e);
            }
            if (!part?.bytes || part.bytes.length !== length) {
                throw tempReadableFileError(entry.rel, new Error(`读取共享文件夹内容不足（期望 ${length} 字节，实际 ${part?.bytes?.length || 0} 字节）`));
            }
            out.set(part.bytes, offset);
            offset += part.bytes.length;
            try { onBytes?.(offset); } catch { /* 忽略 */ }
        }
        return out;
    }
    const {fs} = readNodeFs();
    while (offset < size) {
        checkAbort(signal);
        const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
        const chunk = await readFileChunkAsync(fs, entry.absPath, offset, length, entry.rel, signal);
        out.set(chunk, offset);
        offset += chunk.length;
        try { onBytes?.(offset); } catch { /* 忽略 */ }
    }
    return out;
}

/** 上传单个 LocalSend v2 文件：桌面磁盘文件继续流式直连；移动端 shared:// 与内存虚拟文件经内核代理二进制上传。 */
async function localSendUploadEntry(
    baseUrl: string,
    pathQuery: string,
    entry: TempSendScanEntry,
    opts: {signal?: AbortSignal; onBytes?: (n: number) => void; expectedFingerprint?: string; label?: string; timeoutMs?: number},
): Promise<{status: number; bytes: Uint8Array}> {
    const ep = localSendEndpointInfo(baseUrl);
    await assertTempSendEntryReadable(entry, opts.signal);
    if (hasLocalSendNativeHttp() && !entry.bytes && !isSharedStoragePath(entry.absPath)) {
        const resp = await localSendUploadFile(baseUrl, pathQuery, entry.absPath, entry.size, opts);
        return {status: resp.status, bytes: resp.bytes};
    }
    if (ep.tls) throw new Error(LOCALSEND_MOBILE_HTTPS_UNSUPPORTED);
    const sendPlugin = (globalThis as any)?.syfePlugin;
    await throttleTempBytes(sendPlugin, "send", entry.size, opts.signal, baseUrl);
    checkAbort(opts.signal);
    const bytes = await localSendReadEntryBytes(entry, opts.signal);
    if (bytes.length !== entry.size) throw new Error(`读取源文件失败：${entry.rel}（大小不一致）`);
    try { opts.onBytes?.(0); } catch { /* 忽略 */ }
    const resp = await localSendRawRequest(baseUrl, pathQuery, "POST", {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.size),
    }, bytes, 120000, opts.signal, opts.expectedFingerprint, {maxResponseBytes: LAN_LOCALSEND_UPLOAD_MAX_RESPONSE_BYTES});
    try { opts.onBytes?.(entry.size); } catch { /* 忽略 */ }
    return resp;
}

function localSendHttpError(phase: "ping" | "prepare" | "upload" | "download", status: number, bytes: Uint8Array): any {
    const data = localSendParseJson(bytes);
    const detail = redactLanTempHttpErrorText(String(data?.error || data?.message || "").trim());
    const err: any = new Error("请求失败");
    err.status = status;
    err.data = data;
    if (phase === "download") {
        if (status === 401) {
            err.message = "对方需要接收 PIN 或 PIN 不正确";
            err.data = {...(data || {}), pinRequired: true};
            return err;
        }
        if (status === 403) {
            const notStarted = /not initialized|web download/i.test(detail);
            err.message = notStarted ? "对方当前未开启共享下载" : `下载请求被拒绝${detail ? `（${detail}）` : ""}`;
            err.data = {...(data || {}), rejected: true};
            return err;
        }
        if (status === 404) {
            err.message = "共享文件不存在或下载会话已失效";
            return err;
        }
        if (status === 429) {
            err.message = "PIN 尝试次数过多，请稍后再试";
            err.data = {...(data || {}), pinRequired: true};
            return err;
        }
        err.message = `下载失败: HTTP ${status}${detail ? " " + detail : ""}`;
        return err;
    }
    if (phase === "prepare") {
        if (status === 401) {
            err.message = "对方需要接收 PIN 或 PIN 不正确";
            err.data = {...(data || {}), pinRequired: true};
            return err;
        }
        if (status === 403) {
            err.message = `对方拒绝了接收${detail && detail !== "Rejected" ? `（${detail}）` : ""}`;
            err.data = {...(data || {}), rejected: true};
            return err;
        }
        if (status === 409) {
            err.message = "对方正在接收其他传送会话，请稍后再试";
            return err;
        }
        if (status === 429) {
            err.message = "PIN 尝试次数过多，请稍后再试";
            err.data = {...(data || {}), pinRequired: true};
            return err;
        }
        err.message = `发送请求失败: HTTP ${status}${detail ? " " + detail : ""}`;
        return err;
    }
    if (phase === "upload") {
        if (status === 422) {
            err.message = "文件校验失败（对端 SHA-256 校验不匹配）";
            return err;
        }
        if (status === 403) {
            err.message = "上传令牌无效或会话已取消";
            return err;
        }
        if (status === 409) {
            err.message = "对方正在接收其他传送会话，文件上传被阻塞";
            return err;
        }
        err.message = `上传失败: HTTP ${status}${detail ? " " + detail : ""}`;
        return err;
    }
    err.message = `连接失败: HTTP ${status}${detail ? " " + detail : ""}`;
    return err;
}

/** 已保存的收藏/最近设备指纹与地址上实际应答设备不一致时的统一提示（参考 LocalSend 179ac170）。 */
export const LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE = "设备指纹不匹配：目标地址上的设备不是已保存的收藏或最近设备";

/** 规范化 LocalSend 指纹：仅保留十六进制字符并转大写（忽略分隔符、大小写差异）。 */
export function normalizeLanLocalSendFingerprint(raw: unknown): string {
    return String(raw || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
}

/** 选择已保存/已发现 LocalSend 设备应固定的指纹：HTTPS 优先发现通道/证书指纹，HTTP 保留保存或声明的指纹（参考 179ac170：无加密时声明指纹是唯一可比较依据）。 */
export function resolveLanLocalSendPinnedFingerprint(input: {
    localSend: boolean;
    tls: boolean;
    fallbackFingerprint?: string;
    channelFingerprint?: string;
}): string | undefined {
    if (!input?.localSend) return undefined;
    const raw = input.tls
        ? String(input.channelFingerprint || input.fallbackFingerprint || "")
        : String(input.fallbackFingerprint || "");
    return normalizeLanLocalSendFingerprint(raw) || undefined;
}

/** 校验已知设备期望指纹；期望为空表示首次手动连接（信任首次使用），非空时必须与对端实际指纹一致。 */
export function assertLanLocalSendExpectedFingerprint(expected: unknown, actual: unknown): void {
    const want = normalizeLanLocalSendFingerprint(expected);
    if (!want) return;
    const got = normalizeLanLocalSendFingerprint(actual);
    if (!got || got !== want) {
        const err: any = new Error(LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE);
        err.fingerprintMismatch = true;
        throw err;
    }
}

/** 探测 LocalSend v2 接收端信息（GET /api/localsend/v2/info；http/https 均可）；expectedFingerprint 非空时 HTTPS 固定证书、HTTP 核对响应声明指纹。 */
export async function lanTempLocalSendPing(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const expected = normalizeLanLocalSendFingerprint(expectedFingerprint) || undefined;
    let resp: {status: number; bytes: Uint8Array; fingerprint?: string};
    try {
        resp = await localSendRawRequest(base, "/api/localsend/v2/info", "GET", {Accept: "application/json"}, null, timeoutMs, signal, expected);
    } catch (e) {
        const err = e as Error;
        throw new Error(`无法连接 ${redactLanTempHttpErrorText(base)}: ${redactLanTempHttpErrorText(err?.message || err)}`);
    }
    if (resp.status < 200 || resp.status >= 300) throw localSendHttpError("ping", resp.status, resp.bytes);
    const data = localSendParseJson(resp.bytes);
    if (!data || typeof data !== "object" || !data.alias) {
        throw new Error("目标不是第三方互传 v2 接收端（info 接口无有效响应）");
    }
    const fingerprint = ep.tls ? String(resp.fingerprint || data.fingerprint || "") : String(data.fingerprint || "");
    assertLanLocalSendExpectedFingerprint(expected, fingerprint);
    return {
        ok: true,
        protocol: "localsend",
        name: String(data.alias || "局域网互传设备"),
        fingerprint,
        version: String(data.version || ""),
        deviceModel: String(data.deviceModel || ""),
        deviceType: String(data.deviceType || ""),
        download: data.download === true,
        tls: ep.tls,
        baseUrl: base,
    };
}

/** 构造本机作为 LocalSend 客户端时上报/注册的 DeviceInfo（与发送 prepare-upload 的 info 同源）。 */
function localSendOwnRegisterPayload(plugin?: any): Record<string, any> {
    const pl = plugin || (globalThis as any)?.syfePlugin;
    const httpsEndpoint = getLocalSendHttpsEndpoint();
    const identity = httpsEndpoint.port > 0 ? getLocalSendIdentity(pl) : null;
    return {
        alias: lanDeviceDisplayName(pl),
        version: LOCALSEND_PROTOCOL_VERSION,
        deviceModel: lanDeviceModel(pl),
        deviceType: lanDeviceType(pl),
        fingerprint: identity?.fingerprint || lanLocalDeviceId(),
        port: identity ? httpsEndpoint.port : Math.max(1, Number(configOf(pl)?.lanSyncPort) || 39099),
        protocol: identity ? "https" : "http",
        download: isLanTempDownloadShareActive(),
    };
}

/** 参考 LocalSend discovery::probe / client.register：POST /api/localsend/v2/register 登记并确认对端设备身份。
 *  HTTPS 以 mTLS 握手校验后的对端证书指纹为身份，HTTP 取响应体 fingerprint。 */
export async function lanTempLocalSendRegister(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const expected = normalizeLanLocalSendFingerprint(expectedFingerprint) || undefined;
    const body = JSON.stringify(localSendOwnRegisterPayload());
    let resp: {status: number; bytes: Uint8Array; fingerprint?: string};
    try {
        resp = await localSendRawRequest(base, "/api/localsend/v2/register", "POST", {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }, body, timeoutMs, signal, expected);
    } catch (e) {
        const err = e as Error;
        throw new Error(`无法连接 ${redactLanTempHttpErrorText(base)}: ${redactLanTempHttpErrorText(err?.message || err)}`);
    }
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        const err: any = localSendHttpError("ping", resp.status, resp.bytes);
        err.status = resp.status;
        throw err;
    }
    if (resp.status < 200 || resp.status >= 300) throw localSendHttpError("ping", resp.status, resp.bytes);
    const data = localSendParseJson(resp.bytes);
    if (!data || typeof data !== "object" || !data.alias) {
        throw new Error("目标不是第三方互传 v2 接收端（register 接口无有效响应）");
    }
    const fingerprint = ep.tls ? String(resp.fingerprint || data.fingerprint || "") : String(data.fingerprint || "");
    assertLanLocalSendExpectedFingerprint(expected, fingerprint);
    return {
        ok: true,
        protocol: "localsend",
        name: String(data.alias || "局域网互传设备"),
        address: ep.hostname,
        port: ep.port,
        fingerprint,
        version: String(data.version || ""),
        deviceModel: String(data.deviceModel || ""),
        deviceType: String(data.deviceType || ""),
        download: data.download === true,
        tls: ep.tls,
        baseUrl: base,
    };
}

/** 参考 LocalSend v3/client.rs nonce：生成 32 字节随机数 POST /api/localsend/v3/nonce，
 *  校验对端返回的 16~128 字节 base64 随机数，并把双方随机数记入本地 v3 缓存。 */
export async function lanTempLocalSendV3Nonce(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const generated = generateLocalSendV3Nonce();
    let resp: {status: number; bytes: Uint8Array; fingerprint?: string};
    try {
        resp = await localSendRawRequest(base, "/api/localsend/v3/nonce", "POST", {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }, JSON.stringify({nonce: generated.nonce}), timeoutMs, signal, expectedFingerprint);
    } catch (e) {
        const err = e as Error;
        throw new Error(`无法连接 ${redactLanTempHttpErrorText(base)}: ${redactLanTempHttpErrorText(err?.message || err)}`);
    }
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        const err: any = localSendHttpError("ping", resp.status, resp.bytes);
        err.status = resp.status;
        throw err;
    }
    if (resp.status < 200 || resp.status >= 300) throw localSendHttpError("ping", resp.status, resp.bytes);
    const data = localSendParseJson(resp.bytes);
    const decoded = decodeLocalSendV3Nonce(data?.nonce);
    if (!decoded.ok) throw new Error(`对端 v3 nonce 无效：${decoded.error}`);
    const fingerprint = ep.tls ? String(resp.fingerprint || expectedFingerprint || "") : "";
    const now = Date.now();
    const key = `client:${fingerprint ? `cert:${fingerprint}` : `${ep.hostname}:${ep.port}`}`;
    localSendV3CachePut(localSendV3NonceState.received, key, {nonce: decoded.nonce, bytes: decoded.bytes, at: now});
    localSendV3CachePut(localSendV3NonceState.generated, key, {nonce: generated.nonce, bytes: generated.bytes, at: now});
    localSendV3NonceState.lastReceivedBytes = decoded.bytes;
    localSendV3NonceState.lastGeneratedBytes = generated.bytes;
    return {
        ok: true,
        protocol: "localsend",
        protocolVersion: "v3",
        baseUrl: base,
        tls: ep.tls,
        fingerprint,
        nonce: decoded.nonce,
        generatedNonceBytes: generated.bytes,
        receivedNonceBytes: decoded.bytes,
    };
}

/** 参考 LocalSend v3/client.rs register：POST /api/localsend/v3/register（token / hasWebInterface 字段映射）。 */
export async function lanTempLocalSendV3Register(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const expected = normalizeLanLocalSendFingerprint(expectedFingerprint) || undefined;
    const own = localSendOwnRegisterPayload();
    const payload: Record<string, any> = {
        alias: own.alias,
        version: own.version,
        token: String(own.fingerprint || ""),
        port: Number(own.port) || LOCALSEND_DEFAULT_PORT,
        protocol: own.protocol === "https" ? "https" : "http",
    };
    if (own.deviceModel) payload.deviceModel = own.deviceModel;
    if (own.deviceType) payload.deviceType = own.deviceType;
    if (own.download === true) payload.hasWebInterface = true;
    let resp: {status: number; bytes: Uint8Array; fingerprint?: string};
    try {
        resp = await localSendRawRequest(base, "/api/localsend/v3/register", "POST", {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }, JSON.stringify(payload), timeoutMs, signal, expected);
    } catch (e) {
        const err = e as Error;
        throw new Error(`无法连接 ${redactLanTempHttpErrorText(base)}: ${redactLanTempHttpErrorText(err?.message || err)}`);
    }
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) {
        const err: any = localSendHttpError("ping", resp.status, resp.bytes);
        err.status = resp.status;
        throw err;
    }
    if (resp.status < 200 || resp.status >= 300) throw localSendHttpError("ping", resp.status, resp.bytes);
    const data = localSendParseJson(resp.bytes);
    if (!data || typeof data !== "object" || !data.alias) {
        throw new Error("目标不是第三方互传 v3 接收端（register 接口无有效响应）");
    }
    const fingerprint = ep.tls ? String(resp.fingerprint || data.token || "") : String(data.token || "");
    assertLanLocalSendExpectedFingerprint(expected, fingerprint);
    return {
        ok: true,
        protocol: "localsend",
        protocolVersion: "v3",
        name: String(data.alias || "局域网互传设备"),
        address: ep.hostname,
        port: ep.port,
        fingerprint,
        version: String(data.version || ""),
        deviceModel: String(data.deviceModel || ""),
        deviceType: String(data.deviceType || ""),
        download: data.hasWebInterface === true || data.download === true,
        tls: ep.tls,
        baseUrl: base,
    };
}

/** 第三方互传 v3 握手探测：先 nonce 交换再 register（v2 端点不可用时使用）；expectedFingerprint 用于 HTTPS 证书固定。 */
export async function lanTempLocalSendV3Probe(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    await lanTempLocalSendV3Nonce(baseUrl, timeoutMs, signal, expectedFingerprint);
    return await lanTempLocalSendV3Register(baseUrl, timeoutMs, signal, expectedFingerprint);
}

/** 参考 LocalSend DEFAULT_DISCOVERY_TIMEOUT：公告应答 register 探测单请求超时 500ms。 */
export const LAN_LOCALSEND_ANNOUNCEMENT_PROBE_TIMEOUT_MS = 500;

export interface LanLocalSendAnnouncementProbeOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
    probeRegister?: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>;
    probeV3?: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>;
    observe?: (probe: {name?: string; address?: string; port?: number; tls?: boolean; fingerprint?: string; version?: string; deviceModel?: string; download?: boolean}) => LanPeer | null;
    recordFailure?: (peer: LanPeer, error: string) => void;
    log?: (line: string) => void;
    isConfirmed?: (peer: LanPeer) => boolean;
    skipDedupe?: boolean;
}

export interface LanLocalSendAnnouncementProbeResult {
    ok: boolean;
    unreachable: boolean;
    loggedUnreachable: boolean;
    peer?: LanPeer | null;
    error?: string;
    skipped?: string;
}

/** LocalSend 调试日志格式（参考 nearby_devices_provider_test）：[DISCOVER] alias (ip, model: model)。 */
export function formatLanLocalSendDiscoveryDebugLine(peer: Pick<LanPeer, "name" | "address" | "deviceModel">): string {
    const model = String(peer?.deviceModel || "").trim();
    return `[DISCOVER] ${String(peer?.name || "局域网互传设备")} (${String(peer?.address || "")}${model ? `, model: ${model}` : ""})`;
}

/** LocalSend 不可达诊断格式：[UNREACHABLE] alias (ip:port): error。 */
export function formatLanLocalSendUnreachableDebugLine(peer: Pick<LanPeer, "name" | "address" | "port">, error: unknown): string {
    const port = Math.max(0, Math.round(Number(peer?.port) || 0));
    const message = redactLanTempHttpErrorText(String((error as any)?.message || error || "未知错误"));
    return `[UNREACHABLE] ${String(peer?.name || "局域网互传设备")} (${String(peer?.address || "")}:${port}): ${message}`;
}

/** 参考 ClientError::is_unreachable：只有没收到 HTTP 响应的连接/超时/TLS 握手失败才算不可达；
 *  HTTP 状态错误、响应体无效或解析失败说明对端已应答，不算不可达。 */
export function isLanLocalSendUnreachableProbeError(error: unknown): boolean {
    const e: any = error;
    if (e?.fingerprintMismatch === true) return false;
    if (Number(e?.status) > 0) return false;
    if (e?.unreachable === true) return true;
    const msg = String(e?.message || e || "");
    if (/指纹不匹配|证书.*不匹配/.test(msg)) return false;
    if (/^无法连接 /.test(msg)) return true;
    if (/无有效响应|JSON|解析|v3 nonce 无效|响应体过大|响应不完整|截断|响应/.test(msg)) return false;
    return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|connection refused|timed? out|timeout|socket|abort/i.test(msg);
}

const localSendAnnouncementProbes = new Map<string, Promise<LanLocalSendAnnouncementProbeResult>>();
/** 参考 LocalSend bbb308ce：限制公告应答并发探测与排队上限，突发公告洪水时快速丢弃新事件而不阻塞 register 响应与扫描收尾。 */
export const LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY = 8;
export const LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_QUEUED = 64;
export interface LanLocalSendAnnouncementProbePoolStats {
    active: number;
    queued: number;
    dropped: number;
    completed: number;
    peakActive: number;
    peakQueued: number;
}
const localSendAnnouncementProbeQueue: Array<() => void> = [];
const localSendAnnouncementProbePool = {active: 0, queued: 0, dropped: 0, completed: 0, peakActive: 0, peakQueued: 0};

function snapshotLocalSendAnnouncementProbePool(): LanLocalSendAnnouncementProbePoolStats {
    return {
        active: localSendAnnouncementProbePool.active,
        queued: localSendAnnouncementProbePool.queued,
        dropped: localSendAnnouncementProbePool.dropped,
        completed: localSendAnnouncementProbePool.completed,
        peakActive: localSendAnnouncementProbePool.peakActive,
        peakQueued: localSendAnnouncementProbePool.peakQueued,
    };
}

function drainLocalSendAnnouncementProbeQueue(): void {
    localSendAnnouncementProbePool.queued = localSendAnnouncementProbeQueue.length;
    while (localSendAnnouncementProbePool.active < LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY && localSendAnnouncementProbeQueue.length > 0) {
        const start = localSendAnnouncementProbeQueue.shift()!;
        localSendAnnouncementProbePool.queued = localSendAnnouncementProbeQueue.length;
        start();
    }
}

function finishLocalSendAnnouncementProbe(): void {
    if (localSendAnnouncementProbePool.active > 0) localSendAnnouncementProbePool.active--;
    localSendAnnouncementProbePool.completed++;
    drainLocalSendAnnouncementProbeQueue();
}

function scheduleLocalSendAnnouncementProbe(
    run: () => Promise<LanLocalSendAnnouncementProbeResult>,
): Promise<LanLocalSendAnnouncementProbeResult> {
    const startNow = (): Promise<LanLocalSendAnnouncementProbeResult> => {
        localSendAnnouncementProbePool.active++;
        localSendAnnouncementProbePool.peakActive = Math.max(localSendAnnouncementProbePool.peakActive, localSendAnnouncementProbePool.active);
        let p: Promise<LanLocalSendAnnouncementProbeResult>;
        try {
            p = run();
        } catch (e) {
            p = Promise.reject(e);
        }
        return p.then(
            value => { finishLocalSendAnnouncementProbe(); return value; },
            err => { finishLocalSendAnnouncementProbe(); throw err; },
        );
    };
    if (localSendAnnouncementProbePool.active < LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY) return startNow();
    if (localSendAnnouncementProbeQueue.length >= LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_QUEUED) {
        localSendAnnouncementProbePool.dropped++;
        return Promise.resolve({ok: false, unreachable: false, loggedUnreachable: false, skipped: "queue-full"});
    }
    return new Promise<LanLocalSendAnnouncementProbeResult>((resolve, reject) => {
        localSendAnnouncementProbeQueue.push(() => {
            startNow().then(resolve, reject);
        });
        localSendAnnouncementProbePool.queued = localSendAnnouncementProbeQueue.length;
        localSendAnnouncementProbePool.peakQueued = Math.max(localSendAnnouncementProbePool.peakQueued, localSendAnnouncementProbePool.queued);
    });
}

/** 测试用：池空闲后清空统计，不打断正在进行的探测。 */
function resetLocalSendAnnouncementProbePoolStatsForTest(): boolean {
    if (localSendAnnouncementProbePool.active > 0 || localSendAnnouncementProbeQueue.length > 0) return false;
    localSendAnnouncementProbePool.active = 0;
    localSendAnnouncementProbePool.queued = 0;
    localSendAnnouncementProbePool.dropped = 0;
    localSendAnnouncementProbePool.completed = 0;
    localSendAnnouncementProbePool.peakActive = 0;
    localSendAnnouncementProbePool.peakQueued = 0;
    return true;
}

function lanLocalSendAnnouncementProbeKey(peer: LanPeer): string {
    return `${String(peer?.deviceId || "")}|${peer?.tls === true ? "https" : "http"}|${String(peer?.address || "").toLowerCase()}|${Math.max(0, Math.round(Number(peer?.port) || 0))}`;
}

async function runLanLocalSendAnnouncementProbe(peer: LanPeer, options: LanLocalSendAnnouncementProbeOptions): Promise<LanLocalSendAnnouncementProbeResult> {
    if (!peer || peer.protocol !== "localsend") return {ok: false, unreachable: false, loggedUnreachable: false, skipped: "not-localsend"};
    const address = String(peer.address || "").trim();
    const port = Math.max(0, Math.round(Number(peer.port) || 0));
    if (!address || !port) return {ok: false, unreachable: false, loggedUnreachable: false, skipped: "invalid-target"};
    const timeoutMs = Math.max(150, Math.min(10000, Math.round(Number(options.timeoutMs) || LAN_LOCALSEND_ANNOUNCEMENT_PROBE_TIMEOUT_MS)));
    const tls = peer.tls === true;
    const expectedFingerprint = tls ? String(peer.certFingerprint || peer.tempSenderId || "").trim().toUpperCase() || undefined : undefined;
    const baseUrl = `${tls ? "https" : "http"}://${formatLanHostForUrl(address)}:${port}`;
    const log = options.log || recordLanDiscoveryDebugLog;
    const observe = options.observe || observeLocalSendRegisterPeer;
    const register = options.probeRegister || lanTempLocalSendRegister;
    const probeV3 = options.probeV3 || lanTempLocalSendV3Probe;
    const isConfirmed = options.isConfirmed || ((p: LanPeer) => getLanDeviceDiscoveryRecord(p.deviceId)?.confirmed === true);
    try {
        let res: any;
        try {
            res = await register(baseUrl, timeoutMs, options.signal, expectedFingerprint);
        } catch (e) {
            const status = Number((e as any)?.status || 0);
            if (status === 404 || status === 405 || status === 501) {
                res = await probeV3(baseUrl, timeoutMs, options.signal, expectedFingerprint);
            } else {
                throw e;
            }
        }
        const observed = observe({
            name: res?.name,
            address,
            port,
            tls,
            fingerprint: res?.fingerprint,
            version: res?.version,
            deviceModel: res?.deviceModel,
            download: res?.download === true,
        });
        if (!observed) return {ok: false, unreachable: false, loggedUnreachable: false, skipped: "ignored-response"};
        log(formatLanLocalSendDiscoveryDebugLine(observed));
        return {ok: true, unreachable: false, loggedUnreachable: false, peer: observed};
    } catch (e) {
        const error = redactLanTempHttpErrorText(String((e as any)?.message || e || "未知错误"));
        if (!isLanLocalSendUnreachableProbeError(e)) {
            return {ok: false, unreachable: false, loggedUnreachable: false, error, skipped: "answered-non-register"};
        }
        const confirmed = !!isConfirmed(peer);
        let loggedUnreachable = false;
        if (!confirmed) {
            // 参考 nearby_devices_provider StartDiscoveryListener：未确认设备仅记录不可达日志，绝不进入在线设备表
            log(formatLanLocalSendUnreachableDebugLine(peer, error));
            loggedUnreachable = true;
        }
        try {
            if (options.recordFailure) {
                options.recordFailure(peer, error);
            } else {
                recordLanDeviceOutbound({
                    peerId: peer.deviceId,
                    fingerprint: peer.certFingerprint || peer.tempSenderId || "",
                    protocol: tls ? "https" : "http",
                    host: address,
                    port,
                    ok: false,
                    error,
                });
            }
        } catch { /* 失败记录不阻断诊断返回 */ }
        return {ok: false, unreachable: true, loggedUnreachable, error, ...(confirmed ? {skipped: "confirmed-kept"} : {})};
    }
}

/** 参考 LocalSend answer_announcement / dial：收到未认证公告后向公告声明的通道回发 register 探测。
 *  同一公告突发（同设备/同通道的并发探测）合并为一次；成功确认设备、失败按可达性记录失败通道并写不可达诊断。 */
export function answerLanTempLocalSendAnnouncement(peer: LanPeer, options: LanLocalSendAnnouncementProbeOptions = {}): Promise<LanLocalSendAnnouncementProbeResult> {
    const key = lanLocalSendAnnouncementProbeKey(peer);
    if (!options.skipDedupe) {
        const existing = localSendAnnouncementProbes.get(key);
        if (existing) return existing;
    }
    const run = (): Promise<LanLocalSendAnnouncementProbeResult> => runLanLocalSendAnnouncementProbe(peer, options);
    let promise: Promise<LanLocalSendAnnouncementProbeResult>;
    if (options.skipDedupe) {
        promise = run();
    } else {
        // 同一公告突发（同设备/同通道）仍合并为一次；不同设备的并发探测进入有界池，队列满直接跳过等待下次公告重试。
        promise = scheduleLocalSendAnnouncementProbe(run).finally(() => {
            if (localSendAnnouncementProbes.get(key) === promise) localSendAnnouncementProbes.delete(key);
        });
        localSendAnnouncementProbes.set(key, promise);
    }
    return promise;
}

setLanDiscoveryLocalSendAnnouncementHandler(async (peer) => {
    await answerLanTempLocalSendAnnouncement(peer);
});

export interface LanLocalSendProbeDependencies {
    register: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>;
    ping: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>;
    probeV3: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>;
}

/** 手动地址/已知设备探测核心：优先 register 确认（LocalSend 客户端行为），
 *  端点 404/405/501 时依次回退 GET /v2/info 与 v3 nonce+register 握手；全链路透传并核对已知设备期望指纹。 */
export async function runLanLocalSendProbe(
    baseUrl: string,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    expectedFingerprint: string | undefined,
    deps: LanLocalSendProbeDependencies = {register: lanTempLocalSendRegister, ping: lanTempLocalSendPing, probeV3: lanTempLocalSendV3Probe},
): Promise<any> {
    const expected = normalizeLanLocalSendFingerprint(expectedFingerprint) || undefined;
    const verify = (res: any): any => {
        if (!expected) return res;
        assertLanLocalSendExpectedFingerprint(expected, res?.fingerprint);
        return res;
    };
    let lastErr: any = null;
    try {
        return verify(await deps.register(baseUrl, timeoutMs, signal, expected));
    } catch (e) {
        if ((e as any)?.fingerprintMismatch === true) throw e;
        const status = Number((e as any)?.status || 0);
        if (status !== 404 && status !== 405 && status !== 501) throw e;
        lastErr = e;
    }
    try {
        return verify(await deps.ping(baseUrl, timeoutMs, signal, expected));
    } catch (e) {
        if ((e as any)?.fingerprintMismatch === true) throw e;
        const status = Number((e as any)?.status || 0);
        if (status !== 404 && status !== 405 && status !== 501) throw e;
        lastErr = e;
    }
    try {
        return verify(await deps.probeV3(baseUrl, timeoutMs, signal, expected));
    } catch (e) {
        if ((e as any)?.fingerprintMismatch === true) throw e;
        const status = Number((e as any)?.status || 0);
        if (status === 404 || status === 405 || status === 501) throw lastErr || e;
        throw e;
    }
}

/** 手动地址/已知设备探测：优先 register 确认（LocalSend 客户端行为），
 *  端点 404/405/501 时依次回退 GET /v2/info 与 v3 nonce+register 握手。
 *  expectedFingerprint 用于 HTTPS 证书固定与 HTTP 声明指纹核对（参考 LocalSend 179ac170）。 */
export async function lanTempLocalSendProbe(baseUrl: string, timeoutMs = 6000, signal?: AbortSignal, expectedFingerprint?: string): Promise<any> {
    return await runLanLocalSendProbe(baseUrl, timeoutMs, signal, expectedFingerprint);
}

export interface LanLocalSendScanState {
    startedAt: number;
    endedAt: number;
    durationMs: number;
    interfaces: string[];
    skippedInterfaces: string[];
    scannedHosts: number;
    probes: number;
    found: number;
    canceled: boolean;
}

export interface LanLocalSendScanOptions {
    port?: number;
    timeoutMs?: number;
    concurrency?: number;
    protocols?: Array<"https" | "http">;
    signal?: AbortSignal;
    plugin?: any;
    onProgress?: (done: number, total: number) => void;
}

/** 0.6.610 临时传送发送页扫描句柄：仅暴露只读取消信号，防止调用方误替换控制器。 */
export interface LanTempScanHandle {
    readonly signal: AbortSignal;
}

export interface LanTempScanSlot {
    begin(): LanTempScanHandle;
    abort(): boolean;
    finish(handle: LanTempScanHandle | null | undefined): boolean;
}

/**
 * 0.6.610 临时传送发送页扫描控制器槽位（参考 LocalSend 1d0f5a1b）：
 * 离开发送页/关闭窗口时 abort 当前扫描；过期扫描的收尾不会清掉后续新扫描状态。
 */
export function createLanTempScanSlot(): LanTempScanSlot {
    let current: {handle: LanTempScanHandle; controller: AbortController} | null = null;
    return {
        begin(): LanTempScanHandle {
            const previous = current;
            current = null;
            if (previous) {
                try { previous.controller.abort(); } catch { /* 忽略 */ }
            }
            const controller = new AbortController();
            const handle: LanTempScanHandle = {signal: controller.signal};
            current = {handle, controller};
            return handle;
        },
        abort(): boolean {
            const active = current;
            current = null;
            if (!active) return false;
            try { active.controller.abort(); } catch { /* 忽略 */ }
            return true;
        },
        finish(handle: LanTempScanHandle | null | undefined): boolean {
            if (!handle || !current || current.handle !== handle) return false;
            current = null;
            return true;
        },
    };
}

/** 0.6.610 自检：发送页扫描槽位、过期收尾隔离与宽限阶段取消后不再回退 /24 子网扫描。 */
export async function lanTempScanAbort0610ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, detail: (typeof detail === "string" ? detail : JSON.stringify(detail || "")).slice(0, 500)});
    };
    const signalAborted = (h: {signal: AbortSignal} | null | undefined): boolean => Boolean(h?.signal?.aborted);
    try {
        const slot = createLanTempScanSlot();
        const idleAbort = slot.abort();
        const idleFinish = slot.finish(null);
        const h1 = slot.begin();
        const beforeAbort = !signalAborted(h1);
        const aborted = slot.abort();
        const afterAbort = signalAborted(h1);
        add("slot_idle_and_abort",
            idleAbort === false && idleFinish === false && beforeAbort && aborted === true
            && afterAbort && slot.abort() === false && slot.finish(h1) === false,
            {idleAbort, idleFinish, beforeAbort, aborted, h1Aborted: afterAbort});
    } catch (e: any) { add("slot_idle_and_abort", false, String(e?.stack || e)); }
    try {
        const slot = createLanTempScanSlot();
        const h1 = slot.begin();
        const h2 = slot.begin();
        const oldFinish = slot.finish(h1);
        const currentFinish = slot.finish(h2);
        const duplicateFinish = slot.finish(h2);
        add("slot_stale_finish_isolated",
            signalAborted(h1) && !signalAborted(h2)
            && oldFinish === false && currentFinish === true && duplicateFinish === false && slot.abort() === false,
            {h1Aborted: signalAborted(h1), h2Aborted: signalAborted(h2), oldFinish, currentFinish, duplicateFinish});
    } catch (e: any) { add("slot_stale_finish_isolated", false, String(e?.stack || e)); }
    try {
        const slot = createLanTempScanSlot();
        const h1 = slot.begin();
        const aborted = slot.abort();
        const h2 = slot.begin();
        const fresh = !signalAborted(h2) && signalAborted(h1);
        const finished = slot.finish(h2);
        add("slot_abort_then_rebegin", aborted === true && fresh && finished === true && slot.finish(h2) === false,
            {aborted, h1Aborted: signalAborted(h1), h2Aborted: signalAborted(h2), finished});
    } catch (e: any) { add("slot_abort_then_rebegin", false, String(e?.stack || e)); }
    try {
        let subnetCalled = false;
        const slot = createLanTempScanSlot();
        const handle = slot.begin();
        const pending = startLanLocalSendStagedScan({
            signal: handle.signal,
            favorites: [],
            interfaceIps: ["192.168.1.5"],
            graceMs: 5000,
            announce: () => undefined,
            confirmationCount: () => 0,
            probeFavorites: async () => ({probes: 0, foundPeers: []}),
            runSubnetScan: async () => { subnetCalled = true; throw new Error("subnet scan should be skipped after abort"); },
        });
        const aborted = slot.abort();
        const res = await pending;
        const finished = slot.finish(handle);
        add("integration_abort_skips_subnet",
            aborted === true && signalAborted(handle) && res.canceled === true && res.escalated === false
            && res.subnet === null && !subnetCalled && res.probes === 0 && finished === false,
            {aborted, handleAborted: signalAborted(handle), canceled: res.canceled, escalated: res.escalated, subnet: res.subnet, subnetCalled, probes: res.probes, finished});
    } catch (e: any) { add("integration_abort_skips_subnet", false, String(e?.stack || e)); }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

let lastLocalSendSubnetScan: LanLocalSendScanState | null = null;
const activeLocalSendSubnetScans = new Map<string, Promise<LanPeer[]>>();

export function getLanLocalSendScanSnapshot(): {last: LanLocalSendScanState | null; activeInterfaces: string[]} {
    return {last: lastLocalSendSubnetScan, activeInterfaces: Array.from(activeLocalSendSubnetScans.keys())};
}

function normalizeLocalSendScanProtocols(raw?: Array<"https" | "http">): Array<"https" | "http"> {
    const input = Array.isArray(raw) && raw.length ? raw : ["https", "http"];
    const out: Array<"https" | "http"> = [];
    for (const item of input) {
        const p = String(item || "").toLowerCase();
        if ((p === "https" || p === "http") && !out.includes(p)) out.push(p);
    }
    return out.length ? out : ["https", "http"];
}

function normalizeLocalSendScanHosts(hosts: unknown): string[] {
    const out: string[] = [];
    for (const item of Array.isArray(hosts) ? hosts : []) {
        const host = String(item || "").trim();
        if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) continue;
        if (!host.split(".").every(n => Number(n) >= 0 && Number(n) <= 255)) continue;
        if (!out.includes(host)) out.push(host);
    }
    return out;
}

/** 对给定主机集合并发执行 LocalSend v2 register 探测（参考 scan_subnet：默认并发 50、单请求超时 500ms）。 */
export async function scanLanLocalSendHosts(hosts: unknown, options: LanLocalSendScanOptions = {}): Promise<{scanned: number; probes: number; found: LanPeer[]}> {
    const targets = normalizeLocalSendScanHosts(hosts);
    const port = Math.max(1, Math.min(65535, Math.round(Number(options.port) || LOCALSEND_DEFAULT_PORT)));
    const timeoutMs = Math.max(150, Math.min(10000, Math.round(Number(options.timeoutMs) || 500)));
    const concurrency = Math.max(1, Math.min(200, Math.round(Number(options.concurrency) || 50)));
    const protocols = normalizeLocalSendScanProtocols(options.protocols);
    const tasks: Array<{host: string; protocol: "https" | "http"}> = [];
    for (const host of targets) {
        for (const protocol of protocols) tasks.push({host, protocol});
    }
    const foundMap = new Map<string, LanPeer>();
    let done = 0;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < tasks.length) {
            const idx = nextIndex++;
            if (options.signal?.aborted) return;
            const task = tasks[idx];
            try {
                const baseUrl = `${task.protocol}://${formatLanHostForUrl(task.host)}:${port}`;
                let res: any;
                try {
                    res = await lanTempLocalSendRegister(baseUrl, timeoutMs, options.signal);
                } catch (e) {
                    const status = Number((e as any)?.status || 0);
                    if (status === 404 || status === 405 || status === 501) {
                        res = await lanTempLocalSendV3Probe(baseUrl, timeoutMs, options.signal);
                    } else {
                        throw e;
                    }
                }
                const peer = observeLocalSendRegisterPeer({
                    name: res.name,
                    address: task.host,
                    port,
                    tls: task.protocol === "https",
                    fingerprint: res.fingerprint,
                    version: res.version,
                    deviceModel: res.deviceModel,
                    download: res.download === true,
                });
                if (peer) foundMap.set(peer.deviceId, peer);
            } catch (e) {
                // 探测失败（无服务/非 LocalSend/超时）按 LocalSend scan_subnet 语义静默忽略；
                // 仅把失败记入已知设备的对应通道（不因随机主机失败创建新设备，参考 discovery/store.rs）
                if (!options.signal?.aborted) {
                    try {
                        recordLanDeviceOutbound({
                            protocol: task.protocol,
                            host: task.host,
                            port,
                            ok: false,
                            error: redactLanTempHttpErrorText((e as Error)?.message || e),
                        });
                    } catch { /* 忽略发现记录异常 */ }
                }
            }
            done++;
            try { options.onProgress?.(done, tasks.length); } catch { /* 忽略进度回调异常 */ }
        }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, tasks.length)}, () => worker()));
    return {scanned: targets.length, probes: tasks.length, found: Array.from(foundMap.values())};
}

/** 参考 LocalSend discovery::discover_staged 的子网回退阶段：对本机每个 IPv4 网卡的 /24 其他主机并发 register 探测。
 *  同一网卡同一时刻只允许一个扫描（重复调用跳过），结果并入 LocalSend 发现表。 */
export async function scanLanLocalSendSubnets(options: LanLocalSendScanOptions & {interfaceIps?: string[]; hosts?: string[]} = {}): Promise<LanLocalSendScanState & {foundPeers: LanPeer[]}> {
    const startedAt = Date.now();
    const plugin = options.plugin || (globalThis as any)?.syfePlugin;
    const interfaceIps: string[] = [];
    for (const raw of (Array.isArray(options.interfaceIps) ? options.interfaceIps : lanLocalIPv4(plugin))) {
        const ip = String(raw || "").trim();
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split(".").every(n => Number(n) >= 0 && Number(n) <= 255) && !interfaceIps.includes(ip)) {
            interfaceIps.push(ip);
        }
    }
    const skipped: string[] = [];
    const jobs: Array<{key: string; promise: Promise<LanPeer[]>}> = [];
    // 测试可传 hosts 直接探测指定主机，不套用 /24 扫描互斥表
    if (Array.isArray(options.hosts) && options.hosts.length) {
        const res = await scanLanLocalSendHosts(options.hosts, options);
        const endedAt = Date.now();
        const state: LanLocalSendScanState = {
            startedAt,
            endedAt,
            durationMs: endedAt - startedAt,
            interfaces: ["custom"],
            skippedInterfaces: [],
            scannedHosts: res.scanned,
            probes: res.probes,
            found: res.found.length,
            canceled: options.signal?.aborted === true,
        };
        lastLocalSendSubnetScan = state;
        return {...state, foundPeers: res.found};
    }
    for (const ip of interfaceIps) {
        if (activeLocalSendSubnetScans.has(ip)) {
            skipped.push(ip);
            continue;
        }
        const prefix = ip.split(".").slice(0, 3).join(".");
        const hosts: string[] = [];
        for (let i = 1; i <= 254; i++) {
            const host = `${prefix}.${i}`;
            if (host !== ip) hosts.push(host);
        }
        const promise = scanLanLocalSendHosts(hosts, options).then(res => res.found).catch(() => []);
        activeLocalSendSubnetScans.set(ip, promise);
        jobs.push({key: ip, promise});
    }
    let foundPeers: LanPeer[] = [];
    try {
        const results = await Promise.all(jobs.map(job => job.promise));
        const merge = new Map<string, LanPeer>();
        for (const list of results) {
            for (const peer of list) merge.set(peer.deviceId, peer);
        }
        foundPeers = Array.from(merge.values());
    } finally {
        for (const job of jobs) activeLocalSendSubnetScans.delete(job.key);
    }
    const endedAt = Date.now();
    const probes = interfaceIps.filter(ip => !skipped.includes(ip)).length * 254 * normalizeLocalSendScanProtocols(options.protocols).length;
    const state: LanLocalSendScanState = {
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        interfaces: interfaceIps,
        skippedInterfaces: skipped,
        scannedHosts: interfaceIps.filter(ip => !skipped.includes(ip)).length * 254,
        probes,
        found: foundPeers.length,
        canceled: options.signal?.aborted === true,
    };
    lastLocalSendSubnetScan = state;
    recordLanVerbose("discovery", `LocalSend /24 子网探测完成：网卡 ${state.interfaces.length} 个，主机 ${state.scannedHosts} 个，发现 ${state.found} 台`, {
        interfaces: state.interfaces.join(","),
        skipped: state.skippedInterfaces.join(","),
        durationMs: state.durationMs,
        probes: state.probes,
    });
    return {...state, foundPeers};
}

export interface LanLocalSendFavoriteChannel {
    deviceId: string;
    host: string;
    port: number;
    tls: boolean;
    baseUrl: string;
    fingerprint: string;
}

/** 从本插件收藏设备构建第三方互传已知通道（参考 LocalSend StartStagedScan / discover_known_http_channels）：
 *  仅取 LocalSend 收藏（或未标注协议的旧收藏），按 HTTPS/HTTP 与端口生成唯一基础地址，忽略私有协议收藏。 */
export function buildLanLocalSendFavoriteChannels(favorites: unknown): LanLocalSendFavoriteChannel[] {
    const out: LanLocalSendFavoriteChannel[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(favorites) ? favorites : []) {
        const item: any = raw;
        if (!item || typeof item !== "object") continue;
        const proto = String(item.protocol || "").trim().toLowerCase();
        if (proto && proto !== "localsend") continue;
        let host = String(item.address || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
        host = host.replace(/^\[|\]$/g, "").trim();
        if (!host) continue;
        const rawPort = Math.round(Number(item.port) || 0);
        const port = rawPort >= 1 && rawPort <= 65535 ? rawPort : LOCALSEND_DEFAULT_PORT;
        const tls = item.tls === true;
        const baseUrl = `${tls ? "https" : "http"}://${formatLanHostForUrl(host)}:${port}`;
        const key = baseUrl.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            deviceId: String(item.deviceId || ""),
            host,
            port,
            tls,
            baseUrl,
            fingerprint: String(item.fingerprint || "").trim().toUpperCase(),
        });
    }
    return out;
}

export interface LanLocalSendStagedScanOptions extends LanLocalSendScanOptions {
    graceMs?: number;
    maxInterfaces?: number;
    interfaceIps?: string[];
    favorites?: unknown;
    announce?: () => {ok?: boolean; message?: string} | string | void;
    probeFavorites?: (channels: LanLocalSendFavoriteChannel[], timeoutMs: number, signal?: AbortSignal) => Promise<{probes: number; foundPeers: LanPeer[]}>;
    runSubnetScan?: (options: LanLocalSendScanOptions & {interfaceIps?: string[]; hosts?: string[]}) => Promise<LanLocalSendScanState & {foundPeers: LanPeer[]}>;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    confirmationCount?: () => number;
}

export interface LanLocalSendStagedScanResult {
    startedAt: number;
    endedAt: number;
    durationMs: number;
    graceMs: number;
    maxInterfaces: number;
    announcement: string;
    favoriteChannels: number;
    favoriteProbes: number;
    favoriteFound: number;
    confirmations: number;
    escalated: boolean;
    canceled: boolean;
    interfaces: string[];
    scannedInterfaces: string[];
    scannedHosts: number;
    probes: number;
    subnetProbes: number;
    found: number;
    foundPeers: LanPeer[];
    subnet: LanLocalSendScanState | null;
}

function waitLanLocalSendStagedGrace(ms: number, signal?: AbortSignal): Promise<void> {
    if (!(ms > 0) || signal?.aborted) return Promise.resolve();
    return new Promise<void>(resolve => {
        let done = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
            if (done) return;
            done = true;
            if (timer !== undefined) clearTimeout(timer);
            try { signal?.removeEventListener("abort", finish); } catch { /* 忽略 */ }
            resolve();
        };
        timer = setTimeout(finish, ms);
        try { signal?.addEventListener("abort", finish, {once: true}); } catch { /* 忽略 */ }
    });
}

/** 探测收藏的第三方互传已知通道：优先 v2 register（HTTPS 用保存的指纹固定校验），404/405/501 回退 v3 握手。 */
async function probeLanLocalSendFavoriteChannels(channels: LanLocalSendFavoriteChannel[], timeoutMs: number, signal?: AbortSignal): Promise<{probes: number; foundPeers: LanPeer[]}> {
    const found = new Map<string, LanPeer>();
    let probes = 0;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < channels.length) {
            const channel = channels[nextIndex++];
            if (signal?.aborted) return;
            probes++;
            try {
                // 收藏设备无论 HTTPS（证书指纹固定）还是 HTTP（响应声明指纹核对）都固定已保存指纹（参考 LocalSend 179ac170）
                const expected = normalizeLanLocalSendFingerprint(channel.fingerprint) || undefined;
                let res: any;
                try {
                    res = await lanTempLocalSendRegister(channel.baseUrl, timeoutMs, signal, expected);
                } catch (e) {
                    const status = Number((e as any)?.status || 0);
                    if (status === 404 || status === 405 || status === 501) {
                        res = await lanTempLocalSendV3Probe(channel.baseUrl, timeoutMs, signal, expected);
                    } else {
                        throw e;
                    }
                }
                const peer = observeLocalSendRegisterPeer({
                    name: res?.name,
                    address: channel.host,
                    port: channel.port,
                    tls: channel.tls,
                    fingerprint: res?.fingerprint,
                    version: res?.version,
                    deviceModel: res?.deviceModel,
                    download: res?.download === true,
                });
                if (peer) found.set(peer.deviceId, peer);
            } catch (e) {
                if (!signal?.aborted) {
                    try {
                        recordLanDeviceOutbound({
                            baseUrl: channel.baseUrl,
                            protocol: channel.tls ? "https" : "http",
                            host: channel.host,
                            port: channel.port,
                            ok: false,
                            error: redactLanTempHttpErrorText((e as Error)?.message || e),
                        });
                    } catch { /* 忽略发现记录异常 */ }
                }
            }
        }
    };
    await Promise.all(Array.from({length: Math.min(8, channels.length)}, () => worker()));
    return {probes, foundPeers: Array.from(found.values())};
}

/** 参考 LocalSend StartSmartScan / StartStagedScan / discovery::discover_staged 的分级快速发现：
 *  先主动公告并探测收藏的已知通道（廉价阶段），等待 grace（默认 1 秒）后若期间没有任何确认（新设备或已知设备重新确认），
 *  才回退扫描本机至多 3 个 IPv4 网卡的 /24 子网；任一阶段确认到设备即跳过昂贵的子网探测。 */
export async function startLanLocalSendStagedScan(options: LanLocalSendStagedScanOptions = {}): Promise<LanLocalSendStagedScanResult> {
    const startedAt = Date.now();
    const plugin = options.plugin || (globalThis as any)?.syfePlugin;
    const graceMs = Math.max(0, Math.min(10000, Math.round(options.graceMs === undefined ? 1000 : Number(options.graceMs) || 0)));
    const rawMaxInterfaces = options.maxInterfaces === undefined ? 3 : Number(options.maxInterfaces);
    const maxInterfaces = Number.isFinite(rawMaxInterfaces) ? Math.max(1, Math.min(16, Math.round(rawMaxInterfaces))) : 3;
    const allInterfaces: string[] = [];
    const rawInterfaces = Array.isArray(options.interfaceIps) ? options.interfaceIps : lanLocalIPv4(plugin);
    for (const raw of rawInterfaces) {
        const ip = String(raw || "").trim();
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split(".").every(n => Number(n) >= 0 && Number(n) <= 255) && !allInterfaces.includes(ip)) {
            allInterfaces.push(ip);
        }
    }
    const candidates = allInterfaces.slice(0, maxInterfaces);
    const countConfirmations = options.confirmationCount || getLanDiscoveryConfirmationCount;
    const confirmationsBefore = Number(countConfirmations()) || 0;
    let announcement = "";
    try {
        if (options.announce) {
            const a = options.announce();
            announcement = typeof a === "string" ? a : String((a && a.message) || "");
        } else {
            const a = announceLanDiscoveryNow();
            announcement = String(a?.message || "");
        }
    } catch (e) {
        announcement = `主动公告失败：${redactLanTempHttpErrorText((e as Error)?.message || e)}`;
    }
    const favoriteChannels = buildLanLocalSendFavoriteChannels(options.favorites === undefined ? listLanTempFavorites() : options.favorites);
    const timeoutMs = Math.max(150, Math.min(10000, Math.round(Number(options.timeoutMs) || 500)));
    let favoriteResult: {probes: number; foundPeers: LanPeer[]} = {probes: 0, foundPeers: []};
    if (!options.signal?.aborted && favoriteChannels.length) {
        try {
            favoriteResult = options.probeFavorites
                ? await options.probeFavorites(favoriteChannels, timeoutMs, options.signal)
                : await probeLanLocalSendFavoriteChannels(favoriteChannels, timeoutMs, options.signal);
        } catch { /* 收藏探测失败不阻断后续阶段 */ }
    }
    if (!options.signal?.aborted) {
        try {
            await (options.wait || waitLanLocalSendStagedGrace)(graceMs, options.signal);
        } catch { /* 忽略等待异常 */ }
    }
    const beforeSubnet = options.signal?.aborted === true;
    const confirmations = Math.max(0, (Number(countConfirmations()) || 0) - confirmationsBefore);
    const escalated = !beforeSubnet && confirmations === 0;
    let subnet: (LanLocalSendScanState & {foundPeers: LanPeer[]}) | null = null;
    if (escalated) {
        const runSubnet = options.runSubnetScan || scanLanLocalSendSubnets;
        try {
            subnet = await runSubnet({
                port: options.port,
                timeoutMs: options.timeoutMs,
                concurrency: options.concurrency,
                protocols: options.protocols,
                signal: options.signal,
                plugin,
                onProgress: options.onProgress,
                interfaceIps: candidates,
            });
        } catch { /* 子网扫描失败按无结果处理 */ }
    }
    const canceled = beforeSubnet || options.signal?.aborted === true || subnet?.canceled === true;
    const foundMap = new Map<string, LanPeer>();
    for (const peer of favoriteResult.foundPeers || []) foundMap.set(peer.deviceId, peer);
    if (subnet) {
        for (const peer of subnet.foundPeers || []) foundMap.set(peer.deviceId, peer);
    } else if (!canceled) {
        // 未升级子网但期间有确认（例如入站 register/其他发现通道）：把本轮内确认的 LocalSend 设备并入结果
        for (const peer of listLanPeers()) {
            if (peer.protocol === "localsend" && peer.lastSeen >= startedAt && !foundMap.has(peer.deviceId)) {
                foundMap.set(peer.deviceId, peer);
            }
        }
    }
    const foundPeers = Array.from(foundMap.values());
    const endedAt = Date.now();
    return {
        startedAt,
        endedAt,
        durationMs: endedAt - startedAt,
        graceMs,
        maxInterfaces,
        announcement,
        favoriteChannels: favoriteChannels.length,
        favoriteProbes: favoriteResult.probes || 0,
        favoriteFound: (favoriteResult.foundPeers || []).length,
        confirmations,
        escalated,
        canceled,
        interfaces: candidates,
        scannedInterfaces: subnet ? subnet.interfaces : [],
        scannedHosts: subnet ? subnet.scannedHosts : 0,
        probes: (favoriteResult.probes || 0) + (subnet ? subnet.probes : 0),
        subnetProbes: subnet ? subnet.probes : 0,
        found: foundPeers.length,
        foundPeers,
        subnet: subnet ? {...subnet} : null,
    };
}

/** 0.6.577 分级快速发现自检：纯内存依赖注入验证「收藏通道 → 宽限等待 → 有确认跳过 /24 子网 / 无确认回退且最多 3 网卡 → 去重合并 → 取消保护 → 真实确认计数器」。 */
export async function lanTempStagedScan0577ForTest(_plugin?: any, _opts?: {graceMs?: number}): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: string}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    const makePeer = (deviceId: string, address: string, port: number, extra: Partial<LanPeer> = {}): LanPeer => ({
        deviceId, name: "测试设备", address, port: port, roots: [], lastSeen: Date.now(), tempEnabled: true,
        protocol: "localsend", version: "2.2", deviceModel: "Test", tls: false, ...extra,
    });

    try {
        const channels = buildLanLocalSendFavoriteChannels([
            {deviceId: "ls:1", name: "A", address: "192.168.1.20", port: 53317, protocol: "localsend", tls: true, fingerprint: "aa"},
            {deviceId: "ls:1dup", name: "A2", address: "192.168.1.20", port: 53317, protocol: "localsend", tls: true, fingerprint: "aa"},
            {deviceId: "syfe:2", name: "B", address: "192.168.1.21", port: 39099, protocol: "syfe", tls: false},
            {deviceId: "ls:3", name: "C", address: "192.168.1.22", port: 0, protocol: "localsend", tls: false},
        ]);
        add("favorite_channels", channels.length === 2 && channels[0].baseUrl === "https://192.168.1.20:53317" && channels[0].fingerprint === "AA" && channels[1].baseUrl === "http://192.168.1.22:53317", JSON.stringify(channels));
    } catch (e) { add("favorite_channels", false, String((e as Error)?.message || e)); }

    try {
        const peerB = makePeer("localsend:SUB-B", "192.168.3.44", 53317);
        let announceCalls = 0, waitMs = -1, subnetCalls = 0;
        let subnetInterfaces: string[] = [];
        const res = await startLanLocalSendStagedScan({
            favorites: [],
            interfaceIps: ["192.168.1.5", "192.168.2.5", "192.168.3.5", "192.168.4.5", "192.168.5.5"],
            graceMs: 35,
            timeoutMs: 300,
            announce: () => { announceCalls++; return {ok: true, message: "fake announce"}; },
            wait: async (ms) => { waitMs = ms; },
            confirmationCount: () => 10,
            probeFavorites: async () => ({probes: 0, foundPeers: []}),
            runSubnetScan: async (o) => {
                subnetCalls++;
                subnetInterfaces = [...(o.interfaceIps || [])];
                return {
                    startedAt: Date.now(), endedAt: Date.now(), durationMs: 1, interfaces: subnetInterfaces, skippedInterfaces: [],
                    scannedHosts: subnetInterfaces.length * 254, probes: 2, found: 1, canceled: false, foundPeers: [peerB],
                };
            },
        });
        const pass = res.escalated === true && res.canceled === false && res.confirmations === 0 && subnetCalls === 1
            && subnetInterfaces.length === 3 && subnetInterfaces[2] === "192.168.3.5"
            && announceCalls === 1 && waitMs === 35 && res.found === 1 && res.foundPeers[0]?.deviceId === peerB.deviceId
            && res.scannedInterfaces.length === 3 && res.subnetProbes === 2 && res.probes === 2;
        add("escalate_subnet_limit", pass, JSON.stringify({escalated: res.escalated, subnetCalls, subnetInterfaces, waitMs, found: res.found, probes: res.probes}));
    } catch (e) { add("escalate_subnet_limit", false, String((e as Error)?.stack || e)); }

    try {
        const favoritePeer = makePeer("localsend:FAV-A", "192.168.9.9", 53317, {name: "收藏设备"});
        let counter = 20, subnetCalled = false, probeChannelCount = -1, waitMs = -1;
        const res = await startLanLocalSendStagedScan({
            favorites: [{deviceId: "localsend:FAV-A", name: "收藏设备", address: "192.168.9.9", port: 53317, protocol: "localsend", tls: false}],
            interfaceIps: ["192.168.1.5", "192.168.2.5"],
            graceMs: 20,
            announce: () => "fake announce",
            wait: async (ms) => { waitMs = ms; },
            confirmationCount: () => counter,
            probeFavorites: async (chans) => { probeChannelCount = chans.length; counter++; return {probes: 1, foundPeers: [favoritePeer]}; },
            runSubnetScan: async () => { subnetCalled = true; throw new Error("subnet scan should be skipped"); },
        });
        const pass = res.escalated === false && res.confirmations === 1 && !subnetCalled && probeChannelCount === 1
            && res.favoriteChannels === 1 && res.favoriteProbes === 1 && res.favoriteFound === 1 && waitMs === 20
            && res.found === 1 && res.foundPeers[0]?.deviceId === favoritePeer.deviceId && res.scannedInterfaces.length === 0 && res.scannedHosts === 0;
        add("confirm_skips_subnet", pass, JSON.stringify({escalated: res.escalated, confirmations: res.confirmations, subnetCalled, probeChannelCount, waitMs, found: res.found}));
    } catch (e) { add("confirm_skips_subnet", false, String((e as Error)?.stack || e)); }

    try {
        const peerDup = makePeer("localsend:DUP-1", "10.0.0.8", 53317, {name: "收藏旧名"});
        let defaultWait = -1, defaultInterfaces: string[] = [];
        const res = await startLanLocalSendStagedScan({
            favorites: [{deviceId: "localsend:DUP-1", name: "收藏旧名", address: "10.0.0.8", port: 53317, protocol: "localsend"}],
            interfaceIps: ["10.0.0.1", "10.0.1.1", "10.0.2.1", "10.0.3.1"],
            announce: () => undefined,
            wait: async (ms) => { defaultWait = ms; },
            confirmationCount: () => 0,
            probeFavorites: async () => ({probes: 1, foundPeers: [peerDup]}),
            runSubnetScan: async (o) => {
                defaultInterfaces = [...(o.interfaceIps || [])];
                return {
                    startedAt: Date.now(), endedAt: Date.now(), durationMs: 1, interfaces: defaultInterfaces, skippedInterfaces: [],
                    scannedHosts: defaultInterfaces.length * 254, probes: 2, found: 1, canceled: false,
                    foundPeers: [{...peerDup, name: "子网新名"}],
                };
            },
        });
        const pass = defaultWait === 1000 && res.graceMs === 1000 && res.maxInterfaces === 3 && defaultInterfaces.length === 3
            && defaultInterfaces[2] === "10.0.2.1" && res.escalated === true && res.found === 1 && res.foundPeers[0]?.name === "子网新名"
            && res.favoriteProbes === 1 && res.subnetProbes === 2 && res.probes === 3;
        add("defaults_and_dedup", pass, JSON.stringify({defaultWait, defaultInterfaces, escalated: res.escalated, found: res.found, name: res.foundPeers[0]?.name, probes: res.probes}));
    } catch (e) { add("defaults_and_dedup", false, String((e as Error)?.stack || e)); }

    try {
        const ac = new AbortController();
        ac.abort();
        let abortedProbe = false, abortedSubnet = false;
        const res = await startLanLocalSendStagedScan({
            signal: ac.signal,
            favorites: [{deviceId: "localsend:X", name: "X", address: "192.168.1.30", port: 53317, protocol: "localsend"}],
            interfaceIps: ["192.168.1.5"],
            announce: () => undefined,
            wait: async () => undefined,
            confirmationCount: () => 0,
            probeFavorites: async () => { abortedProbe = true; return {probes: 0, foundPeers: []}; },
            runSubnetScan: async () => { abortedSubnet = true; throw new Error("should not scan"); },
        });
        const pass = res.canceled === true && res.escalated === false && !abortedProbe && !abortedSubnet && res.found === 0 && res.favoriteProbes === 0;
        add("abort_skips_stages", pass, JSON.stringify({canceled: res.canceled, escalated: res.escalated, abortedProbe, abortedSubnet, found: res.found}));
    } catch (e) { add("abort_skips_stages", false, String((e as Error)?.stack || e)); }

    try {
        resetLanDiscoveryStoreForTest();
        clearLanPeers();
        const before = getLanDiscoveryConfirmationCount();
        const observed = observeLocalSendRegisterPeer({name: "0577测试设备", address: "192.168.77.77", port: 53317, tls: false, fingerprint: "0577TESTFINGERPRINTABCDEF", version: "2.2", deviceModel: "Test"});
        const after = getLanDiscoveryConfirmationCount();
        const pass = !!observed && before === 0 && after === 1;
        add("confirmation_counter", pass, JSON.stringify({observed: !!observed, before, after}));
    } catch (e) { add("confirmation_counter", false, String((e as Error)?.stack || e)); }
    finally {
        try { resetLanDiscoveryStoreForTest(); } catch { /* 忽略 */ }
        try { clearLanPeers(); } catch { /* 忽略 */ }
    }

    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.578 收藏设备别名自动刷新自检：确认设备时非自定义收藏别名跟随设备自报名更新，自定义别名保持不变，未收藏不新增。 */
export async function lanTempFavoriteAlias0578ForTest(_plugin?: any): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: string}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    let rawBackup: string | null = null;
    try {
        try { rawBackup = localStorage.getItem(TEMP_FAVORITES_KEY); } catch { rawBackup = null; }
        try {
            clearLanTempFavorites();
            resetLanDiscoveryStoreForTest();
            clearLanPeers();

            addLanTempFavorite({deviceId: "localsend:FP-A", name: "旧别名", address: "192.168.1.10", port: 53317, protocol: "localsend", fingerprint: "FP-A"});
            addLanTempFavorite({deviceId: "localsend:FP-B", name: "我的自定义名", customAlias: true, address: "192.168.1.11", port: 53317, protocol: "localsend", fingerprint: "FP-B"});
            addLanTempFavorite({deviceId: "legacy:device-3", name: "旧设备三", address: "192.168.1.12", port: 53317, protocol: "localsend", fingerprint: "FP-C"});

            const observedA = observeLocalSendRegisterPeer({name: "新别名", address: "192.168.1.10", port: 53317, tls: false, fingerprint: "FP-A", version: "2.2", deviceModel: "Pixel"});
            const favA = listLanTempFavorites().find(item => item.deviceId === "localsend:FP-A");
            add("discovery_updates_alias", !!observedA && favA?.name === "新别名" && favA?.customAlias !== true, JSON.stringify({observedA: !!observedA, name: favA?.name, customAlias: favA?.customAlias}));

            const observedB = observeLocalSendRegisterPeer({name: "设备自称名", address: "192.168.1.11", port: 53317, tls: false, fingerprint: "FP-B", version: "2.2", deviceModel: "Pixel"});
            const favB = listLanTempFavorites().find(item => item.deviceId === "localsend:FP-B");
            add("custom_alias_protected", !!observedB && favB?.name === "我的自定义名" && favB?.customAlias === true, JSON.stringify({observedB: !!observedB, name: favB?.name, customAlias: favB?.customAlias}));

            const observedC = observeLocalSendRegisterPeer({name: "指纹刷新名", address: "192.168.1.12", port: 53317, tls: false, fingerprint: "FP-C", version: "2.2", deviceModel: "Pixel"});
            const favC = listLanTempFavorites().find(item => item.deviceId === "legacy:device-3");
            add("fingerprint_match_updates", !!observedC && favC?.name === "指纹刷新名" && favC?.customAlias !== true, JSON.stringify({observedC: !!observedC, name: favC?.name}));

            const same = syncLanTempFavoriteAlias("localsend:FP-A", "新别名");
            const afterSame = listLanTempFavorites().find(item => item.deviceId === "localsend:FP-A");
            add("same_alias_noop", same.updated === false && afterSame?.name === "新别名", JSON.stringify({updated: same.updated, name: afterSame?.name}));

            const customDirect = syncLanTempFavoriteAlias("localsend:FP-B", "强行刷新");
            const afterCustom = listLanTempFavorites().find(item => item.deviceId === "localsend:FP-B");
            add("custom_direct_protected", customDirect.updated === false && afterCustom?.name === "我的自定义名" && afterCustom?.customAlias === true, JSON.stringify({updated: customDirect.updated, name: afterCustom?.name}));

            const countBefore = listLanTempFavorites().length;
            observeLocalSendRegisterPeer({name: "路人设备", address: "192.168.1.13", port: 53317, tls: false, fingerprint: "FP-UNKNOWN", version: "2.2", deviceModel: "Pixel"});
            const unknownDirect = syncLanTempFavoriteAlias("localsend:FP-UNKNOWN", "路人设备");
            const countAfter = listLanTempFavorites().length;
            add("unknown_not_added", countBefore === countAfter && unknownDirect.updated === false && !listLanTempFavorites().some(item => item.deviceId === "localsend:FP-UNKNOWN"), JSON.stringify({countBefore, countAfter, updated: unknownDirect.updated}));

            const empty = syncLanTempFavoriteAlias("localsend:FP-A", "   ");
            const afterEmpty = listLanTempFavorites().find(item => item.deviceId === "localsend:FP-A");
            add("empty_alias_ignored", empty.updated === false && afterEmpty?.name === "新别名", JSON.stringify({updated: empty.updated, name: afterEmpty?.name}));
        } catch (e) {
            add("selftest_exception", false, String((e as Error)?.stack || e));
        } finally {
            try {
                if (rawBackup === null || rawBackup === undefined) localStorage.removeItem(TEMP_FAVORITES_KEY);
                else localStorage.setItem(TEMP_FAVORITES_KEY, rawBackup);
            } catch { /* 忽略 */ }
            try { resetLanDiscoveryStoreForTest(); } catch { /* 忽略 */ }
            try { clearLanPeers(); } catch { /* 忽略 */ }
        }
    } catch (e) {
        add("selftest_outer_exception", false, String((e as Error)?.message || e));
    }
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.579 同名文件序号递增去重自检：参考 LocalSend withCount/file_saver，已有 ` (N)` 序号替换式递增，桌面端额外跑真实磁盘冲突解析。 */
export async function lanTempNameCount0579ForTest(): Promise<{ok: boolean; skipped?: boolean; platform?: string; checks: Array<{name: string; pass: boolean; detail?: string}>; skippedReason?: string}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    try {
        const cases: Array<[string, string, number, string]> = [
            ["name_without_ext_count_1", "myFile", 1, "myFile (1)"],
            ["name_count_replaces_existing", "myFile (1)", 2, "myFile (2)"],
            ["name_keep_ext", "photo.jpg", 2, "photo (2).jpg"],
            ["name_replace_existing_keep_ext", "photo (1).jpg", 3, "photo (3).jpg"],
            ["name_keep_ext_case", "Photo.JPG", 2, "Photo (2).JPG"],
            ["leading_dot_no_ext", ".bashrc", 2, ".bashrc (2)"],
            ["leading_dot_with_ext", ".config.json", 2, ".config (2).json"],
        ];
        for (const [name, input, count, expected] of cases) {
            const got = lanTempNameWithCount(input, count);
            add(name, got === expected, JSON.stringify({input, count, got, expected}));
        }
        const d1 = dedupeTempRel("photo (1).jpg", new Set(["photo (1).jpg"]));
        add("dedupe_existing_counter", d1 === "photo (2).jpg", d1);
        const d2 = dedupeTempRel("myFile (1)", new Set(["myFile (1)", "myFile (2)"]));
        add("dedupe_chain", d2 === "myFile (3)", d2);
        const d3 = dedupeTempRel(".bashrc", new Set([".bashrc"]));
        add("dedupe_leading_dot", d3 === ".bashrc (1)", d3);
    } catch (e) {
        add("pure_exception", false, String((e as Error)?.stack || e));
    }
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，仅执行纯逻辑断言"};
    }
    try {
        const fs = req("fs");
        const pathMod = req("path");
        const os = req("os");
        const tmp = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-count0579-"));
        try {
            fs.writeFileSync(pathMod.join(tmp, "photo (1).jpg"), "x");
            const r1 = resolveLanTempDestinationForTest(tmp, "photo (1).jpg", false);
            add("disk_counted_file_increments", r1.rel === "photo (2).jpg", JSON.stringify(r1));
            fs.writeFileSync(pathMod.join(tmp, ".bashrc"), "x");
            const r2 = resolveLanTempDestinationForTest(tmp, ".bashrc", false);
            add("disk_hidden_file", r2.rel === ".bashrc (1)", JSON.stringify(r2));
            fs.writeFileSync(pathMod.join(tmp, ".config.json"), "x");
            fs.writeFileSync(pathMod.join(tmp, ".config (1).json"), "x");
            const r3 = resolveLanTempDestinationForTest(tmp, ".config.json", false);
            add("disk_hidden_ext_existing_counter", r3.rel === ".config (2).json", JSON.stringify(r3));
            fs.writeFileSync(pathMod.join(tmp, "docs (1)"), "x");
            const r4 = resolveLanTempDestinationForTest(tmp, "docs (1)/a.txt", false);
            add("disk_parent_counted_increments", r4.rel === "docs (2)/a.txt", JSON.stringify(r4));
        } finally {
            try { fs.rmSync(tmp, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    } catch (e) {
        add("disk_exception", false, String((e as Error)?.stack || e));
    }
    return {ok: checks.every(c => c.pass), skipped: false, platform: "desktop", checks};
}

/**
 * 0.6.595 临时收发根目录约束自检（参考 Syncthing 738262989 os.Root 沙箱）：
 * 临时接收落盘、暂存分片、共享下载读取均在真实路径根内运行；根外符号链接/junction、
 * dangling 链接与覆盖目标为链接时必须拒绝或改名避让，根外文件保持原样。
 */
export async function lanTempPathGuard0595ForTest(): Promise<{ok: boolean; skipped?: boolean; platform?: string; checks: Array<{name: string; pass: boolean; detail?: string}>; skippedReason?: string}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    try {
        const pure: Array<[string, string, string, boolean]> = [
            ["rel_inside_not_escape", "a/b.txt", "/", false],
            ["rel_root_self_not_escape", "", "/", false],
            ["rel_parent_escape", "../secret", "/", true],
            ["rel_windows_parent_escape", "..\\secret", "\\", true],
            ["rel_abs_escape", "/etc/passwd", "/", true],
            ["rel_drive_escape", "C:/Windows", "\\", true],
        ];
        for (const [name, rel, sep, expected] of pure) {
            const got = lanTempRelativeEscapesRoot(rel, sep);
            add(name, got === expected, JSON.stringify({rel, sep, got, expected}));
        }
    } catch (e) {
        add("pure_exception", false, String((e as Error)?.stack || e));
    }
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.pass), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，仅执行纯路径边界断言"};
    }
    try {
        const fs = req("fs");
        const pathMod = req("path");
        const os = req("os");
        const base = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-guard0595-"));
        const receive = pathMod.join(base, "receive");
        const outside = pathMod.join(base, "outside");
        const shareFolder = pathMod.join(base, "share");
        fs.mkdirSync(receive, {recursive: true});
        fs.mkdirSync(outside, {recursive: true});
        fs.mkdirSync(shareFolder, {recursive: true});
        const victim = pathMod.join(outside, "victim.txt");
        fs.writeFileSync(victim, "KEEP");
        const isWin = process.platform === "win32";
        // Windows 普通用户无 SeCreateSymbolicLinkPrivilege，目录 junction 同样满足 lstat/realpath 链接语义；POSIX 用目录符号链接。
        const makeDirLink = (target: string, link: string): void => { fs.symlinkSync(target, link, isWin ? "junction" : "dir"); };
        const guard = (root: string, target: string, label: string, opts?: {allowFinalSymlink?: boolean}): string => lanTempAssertNativePathWithinRoot(root, target, label, fs, pathMod, opts);
        const errCode = (fn: () => any): string => {
            try { fn(); return ""; } catch (e: any) { return String(e?.code || e?.message || e); }
        };
        try {
            const plain = pathMod.join(receive, "new.txt");
            let plainOk = false;
            try { plainOk = guard(receive, plain, "new.txt") === plain; } catch { plainOk = false; }
            add("guard_regular_missing_ok", plainOk);
            const lexicalCode = errCode(() => guard(receive, pathMod.join(receive, "..", "outside", "victim.txt"), "lexical-escape"));
            add("guard_lexical_parent_escape_rejected", lexicalCode === "LAN_TEMP_SYMLINK_TRAVERSAL", lexicalCode);
            const dirLink = pathMod.join(receive, "dir-link");
            makeDirLink(outside, dirLink);
            const dirLinkCode = errCode(() => guard(receive, pathMod.join(dirLink, "x.txt"), "dir-link/x.txt"));
            add("guard_parent_junction_outside_rejected", dirLinkCode === "LAN_TEMP_SYMLINK_TRAVERSAL", dirLinkCode);
            const writeLink = pathMod.join(receive, "write-link.txt");
            makeDirLink(outside, writeLink);
            const writeLinkCode = errCode(() => guard(receive, writeLink, "write-link.txt"));
            add("guard_final_symlink_write_rejected", writeLinkCode === "LAN_TEMP_SYMLINK_TRAVERSAL", writeLinkCode);
            const readLinkCode = errCode(() => guard(receive, writeLink, "write-link.txt", {allowFinalSymlink: true}));
            add("guard_final_symlink_read_outside_rejected", readLinkCode === "LAN_TEMP_SYMLINK_TRAVERSAL", readLinkCode);
            const danglingTarget = pathMod.join(outside, "dangling-target-dir");
            const danglingLink = pathMod.join(receive, "dangling-file.txt");
            makeDirLink(danglingTarget, danglingLink);
            const danglingWriteCode = errCode(() => guard(receive, danglingLink, "dangling-file.txt"));
            const danglingReadCode = errCode(() => guard(receive, danglingLink, "dangling-file.txt", {allowFinalSymlink: true}));
            add("guard_dangling_final_symlink_rejected", danglingWriteCode === "LAN_TEMP_SYMLINK_TRAVERSAL" && danglingReadCode === "LAN_TEMP_SYMLINK_TRAVERSAL", JSON.stringify({danglingWriteCode, danglingReadCode}));

            const renamed = resolveLanTempDestinationForTest(receive, "write-link.txt", false);
            add("collision_renames_final_symlink", renamed.rel === "write-link (1).txt" && renamed.overwrite === false, JSON.stringify(renamed));
            const renamedDangling = resolveLanTempDestinationForTest(receive, "dangling-file.txt", false);
            add("collision_renames_dangling_symlink", renamedDangling.rel === "dangling-file (1).txt" && renamedDangling.overwrite === false, JSON.stringify(renamedDangling));
            const overwriteLink = resolveLanTempDestinationForTest(receive, "write-link.txt", true);
            add("overwrite_does_not_follow_symlink", overwriteLink.rel === "write-link (1).txt" && overwriteLink.overwrite === false, JSON.stringify(overwriteLink));
            const regular = pathMod.join(receive, "regular.txt");
            fs.writeFileSync(regular, "OLD");
            const overwriteRegular = resolveLanTempDestinationForTest(receive, "regular.txt", true);
            add("overwrite_regular_file_still_allowed", overwriteRegular.rel === "regular.txt" && overwriteRegular.overwrite === true, JSON.stringify(overwriteRegular));

            const e2eLink = pathMod.join(receive, "e2e.txt");
            makeDirLink(outside, e2eLink);
            const e2eDest = resolveLanTempDestinationForTest(receive, "e2e.txt", true);
            const e2ePart = pathMod.join(receive, ".e2e-part.txt");
            fs.writeFileSync(e2ePart, "NEW");
            moveIntoPlaceAbs(e2ePart, e2eDest.abs, e2eDest.overwrite, fs);
            const e2eOk = e2eDest.rel === "e2e (1).txt"
                && fs.readFileSync(victim, "utf8") === "KEEP"
                && fs.readFileSync(e2eDest.abs, "utf8") === "NEW";
            add("e2e_write_symlink_preserves_outside", e2eOk, JSON.stringify({rel: e2eDest.rel, victim: fs.readFileSync(victim, "utf8")}));
            const e2eDangOut = pathMod.join(outside, "e2e-new-outside-dir");
            const e2eDangLink = pathMod.join(receive, "e2e-dang.txt");
            makeDirLink(e2eDangOut, e2eDangLink);
            const e2eDangDest = resolveLanTempDestinationForTest(receive, "e2e-dang.txt", false);
            const e2eDangPart = pathMod.join(receive, ".e2e-dang-part.txt");
            fs.writeFileSync(e2eDangPart, "DANG-NEW");
            moveIntoPlaceAbs(e2eDangPart, e2eDangDest.abs, e2eDangDest.overwrite, fs);
            const e2eDangOk = e2eDangDest.rel === "e2e-dang (1).txt"
                && !fs.existsSync(e2eDangOut)
                && fs.readFileSync(e2eDangDest.abs, "utf8") === "DANG-NEW";
            add("e2e_write_dangling_symlink_no_outside_create", e2eDangOk, JSON.stringify({rel: e2eDangDest.rel, outsideCreated: fs.existsSync(e2eDangOut)}));

            const parentLink = pathMod.join(receive, "parent-link");
            makeDirLink(outside, parentLink);
            const parentRenamed = resolveLanTempDestinationForTest(receive, "parent-link/file.txt", false);
            add("parent_symlink_collision_renamed", parentRenamed.rel === "parent-link (1)/file.txt", JSON.stringify(parentRenamed));

            const stgId = "guard0595";
            const stgLink = pathMod.join(receive, ".syfe-temp-" + stgId);
            makeDirLink(outside, stgLink);
            const stgCode = errCode(() => tempDirReady({savedDir: receive, stagingDir: stgLink} as any));
            add("tempdir_rejects_staging_symlink", stgCode === "LAN_TEMP_SYMLINK_TRAVERSAL", stgCode);

            const shareFile = pathMod.join(shareFolder, "inside.txt");
            fs.writeFileSync(shareFile, "INSIDE");
            const folderRoots = lanTempBuildShareAllowedRoots([shareFolder]);
            let insideOk = false;
            try { lanTempAssertShareFileReadable(folderRoots, shareFile, "inside.txt", fs, pathMod); insideOk = true; } catch { insideOk = false; }
            add("share_read_inside_allowed", folderRoots.length === 1 && insideOk, JSON.stringify(folderRoots));
            const shareEvil = pathMod.join(shareFolder, "evil.txt");
            makeDirLink(outside, shareEvil);
            const shareEvilCode = errCode(() => lanTempAssertShareFileReadable(folderRoots, shareEvil, "evil.txt", fs, pathMod));
            add("share_read_symlink_outside_rejected", shareEvilCode === "LAN_TEMP_SYMLINK_TRAVERSAL", shareEvilCode);

            const targetA = pathMod.join(outside, "target-a.txt");
            const targetB = pathMod.join(outside, "target-b.txt");
            fs.writeFileSync(targetA, "A");
            fs.writeFileSync(targetB, "B");
            // 直接共享单个文件：文件根只允许精确匹配，同目录另一个文件（realpath 前缀相同）也必须拒绝。
            const fileRoot = lanTempBuildShareAllowedRoots([targetA]);
            let exactAOk = false;
            try { lanTempAssertShareFileReadable(fileRoot, targetA, "target-a.txt", fs, pathMod); exactAOk = true; } catch { exactAOk = false; }
            const exactBCode = errCode(() => lanTempAssertShareFileReadable(fileRoot, targetB, "target-b.txt", fs, pathMod));
            // 直接共享目录链接：开始时解析到目标目录，链接重指向其他目录后必须拒绝。
            const directDirA = pathMod.join(outside, "direct-a");
            const directDirB = pathMod.join(outside, "direct-b");
            fs.mkdirSync(directDirA, {recursive: true});
            fs.mkdirSync(directDirB, {recursive: true});
            const directLink = pathMod.join(base, "direct-link");
            makeDirLink(directDirA, directLink);
            const directRoots = lanTempBuildShareAllowedRoots([directLink]);
            let directBeforeOk = false;
            try { lanTempAssertShareFileReadable(directRoots, directLink, "direct-link", fs, pathMod); directBeforeOk = true; } catch { directBeforeOk = false; }
            fs.unlinkSync(directLink);
            makeDirLink(directDirB, directLink);
            const retargetCode = errCode(() => lanTempAssertShareFileReadable(directRoots, directLink, "direct-link", fs, pathMod));
            add("share_direct_symlink_retarget_rejected",
                fileRoot.length === 1 && exactAOk && exactBCode === "LAN_TEMP_SYMLINK_TRAVERSAL"
                && directRoots.length === 1 && directBeforeOk && retargetCode === "LAN_TEMP_SYMLINK_TRAVERSAL",
                JSON.stringify({exactAOk, exactBCode, directBeforeOk, retargetCode}));

            const swapFile = pathMod.join(shareFolder, "swap.txt");
            fs.writeFileSync(swapFile, "SWAP");
            const swapRoots = lanTempBuildShareAllowedRoots([shareFolder]);
            let swapBeforeOk = false;
            try { lanTempAssertShareFileReadable(swapRoots, swapFile, "swap.txt", fs, pathMod); swapBeforeOk = true; } catch { swapBeforeOk = false; }
            fs.unlinkSync(swapFile);
            makeDirLink(outside, swapFile);
            const swapCode = errCode(() => lanTempAssertShareFileReadable(swapRoots, swapFile, "swap.txt", fs, pathMod));
            add("share_regular_file_swapped_to_symlink_rejected", swapBeforeOk && swapCode === "LAN_TEMP_SYMLINK_TRAVERSAL", JSON.stringify({swapBeforeOk, swapCode}));

            try {
                const snap = await startLanTempDownloadShare(null, [shareFolder]);
                const share = sharedDownloadRuntime().share;
                const roots = Array.isArray(share?.allowedRoots) ? share!.allowedRoots : [];
                const ok = snap.fileCount === 1
                    && roots.length === 1
                    && roots[0] === fs.realpathSync(shareFolder);
                add("share_start_records_allowed_roots", ok, JSON.stringify({fileCount: snap.fileCount, roots}));
            } finally {
                try { stopLanTempDownloadShare(); } catch { /* 忽略 */ }
            }
        } finally {
            try { fs.rmSync(base, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    } catch (e) {
        add("disk_exception", false, String((e as Error)?.stack || e));
    }
    return {ok: checks.every(c => c.pass), skipped: false, platform: "desktop", checks};
}

/** 0.6.580 公告应答 register 确认与不可达诊断自检：参考 LocalSend answer_announcement / dial / DiscoveryEvent::Unreachable。 */
export async function lanTempAnnouncementProbe0580ForTest(): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: string}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    const makePeer = (fp: string, alias: string, address: string, port = 53317, extra: Partial<LanPeer> = {}): LanPeer => ({
        deviceId: `localsend:${fp}`, name: alias, address, port, roots: [], lastSeen: Date.now(), tempEnabled: true, tempToken: "",
        tempPinRequired: false, tempSenderId: fp, protocol: "localsend", version: "2.2", deviceModel: "Pixel", tls: false, ...extra,
    });
    const announcement = (alias: string, fp: string, port = 53317, protocol = "http"): string => JSON.stringify({
        alias, version: "2.2", fingerprint: fp, port, protocol, deviceModel: "Pixel",
    });
    const resetBoth = (): void => {
        try { resetLanDiscoveryStoreForTest(); } catch { /* 忽略 */ }
        try { clearLanPeers(); } catch { /* 忽略 */ }
    };

    // 1. 公告只记录未确认观察，不进入可发送设备表
    try {
        resetBoth();
        const fp = "FP-0580-ANNOUNCE";
        const injected = injectLanLocalSendAnnouncementForTest(announcement("Shy Apple", fp), "192.168.60.10", {probe: false});
        const rec = getLanDeviceDiscoveryRecord(`localsend:${fp}`);
        const listed = listLanPeers().some(p => p.deviceId === `localsend:${fp}`);
        const pass = injected === true && !listed && !!rec && rec.confirmed === false && rec.alias === "Shy Apple"
            && rec.channels.length === 1 && rec.channels[0].outbound === "untested" && getLanDiscoveryConfirmationCount() === 0;
        add("announcement_not_confirmed", pass, JSON.stringify({injected, listed, confirmed: rec?.confirmed, alias: rec?.alias, channels: rec?.channels, count: getLanDiscoveryConfirmationCount()}));
    } catch (e) { add("announcement_not_confirmed", false, String((e as Error)?.stack || e)); }

    // 2. 应答 register 成功：确认并加入在线设备表，写 [DISCOVER] 调试日志（默认 500ms 超时）
    try {
        resetBoth();
        const logs: string[] = [];
        let probeArgs: any = null;
        const peer = makePeer("FP-0580-OK", "Nice Banana", "192.168.60.11");
        const res = await answerLanTempLocalSendAnnouncement(peer, {
            skipDedupe: true,
            log: (line) => logs.push(line),
            probeRegister: async (baseUrl, timeoutMs, _signal, expected) => {
                probeArgs = {baseUrl, timeoutMs, expected};
                return {name: "Nice Banana", fingerprint: "FP-0580-OK", version: "2.2", deviceModel: "Pixel", download: false};
            },
            probeV3: async () => { throw new Error("v3 should not be called"); },
        });
        const listed = listLanPeers().find(p => p.deviceId === "localsend:FP-0580-OK");
        const rec = getLanDeviceDiscoveryRecord("localsend:FP-0580-OK");
        const pass = res.ok === true && res.unreachable === false && !!listed && listed.name === "Nice Banana"
            && rec?.confirmed === true && probeArgs?.baseUrl === "http://192.168.60.11:53317"
            && probeArgs?.timeoutMs === LAN_LOCALSEND_ANNOUNCEMENT_PROBE_TIMEOUT_MS && probeArgs?.timeoutMs === 500
            && probeArgs?.expected === undefined && logs.includes("[DISCOVER] Nice Banana (192.168.60.11, model: Pixel)");
        add("probe_success_confirms", pass, JSON.stringify({ok: res.ok, listed: listed?.name, confirmed: rec?.confirmed, probeArgs, logs}));
    } catch (e) { add("probe_success_confirms", false, String((e as Error)?.stack || e)); }

    // 3. 未确认设备应答失败（不可达）：只记 [UNREACHABLE]，不加入设备表，通道标记 failed
    try {
        resetBoth();
        const fp = "FP-0580-DEAD";
        injectLanLocalSendAnnouncementForTest(announcement("Shy Apple", fp), "192.168.60.12", {probe: false});
        const logs: string[] = [];
        const peer = makePeer(fp, "Shy Apple", "192.168.60.12", 53317, {deviceModel: ""});
        const res = await answerLanTempLocalSendAnnouncement(peer, {
            skipDedupe: true,
            log: (line) => logs.push(line),
            probeRegister: async () => { throw Object.assign(new Error("connection refused"), {unreachable: true}); },
            probeV3: async () => { throw new Error("v3 should not be called"); },
        });
        const rec = getLanDeviceDiscoveryRecord(`localsend:${fp}`);
        const channel = rec?.channels.find(c => c.port === 53317);
        const listed = listLanPeers().some(p => p.deviceId === `localsend:${fp}`);
        const pass = res.ok === false && res.unreachable === true && res.loggedUnreachable === true && !listed
            && rec?.confirmed === false && rec?.alias === "Shy Apple" && channel?.outbound === "failed"
            && String(channel?.outboundError || "").includes("connection refused")
            && logs.includes("[UNREACHABLE] Shy Apple (192.168.60.12:53317): connection refused")
            && getLanDiscoveryConfirmationCount() === 0;
        add("unreachable_logged_not_listed", pass, JSON.stringify({res, listed, confirmed: rec?.confirmed, channel, logs, count: getLanDiscoveryConfirmationCount()}));
    } catch (e) { add("unreachable_logged_not_listed", false, String((e as Error)?.stack || e)); }

    // 4. 已确认设备后来探测失败：保留原设备与别名，不误报 [UNREACHABLE]，只把对应通道记为 failed
    try {
        resetBoth();
        const fp = "FP-0580-KEEP";
        const good = makePeer(fp, "Confirmed", "192.168.60.13");
        await answerLanTempLocalSendAnnouncement(good, {
            skipDedupe: true,
            log: () => undefined,
            probeRegister: async () => ({name: "Confirmed", fingerprint: fp, version: "2.2", deviceModel: "Pixel"}),
        });
        injectLanLocalSendAnnouncementForTest(announcement("Impostor", fp), "192.168.60.13", {probe: false});
        const logs: string[] = [];
        const failed = await answerLanTempLocalSendAnnouncement(makePeer(fp, "Impostor", "192.168.60.13"), {
            skipDedupe: true,
            log: (line) => logs.push(line),
            probeRegister: async () => { throw Object.assign(new Error("timed out"), {unreachable: true}); },
        });
        const kept = listLanPeers().find(p => p.deviceId === `localsend:${fp}`);
        const rec = getLanDeviceDiscoveryRecord(`localsend:${fp}`);
        const channel = rec?.channels.find(c => c.port === 53317);
        const pass = failed.ok === false && failed.unreachable === true && failed.loggedUnreachable === false
            && kept?.name === "Confirmed" && rec?.confirmed === true && rec?.alias === "Confirmed"
            && channel?.outbound === "failed" && logs.length === 0;
        add("confirmed_kept_on_failure", pass, JSON.stringify({failed, kept: kept?.name, alias: rec?.alias, confirmed: rec?.confirmed, channel, logs}));
    } catch (e) { add("confirmed_kept_on_failure", false, String((e as Error)?.stack || e)); }

    // 5. 对端已应答但 HTTP 状态错误/响应无效：不算不可达，不写 [UNREACHABLE]、不标 failed
    try {
        resetBoth();
        const fp = "FP-0580-HTTP";
        injectLanLocalSendAnnouncementForTest(announcement("Api Error", fp), "192.168.60.14", {probe: false});
        const logs: string[] = [];
        const res = await answerLanTempLocalSendAnnouncement(makePeer(fp, "Api Error", "192.168.60.14"), {
            skipDedupe: true,
            log: (line) => logs.push(line),
            probeRegister: async () => { throw Object.assign(new Error("HTTP 403 forbidden"), {status: 403}); },
        });
        const rec = getLanDeviceDiscoveryRecord(`localsend:${fp}`);
        const channel = rec?.channels.find(c => c.port === 53317);
        const pass = res.ok === false && res.unreachable === false && res.loggedUnreachable === false && logs.length === 0
            && rec?.confirmed === false && channel?.outbound === "untested" && !listLanPeers().some(p => p.deviceId === `localsend:${fp}`);
        add("answered_error_not_unreachable", pass, JSON.stringify({res, confirmed: rec?.confirmed, channel, logs}));
    } catch (e) { add("answered_error_not_unreachable", false, String((e as Error)?.stack || e)); }

    // 6. HTTPS 公告固定声称的证书指纹；v2 register 返回 404/405/501 时回退 v3 握手并继续固定同一指纹
    try {
        resetBoth();
        const logs: string[] = [];
        let regArgs: any = null;
        let v3Args: any = null;
        const peer = makePeer("FP-0580-TLS", "HTTPS Device", "192.168.60.15", 53317, {tls: true, certFingerprint: "AABBCC"});
        const res = await answerLanTempLocalSendAnnouncement(peer, {
            skipDedupe: true,
            log: (line) => logs.push(line),
            probeRegister: async (baseUrl, timeoutMs, _signal, expected) => {
                regArgs = {baseUrl, timeoutMs, expected};
                throw Object.assign(new Error("not found"), {status: 404});
            },
            probeV3: async (baseUrl, timeoutMs, _signal, expected) => {
                v3Args = {baseUrl, timeoutMs, expected};
                return {name: "HTTPS Device", fingerprint: "AABBCC", version: "2.2", deviceModel: "Tablet"};
            },
        });
        const rec = getLanDeviceDiscoveryRecord("localsend:AABBCC");
        const pass = res.ok === true && regArgs?.baseUrl === "https://192.168.60.15:53317"
            && regArgs?.timeoutMs === 500 && regArgs?.expected === "AABBCC"
            && v3Args?.baseUrl === "https://192.168.60.15:53317" && v3Args?.expected === "AABBCC"
            && rec?.confirmed === true && rec?.verified === true
            && logs.includes("[DISCOVER] HTTPS Device (192.168.60.15, model: Tablet)");
        add("https_pin_and_v3_fallback", pass, JSON.stringify({ok: res.ok, regArgs, v3Args, confirmed: rec?.confirmed, verified: rec?.verified, logs}));
    } catch (e) { add("https_pin_and_v3_fallback", false, String((e as Error)?.stack || e)); }

    // 7. 同一公告突发（并发重复探测）合并为一次请求
    try {
        resetBoth();
        let calls = 0;
        let release: (v: any) => void = () => undefined;
        const gate = new Promise<any>(resolve => { release = resolve; });
        const peer = makePeer("FP-0580-DEDUPE", "Burst", "192.168.60.16");
        const options = {
            log: () => undefined,
            probeRegister: async () => {
                calls++;
                await gate;
                return {name: "Burst", fingerprint: "FP-0580-DEDUPE", version: "2.2", deviceModel: "Pixel"};
            },
        };
        const a = answerLanTempLocalSendAnnouncement(peer, options);
        const b = answerLanTempLocalSendAnnouncement(peer, options);
        release(undefined);
        const [ra, rb] = await Promise.all([a, b]);
        add("burst_dedupe_inflight", calls === 1 && ra.ok === true && rb.ok === true, JSON.stringify({calls, ra: ra.ok, rb: rb.ok}));
    } catch (e) { add("burst_dedupe_inflight", false, String((e as Error)?.stack || e)); }

    // 8. 日志格式与不可达错误分类
    try {
        const modelLine = formatLanLocalSendDiscoveryDebugLine({name: "A", address: "1.2.3.4", deviceModel: "Pixel"});
        const noModelLine = formatLanLocalSendDiscoveryDebugLine({name: "B", address: "1.2.3.5", deviceModel: ""});
        const unreachableLine = formatLanLocalSendUnreachableDebugLine({name: "C", address: "1.2.3.6", port: 53317}, new Error("connect ECONNREFUSED"));
        const eNet = new Error("无法连接 http://1.2.3.6:53317: connect ECONNREFUSED");
        const eBody = new Error("目标不是第三方互传 v2 接收端（register 接口无有效响应）");
        const e403 = Object.assign(new Error("forbidden"), {status: 403});
        const pass = modelLine === "[DISCOVER] A (1.2.3.4, model: Pixel)" && noModelLine === "[DISCOVER] B (1.2.3.5)"
            && unreachableLine === "[UNREACHABLE] C (1.2.3.6:53317): connect ECONNREFUSED"
            && isLanLocalSendUnreachableProbeError(eNet) === true && isLanLocalSendUnreachableProbeError(eBody) === false
            && isLanLocalSendUnreachableProbeError(e403) === false;
        add("format_and_error_classification", pass, JSON.stringify({modelLine, noModelLine, unreachableLine}));
    } catch (e) { add("format_and_error_classification", false, String((e as Error)?.stack || e)); }

    resetBoth();
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.601 自检：公告应答探测有界并发池与队列背压（参考 LocalSend bbb308ce，避免公告洪水阻塞 register 响应与扫描收尾）。 */
export async function lanTempAnnouncementBackpressure0601ForTest(): Promise<{
    ok: boolean;
    skipped: boolean;
    platform: string;
    maxConcurrency: number;
    maxQueued: number;
    checks: Array<{name: string; pass: boolean; detail?: string}>;
}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    const makePeer = (i: number): LanPeer => {
        const fp = `FP-0601-${i}`;
        return {
            deviceId: `localsend:${fp}`, name: `Peer ${i}`, address: `192.168.61.${(i % 200) + 1}`, port: 54000 + i, roots: [], lastSeen: Date.now(),
            tempEnabled: true, tempToken: "", tempPinRequired: false, tempSenderId: fp, protocol: "localsend", version: "2.2", deviceModel: "Test", tls: false,
        };
    };
    const baseOptions = (p: LanPeer, probeRegister: (baseUrl: string, timeoutMs: number, signal?: AbortSignal, expectedFingerprint?: string) => Promise<any>) => ({
        observe: () => p,
        log: () => undefined,
        recordFailure: () => undefined,
        probeRegister,
        probeV3: async () => { throw new Error("v3 should not be called"); },
    });
    const waitIdle = async (): Promise<boolean> => {
        for (let i = 0; i < 150; i++) {
            const st = snapshotLocalSendAnnouncementProbePool();
            if (st.active === 0 && st.queued === 0) return true;
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        return false;
    };
    try {
        const idle = await waitIdle();
        const resetOk = idle && resetLocalSendAnnouncementProbePoolStatsForTest();
        if (!resetOk) throw new Error("probe pool did not become idle before test");

        // 1. 24 个不同设备的公告同时到达：最多 8 个并发探测，其余排队，全部最终确认成功
        try {
            let running = 0;
            let peakRunning = 0;
            const peers = Array.from({length: 24}, (_, i) => makePeer(100 + i));
            const results = await Promise.all(peers.map(p => answerLanTempLocalSendAnnouncement(p, baseOptions(p, async () => {
                running++;
                peakRunning = Math.max(peakRunning, running);
                await new Promise(resolve => setTimeout(resolve, 25));
                running--;
                return {name: p.name, fingerprint: p.tempSenderId, version: "2.2", deviceModel: "Test"};
            }))));
            const st = snapshotLocalSendAnnouncementProbePool();
            const pass = results.every(r => r.ok === true) && peakRunning <= LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY
                && st.peakActive === LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY && st.dropped === 0
                && st.active === 0 && st.queued === 0 && st.completed === 24 && st.peakQueued > 0;
            add("concurrency_cap_and_drain", pass, JSON.stringify({peakRunning, st}));
        } catch (e) { add("concurrency_cap_and_drain", false, String((e as Error)?.stack || e)); }

        await waitIdle();
        resetLocalSendAnnouncementProbePoolStatsForTest();

        // 2. 100 个不同设备公告洪峰：8 个执行 + 64 个排队，其余 28 个立即以 queue-full 丢弃且不触发探测
        try {
            let releaseGate: () => void = () => undefined;
            const gate = new Promise<void>(resolve => { releaseGate = resolve; });
            let started = 0;
            let running = 0;
            let peakRunning = 0;
            const peers = Array.from({length: 100}, (_, i) => makePeer(300 + i));
            const promises = peers.map(p => answerLanTempLocalSendAnnouncement(p, baseOptions(p, async () => {
                started++;
                running++;
                peakRunning = Math.max(peakRunning, running);
                await gate;
                running--;
                return {name: p.name, fingerprint: p.tempSenderId, version: "2.2", deviceModel: "Test"};
            })));
            const before = snapshotLocalSendAnnouncementProbePool();
            // 让已入队微任务有机会启动，但闸门未放开前并发数不会超过 8
            await new Promise(resolve => setTimeout(resolve, 10));
            const mid = snapshotLocalSendAnnouncementProbePool();
            releaseGate();
            const results = await Promise.all(promises);
            const okCount = results.filter(r => r.ok === true).length;
            const queueFull = results.filter(r => r.skipped === "queue-full" && r.unreachable === false && r.loggedUnreachable === false).length;
            const after = snapshotLocalSendAnnouncementProbePool();
            const pass = before.active === 8 && before.queued === 64 && before.dropped === 28
                && mid.active === 8 && mid.queued === 64 && mid.dropped === 28
                && started === 72 && peakRunning === 8 && okCount === 72 && queueFull === 28
                && after.active === 0 && after.queued === 0 && after.dropped === 28 && after.completed === 72;
            add("overflow_drops_newest_queue_full", pass, JSON.stringify({before, mid, after, started, peakRunning, okCount, queueFull}));
        } catch (e) { add("overflow_drops_newest_queue_full", false, String((e as Error)?.stack || e)); }

        await waitIdle();
        resetLocalSendAnnouncementProbePoolStatsForTest();

        // 3. 排队中的同一设备重复公告仍合并为同一个 Promise，只探测一次
        try {
            let releaseGate: () => void = () => undefined;
            const gate = new Promise<void>(resolve => { releaseGate = resolve; });
            let started = 0;
            const peers = Array.from({length: 9}, (_, i) => makePeer(500 + i));
            const optionsFor = (p: LanPeer) => baseOptions(p, async () => {
                started++;
                await gate;
                return {name: p.name, fingerprint: p.tempSenderId, version: "2.2", deviceModel: "Test"};
            });
            const firstEight = peers.slice(0, 8).map(p => answerLanTempLocalSendAnnouncement(p, optionsFor(p)));
            await new Promise(resolve => setTimeout(resolve, 5));
            const queuedPeer = peers[8];
            const a = answerLanTempLocalSendAnnouncement(queuedPeer, optionsFor(queuedPeer));
            const b = answerLanTempLocalSendAnnouncement(queuedPeer, optionsFor(queuedPeer));
            const queuedState = snapshotLocalSendAnnouncementProbePool();
            releaseGate();
            const [ra, rb] = await Promise.all([a, b]);
            const rest = await Promise.all(firstEight);
            const pass = a === b && queuedState.queued === 1 && ra.ok === true && rb.ok === true
                && rest.every(r => r.ok === true) && started === 9
                && snapshotLocalSendAnnouncementProbePool().active === 0 && snapshotLocalSendAnnouncementProbePool().queued === 0;
            add("queued_duplicate_still_deduped", pass, JSON.stringify({samePromise: a === b, queuedState, started}));
        } catch (e) { add("queued_duplicate_still_deduped", false, String((e as Error)?.stack || e)); }

        // 4. 显式 skipDedupe（测试/手动探测）不进入有界池，保持立即执行语义
        try {
            await waitIdle();
            resetLocalSendAnnouncementProbePoolStatsForTest();
            let bypassPool: boolean = false;
            const p = makePeer(700);
            const res = await answerLanTempLocalSendAnnouncement(p, {
                ...baseOptions(p, async () => {
                    const during = snapshotLocalSendAnnouncementProbePool();
                    bypassPool = during.active === 0 && during.completed === 0;
                    return {name: p.name, fingerprint: p.tempSenderId, version: "2.2", deviceModel: "Test"};
                }),
                skipDedupe: true,
            });
            const st = snapshotLocalSendAnnouncementProbePool();
            add("skip_dedupe_bypasses_pool", res.ok === true && Boolean(bypassPool) && st.active === 0 && st.completed === 0, JSON.stringify({bypassPool, st}));
        } catch (e) { add("skip_dedupe_bypasses_pool", false, String((e as Error)?.stack || e)); }
    } catch (e) {
        add("pool_test_exception", false, String((e as Error)?.stack || e));
    }
    await waitIdle();
    return {
        ok: checks.every(c => c.pass),
        skipped: false,
        platform: "shared",
        maxConcurrency: LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY,
        maxQueued: LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_QUEUED,
        checks,
    };
}

/** 0.6.581 自检：收藏/最近设备指纹固定与 HTTP 声明指纹核对、探测回退链路透传（参考 LocalSend 179ac170）。 */
export async function lanTempFavoritePin0581ForTest(
    getFavoriteSnapshot?: (deviceId: string) => any,
): Promise<{ok: boolean; checks: Array<{name: string; pass: boolean; detail?: string}>}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string) => checks.push({name, pass, detail});
    try {
        let mismatch: any = null;
        try { assertLanLocalSendExpectedFingerprint("aa:bb-cc", "AABBCC"); } catch (e) { mismatch = e; }
        let bad: any = null;
        try { assertLanLocalSendExpectedFingerprint("AABBCC", "AABBCD"); } catch (e) { bad = e; }
        let empty: any = null;
        try { assertLanLocalSendExpectedFingerprint("AABBCC", ""); } catch (e) { empty = e; }
        let firstUse: any = null;
        try { assertLanLocalSendExpectedFingerprint("", "CCDDEE"); } catch (e) { firstUse = e; }
        const pass = mismatch === null && firstUse === null && bad?.fingerprintMismatch === true
            && empty?.fingerprintMismatch === true
            && bad?.message === LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE
            && isLanLocalSendUnreachableProbeError(bad) === false
            && isLanLocalSendUnreachableProbeError(new Error("无法连接 https://1.2.3.4:53317: 对方证书指纹不匹配")) === false
            && normalizeLanLocalSendFingerprint("aa:bb cc-dd") === "AABBCCDD";
        add("normalize_and_assert", pass, String(bad?.message || ""));
    } catch (e) { add("normalize_and_assert", false, String((e as Error)?.stack || e)); }

    try {
        const httpFp = resolveLanLocalSendPinnedFingerprint({localSend: true, tls: false, fallbackFingerprint: "aa:bb", channelFingerprint: "CCDD"});
        const tlsFp = resolveLanLocalSendPinnedFingerprint({localSend: true, tls: true, fallbackFingerprint: "AABB", channelFingerprint: "CCDD"});
        const tlsFallback = resolveLanLocalSendPinnedFingerprint({localSend: true, tls: true, fallbackFingerprint: "AABB"});
        const httpNoFallback = resolveLanLocalSendPinnedFingerprint({localSend: true, tls: false, fallbackFingerprint: "", channelFingerprint: "CCDD"});
        const nonLs = resolveLanLocalSendPinnedFingerprint({localSend: false, tls: true, fallbackFingerprint: "AABB"});
        const recentDial = resolveLanLocalSendPinnedFingerprint({localSend: true, tls: false, fallbackFingerprint: " ee:ff "});
        const pass = httpFp === "AABB" && tlsFp === "CCDD" && tlsFallback === "AABB"
            && httpNoFallback === undefined && nonLs === undefined && recentDial === "EEFF";
        add("resolve_http_favorite_pin", pass, JSON.stringify({httpFp, tlsFp, tlsFallback, httpNoFallback, nonLs, recentDial}));
    } catch (e) { add("resolve_http_favorite_pin", false, String((e as Error)?.stack || e)); }

    try {
        const savedFavoritesRaw = localStorage.getItem(TEMP_FAVORITES_KEY);
        let snapshot: any = null;
        try {
            const testId = "localsend:0581FAVORITE";
            const testFp = "aabbccdd";
            writeTempFavorites([{
                deviceId: testId, name: "HTTP 收藏", address: "192.168.1.50", port: 53317,
                protocol: "localsend", tls: undefined, fingerprint: testFp,
                lastSeen: Date.now(), addedAt: Date.now(),
            }]);
            snapshot = getFavoriteSnapshot ? getFavoriteSnapshot(testId) : null;
        } finally {
            if (savedFavoritesRaw === null) localStorage.removeItem(TEMP_FAVORITES_KEY);
            else localStorage.setItem(TEMP_FAVORITES_KEY, savedFavoritesRaw);
        }
        const pass = !!getFavoriteSnapshot ? snapshot?.fingerprint === "AABBCCDD" && !snapshot?.tls : false;
        add("favorite_snapshot_http_pin", pass, JSON.stringify({hasCallback: !!getFavoriteSnapshot, snapshotFp: snapshot?.fingerprint, tls: snapshot?.tls}));
    } catch (e) { add("favorite_snapshot_http_pin", false, String((e as Error)?.stack || e)); }

    try {
        const calls: string[] = [];
        const got: Array<{fn: string; expected?: string; signal?: any}> = [];
        const fakeSignal = {aborted: false} as any;
        const deps = {
            register: async (_b: string, _t: number, s?: AbortSignal, fp?: string) => { calls.push("register"); got.push({fn: "register", expected: fp, signal: s}); return {fingerprint: "aabb"}; },
            ping: async () => { calls.push("ping"); throw new Error("should not call ping"); },
            probeV3: async () => { calls.push("v3"); throw new Error("should not call v3"); },
        };
        const res = await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, fakeSignal, "AA:BB", deps);
        const pass = res?.fingerprint === "aabb" && calls.join(",") === "register"
            && got[0]?.expected === "AABB" && got[0]?.signal === fakeSignal;
        add("probe_pin_forwarded_v2", pass, JSON.stringify({calls, got: got.map(g => ({fn: g.fn, expected: g.expected, sameSignal: g.signal === fakeSignal}))}));
    } catch (e) { add("probe_pin_forwarded_v2", false, String((e as Error)?.stack || e)); }

    try {
        const calls: string[] = [];
        const got: Array<{fn: string; expected?: string}> = [];
        const deps = {
            register: async () => { calls.push("register"); throw Object.assign(new Error("not found"), {status: 404}); },
            ping: async (_b: string, _t: number, _s?: AbortSignal, fp?: string) => { calls.push("ping"); got.push({fn: "ping", expected: fp}); return {fingerprint: "AABB"}; },
            probeV3: async () => { calls.push("v3"); throw new Error("should not call v3"); },
        };
        const res = await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, undefined, "aabb", deps);
        const pass = res?.fingerprint === "AABB" && calls.join(",") === "register,ping" && got[0]?.expected === "AABB";
        add("probe_v2_fallback_ping_pin", pass, JSON.stringify({calls, got}));
    } catch (e) { add("probe_v2_fallback_ping_pin", false, String((e as Error)?.stack || e)); }

    try {
        const calls: string[] = [];
        const got: Array<{fn: string; expected?: string}> = [];
        const deps = {
            register: async () => { calls.push("register"); throw Object.assign(new Error("not found"), {status: 405}); },
            ping: async () => { calls.push("ping"); throw Object.assign(new Error("not implemented"), {status: 501}); },
            probeV3: async (_b: string, _t: number, _s?: AbortSignal, fp?: string) => { calls.push("v3"); got.push({fn: "v3", expected: fp}); return {fingerprint: "AABB"}; },
        };
        const res = await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, undefined, "AABB", deps);
        const pass = res?.fingerprint === "AABB" && calls.join(",") === "register,ping,v3" && got[0]?.expected === "AABB";
        add("probe_ping_fallback_v3_pin", pass, JSON.stringify({calls, got}));
    } catch (e) { add("probe_ping_fallback_v3_pin", false, String((e as Error)?.stack || e)); }

    try {
        const calls: string[] = [];
        let error: any = null;
        const deps = {
            register: async () => { calls.push("register"); return {fingerprint: "CCDD"}; },
            ping: async () => { calls.push("ping"); return {fingerprint: "CCDD"}; },
            probeV3: async () => { calls.push("v3"); return {fingerprint: "CCDD"}; },
        };
        try { await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, undefined, "AABB", deps); } catch (e) { error = e; }
        const pass = error?.fingerprintMismatch === true && error?.message === LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE
            && calls.join(",") === "register" && isLanLocalSendUnreachableProbeError(error) === false;
        add("http_mismatch_rejected_no_fallback", pass, JSON.stringify({calls, message: error?.message}));
    } catch (e) { add("http_mismatch_rejected_no_fallback", false, String((e as Error)?.stack || e)); }

    try {
        const calls: string[] = [];
        let error: any = null;
        const deps = {
            register: async () => { calls.push("register"); return {fingerprint: ""}; },
            ping: async () => { calls.push("ping"); return {fingerprint: ""}; },
            probeV3: async () => { calls.push("v3"); return {fingerprint: ""}; },
        };
        try { await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, undefined, "AABB", deps); } catch (e) { error = e; }
        const pass = error?.fingerprintMismatch === true && calls.join(",") === "register";
        add("missing_claimed_fingerprint_rejected", pass, JSON.stringify({calls, message: error?.message}));
    } catch (e) { add("missing_claimed_fingerprint_rejected", false, String((e as Error)?.stack || e)); }

    try {
        const got: Array<string | undefined> = [];
        const deps = {
            register: async (_b: string, _t: number, _s?: AbortSignal, fp?: string) => { got.push(fp); return {fingerprint: "CCDD"}; },
            ping: async () => { throw new Error("should not call ping"); },
            probeV3: async () => { throw new Error("should not call v3"); },
        };
        const res = await runLanLocalSendProbe("http://192.168.1.9:53317", 3000, undefined, undefined, deps);
        const pass = res?.fingerprint === "CCDD" && got.length === 1 && got[0] === undefined;
        add("unpinned_manual_trust_first_use", pass, JSON.stringify({got, fingerprint: res?.fingerprint}));
    } catch (e) { add("unpinned_manual_trust_first_use", false, String((e as Error)?.stack || e)); }

    return {ok: checks.every(c => c.pass), checks};
}

const LOCAL_SEND_MIME_BY_EXT: Record<string, string> = {"123":"application/vnd.lotus-1-2-3",
    "3dml":"text/vnd.in3d.3dml","3ds":"image/x-3ds","3g2":"video/3gpp2","3gp":"video/3gpp",
    "7z":"application/x-7z-compressed","aab":"application/x-authorware-bin","aac":"audio/aac",
    "aam":"application/x-authorware-map","aas":"application/x-authorware-seg","abw":"application/x-abiword",
    "ac":"application/pkix-attr-cert","acc":"application/vnd.americandynamics.acc",
    "ace":"application/x-ace-compressed","acu":"application/vnd.acucobol","acutc":"application/vnd.acucorp",
    "adp":"audio/adpcm","aep":"application/vnd.audiograph","afm":"application/x-font-type1",
    "afp":"application/vnd.ibm.modcap","ahead":"application/vnd.ahead.space","ai":"application/postscript",
    "aif":"audio/x-aiff","aifc":"audio/x-aiff","aiff":"audio/x-aiff",
    "air":"application/vnd.adobe.air-application-installer-package+zip","ait":"application/vnd.dvb.ait",
    "ami":"application/vnd.amiga.ami","apk":"application/vnd.android.package-archive",
    "appcache":"text/cache-manifest","application":"application/x-ms-application",
    "apr":"application/vnd.lotus-approach","arc":"application/x-freearc","asc":"application/pgp-signature",
    "asf":"video/x-ms-asf","asm":"text/x-asm","aso":"application/vnd.accpac.simply.aso","asx":"video/x-ms-asf",
    "atc":"application/vnd.acucorp","atom":"application/atom+xml","atomcat":"application/atomcat+xml",
    "atomsvc":"application/atomsvc+xml","atx":"application/vnd.antix.game-component","au":"audio/basic",
    "avi":"video/x-msvideo","avif":"image/avif","aw":"application/applixware",
    "azf":"application/vnd.airzip.filesecure.azf","azs":"application/vnd.airzip.filesecure.azs",
    "azw":"application/vnd.amazon.ebook","bat":"application/x-msdownload","bcpio":"application/x-bcpio",
    "bdf":"application/x-font-bdf","bdm":"application/vnd.syncml.dm+wbxml","bed":"application/vnd.realvnc.bed",
    "bh2":"application/vnd.fujitsu.oasysprs","bin":"application/octet-stream","blb":"application/x-blorb",
    "blorb":"application/x-blorb","bmi":"application/vnd.bmi","bmp":"image/bmp","book":"application/vnd.framemaker",
    "box":"application/vnd.previewsystems.box","boz":"application/x-bzip2","bpk":"application/octet-stream",
    "btif":"image/prs.btif","bz":"application/x-bzip","bz2":"application/x-bzip2","c":"text/x-c",
    "c11amc":"application/vnd.cluetrust.cartomobile-config",
    "c11amz":"application/vnd.cluetrust.cartomobile-config-pkg","c4d":"application/vnd.clonk.c4group",
    "c4f":"application/vnd.clonk.c4group","c4g":"application/vnd.clonk.c4group","c4p":"application/vnd.clonk.c4group",
    "c4u":"application/vnd.clonk.c4group","cab":"application/vnd.ms-cab-compressed","caf":"audio/x-caf",
    "cap":"application/vnd.tcpdump.pcap","car":"application/vnd.curl.car","cat":"application/vnd.ms-pki.seccat",
    "cb7":"application/x-cbr","cba":"application/x-cbr","cbr":"application/x-cbr","cbt":"application/x-cbr",
    "cbz":"application/x-cbr","cc":"text/x-c","cct":"application/x-director","ccxml":"application/ccxml+xml",
    "cdbcmsg":"application/vnd.contact.cmsg","cdf":"application/x-netcdf",
    "cdkey":"application/vnd.mediastation.cdkey","cdmia":"application/cdmi-capability",
    "cdmic":"application/cdmi-container","cdmid":"application/cdmi-domain","cdmio":"application/cdmi-object",
    "cdmiq":"application/cdmi-queue","cdx":"chemical/x-cdx","cdxml":"application/vnd.chemdraw+xml",
    "cdy":"application/vnd.cinderella","cer":"application/pkix-cert","cfs":"application/x-cfs-compressed",
    "cgm":"image/cgm","chat":"application/x-chat","chm":"application/vnd.ms-htmlhelp",
    "chrt":"application/vnd.kde.kchart","cif":"chemical/x-cif",
    "cii":"application/vnd.anser-web-certificate-issue-initiation","cil":"application/vnd.ms-artgalry",
    "cla":"application/vnd.claymore","class":"application/java-vm","clkk":"application/vnd.crick.clicker.keyboard",
    "clkp":"application/vnd.crick.clicker.palette","clkt":"application/vnd.crick.clicker.template",
    "clkw":"application/vnd.crick.clicker.wordbank","clkx":"application/vnd.crick.clicker",
    "clp":"application/x-msclip","cmc":"application/vnd.cosmocaller","cmdf":"chemical/x-cmdf","cml":"chemical/x-cml",
    "cmp":"application/vnd.yellowriver-custom-menu","cmx":"image/x-cmx","cod":"application/vnd.rim.cod",
    "com":"application/x-msdownload","conf":"text/plain","cpio":"application/x-cpio","cpp":"text/x-c",
    "cpt":"application/mac-compactpro","crd":"application/x-mscardfile","crl":"application/pkix-crl",
    "crt":"application/x-x509-ca-cert","cryptonote":"application/vnd.rig.cryptonote","csh":"application/x-csh",
    "csml":"chemical/x-csml","csp":"application/vnd.commonspace","css":"text/css","cst":"application/x-director",
    "csv":"text/csv","cu":"application/cu-seeme","curl":"text/vnd.curl","cww":"application/prs.cww",
    "cxt":"application/x-director","cxx":"text/x-c","dae":"model/vnd.collada+xml","daf":"application/vnd.mobius.daf",
    "dart":"text/x-dart","dataless":"application/vnd.fdsn.seed","davmount":"application/davmount+xml",
    "dbk":"application/docbook+xml","dcm":"application/dicom","dcr":"application/x-director",
    "dcurl":"text/vnd.curl.dcurl","dd2":"application/vnd.oma.dd2+xml","ddd":"application/vnd.fujixerox.ddd",
    "deb":"application/x-debian-package","def":"text/plain","deploy":"application/octet-stream",
    "der":"application/x-x509-ca-cert","dfac":"application/vnd.dreamfactory","dgc":"application/x-dgc-compressed",
    "dic":"text/x-c","dir":"application/x-director","dis":"application/vnd.mobius.dis",
    "dist":"application/octet-stream","distz":"application/octet-stream","djv":"image/vnd.djvu",
    "djvu":"image/vnd.djvu","dll":"application/x-msdownload","dmg":"application/x-apple-diskimage",
    "dmp":"application/vnd.tcpdump.pcap","dms":"application/octet-stream","dna":"application/vnd.dna",
    "dng":"image/x-adobe-dng","doc":"application/msword","docm":"application/vnd.ms-word.document.macroenabled.12",
    "docx":"application/vnd.openxmlformats-officedocument.wordprocessingml.document","dot":"application/msword",
    "dotm":"application/vnd.ms-word.template.macroenabled.12",
    "dotx":"application/vnd.openxmlformats-officedocument.wordprocessingml.template","dp":"application/vnd.osgi.dp",
    "dpg":"application/vnd.dpgraph","dra":"audio/vnd.dra","dsc":"text/prs.lines.tag","dssc":"application/dssc+der",
    "dtb":"application/x-dtbook+xml","dtd":"application/xml-dtd","dts":"audio/vnd.dts","dtshd":"audio/vnd.dts.hd",
    "dump":"application/octet-stream","dvb":"video/vnd.dvb.file","dvi":"application/x-dvi","dwf":"model/vnd.dwf",
    "dwg":"image/vnd.dwg","dxf":"image/vnd.dxf","dxp":"application/vnd.spotfire.dxp","dxr":"application/x-director",
    "ecelp4800":"audio/vnd.nuera.ecelp4800","ecelp7470":"audio/vnd.nuera.ecelp7470",
    "ecelp9600":"audio/vnd.nuera.ecelp9600","ecma":"application/ecmascript","edm":"application/vnd.novadigm.edm",
    "edx":"application/vnd.novadigm.edx","efif":"application/vnd.picsel","ei6":"application/vnd.pg.osasli",
    "elc":"application/octet-stream","emf":"application/x-msmetafile","eml":"message/rfc822",
    "emma":"application/emma+xml","emz":"application/x-msmetafile","eol":"audio/vnd.digital-winds",
    "eot":"application/vnd.ms-fontobject","eps":"application/postscript","epub":"application/epub+zip",
    "es3":"application/vnd.eszigno3+xml","esa":"application/vnd.osgi.subsystem","esf":"application/vnd.epson.esf",
    "et3":"application/vnd.eszigno3+xml","etx":"text/x-setext","eva":"application/x-eva","evy":"application/x-envoy",
    "exe":"application/x-msdownload","exi":"application/exi","ext":"application/vnd.novadigm.ext",
    "ez":"application/andrew-inset","ez2":"application/vnd.ezpix-album","ez3":"application/vnd.ezpix-package",
    "f":"text/x-fortran","f4v":"video/x-f4v","f77":"text/x-fortran","f90":"text/x-fortran",
    "fbs":"image/vnd.fastbidsheet","fcdt":"application/vnd.adobe.formscentral.fcdt","fcs":"application/vnd.isac.fcs",
    "fdf":"application/vnd.fdf","fe_launch":"application/vnd.denovo.fcselayout-link",
    "fg5":"application/vnd.fujitsu.oasysgp","fgd":"application/x-director","fh":"image/x-freehand",
    "fh4":"image/x-freehand","fh5":"image/x-freehand","fh7":"image/x-freehand","fhc":"image/x-freehand",
    "fig":"application/x-xfig","flac":"audio/x-flac","fli":"video/x-fli","flo":"application/vnd.micrografx.flo",
    "flv":"video/x-flv","flw":"application/vnd.kde.kivio","flx":"text/vnd.fmi.flexstor","fly":"text/vnd.fly",
    "fm":"application/vnd.framemaker","fnc":"application/vnd.frogans.fnc","for":"text/x-fortran",
    "fpx":"image/vnd.fpx","frame":"application/vnd.framemaker","fsc":"application/vnd.fsc.weblaunch",
    "fst":"image/vnd.fst","ftc":"application/vnd.fluxtime.clip",
    "fti":"application/vnd.anser-web-funds-transfer-initiation","fvt":"video/vnd.fvt",
    "fxp":"application/vnd.adobe.fxp","fxpl":"application/vnd.adobe.fxp","fzs":"application/vnd.fuzzysheet",
    "g2w":"application/vnd.geoplan","g3":"image/g3fax","g3w":"application/vnd.geospace",
    "gac":"application/vnd.groove-account","gam":"application/x-tads","gbr":"application/rpki-ghostbusters",
    "gca":"application/x-gca-compressed","gdl":"model/vnd.gdl","geo":"application/vnd.dynageo",
    "gex":"application/vnd.geometry-explorer","ggb":"application/vnd.geogebra.file",
    "ggs":"application/vnd.geogebra.slides","ggt":"application/vnd.geogebra.tool","ghf":"application/vnd.groove-help",
    "gif":"image/gif","gim":"application/vnd.groove-identity-message","glb":"model/gltf-binary",
    "gltf":"model/gltf+json","gml":"application/gml+xml","gmx":"application/vnd.gmx",
    "gnumeric":"application/x-gnumeric","gph":"application/vnd.flographit","gpx":"application/gpx+xml",
    "gqf":"application/vnd.grafeq","gqs":"application/vnd.grafeq","gram":"application/srgs",
    "gramps":"application/x-gramps-xml","gre":"application/vnd.geometry-explorer",
    "grv":"application/vnd.groove-injector","grxml":"application/srgs+xml","gsf":"application/x-font-ghostscript",
    "gtar":"application/x-gtar","gtm":"application/vnd.groove-tool-message","gtw":"model/vnd.gtw",
    "gv":"text/vnd.graphviz","gxf":"application/gxf","gxt":"application/vnd.geonext","h":"text/x-c",
    "h261":"video/h261","h263":"video/h263","h264":"video/h264","hal":"application/vnd.hal+xml",
    "hbci":"application/vnd.hbci","hdf":"application/x-hdf","heic":"image/heic","heif":"image/heif","hh":"text/x-c",
    "hlp":"application/winhlp","hpgl":"application/vnd.hp-hpgl","hpid":"application/vnd.hp-hpid",
    "hps":"application/vnd.hp-hps","hqx":"application/mac-binhex40","htke":"application/vnd.kenameaapp",
    "htm":"text/html","html":"text/html","hvd":"application/vnd.yamaha.hv-dic",
    "hvp":"application/vnd.yamaha.hv-voice","hvs":"application/vnd.yamaha.hv-script","i2g":"application/vnd.intergeo",
    "icc":"application/vnd.iccprofile","ice":"x-conference/x-cooltalk","icm":"application/vnd.iccprofile",
    "ico":"image/x-icon","ics":"text/calendar","ief":"image/ief","ifb":"text/calendar",
    "ifm":"application/vnd.shana.informed.formdata","iges":"model/iges","igl":"application/vnd.igloader",
    "igm":"application/vnd.insors.igm","igs":"model/iges","igx":"application/vnd.micrografx.igx",
    "iif":"application/vnd.shana.informed.interchange","imp":"application/vnd.accpac.simply.imp",
    "ims":"application/vnd.ms-ims","in":"text/plain","ink":"application/inkml+xml","inkml":"application/inkml+xml",
    "install":"application/x-install-instructions","iota":"application/vnd.astraea-software.iota",
    "ipfix":"application/ipfix","ipk":"application/vnd.shana.informed.package",
    "irm":"application/vnd.ibm.rights-management","irp":"application/vnd.irepository.package+xml",
    "iso":"application/x-iso9660-image","itp":"application/vnd.shana.informed.formtemplate",
    "ivp":"application/vnd.immervision-ivp","ivu":"application/vnd.immervision-ivu",
    "jad":"text/vnd.sun.j2me.app-descriptor","jam":"application/vnd.jam","jar":"application/java-archive",
    "java":"text/x-java-source","jisp":"application/vnd.jisp","jlt":"application/vnd.hp-jlyt",
    "jnlp":"application/x-java-jnlp-file","joda":"application/vnd.joost.joda-archive","jpe":"image/jpeg",
    "jpeg":"image/jpeg","jpg":"image/jpeg","jpgm":"video/jpm","jpgv":"video/jpeg","jpm":"video/jpm",
    "js":"text/javascript","json":"application/json","jsonml":"application/jsonml+json","jxl":"image/jxl",
    "kar":"audio/midi","karbon":"application/vnd.kde.karbon","kfo":"application/vnd.kde.kformula",
    "kia":"application/vnd.kidspiration","kml":"application/vnd.google-earth.kml+xml",
    "kmz":"application/vnd.google-earth.kmz","kne":"application/vnd.kinar","knp":"application/vnd.kinar",
    "kon":"application/vnd.kde.kontour","kpr":"application/vnd.kde.kpresenter","kpt":"application/vnd.kde.kpresenter",
    "kpxx":"application/vnd.ds-keypoint","ksp":"application/vnd.kde.kspread","ktr":"application/vnd.kahootz",
    "ktx":"image/ktx","ktz":"application/vnd.kahootz","kwd":"application/vnd.kde.kword",
    "kwt":"application/vnd.kde.kword","lasxml":"application/vnd.las.las+xml","latex":"application/x-latex",
    "lbd":"application/vnd.llamagraphics.life-balance.desktop",
    "lbe":"application/vnd.llamagraphics.life-balance.exchange+xml","les":"application/vnd.hhe.lesson-player",
    "lha":"application/x-lzh-compressed","link66":"application/vnd.route66.link66+xml","list":"text/plain",
    "list3820":"application/vnd.ibm.modcap","listafp":"application/vnd.ibm.modcap","lnk":"application/x-ms-shortcut",
    "log":"text/plain","lostxml":"application/lost+xml","lrf":"application/octet-stream",
    "lrm":"application/vnd.ms-lrm","ltf":"application/vnd.frogans.ltf","lvp":"audio/vnd.lucent.voice",
    "lwp":"application/vnd.lotus-wordpro","lzh":"application/x-lzh-compressed","m13":"application/x-msmediaview",
    "m14":"application/x-msmediaview","m1v":"video/mpeg","m21":"application/mp21","m2a":"audio/mpeg",
    "m2t":"video/mp2t","m2ts":"video/mp2t","m2v":"video/mpeg","m3a":"audio/mpeg","m3u":"audio/x-mpegurl",
    "m3u8":"application/vnd.apple.mpegurl","m4a":"audio/mp4","m4u":"video/vnd.mpegurl","m4v":"video/x-m4v",
    "ma":"application/mathematica","mads":"application/mads+xml","mag":"application/vnd.ecowin.chart",
    "maker":"application/vnd.framemaker","man":"text/troff","mar":"application/octet-stream",
    "markdown":"text/markdown","mathml":"application/mathml+xml","mb":"application/mathematica",
    "mbk":"application/vnd.mobius.mbk","mbox":"application/mbox","mc1":"application/vnd.medcalcdata",
    "mcd":"application/vnd.mcd","mcurl":"text/vnd.curl.mcurl","md":"text/markdown","mdb":"application/x-msaccess",
    "mdi":"image/vnd.ms-modi","me":"text/troff","mesh":"model/mesh","meta4":"application/metalink4+xml",
    "metalink":"application/metalink+xml","mets":"application/mets+xml","mfm":"application/vnd.mfmp",
    "mft":"application/rpki-manifest","mgp":"application/vnd.osgeo.mapguide.package",
    "mgz":"application/vnd.proteus.magazine","mid":"audio/midi","midi":"audio/midi","mie":"application/x-mie",
    "mif":"application/vnd.mif","mime":"message/rfc822","mj2":"video/mj2","mjp2":"video/mj2","mjs":"text/javascript",
    "mk3d":"video/x-matroska","mka":"audio/x-matroska","mks":"video/x-matroska","mkv":"video/x-matroska",
    "mlp":"application/vnd.dolby.mlp","mmd":"application/vnd.chipnuts.karaoke-mmd","mmf":"application/vnd.smaf",
    "mmr":"image/vnd.fujixerox.edmics-mmr","mng":"video/x-mng","mny":"application/x-msmoney",
    "mobi":"application/x-mobipocket-ebook","mods":"application/mods+xml","mov":"video/quicktime",
    "movie":"video/x-sgi-movie","mp2":"audio/mpeg","mp21":"application/mp21","mp2a":"audio/mpeg","mp3":"audio/mpeg",
    "mp4":"video/mp4","mp4a":"audio/mp4","mp4s":"application/mp4","mp4v":"video/mp4",
    "mpc":"application/vnd.mophun.certificate","mpe":"video/mpeg","mpeg":"video/mpeg","mpg":"video/mpeg",
    "mpg4":"video/mp4","mpga":"audio/mpeg","mpkg":"application/vnd.apple.installer+xml",
    "mpm":"application/vnd.blueice.multipass","mpn":"application/vnd.mophun.application",
    "mpp":"application/vnd.ms-project","mpt":"application/vnd.ms-project","mpy":"application/vnd.ibm.minipay",
    "mqy":"application/vnd.mobius.mqy","mrc":"application/marc","mrcx":"application/marcxml+xml","ms":"text/troff",
    "mscml":"application/mediaservercontrol+xml","mseed":"application/vnd.fdsn.mseed","mseq":"application/vnd.mseq",
    "msf":"application/vnd.epson.msf","msh":"model/mesh","msi":"application/x-msdownload",
    "msl":"application/vnd.mobius.msl","msty":"application/vnd.muvee.style","mts":"video/mp2t",
    "mus":"application/vnd.musician","musicxml":"application/vnd.recordare.musicxml+xml",
    "mvb":"application/x-msmediaview","mwf":"application/vnd.mfer","mxf":"application/mxf",
    "mxl":"application/vnd.recordare.musicxml","mxml":"application/xv+xml","mxs":"application/vnd.triscape.mxs",
    "mxu":"video/vnd.mpegurl","n-gage":"application/vnd.nokia.n-gage.symbian.install","n3":"text/n3",
    "nb":"application/mathematica","nbp":"application/vnd.wolfram.player","nc":"application/x-netcdf",
    "ncx":"application/x-dtbncx+xml","nfo":"text/x-nfo","ngdat":"application/vnd.nokia.n-gage.data",
    "nitf":"application/vnd.nitf","nlu":"application/vnd.neurolanguage.nlu","nml":"application/vnd.enliven",
    "nnd":"application/vnd.noblenet-directory","nns":"application/vnd.noblenet-sealer",
    "nnw":"application/vnd.noblenet-web","npx":"image/vnd.net-fpx","nsc":"application/x-conference",
    "nsf":"application/vnd.lotus-notes","ntf":"application/vnd.nitf","nzb":"application/x-nzb",
    "oa2":"application/vnd.fujitsu.oasys2","oa3":"application/vnd.fujitsu.oasys3",
    "oas":"application/vnd.fujitsu.oasys","obd":"application/x-msbinder","obj":"application/x-tgif",
    "oda":"application/oda","odb":"application/vnd.oasis.opendocument.database",
    "odc":"application/vnd.oasis.opendocument.chart","odf":"application/vnd.oasis.opendocument.formula",
    "odft":"application/vnd.oasis.opendocument.formula-template","odg":"application/vnd.oasis.opendocument.graphics",
    "odi":"application/vnd.oasis.opendocument.image","odm":"application/vnd.oasis.opendocument.text-master",
    "odp":"application/vnd.oasis.opendocument.presentation","ods":"application/vnd.oasis.opendocument.spreadsheet",
    "odt":"application/vnd.oasis.opendocument.text","oga":"audio/ogg","ogg":"audio/ogg","ogv":"video/ogg",
    "ogx":"application/ogg","omdoc":"application/omdoc+xml","onepkg":"application/onenote",
    "onetmp":"application/onenote","onetoc":"application/onenote","onetoc2":"application/onenote",
    "opf":"application/oebps-package+xml","opml":"text/x-opml","oprc":"application/vnd.palm","opus":"audio/ogg",
    "org":"application/vnd.lotus-organizer","osf":"application/vnd.yamaha.openscoreformat",
    "osfpvg":"application/vnd.yamaha.openscoreformat.osfpvg+xml",
    "otc":"application/vnd.oasis.opendocument.chart-template","otf":"font/otf",
    "otg":"application/vnd.oasis.opendocument.graphics-template","oth":"application/vnd.oasis.opendocument.text-web",
    "oti":"application/vnd.oasis.opendocument.image-template",
    "otp":"application/vnd.oasis.opendocument.presentation-template",
    "ots":"application/vnd.oasis.opendocument.spreadsheet-template",
    "ott":"application/vnd.oasis.opendocument.text-template","oxps":"application/oxps",
    "oxt":"application/vnd.openofficeorg.extension","p":"text/x-pascal","p10":"application/pkcs10",
    "p12":"application/x-pkcs12","p7b":"application/x-pkcs7-certificates","p7c":"application/pkcs7-mime",
    "p7m":"application/pkcs7-mime","p7r":"application/x-pkcs7-certreqresp","p7s":"application/pkcs7-signature",
    "p8":"application/pkcs8","pas":"text/x-pascal","paw":"application/vnd.pawaafile",
    "pbd":"application/vnd.powerbuilder6","pbm":"image/x-portable-bitmap","pcap":"application/vnd.tcpdump.pcap",
    "pcf":"application/x-font-pcf","pcl":"application/vnd.hp-pcl","pclxl":"application/vnd.hp-pclxl",
    "pct":"image/x-pict","pcurl":"application/vnd.curl.pcurl","pcx":"image/x-pcx","pdb":"application/vnd.palm",
    "pdf":"application/pdf","pfa":"application/x-font-type1","pfb":"application/x-font-type1",
    "pfm":"application/x-font-type1","pfr":"application/font-tdpfr","pfx":"application/x-pkcs12",
    "pgm":"image/x-portable-graymap","pgn":"application/x-chess-pgn","pgp":"application/pgp-encrypted",
    "pic":"image/x-pict","pkg":"application/octet-stream","pki":"application/pkixcmp",
    "pkipath":"application/pkix-pkipath","plb":"application/vnd.3gpp.pic-bw-large","plc":"application/vnd.mobius.plc",
    "plf":"application/vnd.pocketlearn","pls":"application/pls+xml","pml":"application/vnd.ctc-posml",
    "png":"image/png","pnm":"image/x-portable-anymap","portpkg":"application/vnd.macports.portpkg",
    "pot":"application/vnd.ms-powerpoint","potm":"application/vnd.ms-powerpoint.template.macroenabled.12",
    "potx":"application/vnd.openxmlformats-officedocument.presentationml.template",
    "ppam":"application/vnd.ms-powerpoint.addin.macroenabled.12","ppd":"application/vnd.cups-ppd",
    "ppm":"image/x-portable-pixmap","pps":"application/vnd.ms-powerpoint",
    "ppsm":"application/vnd.ms-powerpoint.slideshow.macroenabled.12",
    "ppsx":"application/vnd.openxmlformats-officedocument.presentationml.slideshow",
    "ppt":"application/vnd.ms-powerpoint","pptm":"application/vnd.ms-powerpoint.presentation.macroenabled.12",
    "pptx":"application/vnd.openxmlformats-officedocument.presentationml.presentation","pqa":"application/vnd.palm",
    "prc":"application/x-mobipocket-ebook","pre":"application/vnd.lotus-freelance","prf":"application/pics-rules",
    "ps":"application/postscript","psb":"application/vnd.3gpp.pic-bw-small","psd":"image/vnd.adobe.photoshop",
    "psf":"application/x-font-linux-psf","pskcxml":"application/pskc+xml","ptid":"application/vnd.pvi.ptid1",
    "pub":"application/x-mspublisher","pvb":"application/vnd.3gpp.pic-bw-var",
    "pwn":"application/vnd.3m.post-it-notes","pya":"audio/vnd.ms-playready.media.pya",
    "pyv":"video/vnd.ms-playready.media.pyv","qam":"application/vnd.epson.quickanime",
    "qbo":"application/vnd.intu.qbo","qfx":"application/vnd.intu.qfx","qps":"application/vnd.publishare-delta-tree",
    "qt":"video/quicktime","qwd":"application/vnd.quark.quarkxpress","qwt":"application/vnd.quark.quarkxpress",
    "qxb":"application/vnd.quark.quarkxpress","qxd":"application/vnd.quark.quarkxpress",
    "qxl":"application/vnd.quark.quarkxpress","qxt":"application/vnd.quark.quarkxpress","ra":"audio/x-pn-realaudio",
    "ram":"audio/x-pn-realaudio","rar":"application/x-rar-compressed","ras":"image/x-cmu-raster",
    "rcprofile":"application/vnd.ipunplugged.rcprofile","rdf":"application/rdf+xml",
    "rdz":"application/vnd.data-vision.rdz","rep":"application/vnd.businessobjects",
    "res":"application/x-dtbresource+xml","rgb":"image/x-rgb","rif":"application/reginfo+xml","rip":"audio/vnd.rip",
    "ris":"application/x-research-info-systems","rl":"application/resource-lists+xml",
    "rlc":"image/vnd.fujixerox.edmics-rlc","rld":"application/resource-lists-diff+xml",
    "rm":"application/vnd.rn-realmedia","rmi":"audio/midi","rmp":"audio/x-pn-realaudio-plugin",
    "rms":"application/vnd.jcp.javame.midlet-rms","rmvb":"application/vnd.rn-realmedia-vbr",
    "rnc":"application/relax-ng-compact-syntax","roa":"application/rpki-roa","roff":"text/troff",
    "rp9":"application/vnd.cloanto.rp9","rpss":"application/vnd.nokia.radio-presets",
    "rpst":"application/vnd.nokia.radio-preset","rq":"application/sparql-query","rs":"application/rls-services+xml",
    "rsd":"application/rsd+xml","rss":"application/rss+xml","rtf":"application/rtf","rtx":"text/richtext",
    "s":"text/x-asm","s3m":"audio/s3m","saf":"application/vnd.yamaha.smaf-audio","sbml":"application/sbml+xml",
    "sc":"application/vnd.ibm.secure-container","scd":"application/x-msschedule",
    "scm":"application/vnd.lotus-screencam","scq":"application/scvp-cv-request","scs":"application/scvp-cv-response",
    "scurl":"text/vnd.curl.scurl","sda":"application/vnd.stardivision.draw","sdc":"application/vnd.stardivision.calc",
    "sdd":"application/vnd.stardivision.impress","sdkd":"application/vnd.solent.sdkm+xml",
    "sdkm":"application/vnd.solent.sdkm+xml","sdp":"application/sdp","sdw":"application/vnd.stardivision.writer",
    "see":"application/vnd.seemail","seed":"application/vnd.fdsn.seed","sema":"application/vnd.sema",
    "semd":"application/vnd.semd","semf":"application/vnd.semf","ser":"application/java-serialized-object",
    "setpay":"application/set-payment-initiation","setreg":"application/set-registration-initiation",
    "sfd-hdstx":"application/vnd.hydrostatix.sof-data","sfs":"application/vnd.spotfire.sfs","sfv":"text/x-sfv",
    "sgi":"image/sgi","sgl":"application/vnd.stardivision.writer-global","sgm":"text/sgml","sgml":"text/sgml",
    "sh":"application/x-sh","shar":"application/x-shar","shf":"application/shf+xml","sid":"image/x-mrsid-image",
    "sig":"application/pgp-signature","sil":"audio/silk","silo":"model/mesh","sis":"application/vnd.symbian.install",
    "sisx":"application/vnd.symbian.install","sit":"application/x-stuffit","sitx":"application/x-stuffitx",
    "skd":"application/vnd.koan","skm":"application/vnd.koan","skp":"application/vnd.koan",
    "skt":"application/vnd.koan","sldm":"application/vnd.ms-powerpoint.slide.macroenabled.12",
    "sldx":"application/vnd.openxmlformats-officedocument.presentationml.slide","slt":"application/vnd.epson.salt",
    "sm":"application/vnd.stepmania.stepchart","smf":"application/vnd.stardivision.math","smi":"application/smil+xml",
    "smil":"application/smil+xml","smv":"video/x-smv","smzip":"application/vnd.stepmania.package","snd":"audio/basic",
    "snf":"application/x-font-snf","so":"application/octet-stream","spc":"application/x-pkcs7-certificates",
    "spf":"application/vnd.yamaha.smaf-phrase","spl":"application/x-futuresplash","spot":"text/vnd.in3d.spot",
    "spp":"application/scvp-vp-response","spq":"application/scvp-vp-request","spx":"audio/ogg",
    "sql":"application/x-sql","src":"application/x-wais-source","srt":"application/x-subrip",
    "sru":"application/sru+xml","srx":"application/sparql-results+xml","ssdl":"application/ssdl+xml",
    "sse":"application/vnd.kodak-descriptor","ssf":"application/vnd.epson.ssf","ssml":"application/ssml+xml",
    "st":"application/vnd.sailingtracker.track","stc":"application/vnd.sun.xml.calc.template",
    "std":"application/vnd.sun.xml.draw.template","stf":"application/vnd.wt.stf",
    "sti":"application/vnd.sun.xml.impress.template","stk":"application/hyperstudio",
    "stl":"application/vnd.ms-pki.stl","str":"application/vnd.pg.format",
    "stw":"application/vnd.sun.xml.writer.template","sub":"image/vnd.dvb.subtitle",
    "sus":"application/vnd.sus-calendar","susp":"application/vnd.sus-calendar","sv4cpio":"application/x-sv4cpio",
    "sv4crc":"application/x-sv4crc","svc":"application/vnd.dvb.service","svd":"application/vnd.svd",
    "svg":"image/svg+xml","svgz":"image/svg+xml","swa":"application/x-director","swf":"application/x-shockwave-flash",
    "swi":"application/vnd.aristanetworks.swi","sxc":"application/vnd.sun.xml.calc",
    "sxd":"application/vnd.sun.xml.draw","sxg":"application/vnd.sun.xml.writer.global",
    "sxi":"application/vnd.sun.xml.impress","sxm":"application/vnd.sun.xml.math",
    "sxw":"application/vnd.sun.xml.writer","t":"text/troff","t3":"application/x-t3vm-image",
    "taglet":"application/vnd.mynfc","tao":"application/vnd.tao.intent-module-archive","tar":"application/x-tar",
    "tcap":"application/vnd.3gpp2.tcap","tcl":"application/x-tcl","teacher":"application/vnd.smart.teacher",
    "tei":"application/tei+xml","teicorpus":"application/tei+xml","tex":"application/x-tex",
    "texi":"application/x-texinfo","texinfo":"application/x-texinfo","text":"text/plain",
    "tfi":"application/thraud+xml","tfm":"application/x-tex-tfm","tga":"image/x-tga",
    "thmx":"application/vnd.ms-officetheme","tif":"image/tiff","tiff":"image/tiff",
    "tmo":"application/vnd.tmobile-livetv","toml":"application/toml","torrent":"application/x-bittorrent",
    "tpl":"application/vnd.groove-tool-template","tpt":"application/vnd.trid.tpt","tr":"text/troff",
    "tra":"application/vnd.trueapp","trm":"application/x-msterminal","ts":"video/mp2t",
    "tsd":"application/timestamped-data","tsv":"text/tab-separated-values","ttc":"font/collection","ttf":"font/ttf",
    "ttl":"text/turtle","twd":"application/vnd.simtech-mindmapper","twds":"application/vnd.simtech-mindmapper",
    "txd":"application/vnd.genomatix.tuxedo","txf":"application/vnd.mobius.txf","txt":"text/plain",
    "u32":"application/x-authorware-bin","udeb":"application/x-debian-package","ufd":"application/vnd.ufdl",
    "ufdl":"application/vnd.ufdl","ulx":"application/x-glulx","umj":"application/vnd.umajin",
    "unityweb":"application/vnd.unity","uoml":"application/vnd.uoml+xml","uri":"text/uri-list","uris":"text/uri-list",
    "urls":"text/uri-list","ustar":"application/x-ustar","utz":"application/vnd.uiq.theme","uu":"text/x-uuencode",
    "uva":"audio/vnd.dece.audio","uvd":"application/vnd.dece.data","uvf":"application/vnd.dece.data",
    "uvg":"image/vnd.dece.graphic","uvh":"video/vnd.dece.hd","uvi":"image/vnd.dece.graphic",
    "uvm":"video/vnd.dece.mobile","uvp":"video/vnd.dece.pd","uvs":"video/vnd.dece.sd",
    "uvt":"application/vnd.dece.ttml+xml","uvu":"video/vnd.uvvu.mp4","uvv":"video/vnd.dece.video",
    "uvva":"audio/vnd.dece.audio","uvvd":"application/vnd.dece.data","uvvf":"application/vnd.dece.data",
    "uvvg":"image/vnd.dece.graphic","uvvh":"video/vnd.dece.hd","uvvi":"image/vnd.dece.graphic",
    "uvvm":"video/vnd.dece.mobile","uvvp":"video/vnd.dece.pd","uvvs":"video/vnd.dece.sd",
    "uvvt":"application/vnd.dece.ttml+xml","uvvu":"video/vnd.uvvu.mp4","uvvv":"video/vnd.dece.video",
    "uvvx":"application/vnd.dece.unspecified","uvvz":"application/vnd.dece.zip",
    "uvx":"application/vnd.dece.unspecified","uvz":"application/vnd.dece.zip","vcard":"text/vcard",
    "vcd":"application/x-cdlink","vcf":"text/x-vcard","vcg":"application/vnd.groove-vcard","vcs":"text/x-vcalendar",
    "vcx":"application/vnd.vcx","vis":"application/vnd.visionary","viv":"video/vnd.vivo","vob":"video/x-ms-vob",
    "vor":"application/vnd.stardivision.writer","vox":"application/x-authorware-bin","vrml":"model/vrml",
    "vsd":"application/vnd.visio","vsf":"application/vnd.vsf","vss":"application/vnd.visio",
    "vst":"application/vnd.visio","vsw":"application/vnd.visio","vtu":"model/vnd.vtu",
    "vxml":"application/voicexml+xml","w3d":"application/x-director","wad":"application/x-doom",
    "wasm":"application/wasm","wav":"audio/x-wav","wax":"audio/x-ms-wax","wbmp":"image/vnd.wap.wbmp",
    "wbs":"application/vnd.criticaltools.wbs+xml","wbxml":"application/vnd.wap.wbxml",
    "wcm":"application/vnd.ms-works","wdb":"application/vnd.ms-works","wdp":"image/vnd.ms-photo","weba":"audio/webm",
    "webm":"video/webm","webmanifest":"application/manifest+json","webp":"image/webp",
    "wg":"application/vnd.pmi.widget","wgt":"application/widget","wks":"application/vnd.ms-works",
    "wm":"video/x-ms-wm","wma":"audio/x-ms-wma","wmd":"application/x-ms-wmd","wmf":"application/x-msmetafile",
    "wml":"text/vnd.wap.wml","wmlc":"application/vnd.wap.wmlc","wmls":"text/vnd.wap.wmlscript",
    "wmlsc":"application/vnd.wap.wmlscriptc","wmv":"video/x-ms-wmv","wmx":"video/x-ms-wmx",
    "wmz":"application/x-ms-wmz","woff":"font/woff","woff2":"font/woff2","wpd":"application/vnd.wordperfect",
    "wpl":"application/vnd.ms-wpl","wps":"application/vnd.ms-works","wqd":"application/vnd.wqd",
    "wri":"application/x-mswrite","wrl":"model/vrml","wsdl":"application/wsdl+xml",
    "wspolicy":"application/wspolicy+xml","wtb":"application/vnd.webturbo","wvx":"video/x-ms-wvx",
    "x32":"application/x-authorware-bin","x3d":"model/x3d+xml","x3db":"model/x3d+binary","x3dbz":"model/x3d+binary",
    "x3dv":"model/x3d+vrml","x3dvz":"model/x3d+vrml","x3dz":"model/x3d+xml","xaml":"application/xaml+xml",
    "xap":"application/x-silverlight-app","xar":"application/vnd.xara","xbap":"application/x-ms-xbap",
    "xbd":"application/vnd.fujixerox.docuworks.binder","xbm":"image/x-xbitmap","xdf":"application/xcap-diff+xml",
    "xdm":"application/vnd.syncml.dm+xml","xdp":"application/vnd.adobe.xdp+xml","xdssc":"application/dssc+xml",
    "xdw":"application/vnd.fujixerox.docuworks","xenc":"application/xenc+xml","xer":"application/patch-ops-error+xml",
    "xfdf":"application/vnd.adobe.xfdf","xfdl":"application/vnd.xfdl","xht":"application/xhtml+xml",
    "xhtml":"application/xhtml+xml","xhvml":"application/xv+xml","xif":"image/vnd.xiff",
    "xla":"application/vnd.ms-excel","xlam":"application/vnd.ms-excel.addin.macroenabled.12",
    "xlc":"application/vnd.ms-excel","xlf":"application/x-xliff+xml","xlm":"application/vnd.ms-excel",
    "xls":"application/vnd.ms-excel","xlsb":"application/vnd.ms-excel.sheet.binary.macroenabled.12",
    "xlsm":"application/vnd.ms-excel.sheet.macroenabled.12",
    "xlsx":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","xlt":"application/vnd.ms-excel",
    "xltm":"application/vnd.ms-excel.template.macroenabled.12",
    "xltx":"application/vnd.openxmlformats-officedocument.spreadsheetml.template","xlw":"application/vnd.ms-excel",
    "xm":"audio/xm","xml":"application/xml","xo":"application/vnd.olpc-sugar","xop":"application/xop+xml",
    "xpi":"application/x-xpinstall","xpl":"application/xproc+xml","xpm":"image/x-xpixmap",
    "xpr":"application/vnd.is-xpr","xps":"application/vnd.ms-xpsdocument","xpw":"application/vnd.intercon.formnet",
    "xpx":"application/vnd.intercon.formnet","xsl":"application/xml","xslt":"application/xslt+xml",
    "xsm":"application/vnd.syncml+xml","xspf":"application/xspf+xml","xul":"application/vnd.mozilla.xul+xml",
    "xvm":"application/xv+xml","xvml":"application/xv+xml","xwd":"image/x-xwindowdump","xyz":"chemical/x-xyz",
    "xz":"application/x-xz","yang":"application/yang","yin":"application/yin+xml","z1":"application/x-zmachine",
    "z2":"application/x-zmachine","z3":"application/x-zmachine","z4":"application/x-zmachine",
    "z5":"application/x-zmachine","z6":"application/x-zmachine","z7":"application/x-zmachine",
    "z8":"application/x-zmachine","zaz":"application/vnd.zzazz.deck+xml","zip":"application/zip",
    "zir":"application/vnd.zul","zirz":"application/vnd.zul","zmm":"application/vnd.handheld-entertainment+xml",
};
/**
 * 第三方局域网互传 v2 的 fileType（MIME）映射：按扩展名查表，来源为 LocalSend 使用的 Dart mime 包默认表
 * （mediaToExtensions，第一个扩展名优先）；与官方客户端互发时保持 fileType 及文本消息 preview 判定一致。
 */
export function guessLocalSendFileType(rel: string): string {
    const base = String(rel || "").split(/[\\/]/).pop() || "";
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    return (ext && LOCAL_SEND_MIME_BY_EXT[ext]) || "application/octet-stream";
}

/** 参考 LocalSend 82abda32：PIN 可能包含 + & # % 空格或非 ASCII 字符，拼到 URL 查询串时必须逐处编码。 */
export function appendLanTempPinQuery(pathQuery: string, pin?: string): string {
    const clean = normalizeLanTempPin(pin);
    if (!clean) return String(pathQuery || "");
    const base = String(pathQuery || "");
    return base + (base.includes("?") ? "&" : "?") + "pin=" + encodeURIComponent(clean);
}

export function localSendPinQuery(pin?: string): string {
    const clean = normalizeLanTempPin(pin);
    return clean ? "?" + appendLanTempPinQuery("", clean).slice(1) : "";
}

function normalizeLocalSendFingerprint(raw: unknown): string {
    return normalizeLanLocalSendFingerprint(raw);
}

/** 参考 LocalSend 179ac170：向收藏设备发送时校验保存的指纹；HTTPS 由 mTLS 证书固定保证，HTTP 在发送前用 /v2/info 或 register 核对。
 *  HTTPS 握手失败时由 mTLS 固定直接拒绝；HTTP 必须比较响应声明的指纹。 */
async function verifyLocalSendHttpSavedFingerprint(baseUrl: string, expectedFp: string, timeoutMs = 8000): Promise<void> {
    const expected = normalizeLanLocalSendFingerprint(expectedFp);
    if (!expected) return;
    const ep = localSendEndpointInfo(baseUrl);
    if (ep.tls) return;
    let ping: any;
    try {
        ping = await lanTempLocalSendProbe(baseUrl, timeoutMs, undefined, expected);
    } catch (e) {
        if ((e as any)?.fingerprintMismatch === true) throw new Error(LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE);
        throw new Error(`无法校验收藏设备指纹：${(e as Error)?.message || e}`);
    }
    const actual = normalizeLocalSendFingerprint(ping?.fingerprint);
    if (!actual || actual !== expected) {
        throw new Error(LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE);
    }
}

/** LocalSend v2 官方发送端流程（prepare-upload → upload → 失败/取消时 /v2/cancel）：
 *  参考 packages/core/src/http/client/v2.rs 与 app/lib/provider/network/send_provider.dart。 */
async function lanTempLocalSendSendPaths(
    conn: LanTempConnection,
    paths: string[],
    opts: LanTempSendOptions = {},
): Promise<LanTempSendResult> {
    const report = (p: LanTempSendProgress): void => {
        try { opts.onProgress?.(p); } catch { /* 忽略 */ }
    };
    const base = normalizeLocalSendBase(conn.baseUrl);
    if (!base) throw new Error("无法识别第三方互传目标地址");
    const ep = localSendEndpointInfo(base);
    // 移动端没有 Node http/TLS，仅支持经思源内核代理访问 HTTP 对端；HTTPS 需要桌面端证书固定。
    if (!hasLocalSendNativeHttp() && ep.tls) throw new Error(LOCALSEND_MOBILE_HTTPS_UNSUPPORTED);
    const expectedFp = normalizeLocalSendFingerprint(conn.fingerprint);
    await verifyLocalSendHttpSavedFingerprint(base, expectedFp);
    const cleanPaths = (Array.isArray(paths) ? paths : []).map(p => String(p || "").trim()).filter(Boolean);
    const virtualFiles = Array.isArray(opts.virtualFiles) ? opts.virtualFiles : [];
    const extraVirtualFiles = Array.isArray(opts.extraVirtualFiles) ? opts.extraVirtualFiles : [];
    const presetEntries = Array.isArray(opts.presetEntries) ? opts.presetEntries : [];
    if (!cleanPaths.length && !virtualFiles.length && !extraVirtualFiles.length && !presetEntries.length) throw new Error("请先选择要发送的文件或文件夹");
    checkAbort(opts.signal);
    report({stage: "scanning", message: "正在扫描本地文件…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
    const virtualScan = (list: Array<{rel: string; bytes: Uint8Array; mtimeMs?: number}>): TempSendScanEntry[] => list.map(v => {
        const rel = cleanTempRel(String(v.rel || ""));
        return {rel, absPath: rel, size: v.bytes?.length || 0, mtimeMs: Number(v.mtimeMs) || Date.now(), bytes: v.bytes};
    });
    const extraScan = virtualScan(extraVirtualFiles);
    let scan: TempSendScanEntry[];
    if (presetEntries.length) {
        scan = validateTempSendScan(normalizeTempPresetEntries(presetEntries));
    } else if (virtualFiles.length) {
        scan = validateTempSendScan([...virtualScan(virtualFiles), ...extraScan]);
    } else if (!hasLocalSendNativeHttp()) {
        const shared = cleanPaths.length ? await scanTempSharedSendPaths(cleanPaths, report, opts.signal) : [];
        scan = validateTempSendScan([...shared, ...extraScan]);
    } else {
        const disk = cleanPaths.length ? await scanTempSendPaths(cleanPaths, report, opts.signal) : [];
        scan = validateTempSendScan([...disk, ...extraScan]);
    }
    reportLanTempScanEntries(opts, scan);
    const totalBytes = scan.reduce((n, f) => n + f.size, 0);
    checkAbort(opts.signal);
    // 扫描后、发起 prepare-upload 前先验证源文件仍可读且大小未变，避免源文件消失时仍建立对端会话。
    await preflightTempSendEntries(scan, {signal: opts.signal, onProgress: report});
    const sendPlugin = (globalThis as any)?.syfePlugin;
    if (lanTempCreateChecksumsEnabled(sendPlugin)) {
        let hashedBytes = 0;
        for (let i = 0; i < scan.length; i++) {
            checkAbort(opts.signal);
            const item = scan[i];
            report({
                stage: "hashing",
                message: formatLanTempChecksumProgress(i, scan.length, item.rel, hashedBytes, totalBytes),
                current: i + 1,
                total: scan.length,
                bytesDone: hashedBytes,
                bytesTotal: totalBytes,
            });
            item.sha256 = await hashTempSendEntry(item, (n) => {
                hashedBytes += n;
                report({
                    stage: "hashing",
                    message: formatLanTempChecksumProgress(i, scan.length, item.rel, hashedBytes, totalBytes),
                    current: i + 1,
                    total: scan.length,
                    bytesDone: Math.min(totalBytes, hashedBytes),
                    bytesTotal: totalBytes,
                });
            }, opts.signal);
        }
    }
    checkAbort(opts.signal);
    const outerSignal = opts.signal;
    const sessionController = new AbortController();
    const prepareController = new AbortController();
    let prepareSettled = false;
    let prepareAbortTimer: any = null;
    const onOuterAbort = (): void => {
        try { sessionController.abort(); } catch { /* 忽略 */ }
        // 参考 LocalSend e05d12a9：prepare-upload 响应可能已在途中；短暂等待拿到 sessionId 后通知对端取消，
        // 避免接收端已建立会话却被发送端中断连接留下孤立会话。超时仍未返回则立即中断读取响应。
        if (!prepareSettled && !prepareController.signal.aborted) {
            prepareAbortTimer = setTimeout(() => {
                try { prepareController.abort(); } catch { /* 忽略 */ }
            }, LOCALSEND_CANCEL_RESPONSE_GRACE_MS);
            try { prepareAbortTimer?.unref?.(); } catch { /* 忽略 */ }
        }
    };
    if (outerSignal) {
        if (outerSignal.aborted) {
            sessionController.abort();
            prepareController.abort();
        } else {
            outerSignal.addEventListener("abort", onOuterAbort, {once: true});
        }
    }
    if (outerSignal?.aborted) {
        outerSignal.removeEventListener("abort", onOuterAbort);
        throw localSendAbortError();
    }
    const pin = normalizeLanTempPin(opts.pin ?? conn.pin) || undefined;
    const httpsEndpoint = getLocalSendHttpsEndpoint();
    const httpsIdentity = httpsEndpoint.port > 0 ? getLocalSendIdentity(sendPlugin) : null;
    const info = {
        alias: lanDeviceDisplayName(sendPlugin),
        version: LOCALSEND_PROTOCOL_VERSION,
        deviceModel: lanDeviceModel(sendPlugin),
        deviceType: lanDeviceType(sendPlugin),
        fingerprint: httpsIdentity?.fingerprint || lanLocalDeviceId(),
        port: httpsIdentity ? httpsEndpoint.port : Math.max(1, Number(configOf(sendPlugin)?.lanSyncPort) || 39099),
        protocol: httpsIdentity ? "https" : "http",
        download: isLanTempDownloadShareActive(),
    };
    const {fileIds, filesDto, messagePreview} = buildLocalSendPrepareUploadPayload(scan, {messagePreview: opts.messagePreview});
    const waitMs = Math.max(5000, Number(opts.waitTimeoutMs) || TEMP_STATUS_WAIT_MS);
    report({
        stage: "waiting",
        message: "等待对方确认接收…",
        current: 0,
        total: scan.length,
        bytesDone: 0,
        bytesTotal: totalBytes,
    });
    let sessionId = "";
    let tokens: Record<string, string> = {};
    let remoteCancelled = false;
    try {
        let prepResp: {status: number; bytes: Uint8Array};
        try {
            prepResp = await localSendRawRequest(
                base,
                "/api/localsend/v2/prepare-upload" + localSendPinQuery(pin),
                "POST",
                {"Content-Type": "application/json", Accept: "application/json"},
                JSON.stringify({info, files: filesDto}),
                waitMs,
                prepareController.signal,
                expectedFp,
            );
            prepareSettled = true;
            if (prepareAbortTimer) {
                clearTimeout(prepareAbortTimer);
                prepareAbortTimer = null;
            }
        } catch (e) {
            prepareSettled = true;
            if (prepareAbortTimer) {
                clearTimeout(prepareAbortTimer);
                prepareAbortTimer = null;
            }
            if (outerSignal?.aborted) throw localSendAbortError();
            throw new Error(`发送请求失败: ${redactLanTempHttpErrorText((e as Error)?.message || e)}`);
        }
        if (prepResp.status === 204) {
            if (outerSignal?.aborted) throw localSendAbortError();
            // 参考 LocalSend send_provider.dart：消息请求的 204 表示对方已收下文本消息，无需再上传文件。
            if (messagePreview) {
                report({stage: "done", message: "文本消息已送达", current: 1, total: 1, bytesDone: totalBytes, bytesTotal: totalBytes});
                return {
                    transferId: "",
                    sentFiles: scan.map(f => f.rel),
                    sentPaths: scan.map(f => f.absPath),
                    skippedFiles: [],
                    totalBytes,
                    inlineMessage: true,
                };
            }
            throw new Error("对方跳过了全部文件，未发送任何内容");
        }
        if (prepResp.status !== 200) {
            if (outerSignal?.aborted) throw localSendAbortError();
            throw localSendHttpError("prepare", prepResp.status, prepResp.bytes);
        }
        const data = localSendParseJson(prepResp.bytes);
        sessionId = String(data?.sessionId || "").trim();
        if (!sessionId) throw new Error("对方未返回互传会话编号");
        if (data?.files && typeof data.files === "object") {
            tokens = data.files as Record<string, string>;
        }
        // 响应在取消宽限期内到达：拿到 sessionId 后按已取消处理，由 catch 通知对端取消该会话。
        if (outerSignal?.aborted) throw localSendAbortError();
        const acceptedIds = fileIds.filter(fid => typeof tokens[fid] === "string" && !!tokens[fid]);
        if (!acceptedIds.length) throw new Error("对方跳过了全部文件，未发送任何内容");
        outboundLocalSendSessions.set(sessionId, {
            sessionId,
            host: normalizeLocalSendPeerHost(new URL(base).hostname),
            remoteCancelled: false,
            abort: () => {
                remoteCancelled = true;
                try { sessionController.abort(); } catch { /* 忽略 */ }
            },
        });
        report({
            stage: "waiting",
            message: "对方已接受，准备发送…",
            current: 0,
            total: scan.length,
            bytesDone: 0,
            bytesTotal: totalBytes,
            transferId: sessionId,
        });
        const skippedFiles: string[] = [];
        const uploadQueue: number[] = [];
        for (let i = 0; i < scan.length; i++) {
            const entry = scan[i];
            const fid = fileIds[i];
            const token = typeof tokens[fid] === "string" ? String(tokens[fid]) : "";
            if (!token) {
                skippedFiles.push(entry.rel);
                reportLanTempFileProgress(opts, i, entry.rel, entry.size, "skipped", 0);
                report({
                    stage: "uploading",
                    message: `已跳过 ${i + 1}/${scan.length}: ${entry.rel}`,
                    current: i + 1,
                    total: scan.length,
                    bytesDone: 0,
                    bytesTotal: totalBytes,
                    transferId: sessionId,
                });
                continue;
            }
            uploadQueue.push(i);
        }
        // 参考 LocalSend 61cf06be：固定 2 路并发上传，每个文件仍使用自己的 token/重试/进度；
        // 任一路失败或外部取消时统一中止其余上传，最终错误优先保留首个真实原因。
        const uploadAbort = new AbortController();
        const onSessionAbort = (): void => {
            try { uploadAbort.abort(); } catch { /* 忽略 */ }
        };
        if (sessionController.signal.aborted) onSessionAbort();
        else sessionController.signal.addEventListener("abort", onSessionAbort, {once: true});
        const activeBytes = new Map<number, number>();
        const completedResults = new Map<number, {rel: string; absPath: string}>();
        let completedBytes = 0;
        let firstUploadError: Error | null = null;
        const reportUpload = (index: number, message: string): void => {
            let active = 0;
            for (const n of activeBytes.values()) active += Math.max(0, Number(n) || 0);
            report({
                stage: "uploading",
                message,
                current: Math.min(scan.length, index + 1),
                total: scan.length,
                bytesDone: Math.min(totalBytes, completedBytes + active),
                bytesTotal: totalBytes,
                transferId: sessionId,
            });
        };
        const uploadOne = async (i: number): Promise<void> => {
            checkAbort(uploadAbort.signal);
            const entry = scan[i];
            const fid = fileIds[i];
            const token = typeof tokens[fid] === "string" ? String(tokens[fid]) : "";
            if (!token) return;
            // 等待接收方确认期间源文件也可能被删除/替换：上传前再次校验，发现异常抛出真实原因并走 cancel。
            await assertTempSendEntryReadable(entry, uploadAbort.signal);
            const qs = `sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(fid)}&token=${encodeURIComponent(token)}`;
            reportLanTempFileProgress(opts, i, entry.rel, entry.size, "sending", 0);
            reportUpload(i, `发送 ${i + 1}/${scan.length}: ${entry.rel}`);
            let uploadResp: {status: number; bytes: Uint8Array} = {status: 0, bytes: new Uint8Array(0)};
            for (let attempt = 1; attempt <= 3; attempt++) {
                checkAbort(uploadAbort.signal);
                let fileBytesSent = 0;
                activeBytes.set(i, 0);
                if (attempt > 1) {
                    reportUpload(i, `校验不一致，重试 ${attempt}/3: ${entry.rel}`);
                }
                try {
                    uploadResp = await localSendUploadEntry(base, "/api/localsend/v2/upload?" + qs, entry, {
                        signal: uploadAbort.signal,
                        expectedFingerprint: expectedFp,
                        label: entry.rel,
                        onBytes: (n) => {
                            if (uploadAbort.signal.aborted) return;
                            fileBytesSent = Math.min(entry.size, fileBytesSent + Math.max(0, Number(n) || 0));
                            activeBytes.set(i, fileBytesSent);
                            reportLanTempFileProgress(opts, i, entry.rel, entry.size, "sending", fileBytesSent);
                            reportUpload(i, `发送 ${i + 1}/${scan.length}: ${entry.rel}`);
                        },
                    });
                } catch (e) {
                    if (remoteCancelled) throw new Error("对方已取消接收");
                    if (outerSignal?.aborted) throw localSendAbortError();
                    if (firstUploadError) throw firstUploadError;
                    if ((e as any)?.name === "AbortError") throw localSendAbortError();
                    throw new Error(`上传失败: ${redactLanTempHttpErrorText((e as Error)?.message || e)}`);
                }
                if (uploadResp.status === 200) break;
                // 参考 LocalSend v2 MAX_UPLOAD_ATTEMPTS：422 校验不一致时同一 token 最多重试到第 3 次
                if (uploadResp.status === 422 && attempt < 3) continue;
                throw localSendHttpError("upload", uploadResp.status, uploadResp.bytes);
            }
            if (uploadResp.status !== 200) throw localSendHttpError("upload", uploadResp.status, uploadResp.bytes);
            activeBytes.delete(i);
            completedBytes += entry.size;
            completedResults.set(i, {rel: entry.rel, absPath: entry.absPath});
            reportLanTempFileProgress(opts, i, entry.rel, entry.size, "done", entry.size);
            reportUpload(i, `发送 ${i + 1}/${scan.length}: ${entry.rel}`);
        };
        let cursor = 0;
        const runUploadWorker = async (): Promise<void> => {
            while (!uploadAbort.signal.aborted) {
                const idx = cursor++;
                if (idx >= uploadQueue.length) return;
                try {
                    await uploadOne(uploadQueue[idx]);
                } catch (e) {
                    const err = e instanceof Error ? e : new Error(String(e));
                    const failedIndex = uploadQueue[idx];
                    const failedEntry = scan[failedIndex];
                    if (failedEntry && !outerSignal?.aborted && !remoteCancelled && (err as any)?.name !== "AbortError") {
                        reportLanTempFileProgress(opts, failedIndex, failedEntry.rel, failedEntry.size, "failed", activeBytes.get(failedIndex) || 0, err.message);
                    }
                    if (!firstUploadError && !outerSignal?.aborted && !remoteCancelled) firstUploadError = err;
                    try { uploadAbort.abort(); } catch { /* 忽略 */ }
                    return;
                }
            }
        };
        try {
            const workers = Math.min(LOCALSEND_UPLOAD_CONCURRENCY, Math.max(1, uploadQueue.length));
            await Promise.all(Array.from({length: workers}, () => runUploadWorker()));
        } finally {
            sessionController.signal.removeEventListener("abort", onSessionAbort);
        }
        if (firstUploadError) throw firstUploadError;
        if (remoteCancelled) throw new Error("对方已取消接收");
        if (outerSignal?.aborted || uploadAbort.signal.aborted) throw localSendAbortError();
        const sentFiles: string[] = [];
        const sentPaths: string[] = [];
        for (let i = 0; i < scan.length; i++) {
            const done = completedResults.get(i);
            if (!done) continue;
            sentFiles.push(done.rel);
            sentPaths.push(done.absPath);
        }
        report({
            stage: "done",
            message: `已发送 ${sentFiles.length}/${scan.length} 个文件${skippedFiles.length ? `（对方跳过 ${skippedFiles.length} 个）` : ""}`,
            current: scan.length,
            total: scan.length,
            bytesDone: totalBytes,
            bytesTotal: totalBytes,
            transferId: sessionId,
        });
        return {transferId: sessionId, sentFiles, sentPaths, skippedFiles, totalBytes};
    } catch (e) {
        if (sessionId) {
            try {
                await localSendRawRequest(base, `/api/localsend/v2/cancel?sessionId=${encodeURIComponent(sessionId)}`, "POST", {}, null, 4000, undefined, expectedFp);
            } catch { /* 对端可能已离线，忽略取消通知失败 */ }
        }
        if (remoteCancelled) throw new Error("对方已取消接收");
        if (outerSignal?.aborted) throw localSendAbortError();
        throw e instanceof Error ? e : new Error(String(e));
    } finally {
        prepareSettled = true;
        if (prepareAbortTimer) {
            clearTimeout(prepareAbortTimer);
            prepareAbortTimer = null;
        }
        outerSignal?.removeEventListener("abort", onOuterAbort);
        if (sessionId) outboundLocalSendSessions.delete(sessionId);
    }
}

export interface LanTempLocalSendPrepareDownloadOptions {
    sessionId?: string;
    pin?: string;
    fingerprint?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface LanTempLocalSendDownloadList {
    sessionId: string;
    info: any;
    files: LanTempDownloadFileView[];
}

/** 客户端：POST /api/localsend/v2/prepare-download，获取对方共享下载会话与文件清单。 */
export async function lanTempLocalSendPrepareDownload(baseUrl: string, opts: LanTempLocalSendPrepareDownloadOptions = {}): Promise<LanTempLocalSendDownloadList> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const expectedFp = normalizeLocalSendFingerprint(opts.fingerprint);
    await verifyLocalSendHttpSavedFingerprint(base, expectedFp);
    const params = new URLSearchParams();
    const sid = String(opts.sessionId || "").trim();
    if (sid) params.set("sessionId", sid);
    const pin = normalizeLanTempPin(opts.pin);
    if (pin) params.set("pin", pin);
    const qs = params.toString();
    let resp: {status: number; bytes: Uint8Array; fingerprint?: string};
    try {
        resp = await localSendRawRequest(
            base,
            "/api/localsend/v2/prepare-download" + (qs ? `?${qs}` : ""),
            "POST",
            {Accept: "application/json"},
            null,
            Math.max(2000, Number(opts.timeoutMs) || 15000),
            opts.signal,
            expectedFp,
        );
    } catch (e) {
        if ((e as any)?.name === "AbortError" && opts.signal?.aborted) throw localSendAbortError();
        throw new Error(`请求共享下载失败：${redactLanTempHttpErrorText((e as Error)?.message || e)}`);
    }
    if (resp.status !== 200) throw localSendHttpError("download", resp.status, resp.bytes);
    const data = localSendParseJson(resp.bytes);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("对方返回的共享下载响应无效");
    const sessionId = String(data.sessionId || "").trim();
    if (!sessionId) throw new Error("对方未返回共享下载会话编号");
    const infoFp = ep.tls ? normalizeLocalSendFingerprint(resp.fingerprint) : normalizeLocalSendFingerprint(data?.info?.fingerprint);
    if (expectedFp && infoFp && infoFp !== expectedFp) {
        throw new Error(LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE);
    }
    const rawFiles = data.files && typeof data.files === "object" && !Array.isArray(data.files) ? data.files : {};
    const files: LanTempDownloadFileView[] = [];
    for (const key of Object.keys(rawFiles)) {
        const dto: any = rawFiles[key] || {};
        const id = String(dto.id || key || "").trim();
        const fileName = String(dto.fileName || dto.file_name || dto.name || "").trim();
        if (!id || !fileName) continue;
        const size = Math.max(0, Number(dto.size) || 0);
        const sha = dto.sha256 ? normalizeLanTempSha256(dto.sha256) : "";
        const ts = normalizeLocalSendFileTimestamps(dto?.metadata);
        files.push({
            id,
            fileName: normalizeLanTempWireFileName(fileName),
            size,
            fileType: String(dto.fileType || dto.file_type || "") || guessLocalSendFileType(fileName),
            ...(sha ? {sha256: sha} : {}),
            mtimeMs: ts.modifiedMs,
            ...(ts.modifiedNs ? {mtimeNs: ts.modifiedNs} : {}),
            ...(ts.accessedMs ? {atimeMs: ts.accessedMs} : {}),
            ...(ts.accessedNs ? {atimeNs: ts.accessedNs} : {}),
        });
    }
    return {sessionId, info: data.info && typeof data.info === "object" ? data.info : {}, files};
}

export interface LanTempLocalSendDownloadOptions {
    sessionId: string;
    fileId: string;
    fileName?: string;
    size?: number;
    sha256?: string;
    mtimeMs?: number;
    mtimeNs?: string;
    atimeMs?: number;
    atimeNs?: string;
    fingerprint?: string;
    signal?: AbortSignal;
    destDir?: string;
    timeoutMs?: number;
    onProgress?: (bytesDone: number) => void;
}

export interface LanTempLocalSendDownloadResult {
    saved: LanTempSavedFile;
    savedDir: string;
}

/** 客户端：GET /api/localsend/v2/download 流式下载共享文件到本机接收目录（.part 临时文件 + 原子改名 + 同名策略 + 历史记录）。 */
export async function lanTempLocalSendDownloadFile(baseUrl: string, opts: LanTempLocalSendDownloadOptions): Promise<LanTempLocalSendDownloadResult> {
    const base = normalizeLocalSendBase(baseUrl);
    if (!base) throw new Error("无法识别第三方互传地址");
    const ep = localSendEndpointInfo(base);
    const originReq = getNativeRequire();
    const reqMod = originReq?.("http");
    if (!reqMod) throw new Error("第三方互传 v2 下载需要思源桌面端");
    const {fs, path: pathMod} = readNodeFs();
    const plugin = (globalThis as any)?.syfePlugin;
    const sessionId = String(opts.sessionId || "").trim();
    const fileId = String(opts.fileId || "").trim();
    if (!sessionId || !fileId) throw new Error("缺少共享下载会话或文件编号");
    const receiveDir = String(opts.destDir || resolveLanTempReceiveDir(plugin) || "").trim();
    if (!receiveDir) throw new Error("无法确定下载目录");
    fs.mkdirSync(receiveDir, {recursive: true});
    const declaredSize = opts.size != null && Number.isFinite(Number(opts.size)) && Number(opts.size) >= 0 ? Number(opts.size) : 0;
    const diskCheck = lanTempReceiveDiskSpaceCheck(plugin, receiveDir, declaredSize);
    if (!diskCheck.ok) throw new Error(diskCheck.message);
    const partAbs = pathMod.join(receiveDir, ".syfe-ldl-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8) + ".part");
    lanTempAssertNativePathWithinRoot(receiveDir, partAbs, "下载临时文件", fs, pathMod);
    const expectedSha = opts.sha256 ? normalizeLanTempSha256(opts.sha256) : "";
    if (expectedSha === null) throw new Error("共享文件校验和格式无效");
    const shouldHash = !!expectedSha && lanTempVerifyChecksumsEnabled(plugin);
    const hasher = shouldHash ? createTempSha256() : null;
    const signal = opts.signal;
    let fd = -1;
    try { fd = fs.openSync(partAbs, "w"); } catch (e) { throw new Error(`无法创建下载临时文件：${(e as Error)?.message || e}`); }
    let tlsSocket: any = null;
    if (ep.tls) {
        try {
            const opened = await openLocalSendTlsSocket(ep, normalizeLocalSendFingerprint(opts.fingerprint), Math.min(Math.max(1000, Number(opts.timeoutMs) || 12000), 12000), signal);
            tlsSocket = opened.socket;
        } catch (e) {
            try { fs.closeSync(fd); } catch { /* 忽略 */ }
            try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
            throw e instanceof Error ? e : new Error(String(e));
        }
    }
    const cleanupPart = (): void => {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch { /* 忽略 */ }
            fd = -1;
        }
        try { fs.rmSync(partAbs, {force: true}); } catch { /* 忽略 */ }
    };
    const params = new URLSearchParams();
    params.set("sessionId", sessionId);
    params.set("fileId", fileId);
    const pathQuery = "/api/localsend/v2/download?" + params.toString();
    return await new Promise((resolve, reject) => {
        let settled = false;
        let req: any = null;
        let resRef: any = null;
        let queue = Promise.resolve();
        let receivedBytes = 0;
        let headerTimer: ReturnType<typeof setTimeout> | null = null;
        const destroySockets = (): void => {
            try { req?.destroy(); } catch { /* 忽略 */ }
            try { tlsSocket?.destroy(); } catch { /* 忽略 */ }
        };
        const cleanup = (): void => {
            if (headerTimer) {
                clearTimeout(headerTimer);
                headerTimer = null;
            }
            signal?.removeEventListener("abort", onAbort);
        };
        const fail = (err: any): void => {
            if (settled) return;
            settled = true;
            cleanup();
            try { resRef?.destroy?.(); } catch { /* 忽略 */ }
            cleanupPart();
            destroySockets();
            reject(err instanceof Error ? err : new Error(String(err)));
        };
        const onAbort = (): void => fail(localSendAbortError());
        const finalize = (): void => {
            if (settled) return;
            try {
                if (fd < 0) throw new Error("下载临时文件已关闭");
                fs.closeSync(fd);
                fd = -1;
                const received = Number(receivedBytes);
                if (opts.size != null && Number(opts.size) >= 0 && received !== Number(opts.size)) {
                    throw new Error(`下载文件大小不匹配（期望 ${opts.size} 字节，实际 ${received} 字节）`);
                }
                let hex = "";
                if (hasher) {
                    hex = hasher.hex();
                    if (expectedSha && hex.toLowerCase() !== expectedSha.toLowerCase()) {
                        throw new Error("下载文件校验失败（SHA-256 不匹配）");
                    }
                }
                const relClean = cleanTempRel(opts.fileName || "download.bin");
                const dest = pickDestinationAbs(receiveDir, relClean, fs, pathMod, lanTempOverwriteEnabled(plugin));
                fs.mkdirSync(pathMod.dirname(dest.abs), {recursive: true});
                lanTempAssertNativePathWithinRoot(receiveDir, dest.abs, dest.rel, fs, pathMod);
                lanTempAssertNativePathWithinRoot(receiveDir, partAbs, "下载临时文件", fs, pathMod);
                moveIntoPlaceAbs(partAbs, dest.abs, dest.overwrite, fs);
                applyTempMtimeAbs(fs, dest.abs, opts.mtimeMs, opts.atimeMs, opts.mtimeNs, opts.atimeNs);
                const saved: LanTempSavedFile = {
                    rel: dest.rel,
                    path: dest.abs,
                    size: received,
                    ...(hex ? {sha256: hex} : {}),
                    ...(shouldHash ? {verified: hex.toLowerCase() === String(expectedSha).toLowerCase()} : {}),
                };
                pushTempHistory(plugin, {
                    transferId: "ldl-" + sessionId,
                    fileName: saved.rel,
                    fileSize: saved.size,
                    senderId: "localsend-download",
                    senderName: "对端共享下载",
                    message: "第三方局域网互传 v2 共享下载",
                    path: saved.path,
                    savedDir: receiveDir,
                    timestamp: Date.now(),
                    sha256: saved.sha256,
                    verified: saved.verified === true,
                });
                settled = true;
                cleanup();
                destroySockets();
                resolve({saved, savedDir: receiveDir});
            } catch (e) {
                fail(e);
            }
        };
        try {
            const headers: Record<string, string> = withLanOutgoingHeaders({Accept: "application/octet-stream", Host: localSendHostHeader(ep)}, {close: true});
            const options: any = {
                host: ep.dialHost,
                port: ep.port,
                path: pathQuery,
                method: "GET",
                headers,
            };
            if (ep.tls) options.createConnection = () => tlsSocket;
            req = reqMod.request(options, (res: any) => {
                resRef = res;
                if (headerTimer) {
                    clearTimeout(headerTimer);
                    headerTimer = null;
                }
                const status = Number(res.statusCode) || 0;
                if (status !== 200) {
                    const chunks: Buffer[] = [];
                    let n = 0;
                    res.on("data", (c: Buffer) => {
                        if (n >= 64 * 1024) return;
                        chunks.push(c);
                        n += c.length;
                    });
                    res.on("end", () => fail(localSendHttpError("download", status, Buffer.concat(chunks))));
                    res.on("error", (e: Error) => fail(e));
                    return;
                }
                res.on("data", (chunk: Buffer) => {
                    if (settled) return;
                    res.pause();
                    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    queue = queue.then(async () => {
                        if (settled) return;
                        await throttleTempBytes(plugin, "recv", buf.length, signal, base);
                        if (settled) return;
                        receivedBytes += buf.length;
                        if (opts.size != null && Number(opts.size) >= 0 && receivedBytes > Number(opts.size)) {
                            throw new Error("下载内容超过声明的文件大小");
                        }
                        if (fd < 0) throw new Error("下载临时文件已关闭");
                        fs.writeSync(fd, buf);
                        hasher?.update(buf);
                        try { opts.onProgress?.(receivedBytes); } catch { /* 忽略进度回调异常 */ }
                        if (!settled) res.resume();
                    }).catch((e: any) => fail(e));
                });
                res.on("end", () => {
                    void queue.then(() => { if (!settled) finalize(); }).catch((e: any) => fail(e));
                });
                res.on("error", (e: Error) => fail(e));
            });
        } catch (e) {
            fail(e);
            return;
        }
        req.on("error", (e: Error) => {
            if (signal?.aborted) fail(localSendAbortError());
            else fail(e);
        });
        headerTimer = setTimeout(() => {
            fail(Object.assign(new Error("下载请求超时"), {name: "TimeoutError"}));
        }, Math.max(2000, Number(opts.timeoutMs) || 20000));
        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener("abort", onAbort, {once: true});
        }
        try {
            req.end();
        } catch (e) {
            fail(e);
        }
    });
}

export async function lanTempPing(conn: LanTempConnection, timeoutMs = 6000): Promise<any> {
    if (conn.protocol === "localsend") {
        return await lanTempLocalSendProbe(conn.baseUrl, timeoutMs, undefined, conn.fingerprint);
    }
    if (!String(conn.token || "").trim()) {
        return await lanTempLocalSendPing(conn.baseUrl, timeoutMs, undefined, conn.fingerprint);
    }
    return await tempRequest(conn, "/api/lan-sync/temp/ping", "GET", undefined, timeoutMs);
}

function tempAbortError(): Error {
    const err = new Error("已取消");
    err.name = "AbortError";
    return err;
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) throw tempAbortError();
}

/** 可取消等待：取消信号触发时立即结束等待并抛出 AbortError（不等本轮 sleep 跑完）。 */
function tempWaitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(tempAbortError());
    const delay = Math.max(0, Number(ms) || 0);
    return new Promise<void>((resolve, reject) => {
        let timer: any = null;
        const cleanup = (): void => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            try { signal?.removeEventListener("abort", onAbort); } catch { /* 忽略 */ }
        };
        const onAbort = (): void => {
            cleanup();
            reject(tempAbortError());
        };
        timer = setTimeout(() => {
            cleanup();
            resolve();
        }, delay);
        try {
            signal?.addEventListener("abort", onAbort, {once: true});
        } catch {
            cleanup();
            reject(tempAbortError());
        }
    });
}

interface TempSendScanEntry {
    rel: string;
    absPath: string;
    size: number;
    mtimeMs: number;
    mtimeNs?: string;
    /** 本机文件访问时间（桌面端磁盘扫描可得；移动端共享存储桥不提供，缺省不发送 accessed） */
    atimeMs?: number;
    atimeNs?: string;
    sha256?: string;
    /** 内存文件源（移动端快发文本等无本地路径场景） */
    bytes?: Uint8Array;
}

function validateTempSendScan(out: TempSendScanEntry[]): TempSendScanEntry[] {
    // 不同目录里的同名文件由服务端去重；这里只做空与大小预检
    const total = out.reduce((n, f) => n + f.size, 0);
    if (!out.length) throw new Error("没有可发送的文件（空文件夹暂不支持）");
    if (total > LAN_TEMP_MAX_TOTAL_BYTES) throw new Error(`文件总量超过 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB 上限`);
    for (const f of out) {
        if (f.size > LAN_TEMP_MAX_FILE_BYTES) {
            throw new Error(`文件「${f.rel}」超过 ${Math.round(LAN_TEMP_MAX_FILE_BYTES / 1024 / 1024 / 1024)}GB 单文件上限`);
        }
    }
    return out;
}

/** 纯 JS Base64 编码（移动端没有 Buffer，分片上传时用）。 */
function tempBase64Encode(bytes: Uint8Array): string {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[]);
    }
    return btoa(bin);
}

function tempSharedBaseName(vpath: string): string {
    const s = vpath.replace(/\/+$/, "");
    const i = s.lastIndexOf("/");
    return i >= 0 ? s.slice(i + 1) : s;
}

/** 0.6.676：临时发送扫描的时间片让出间隔（每处理多少个条目让出一次事件循环）与进度上报间隔（文件数）。 */
const LAN_TEMP_SCAN_YIELD_EVERY = 128;
const LAN_TEMP_SCAN_PROGRESS_EVERY = 256;
/** 0.6.679：发送前可读性预检的时间片让出间隔、进度上报间隔与进度文案。 */
const LAN_TEMP_PREFLIGHT_YIELD_EVERY = 64;
const LAN_TEMP_PREFLIGHT_PROGRESS_EVERY = 128;

export function formatLanTempPreflightProgress(current: number, total: number, rel: string): string {
    return `正在检查文件可读性 ${Math.max(1, Math.floor(Number(current) || 0))}/${Math.max(1, Math.floor(Number(total) || 0))}: ${String(rel || "")}`;
}

interface TempSendScanContext {
    out: TempSendScanEntry[];
    signal?: AbortSignal;
    onProgress?: (p: LanTempSendProgress) => void;
    /** 距离上次让出事件循环已处理的条目数（文件 + 目录） */
    sinceYield: number;
    /** 上次上报扫描进度时的文件数（按文件数节流，避免大目录逐条刷新 UI） */
    lastProgressCount: number;
}

function tempScanReportProgress(ctx: TempSendScanContext, force = false): void {
    if (!ctx.onProgress) return;
    if (!force && ctx.out.length - ctx.lastProgressCount < LAN_TEMP_SCAN_PROGRESS_EVERY) return;
    ctx.lastProgressCount = ctx.out.length;
    try {
        ctx.onProgress({stage: "scanning", message: `已扫描 ${ctx.out.length} 个文件…`, current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
    } catch { /* 忽略进度回调异常，避免中断发送扫描 */ }
}

/** 每个条目/文件处理时计数，达到阈值后让出事件循环并复查取消信号；确保扫描大文件夹期间界面可刷新、可取消。 */
async function tempScanTick(ctx: TempSendScanContext): Promise<void> {
    checkAbort(ctx.signal);
    ctx.sinceYield += 1;
    if (ctx.sinceYield < LAN_TEMP_SCAN_YIELD_EVERY) return;
    ctx.sinceYield = 0;
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    checkAbort(ctx.signal);
}

async function walkTempSharedSendDir(dir: string, relPrefix: string, ctx: TempSendScanContext, depth: number): Promise<void> {
    if (depth > 32) return;
    checkAbort(ctx.signal);
    let entries: any[];
    try {
        entries = await sharedListDir(dir);
    } catch (e) {
        throw new Error(`读取共享文件夹失败: ${(e as Error)?.message || e}`);
    }
    for (const e of entries) {
        checkAbort(ctx.signal);
        const name = String(e?.name || "");
        if (!name) continue;
        if (name.includes(".syfe-temp-") || name.includes(".lansync-part-") || name.includes(".lansync-upload-")) continue;
        const abs = dir.replace(/\/+$/, "") + "/" + name;
        const rel = relPrefix ? `${relPrefix}/${name}` : name;
        if (e.isDir) {
            await walkTempSharedSendDir(abs, rel, ctx, depth + 1);
        } else {
            ctx.out.push({rel, absPath: abs, size: Number(e.size) || 0, mtimeMs: (Number(e.updated) || 0) * 1000});
            if (ctx.out.length > LAN_TEMP_MAX_FILES) throw new Error(`文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
            tempScanReportProgress(ctx);
        }
        await tempScanTick(ctx);
    }
}

/** 移动端发送扫描：经 Android 共享存储桥读取 shared://… 文件/目录。 */
async function scanTempSharedSendPaths(paths: string[], onProgress?: (p: LanTempSendProgress) => void, signal?: AbortSignal): Promise<TempSendScanEntry[]> {
    checkAbort(signal);
    const ctx: TempSendScanContext = {out: [], signal, onProgress, sinceYield: 0, lastProgressCount: 0};
    for (const raw of paths) {
        checkAbort(signal);
        const src = String(raw || "").trim().replace(/\/+$/, "");
        if (!src) continue;
        if (!isSharedStoragePath(src)) {
            throw new Error(`移动端发送文件需填写共享文件夹路径（如 shared://Download/文件）: ${raw}`);
        }
        if (!src.replace(/^shared:\/\//i, "").replace(/\/+$/, "")) {
            throw new Error("不能发送共享文件夹根目录，请选择其中的文件或子文件夹");
        }
        let st: any;
        try {
            st = await sharedStat(src);
        } catch (e) {
            throw new Error(`读取共享文件夹失败: ${(e as Error)?.message || e}`);
        }
        checkAbort(signal);
        if (!st) throw new Error(`本地路径不存在: ${src}`);
        if (st.isDir) {
            await walkTempSharedSendDir(src, tempSharedBaseName(src), ctx, 0);
        } else {
            ctx.out.push({rel: tempSharedBaseName(src), absPath: src, size: Number(st.size) || 0, mtimeMs: Number(st.mtimeMs) || 0});
            if (ctx.out.length > LAN_TEMP_MAX_FILES) throw new Error(`文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
        }
        tempScanReportProgress(ctx, true);
        await tempScanTick(ctx);
    }
    checkAbort(signal);
    return validateTempSendScan(ctx.out);
}

/** 0.6.678：分片之间让出事件循环，确保校验和计算期间界面可刷新且取消信号能及时生效。 */
async function tempHashYield(signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    checkAbort(signal);
}

async function hashTempSendEntry(local: TempSendScanEntry, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<string> {
    checkAbort(signal);
    if (local.bytes) {
        const h = createTempSha256();
        const size = Math.max(0, local.size);
        let offset = 0;
        while (offset < size) {
            checkAbort(signal);
            const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
            h.update(local.bytes.subarray(offset, offset + length));
            offset += length;
            try { onBytes?.(length); } catch { /* 忽略回调异常 */ }
            checkAbort(signal);
            if (offset < size) await tempHashYield(signal);
        }
        return h.hex();
    }
    if (isSharedStoragePath(local.absPath)) {
        const h = createTempSha256();
        const size = Math.max(0, local.size);
        let offset = 0;
        while (offset < size) {
            checkAbort(signal);
            const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
            let part: any;
            try {
                part = await sharedReadRange(local.absPath, offset, length);
            } catch (e) {
                throw tempReadableFileError(local.rel, e);
            }
            if (!part?.bytes?.length) {
                throw tempReadableFileError(local.rel, new Error(`读取共享文件夹分片不足（期望 ${length} 字节，实际 0 字节）`));
            }
            h.update(part.bytes);
            offset += part.bytes.length;
            try { onBytes?.(part.bytes.length); } catch { /* 忽略回调异常 */ }
            checkAbort(signal);
            if (offset < size) await tempHashYield(signal);
        }
        return h.hex();
    }
    const {fs} = readNodeFs();
    return await hashLocalFileAsync(fs, local.absPath, local.size, onBytes, local.rel, signal);
}

async function walkTempSendDir(
    fs: any,
    pathMod: any,
    dir: string,
    relPrefix: string,
    ctx: TempSendScanContext,
    depth: number,
): Promise<void> {
    if (depth > 32) return;
    checkAbort(ctx.signal);
    let entries: any[];
    try {
        entries = await readTempDirEntriesAsync(fs, dir);
    } catch (e) {
        throw new Error(`读取文件夹失败: ${(e as Error)?.message || e}`);
    }
    for (const e of entries) {
        checkAbort(ctx.signal);
        if (e.name.includes(".syfe-temp-") || e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
        const abs = pathMod.join(dir, e.name);
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
            await walkTempSendDir(fs, pathMod, abs, rel, ctx, depth + 1);
        } else if (e.isFile()) {
            const info = await statTempPathWithNsAsync(fs, abs);
            ctx.out.push({
                rel, absPath: abs, size: info.size, mtimeMs: info.mtimeMs,
                ...(info.mtimeNs ? {mtimeNs: info.mtimeNs} : {}),
                ...(info.atimeMs !== undefined ? {atimeMs: info.atimeMs} : {}),
                ...(info.atimeNs ? {atimeNs: info.atimeNs} : {}),
            });
            if (ctx.out.length > LAN_TEMP_MAX_FILES) throw new Error(`文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
            tempScanReportProgress(ctx);
        }
        // 0.6.676：目录项/文件处理完让出时间片，避免同步递归长时间阻塞主线程导致进度卡住、取消无响应。
        await tempScanTick(ctx);
    }
}

async function scanTempSendPaths(paths: string[], onProgress?: (p: LanTempSendProgress) => void, signal?: AbortSignal): Promise<TempSendScanEntry[]> {
    checkAbort(signal);
    const {fs, path: pathMod} = readNodeFs();
    const ctx: TempSendScanContext = {out: [], signal, onProgress, sinceYield: 0, lastProgressCount: 0};
    for (const raw of paths) {
        checkAbort(signal);
        const src = String(raw || "").trim().replace(/[\\/]+$/, "");
        if (!src) continue;
        let info: Awaited<ReturnType<typeof statTempPathWithNsAsync>>;
        try {
            info = await statTempPathWithNsAsync(fs, src);
        } catch {
            throw new Error(`本地路径不存在: ${src}`);
        }
        checkAbort(signal);
        if (info.st.isDirectory()) {
            const base = pathMod.basename(src);
            await walkTempSendDir(fs, pathMod, src, base, ctx, 0);
        } else if (info.st.isFile()) {
            ctx.out.push({
                rel: pathMod.basename(src), absPath: src, size: info.size, mtimeMs: info.mtimeMs,
                ...(info.mtimeNs ? {mtimeNs: info.mtimeNs} : {}),
                ...(info.atimeMs !== undefined ? {atimeMs: info.atimeMs} : {}),
                ...(info.atimeNs ? {atimeNs: info.atimeNs} : {}),
            });
            if (ctx.out.length > LAN_TEMP_MAX_FILES) throw new Error(`文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
        }
        tempScanReportProgress(ctx, true);
        await tempScanTick(ctx);
    }
    checkAbort(signal);
    return validateTempSendScan(ctx.out);
}

/** 构造带源文件标识的可读错误（参考 LocalSend 5db88c63：显示真实读取/打开失败原因，而不是发送空内容）。 */
function tempReadableFileError(label: string, cause: unknown): Error {
    const detail = String((cause as any)?.message || cause || "").trim();
    return new Error(`无法读取文件「${label}」${detail ? `: ${detail}` : ""}`);
}

/** 校验磁盘源文件当前仍是可读普通文件且大小与扫描时一致；不读取文件内容，不触发云盘下载。 */
function assertTempDiskSourceReadable(fs: any, absPath: string, expectedSize: number | undefined, label: string): void {
    let st: any;
    try {
        st = fs.statSync(absPath);
    } catch (e) {
        throw tempReadableFileError(label, e);
    }
    if (!st?.isFile?.()) throw tempReadableFileError(label, new Error("不是普通文件"));
    if (expectedSize != null && Number(st.size) !== Number(expectedSize)) {
        throw new Error(`文件在发送前发生变化，请重新发送「${label}」（大小 ${Number(expectedSize)} → ${Number(st.size) || 0} 字节）`);
    }
    let fd = -1;
    try {
        fd = fs.openSync(absPath, "r");
    } catch (e) {
        throw tempReadableFileError(label, e);
    } finally {
        if (fd >= 0) {
            try { fs.closeSync(fd); } catch { /* 忽略 */ }
        }
    }
}

/** 0.6.679：异步校验磁盘源文件可读且大小未变；优先 fs.promises.stat/open（不阻塞事件循环），不可用时回退同步实现。 */
async function assertTempDiskSourceReadableAsync(
    fs: any,
    absPath: string,
    expectedSize: number | undefined,
    label: string,
    signal?: AbortSignal,
): Promise<void> {
    checkAbort(signal);
    const promises = fs?.promises;
    if (!promises || typeof promises.stat !== "function" || typeof promises.open !== "function") {
        assertTempDiskSourceReadable(fs, absPath, expectedSize, label);
        checkAbort(signal);
        return;
    }
    let st: any;
    try {
        st = await promises.stat(absPath);
    } catch (e) {
        throw tempReadableFileError(label, e);
    }
    checkAbort(signal);
    if (!st?.isFile?.()) throw tempReadableFileError(label, new Error("不是普通文件"));
    if (expectedSize != null && Number(st.size) !== Number(expectedSize)) {
        throw new Error(`文件在发送前发生变化，请重新发送「${label}」（大小 ${Number(expectedSize)} → ${Number(st.size) || 0} 字节）`);
    }
    let handle: any = null;
    try {
        try {
            handle = await promises.open(absPath, "r");
        } catch (e) {
            throw tempReadableFileError(label, e);
        }
        checkAbort(signal);
    } finally {
        if (handle) {
            try { await handle.close(); } catch { /* 忽略 */ }
        }
    }
}

/** 校验移动端共享存储源文件当前仍存在、可读且大小与扫描时一致。 */
async function assertTempSharedSourceReadable(entry: {absPath: string; rel: string; size: number}, signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    const label = entry.rel || tempSharedBaseName(entry.absPath);
    let st: any;
    try {
        st = await sharedStat(entry.absPath);
    } catch (e) {
        throw tempReadableFileError(label, e);
    }
    checkAbort(signal);
    if (!st) throw tempReadableFileError(label, new Error("文件不存在"));
    if (st.isDir) throw tempReadableFileError(label, new Error("不是普通文件"));
    if (Number(st.size) !== Number(entry.size)) {
        throw new Error(`文件在发送前发生变化，请重新发送「${label}」（大小 ${Number(entry.size)} → ${Number(st.size) || 0} 字节）`);
    }
    if (Number(entry.size) > 0) {
        let part: any;
        try {
            part = await sharedReadRange(entry.absPath, 0, 1);
        } catch (e) {
            throw tempReadableFileError(label, e);
        }
        checkAbort(signal);
        if (!part?.bytes?.length) throw tempReadableFileError(label, new Error("读取首字节失败"));
    }
}

/** 校验扫描得到的发送源；内存虚拟文件无需磁盘/共享存储检查。 */
async function assertTempSendEntryReadable(entry: TempSendScanEntry, signal?: AbortSignal): Promise<void> {
    checkAbort(signal);
    if (entry.bytes) return;
    if (isSharedStoragePath(entry.absPath)) {
        await assertTempSharedSourceReadable(entry, signal);
        return;
    }
    const {fs, path: pathMod} = readNodeFs();
    await assertTempDiskSourceReadableAsync(fs, entry.absPath, entry.size, entry.rel || pathMod.basename(entry.absPath), signal);
}

/**
 * 0.6.679：批量发送前可读性预检。逐项异步 stat/open 并检查 AbortSignal，
 * 每处理固定数量条目让出事件循环、周期性上报 scanning 阶段进度，避免大目录发送前卡住界面且可随时取消。
 */
async function preflightTempSendEntries(
    entries: TempSendScanEntry[],
    opts: {signal?: AbortSignal; onProgress?: (p: LanTempSendProgress) => void} = {},
): Promise<void> {
    checkAbort(opts.signal);
    const total = entries.length;
    let sinceYield = 0;
    for (let i = 0; i < total; i++) {
        checkAbort(opts.signal);
        const item = entries[i];
        await assertTempSendEntryReadable(item, opts.signal);
        checkAbort(opts.signal);
        if (opts.onProgress && (i === 0 || (i + 1) % LAN_TEMP_PREFLIGHT_PROGRESS_EVERY === 0 || i + 1 === total)) {
            try {
                opts.onProgress({
                    stage: "scanning",
                    message: formatLanTempPreflightProgress(i + 1, total, item.rel),
                    current: i + 1,
                    total,
                    bytesDone: 0,
                    bytesTotal: 0,
                });
            } catch { /* 忽略进度回调异常 */ }
            checkAbort(opts.signal);
        }
        sinceYield += 1;
        if (sinceYield >= LAN_TEMP_PREFLIGHT_YIELD_EVERY && i + 1 < total) {
            sinceYield = 0;
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            checkAbort(opts.signal);
        }
    }
}

function readFileChunk(fs: any, absPath: string, offset: number, length: number, label?: string): Buffer {
    const buf = Buffer.alloc(length);
    const name = label || absPath;
    if (length === 0) return buf;
    let fd = -1;
    try {
        fd = fs.openSync(absPath, "r");
    } catch (e) {
        throw tempReadableFileError(name, e);
    }
    try {
        let read = 0;
        while (read < length) {
            let n: number;
            try {
                n = fs.readSync(fd, buf, read, length - read, offset + read);
            } catch (e) {
                throw tempReadableFileError(name, e);
            }
            if (!n) break;
            read += n;
        }
        if (read !== length) {
            throw tempReadableFileError(name, new Error(`读取文件分片不足（期望 ${length} 字节，实际 ${read} 字节）`));
        }
        return buf;
    } finally {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
}

/**
 * 0.6.680：异步分片读取本地文件字节。优先 fs.promises.open/FileHandle.read（不阻塞主线程），
 * 打开、读取与 finally 关闭全程复查 AbortSignal；fs.promises 不可用时回退同步 readFileChunk 并复查取消。
 */
async function readFileChunkAsync(
    fs: any,
    absPath: string,
    offset: number,
    length: number,
    label?: string,
    signal?: AbortSignal,
): Promise<Buffer> {
    checkAbort(signal);
    const buf = Buffer.alloc(length);
    const name = label || absPath;
    if (length === 0) return buf;
    const promises = fs?.promises;
    if (!promises || typeof promises.open !== "function") {
        const chunk = readFileChunk(fs, absPath, offset, length, label);
        checkAbort(signal);
        return chunk;
    }
    let handle: any = null;
    try {
        try {
            handle = await promises.open(absPath, "r");
        } catch (e) {
            throw tempReadableFileError(name, e);
        }
        checkAbort(signal);
        let read = 0;
        while (read < length) {
            checkAbort(signal);
            let n = 0;
            try {
                const res = await handle.read(buf, read, length - read, offset + read);
                n = Number(typeof res === "object" && res ? res.bytesRead : res) || 0;
            } catch (e) {
                throw tempReadableFileError(name, e);
            }
            if (!n) break;
            read += n;
        }
        checkAbort(signal);
        if (read !== length) {
            throw tempReadableFileError(name, new Error(`读取文件分片不足（期望 ${length} 字节，实际 ${read} 字节）`));
        }
        return buf;
    } finally {
        if (handle) {
            try { await handle.close(); } catch { /* 忽略 */ }
        }
    }
}

/** 读取本地文件并计算 SHA-256（参考 LocalSend createChecksums，仅在发送端开启生成时调用）。 */
function hashLocalFile(fs: any, absPath: string, size: number, onBytes?: (bytes: number) => void, label?: string, signal?: AbortSignal): string {
    checkAbort(signal);
    const h = createTempSha256();
    let offset = 0;
    while (offset < size) {
        checkAbort(signal);
        const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
        h.update(readFileChunk(fs, absPath, offset, length, label));
        offset += length;
        try { onBytes?.(length); } catch { /* 忽略进度回调异常 */ }
        checkAbort(signal);
    }
    return h.hex();
}

/**
 * 0.6.678：异步分片读取本地文件计算 SHA-256，参考 LocalSend createChecksums 与 Syncthing 可取消扫描：
 * 优先 fs.promises.open/read（读取期间不阻塞主线程），每片结束让出事件循环并复查 AbortSignal；
 * fs.promises 不可用时回退同步实现（仍逐片校验取消信号）。无论成功、取消还是读错都关闭文件句柄。
 */
async function hashLocalFileAsync(
    fs: any,
    absPath: string,
    size: number,
    onBytes?: (bytes: number) => void,
    label?: string,
    signal?: AbortSignal,
): Promise<string> {
    checkAbort(signal);
    const promises = fs?.promises;
    if (!promises || typeof promises.open !== "function") {
        return hashLocalFile(fs, absPath, size, onBytes, label, signal);
    }
    const name = label || absPath;
    let handle: any = null;
    try {
        try {
            handle = await promises.open(absPath, "r");
        } catch (e) {
            throw tempReadableFileError(name, e);
        }
        if (!handle || typeof handle.read !== "function") {
            try { await handle?.close?.(); } catch { /* 忽略 */ }
            handle = null;
            return hashLocalFile(fs, absPath, size, onBytes, label, signal);
        }
        const h = createTempSha256();
        let offset = 0;
        while (offset < size) {
            checkAbort(signal);
            const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
            const buf = Buffer.allocUnsafe(length);
            let read = 0;
            while (read < length) {
                checkAbort(signal);
                let n = 0;
                try {
                    const res = await handle.read(buf, read, length - read, offset + read);
                    n = typeof res === "number" ? res : Math.max(0, Number(res?.bytesRead) || 0);
                } catch (e) {
                    throw tempReadableFileError(name, e);
                }
                if (!n) break;
                read += n;
            }
            if (read !== length) {
                throw tempReadableFileError(name, new Error(`读取文件分片不足（期望 ${length} 字节，实际 ${read} 字节）`));
            }
            checkAbort(signal);
            h.update(read === buf.length ? buf : buf.subarray(0, read));
            offset += length;
            try { onBytes?.(length); } catch { /* 忽略进度回调异常 */ }
            checkAbort(signal);
            if (offset < size) await tempHashYield(signal);
        }
        return h.hex();
    } finally {
        if (handle) {
            try { await handle.close(); } catch { /* 忽略 */ }
        }
    }
}

/** 快速发送纯文本消息（参考 LocalSend 快捷文本：生成临时 .txt 文件走同一临时传送链路，发送后清理本地临时文件）。 */
export async function lanTempSendText(
    conn: LanTempConnection,
    text: string,
    opts: LanTempSendOptions = {},
): Promise<LanTempSendResult & {text: string; tempFileName: string}> {
    const content = String(text ?? "");
    if (!content.trim()) throw new Error("请输入要发送的文本消息");
    if (content.length > 200000) throw new Error("文本消息过长（最多 20 万字）");
    const stamp = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const tempFileName = `message-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}.txt`;
    if (isMobileFrontend() && !getNativeRequire()) {
        const bytes = new TextEncoder().encode(content);
        const res = await lanTempSendPaths(conn, [], {
            ...opts,
            message: opts.message || "文本消息",
            messagePreview: content,
            virtualFiles: [{rel: tempFileName, bytes, mtimeMs: Date.now()}],
            onProgress: opts.onProgress
                ? (p) => {
                    const cur = p.message.replace(tempFileName, "文本消息");
                    opts.onProgress!({...p, message: cur});
                }
                : undefined,
        });
        return {...res, text: content, tempFileName};
    }
    const {fs, path: pathMod} = readNodeFs();
    let osMod: any = null;
    try { osMod = getNativeRequire()?.("os"); } catch { /* 忽略 */ }
    const base = String(osMod?.tmpdir?.() || "").trim() || (pathMod.sep === "\\" ? "C:\\Windows\\Temp" : "/tmp");
    const dir = pathMod.join(base, `syfe-lantemp-text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    const abs = pathMod.join(dir, tempFileName);
    try {
        fs.mkdirSync(dir, {recursive: true});
        fs.writeFileSync(abs, content, "utf8");
        const res = await lanTempSendPaths(conn, [abs], {
            ...opts,
            message: opts.message || "文本消息",
            messagePreview: content,
            onProgress: opts.onProgress
                ? (p) => {
                    const cur = p.message.replace(tempFileName, "文本消息");
                    opts.onProgress!({...p, message: cur});
                }
                : undefined,
        });
        return {...res, text: content, tempFileName};
    } finally {
        try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略清理失败 */ }
    }
}

/** 把本地文件/文件夹临时发送给已开启临时接收的对端（无需配对共享根）。 */
export async function lanTempSendPaths(
    conn: LanTempConnection,
    paths: string[],
    opts: LanTempSendOptions = {},
): Promise<LanTempSendResult> {
    // 参考 LocalSend 0ddf2536：临时发送期间持有移动端屏幕常亮，成功/失败/取消统一释放，避免失败路径泄漏。
    outgoingAwakeState.count += 1;
    const releaseAwake = holdScreenAwake();
    try {
        return await lanTempSendPathsInner(conn, paths, opts);
    } finally {
        outgoingAwakeState.count = Math.max(0, outgoingAwakeState.count - 1);
        try { releaseAwake(); } catch { /* 忽略 */ }
    }
}

/** 测试用：临时收发常亮持有计数与当前屏幕常亮模式（桌面端逻辑计数可验证，移动端同时验证真实 Wake Lock）。 */
export function lanTempAwakeDebugForTest(): Record<string, any> {
    return {
        incomingHolds: incomingAwakeHolds.size,
        outgoingHolds: outgoingAwakeState.count,
        screenHolds: screenAwakeHoldCount(),
        mode: getScreenAwakeMode(),
    };
}

/** 测试/调试：校验发送源文件当前是否可读（与发送前/上传前校验共用；支持桌面磁盘路径与移动端 shared:// 路径）。 */
export async function lanTempCheckSourceReadableForTest(rawPath: string, expectedSize?: number): Promise<{ok: boolean; error?: string}> {
    try {
        const raw = String(rawPath || "").trim();
        if (!raw) throw new Error("源路径为空");
        if (isSharedStoragePath(raw)) {
            const label = tempSharedBaseName(raw) || raw;
            let st: any;
            try {
                st = await sharedStat(raw);
            } catch (e) {
                throw tempReadableFileError(label, e);
            }
            if (!st) throw tempReadableFileError(label, new Error("文件不存在"));
            await assertTempSharedSourceReadable({
                absPath: raw,
                rel: label,
                size: expectedSize == null ? Number(st.size) || 0 : Number(expectedSize),
            });
            return {ok: true};
        }
        const {fs, path: pathMod} = readNodeFs();
        await assertTempDiskSourceReadableAsync(fs, raw, expectedSize, pathMod.basename(raw) || raw);
        return {ok: true};
    } catch (e) {
        return {ok: false, error: (e as Error)?.message || String(e)};
    }
}

/** 测试/调试：待确认接收会话的独立超时定时器状态。 */
export function lanTempPendingTimerDebugForTest(): {timers: number; pending: number} {
    return {
        timers: incomingPendingTimers.size,
        pending: Array.from(incomingTransfers.values()).filter(state => state.status === "pending").length,
    };
}

/** 测试/调试：立即触发一次待确认接收超时（与独立定时器到期走同一路径，不等 10 分钟）。 */
export function expireLanTempPendingTransferForTest(id: string): boolean {
    return expireIncomingPendingTransfer((typeof window !== "undefined" ? (window as any)?.syfePlugin : null), String(id || ""));
}

async function lanTempSendPathsInner(
    conn: LanTempConnection,
    paths: string[],
    opts: LanTempSendOptions = {},
): Promise<LanTempSendResult> {
    const virtualFiles = Array.isArray(opts.virtualFiles) ? opts.virtualFiles : [];
    const extraVirtualFiles = Array.isArray(opts.extraVirtualFiles) ? opts.extraVirtualFiles : [];
    const presetEntries = Array.isArray(opts.presetEntries) ? opts.presetEntries : [];
    const cleanPaths = (Array.isArray(paths) ? paths : []).map(p => String(p || "").trim()).filter(Boolean);
    if (conn.protocol === "localsend") {
        return await lanTempLocalSendSendPaths(conn, cleanPaths, opts);
    }
    const report = (p: LanTempSendProgress): void => {
        try { opts.onProgress?.(p); } catch { /* 忽略 */ }
    };
    const requestConn: LanTempConnection = {
        baseUrl: conn.baseUrl,
        token: conn.token,
        peerId: conn.peerId,
        pin: normalizeLanTempPin(opts.pin ?? conn.pin) || undefined,
        pinRequired: conn.pinRequired === true || !!normalizeLanTempPin(opts.pin ?? conn.pin),
    };
    if (!cleanPaths.length && !virtualFiles.length && !extraVirtualFiles.length && !presetEntries.length) throw new Error("请先选择要发送的文件或文件夹");
    checkAbort(opts.signal);
    report({stage: "scanning", message: "正在扫描本地文件…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
    const extraScan: TempSendScanEntry[] = extraVirtualFiles.map(v => {
        const rel = cleanTempRel(String(v.rel || ""));
        return {
            rel,
            absPath: rel,
            size: v.bytes?.length || 0,
            mtimeMs: Number(v.mtimeMs) || Date.now(),
            bytes: v.bytes,
        };
    });
    let scan: TempSendScanEntry[];
    if (presetEntries.length) {
        scan = validateTempSendScan(normalizeTempPresetEntries(presetEntries));
    } else if (virtualFiles.length) {
        scan = validateTempSendScan([...virtualFiles.map(v => {
            const rel = cleanTempRel(String(v.rel || ""));
            return {
                rel,
                absPath: rel,
                size: v.bytes?.length || 0,
                mtimeMs: Number(v.mtimeMs) || Date.now(),
                bytes: v.bytes,
            };
        }), ...extraScan]);
    } else if (isMobileFrontend() && !getNativeRequire()) {
        const shared = cleanPaths.length ? await scanTempSharedSendPaths(cleanPaths, report, opts.signal) : [];
        scan = validateTempSendScan([...shared, ...extraScan]);
    } else {
        const disk = cleanPaths.length ? await scanTempSendPaths(cleanPaths, report, opts.signal) : [];
        scan = validateTempSendScan([...disk, ...extraScan]);
    }
    reportLanTempScanEntries(opts, scan);
    const totalBytes = scan.reduce((n, f) => n + f.size, 0);
    checkAbort(opts.signal);
    // 扫描后、发起 offer 前校验每个磁盘/共享源文件当前可读且大小未变，避免对端收到无法完成的接收请求。
    await preflightTempSendEntries(scan, {signal: opts.signal, onProgress: report});
    const sendPluginForCfg = (globalThis as any)?.syfePlugin;
    if (lanTempCreateChecksumsEnabled(sendPluginForCfg)) {
        let hashedBytes = 0;
        for (let i = 0; i < scan.length; i++) {
            checkAbort(opts.signal);
            const item = scan[i];
            report({
                stage: "hashing",
                message: formatLanTempChecksumProgress(i, scan.length, item.rel, hashedBytes, totalBytes),
                current: i + 1,
                total: scan.length,
                bytesDone: hashedBytes,
                bytesTotal: totalBytes,
            });
            item.sha256 = await hashTempSendEntry(item, (n) => {
                hashedBytes += n;
                report({
                    stage: "hashing",
                    message: formatLanTempChecksumProgress(i, scan.length, item.rel, hashedBytes, totalBytes),
                    current: i + 1,
                    total: scan.length,
                    bytesDone: Math.min(totalBytes, hashedBytes),
                    bytesTotal: totalBytes,
                });
            }, opts.signal);
        }
    }
    checkAbort(opts.signal);
    const outerSignal = opts.signal;
    // 参考 LocalSend e05d12a9 / 84b17d4b：取消发生在 offer 请求在途时，先给已到达的响应短暂宽限期拿到会话编号，
    // 以便立即通知对端取消其刚创建的会话；宽限期仍无响应才真正中断 HTTP 读取，避免留下孤立待接收会话。
    const offerController = new AbortController();
    let offerSettled = false;
    let offerAbortTimer: any = null;
    const onOfferAbort = (): void => {
        if (offerSettled || offerController.signal.aborted || offerAbortTimer) return;
        offerAbortTimer = setTimeout(() => {
            offerAbortTimer = null;
            try { offerController.abort(); } catch { /* 忽略 */ }
        }, LOCALSEND_CANCEL_RESPONSE_GRACE_MS);
        try { offerAbortTimer?.unref?.(); } catch { /* 忽略 */ }
    };
    if (outerSignal) {
        if (outerSignal.aborted) {
            offerController.abort();
        } else {
            outerSignal.addEventListener("abort", onOfferAbort, {once: true});
        }
    }
    let offer: any;
    try {
        offer = await tempRequest(requestConn, "/api/lan-sync/temp/offer", "POST", {
            senderId: lanLocalDeviceId(),
            senderName: lanDeviceDisplayName(),
            message: String(opts.message || "").slice(0, 1000),
            files: scan.map(f => ({
                rel: f.rel,
                size: f.size,
                mtimeMs: f.mtimeMs,
                ...(f.mtimeNs ? {mtimeNs: f.mtimeNs} : {}),
                ...(f.atimeMs !== undefined ? {atimeMs: f.atimeMs} : {}),
                ...(f.atimeNs ? {atimeNs: f.atimeNs} : {}),
                ...(f.sha256 ? {sha256: f.sha256} : {}),
            })),
        }, 20000, offerController.signal);
    } catch (e) {
        if (outerSignal?.aborted) throw tempAbortError();
        const raw: any = e;
        const err: any = new Error(`发送请求失败: ${redactLanTempHttpErrorText((e as Error)?.message || e)}`);
        err.status = raw?.status;
        err.data = raw?.data;
        throw err;
    } finally {
        offerSettled = true;
        if (offerAbortTimer) {
            clearTimeout(offerAbortTimer);
            offerAbortTimer = null;
        }
        try { outerSignal?.removeEventListener("abort", onOfferAbort); } catch { /* 忽略 */ }
    }
    const id = String(offer?.id || "");
    if (!id) throw new Error("对端未返回临时传送编号");
    const files: LanTempFileEntry[] = Array.isArray(offer?.files) ? offer.files : scan.map(f => ({rel: f.rel, size: f.size}));
    let bytesDone = 0;
    const sentFiles: string[] = [];
    const skippedFiles: string[] = [];
    const sentPaths: string[] = [];
    const totalFiles = files.length;
    let cancelReason = "发送失败或已取消";
    let skipCancelOnError = false;
    try {
        // 参考 LocalSend e05d12a9：取消发生在 offer 响应返回途中时，拿到对端会话编号后立即通知对端取消。
        if (outerSignal?.aborted) throw tempAbortError();
        report({
            stage: "waiting",
            message: offer?.status === "accepted" ? "对方已接受，准备发送…" : "等待对方确认接收…",
            current: 0,
            total: files.length,
            bytesDone: 0,
            bytesTotal: totalBytes,
            transferId: id,
        });
        const waitDeadline = Date.now() + Math.max(5000, Number(opts.waitTimeoutMs) || TEMP_STATUS_WAIT_MS);
        let status = String(offer?.status || "pending");
        while (status === "pending") {
            checkAbort(outerSignal);
            if (Date.now() > waitDeadline) {
                cancelReason = "等待确认超时";
                throw new Error("等待对方确认超时，已取消发送");
            }
            await tempWaitAbortable(600, outerSignal);
            checkAbort(outerSignal);
            const st = await tempRequest(requestConn, `/api/lan-sync/temp/status?id=${encodeURIComponent(id)}`, "GET", undefined, 8000, outerSignal);
            status = String(st?.status || "pending");
            if (status === "rejected") { skipCancelOnError = true; throw new Error("对方拒绝了接收"); }
            if (status === "cancelled") { skipCancelOnError = true; throw new Error("对方已取消接收"); }
            if (status === "expired") { skipCancelOnError = true; throw new Error("接收请求已过期"); }
            if (status === "failed") { skipCancelOnError = true; throw new Error(st?.error || "接收方处理失败"); }
            if (status === "accepted" || status === "receiving") break;
        }
        if (status !== "accepted" && status !== "receiving" && status !== "completed") {
            throw new Error(`对方未接受请求（${status}）`);
        }
        // 接收方可能在确认前跳过/重命名了文件：以最终 status 里的清单为准（顺序仍与 offer 一致）。
        try {
            const finalSt: any = await tempRequest(requestConn, `/api/lan-sync/temp/status?id=${encodeURIComponent(id)}`, "GET", undefined, 8000, outerSignal);
            if (Array.isArray(finalSt?.files) && finalSt.files.length === files.length) {
                for (let i = 0; i < files.length; i++) {
                    files[i] = {...files[i], ...finalSt.files[i]};
                }
            }
        } catch (e) {
            if (outerSignal?.aborted || String((e as any)?.name || "") === "AbortError") throw tempAbortError();
            /* 状态拉取失败时沿用 offer 清单 */
        }
        for (let i = 0; i < totalFiles; i++) {
            checkAbort(outerSignal);
            const entry = files[i];
            const local = scan[i];
            const fileRel = String(entry?.rel || local?.rel || "");
            const fileSize = Math.max(0, Number(entry?.size) || Number(local?.size) || 0);
            if (entry.skipped === true) {
                skippedFiles.push(entry.rel);
                reportLanTempFileProgress(opts, i, fileRel, fileSize, "skipped", 0);
                report({
                    stage: "uploading",
                    message: `已跳过 ${i + 1}/${totalFiles}: ${entry.rel}`,
                    current: i + 1,
                    total: totalFiles,
                    bytesDone,
                    bytesTotal: totalBytes,
                    transferId: id,
                });
                continue;
            }
            if (!local) throw new Error(`找不到本地文件: ${entry.rel}`);
            // 等待对方确认/跳过期间源文件可能被删除或改写：每个文件上传前重新校验可读性与大小。
            await assertTempSendEntryReadable(local, outerSignal);
            const size = Number(entry.size) || 0;
            reportLanTempFileProgress(opts, i, fileRel, fileSize, "sending", 0);
            let offset = 0;
            if (size === 0) {
                report({
                    stage: "uploading",
                    message: `发送 ${i + 1}/${totalFiles}: ${entry.rel}`,
                    current: i + 1,
                    total: totalFiles,
                    bytesDone,
                    bytesTotal: totalBytes,
                    transferId: id,
                });
                let uploadRes: any = null;
                for (let attempt = 0; attempt < 3; attempt++) {
                    checkAbort(outerSignal);
                    try {
                        uploadRes = await tempRequest(requestConn, "/api/lan-sync/temp/upload", "POST", {
                            id, index: i, offset: 0, total: 0, data: "",
                        }, 60000, outerSignal);
                        break;
                    } catch (e: any) {
                        if (outerSignal?.aborted || String(e?.name || "") === "AbortError") throw tempAbortError();
                        const attemptNo = Math.max(1, Number(e?.data?.attempt) || attempt + 1);
                        const maxAttempts = Math.max(attemptNo, Number(e?.data?.maxAttempts) || 3);
                        if (Number(e?.status) === 422 && e?.data?.checksumMismatch === true && attemptNo < maxAttempts) {
                            report({
                                stage: "uploading",
                                message: `校验不一致，重新发送 ${i + 1}/${totalFiles}（重试 ${attemptNo + 1}/${maxAttempts}）: ${entry.rel}`,
                                current: i + 1,
                                total: totalFiles,
                                bytesDone,
                                bytesTotal: totalBytes,
                                transferId: id,
                            });
                            continue;
                        }
                        throw e;
                    }
                }
                if (!uploadRes) throw new Error("空文件上传失败");
                if (!uploadRes?.done && uploadRes?.error) throw new Error(String(uploadRes.error));
                sentFiles.push(entry.rel);
                sentPaths.push(local.absPath);
                reportLanTempFileProgress(opts, i, fileRel, fileSize, "done", fileSize);
                continue;
            }
            const sendPlugin = (globalThis as any)?.syfePlugin;
            while (offset < size) {
                checkAbort(opts.signal);
                const length = Math.min(LAN_TEMP_CHUNK_BYTES, size - offset);
                await throttleTempBytes(sendPlugin, "send", length, opts.signal, conn.baseUrl);
                report({
                    stage: "uploading",
                    message: `发送 ${i + 1}/${totalFiles}: ${entry.rel}`,
                    current: i + 1,
                    total: totalFiles,
                    bytesDone: bytesDone + offset,
                    bytesTotal: totalBytes,
                    transferId: id,
                });
                let chunkBase64: string;
                if (local.bytes) {
                    if (offset + length > local.bytes.length) throw new Error(`读取内存文件分片不足: ${local.rel}`);
                    chunkBase64 = tempBase64Encode(local.bytes.subarray(offset, offset + length));
                } else if (isSharedStoragePath(local.absPath)) {
                    let part: any;
                    try {
                        part = await sharedReadRange(local.absPath, offset, length);
                    } catch (e) {
                        throw tempReadableFileError(local.rel, e);
                    }
                    if (part.bytes.length !== length) {
                        throw tempReadableFileError(local.rel, new Error(`读取共享文件夹分片不足（期望 ${length} 字节，实际 ${part.bytes.length} 字节）`));
                    }
                    chunkBase64 = tempBase64Encode(part.bytes);
                } else {
                    const {fs} = readNodeFs();
                    chunkBase64 = (await readFileChunkAsync(fs, local.absPath, offset, length, local.rel, outerSignal)).toString("base64");
                }
                let res: any = null;
                let lastErr: unknown = null;
                let resync = false;
                for (let attempt = 0; attempt < 4; attempt++) {
                    checkAbort(outerSignal);
                    try {
                        res = await tempRequest(requestConn, "/api/lan-sync/temp/upload", "POST", {
                            id,
                            index: i,
                            offset,
                            total: size,
                            data: chunkBase64,
                        }, 120000, outerSignal);
                        break;
                    } catch (e: any) {
                        if (outerSignal?.aborted || String(e?.name || "") === "AbortError") throw tempAbortError();
                        lastErr = e;
                        const httpStatus = Number(e?.status) || 0;
                        if (httpStatus === 422 && e?.data?.checksumMismatch === true) {
                            const attemptNo = Math.max(1, Number(e?.data?.attempt) || 1);
                            const maxAttempts = Math.max(attemptNo, Number(e?.data?.maxAttempts) || 3);
                            if (attemptNo < maxAttempts) {
                                const retryOffset = Number(e?.data?.expectedOffset);
                                offset = Number.isFinite(retryOffset) && retryOffset >= 0 && retryOffset <= size ? retryOffset : 0;
                                resync = true;
                                report({
                                    stage: "uploading",
                                    message: `校验不一致，重新发送 ${i + 1}/${totalFiles}（重试 ${attemptNo + 1}/${maxAttempts}）: ${entry.rel}`,
                                    current: i + 1,
                                    total: totalFiles,
                                    bytesDone: bytesDone + offset,
                                    bytesTotal: totalBytes,
                                    transferId: id,
                                });
                                break;
                            }
                        }
                        const expected = Number(e?.data?.expectedOffset);
                        if (httpStatus === 409 && Number.isFinite(expected) && expected >= 0 && expected <= size && expected !== offset) {
                            offset = expected;
                            resync = true;
                            break;
                        }
                        if (httpStatus >= 400 && httpStatus < 500) throw e;
                        if (attempt < 3) await tempWaitAbortable(700 * (attempt + 1), outerSignal);
                    }
                }
                if (resync) continue;
                if (!res) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "分片上传失败"));
                offset += length;
                reportLanTempFileProgress(opts, i, fileRel, fileSize, "sending", offset);
                if (res?.done) {
                    bytesDone += size;
                    sentFiles.push(entry.rel);
                    sentPaths.push(local.absPath);
                    reportLanTempFileProgress(opts, i, fileRel, fileSize, "done", fileSize);
                    break;
                }
                if (offset >= size) {
                    bytesDone += size;
                    sentFiles.push(entry.rel);
                    sentPaths.push(local.absPath);
                    reportLanTempFileProgress(opts, i, fileRel, fileSize, "done", fileSize);
                }
            }
        }
    } catch (e) {
        const cancelled = outerSignal?.aborted === true || String((e as any)?.name || "") === "AbortError";
        if (cancelled) cancelReason = "已取消";
        // 取消/失败统一 best-effort 通知对端清理会话与未完成暂存分片；不再因为本地已取消而跳过通知。
        if (!skipCancelOnError) {
            try {
                await tempRequest(requestConn, "/api/lan-sync/temp/cancel", "POST", {id, reason: cancelReason}, 6000);
            } catch { /* 忽略 */ }
        }
        if (cancelled) throw tempAbortError();
        throw e instanceof Error ? e : new Error(String(e));
    }
    if (sentFiles.length === 0 && skippedFiles.length > 0) {
        throw new Error("对方跳过了全部文件，未发送任何内容");
    }
    report({
        stage: "done",
        message: `已发送 ${sentFiles.length}/${totalFiles} 个文件${skippedFiles.length ? `（对方跳过 ${skippedFiles.length} 个）` : ""}`,
        current: totalFiles,
        total: totalFiles,
        bytesDone: totalBytes,
        bytesTotal: totalBytes,
        transferId: id,
    });
    return {transferId: id, sentFiles, sentPaths, skippedFiles, totalBytes: bytesDone};
}

/** 0.6.572 自检：临时接收/共享下载磁盘余量保护（纯逻辑 + 真实 statfs；移动端仅跑纯逻辑并跳过文件系统用例）。 */
export async function lanTempDiskSpace0572ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const assertCase = (name: string, cond: boolean, detail?: any): void => {
        checks.push({name, ok: !!cond, ...(cond ? {} : {detail})});
    };
    const MB = 1024 * 1024;
    const GB = 1024 * MB;
    const dDefaultOk = lanTempDiskSpaceDecision(GB, 100 * GB, 300 * MB, "");
    assertCase("default-margin-ok", dDefaultOk.ok === true && dDefaultOk.marginBytes === 256 * MB && dDefaultOk.requiredBytes === 556 * MB, dDefaultOk);
    const dDefaultBad = lanTempDiskSpaceDecision(500 * MB, 100 * GB, 300 * MB, "");
    assertCase("default-insufficient", dDefaultBad.ok === false && dDefaultBad.requiredBytes === 556 * MB && /磁盘空间不足/.test(dDefaultBad.message) && /保留/.test(dDefaultBad.message), dDefaultBad);
    const dPctBad = lanTempDiskSpaceDecision(900 * MB, 100 * GB, 0, "1%");
    assertCase("percent-config-stricter", dPctBad.ok === false && dPctBad.marginBytes === GB && dPctBad.configuredSpec === "1%", dPctBad);
    const dPctOk = lanTempDiskSpaceDecision(1200 * MB, 100 * GB, 0, "1%");
    assertCase("percent-config-ok", dPctOk.ok === true && dPctOk.marginBytes === GB, dPctOk);
    const dMb = lanTempDiskSpaceDecision(1 * GB, 100 * GB, 0, "512");
    assertCase("mb-config", dMb.marginBytes === 512 * MB && dMb.ok === true, dMb);
    const dFloor = lanTempDiskSpaceDecision(1 * GB, 100 * GB, 0, "10");
    assertCase("reserve-floor-256mb", dFloor.marginBytes === 256 * MB, dFloor);
    const dUnknown = lanTempDiskSpaceDecision(null, null, 1024, "999999");
    assertCase("unknown-free-skip", dUnknown.ok === true && dUnknown.message === "", dUnknown);
    assertCase("normalize-invalid", normalizeLanTempMinDiskFree("0") === "" && normalizeLanTempMinDiskFree("abc") === "" && normalizeLanTempMinDiskFree("-1") === "", null);
    assertCase("normalize-valid", normalizeLanTempMinDiskFree("2%") === "2%" && normalizeLanTempMinDiskFree("512") === "512", null);

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs.statfsSync，接收目录空间校验跳过"};
    }
    let tmpDir = "";
    try {
        const fs = req("fs");
        const pathMod = req("path");
        const os = req("os");
        if (!fs || typeof fs.statfsSync !== "function" || !pathMod || !os) {
            return {ok: checks.every(c => c.ok), skipped: true, platform: "desktop", checks, skippedReason: "当前 Node 不支持 fs.statfsSync"};
        }
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-disk0572-"));
        const plugin: any = {config: {}};
        const normal = lanTempReceiveDiskSpaceCheck(plugin, tmpDir, 1024);
        assertCase("real-statfs-normal", normal.ok === true && normal.skipped === false && typeof normal.freeBytes === "number" && normal.freeBytes > 0, normal);
        const uncreated = lanTempReceiveDiskSpaceCheck(plugin, pathMod.join(tmpDir, "not-created-yet"), 1024);
        assertCase("real-statfs-parent-probe", uncreated.ok === true && uncreated.skipped === false && typeof uncreated.freeBytes === "number", uncreated);
        plugin.config.lanSyncMinHomeDiskFree = "999999999999";
        const blocked = lanTempReceiveDiskSpaceCheck(plugin, tmpDir, 1024);
        assertCase("real-statfs-config-blocks", blocked.ok === false && blocked.skipped === false && /磁盘空间不足/.test(blocked.message) && typeof blocked.freeBytes === "number", blocked);
        plugin.config.lanSyncMinHomeDiskFree = "";
        const shared = lanTempReceiveDiskSpaceCheck(plugin, "shared://Download", 1024);
        assertCase("shared-dir-skip", shared.ok === true && shared.skipped === true, shared);
        const hugeNeed = lanTempReceiveDiskSpaceCheck(plugin, tmpDir, Number(normal.freeBytes) + GB);
        assertCase("real-statfs-need-blocks", hugeNeed.ok === false && hugeNeed.requiredBytes > Number(normal.freeBytes), hugeNeed);
    } catch (e) {
        checks.push({name: "hook-exception", ok: false, detail: (e as Error)?.message || String(e)});
    } finally {
        if (tmpDir) {
            try { req("fs").rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}
/** 0.6.573 自检：网页互传上传逐文件进度计算、取消上传按钮与服务端取消通知（纯逻辑 + 内嵌脚本语法）。 */
/** 0.6.574 移动端第三方互传 HTTP 发送与探测测试：
 *  纯逻辑检查 + 可选 baseUrl 端到端探测/文本发送（桌面经 Node 直连，安卓经内核代理）。 */
export async function lanTempLocalSend0574ForTest(input?: {baseUrl?: string; httpsBaseUrl?: string; text?: string}): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: string}> = [];
    const add = (name: string, ok: boolean, detail?: string): void => {
        checks.push({name, ok: !!ok, ...(detail ? {detail} : {})});
    };
    try {
        const http = localSendEndpointInfo("http://192.168.1.8:53317");
        add("endpoint_http_no_node", http.tls === false && http.port === 53317 && http.hostname === "192.168.1.8");
        const https = localSendEndpointInfo("https://example.local");
        add("endpoint_https_default_port", https.tls === true && https.port === 443);
        const v6 = localSendEndpointInfo("http://[fe80::1]:53317");
        add("endpoint_ipv6_brackets", v6.hostname === "fe80::1" && v6.port === 53317 && v6.tls === false);
    } catch (e) {
        add("endpoint_parse", false, String((e as Error)?.message || e));
    }
    const parsed = localSendParseJson(new TextEncoder().encode('{"alias":"测试设备","version":"2.2"}'));
    add("parse_utf8_uint8array", parsed?.alias === "测试设备" && parsed?.version === "2.2");
    add("parse_invalid_json_null", localSendParseJson(new TextEncoder().encode("not-json")) === null);
    const e401 = localSendHttpError("prepare", 401, new TextEncoder().encode('{"error":"PIN required"}'));
    add("http_error_pin_uint8array", e401?.data?.pinRequired === true && /PIN/.test(String(e401?.message || "")));
    const e409 = localSendHttpError("prepare", 409, new TextEncoder().encode('{"error":"Blocked by another session"}'));
    add("http_error_busy", e409?.status === 409 && /其他传送会话/.test(String(e409?.message || "")));
    const e422 = localSendHttpError("upload", 422, new TextEncoder().encode('{"error":"Checksum mismatch"}'));
    add("http_error_checksum", e422?.status === 422 && /SHA-256/.test(String(e422?.message || "")));
    const caps = {
        nodeTransport: hasLocalSendNativeHttp(),
        mobileSingleFileMaxBytes: LOCALSEND_MOBILE_SINGLE_FILE_MAX_BYTES,
        httpsUnsupportedMessage: LOCALSEND_MOBILE_HTTPS_UNSUPPORTED,
    };
    add("mobile_limit_64mb", caps.mobileSingleFileMaxBytes === 64 * 1024 * 1024);
    add("https_guard_message", /HTTPS/.test(caps.httpsUnsupportedMessage) && /桌面端/.test(caps.httpsUnsupportedMessage));
    const out: any = {checks, ok: checks.every(c => c.ok), capabilities: caps};
    if (input?.baseUrl) {
        try {
            out.ping = await lanTempLocalSendPing(input.baseUrl, 5000);
        } catch (e) {
            out.pingError = String((e as Error)?.message || e);
        }
        try {
            const text = String(input.text || "hello-0574");
            out.send = await lanTempSendText({baseUrl: input.baseUrl, token: "", protocol: "localsend"}, text, {messagePreview: text, waitTimeoutMs: 8000});
        } catch (e) {
            out.sendError = String((e as Error)?.message || e);
        }
    }
    if (input?.httpsBaseUrl) {
        try {
            await localSendRawRequest(input.httpsBaseUrl, "/api/localsend/v2/info", "GET", {Accept: "application/json"}, null, 3000);
            out.httpsGuardError = "";
        } catch (e) {
            out.httpsGuardError = String((e as Error)?.message || e);
        }
    }
    return out;
}

export async function lanWebUploadCancel0573ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const assertCase = (name: string, cond: boolean, detail?: any): void => {
        checks.push({name, ok: !!cond, ...(cond ? {} : {detail})});
    };
    const p0 = lanWebUploadProgressInfo(0, 1000);
    assertCase("progress-zero", p0.percent === 0 && p0.label === "上传中 0%（0 B / 1.0 KB）", p0);
    const p50 = lanWebUploadProgressInfo(500, 1000);
    assertCase("progress-half", p50.percent === 50 && p50.label === "上传中 50%（500 B / 1.0 KB）", p50);
    const pFloat = lanWebUploadProgressInfo(1, 3);
    assertCase("progress-floor", pFloat.percent === 33 && /上传中 33%/.test(pFloat.label), pFloat);
    const pOver = lanWebUploadProgressInfo(1500, 1000);
    assertCase("progress-clamp", pOver.loaded === 1000 && pOver.percent === 100, pOver);
    const pBad = lanWebUploadProgressInfo(-10, 0);
    assertCase("progress-unknown-total", pBad.percent === 0 && pBad.label === "上传中…", pBad);
    const pHuge = lanWebUploadProgressInfo(1024 * 1024, 2 * 1024 * 1024);
    assertCase("progress-mb", pHuge.percent === 50 && /1\.0 MB \/ 2\.1 MB/.test(pHuge.label), pHuge);

    let html = "";
    try {
        html = getLanTempWebUploadHtmlForTest({config: {lanSyncDeviceName: "自检设备"}});
    } catch (e) {
        checks.push({name: "html-build", ok: false, detail: (e as Error)?.message || String(e)});
    }
    const has = (s: string): boolean => html.includes(s);
    assertCase("cancel-button", has('id="cancel-btn"') && has("取消上传") && has("hidden>取消上传</button>"), null);
    assertCase("cancel-state-exposed", has("cancelVisible:") && has("cancel: cancelUpload") && has("cancelled: uploadCancelled"), null);
    assertCase("xhr-upload-progress", has("new XMLHttpRequest()") && has("xhr.upload.onprogress") && has("uploadProgressInfo(loaded, total)"), null);
    assertCase("progress-percent-label", has("上传中 ") && has("已发送，等待接收方校验…"), null);
    assertCase("abort-current-xhr", has("currentXhr.abort()") && has("err.aborted = true") && has("uploadCancelled"), null);
    assertCase("prepare-abort-controller", has("new AbortController()") && has("prepareAbort.abort()"), null);
    assertCase("notify-server-cancel", has("/api/localsend/v2/cancel?sessionId=") && has("notifyServerCancel"), null);
    assertCase("cancel-summary-copy", has("已取消上传：已完成 ") && has("已取消上传。"), null);
    assertCase("hidden-css", has("[hidden] { display: none !important; }"), null);
    let syntaxOk = false;
    let syntaxErr = "";
    try {
        const m = html.match(/<script>([\s\S]*)<\/script>/);
        if (!m) syntaxErr = "script tag missing";
        else {
            new Function(m[1]);
            syntaxOk = true;
        }
    } catch (e) {
        syntaxErr = (e as Error)?.message || String(e);
    }
    assertCase("embedded-script-syntax", syntaxOk, syntaxErr);
    return {ok: checks.every(c => c.ok), platform: "all", checks};
}

/** 0.6.654 自检：网页上传页读取 ?pin= 并在 401 时弹窗输入 PIN 自动重试（参考 LocalSend PIN on web receive）。 */
export async function lanTempWebPinUpload0654ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const assertCase = (name: string, cond: boolean, detail?: any): void => {
        checks.push({name, ok: !!cond, ...(cond ? {} : {detail})});
    };
    const samplePin = "ab+12&34#56";
    const queryPin = new URLSearchParams("?pin=" + encodeURIComponent(samplePin)).get("pin") || "";
    assertCase("pin-query-roundtrip", queryPin === samplePin, queryPin);
    let html = "";
    try {
        html = getLanTempWebUploadHtmlForTest({config: {lanSyncDeviceName: "自检设备"}});
    } catch (e) {
        checks.push({name: "html-build", ok: false, detail: (e as Error)?.message || String(e)});
    }
    const has = (s: string): boolean => html.includes(s);
    assertCase("pin-url-prefill", has("URLSearchParams(location.search).get(\"pin\")") && has("pinEl.value = urlPin") && has("pinEl.value = pin"), null);
    assertCase("pin-query-send", has("\"/api/localsend/v2/prepare-upload\" + (pin ? \"?pin=\" + encodeURIComponent(pin) : \"\")"), null);
    const i401 = html.indexOf("if (resp.status === 401)");
    const i429 = html.indexOf("if (resp.status === 429)");
    const branch401 = i401 >= 0 && i429 > i401 ? html.slice(i401, i429) : "";
    assertCase("pin-401-prompt", branch401.includes("window.prompt(") && branch401.includes("请输入接收 PIN") && branch401.includes("PIN 错误，请重新输入") && branch401.includes("firstAttempt") && branch401.includes("pin = String(newPin).trim()") && branch401.includes("pinEl.value = pin") && branch401.includes("firstAttempt = false") && branch401.includes("continue;"), branch401.slice(0, 300));
    assertCase("pin-401-cancel-focus", branch401.includes("if (!newPin)") && branch401.includes("pinEl.focus()") && branch401.includes("需要接收 PIN，或 PIN 错误"), null);
    assertCase("pin-429-limited", i429 >= 0 && has("PIN 尝试次数过多，请稍后再试。"), null);
    let syntaxOk = false;
    let syntaxErr = "";
    try {
        const m = html.match(/<script>([\s\S]*)<\/script>/);
        if (!m) syntaxErr = "script tag missing";
        else {
            new Function(m[1]);
            syntaxOk = true;
        }
    } catch (e) {
        syntaxErr = (e as Error)?.message || String(e);
    }
    assertCase("embedded-script-syntax", syntaxOk, syntaxErr);
    return {ok: checks.every(c => c.ok), platform: "all", checks};
}

/** 测试用：0.6.576 网页共享下载单文本文件内联预览（参考 LocalSend web_download_preview_test / createMessagePreview）。 */
export async function lanTempWebDownloadPreview0576ForTest(plugin: any, opts?: {textFilePath?: string; expectedText?: string}): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    const enc = new TextEncoder();
    try {
        const shortText = buildLanTempDownloadTextPreview(enc.encode("你好，网页文本预览 0576"));
        record("short_text_preview", shortText === "你好，网页文本预览 0576" && buildLanTempDownloadTextPreview(new Uint8Array(0)) === "", `len=${shortText === null ? "null" : shortText.length}`);
    } catch (e) {
        record("short_text_preview", false, String((e as Error)?.message || e));
    }
    try {
        const exact = buildLanTempDownloadTextPreview(new Uint8Array(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES).fill(97));
        const over = buildLanTempDownloadTextPreview(new Uint8Array(LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES + 1).fill(97));
        record("oversized_no_preview", typeof exact === "string" && exact.length === LAN_TEMP_MESSAGE_PREVIEW_MAX_BYTES && over === null, `exact=${typeof exact === "string" ? exact.length : "null"} over=${over === null ? "null" : "not-null"}`);
    } catch (e) {
        record("oversized_no_preview", false, String((e as Error)?.message || e));
    }
    try {
        record("invalid_utf8_no_preview", buildLanTempDownloadTextPreview(new Uint8Array([0xff, 0xfe, 0xfd, 0x80])) === null);
    } catch (e) {
        record("invalid_utf8_no_preview", false, String((e as Error)?.message || e));
    }
    try {
        record("nul_byte_no_preview", buildLanTempDownloadTextPreview(new Uint8Array([0x61, 0x00, 0x62])) === null);
    } catch (e) {
        record("nul_byte_no_preview", false, String((e as Error)?.message || e));
    }
    try {
        const single = shouldLanTempEmbedDownloadPreview(1, "text/plain") && shouldLanTempEmbedDownloadPreview(1, "text/markdown");
        const multi = !shouldLanTempEmbedDownloadPreview(2, "text/plain");
        const nonText = !shouldLanTempEmbedDownloadPreview(1, "application/json") && !shouldLanTempEmbedDownloadPreview(1, "image/png");
        const none = !shouldLanTempEmbedDownloadPreview(0, "text/plain");
        record("single_text_policy", single && multi && nonText && none, `single=${single} multi=${multi} nonText=${nonText} none=${none}`);
    } catch (e) {
        record("single_text_policy", false, String((e as Error)?.message || e));
    }
    try {
        const base = {startedAt: 1, pinRequired: false, allowedRoots: []};
        const oneFile = {id: "d0", fileName: "message.txt", size: 5, fileType: "text/plain", preview: "hello", absPath: "", mtimeMs: 1};
        const singlePayload = localSendDownloadListPayload(plugin, {...base, totalBytes: 5, files: [oneFile]}, "sid0576", false);
        const secondFile = {...oneFile, id: "d1", fileName: "second.txt", preview: "world"};
        const multiPayload = localSendDownloadListPayload(plugin, {...base, totalBytes: 10, files: [oneFile, secondFile]}, "sid0576", false);
        const ok = singlePayload?.files?.d0?.preview === "hello"
            && !Object.prototype.hasOwnProperty.call(multiPayload?.files?.d0 || {}, "preview")
            && !Object.prototype.hasOwnProperty.call(multiPayload?.files?.d1 || {}, "preview");
        record("payload_preview_policy", ok, `single=${singlePayload?.files?.d0?.preview || ""} multiD0=${JSON.stringify(multiPayload?.files?.d0 || {})}`);
    } catch (e) {
        record("payload_preview_policy", false, String((e as Error)?.message || e));
    }
    try {
        const html = getLanTempWebDownloadHtmlForTest({config: {lanSyncDeviceName: "自检设备"}});
        let syntaxOk = false;
        let syntaxErr = "";
        try {
            const m = html.match(/<script>([\s\S]*)<\/script>/);
            if (!m) syntaxErr = "script tag missing";
            else { new Function(m[1]); syntaxOk = true; }
        } catch (e) {
            syntaxErr = (e as Error)?.message || String(e);
        }
        const has = (s: string): boolean => html.includes(s);
        const ok = syntaxOk
            && has('id="text-preview"') && has('id="preview-text"') && has('id="copy-preview"')
            && has("previewText.textContent = value") && has("previewBox.hidden = !value")
            && has("typeof singleFile.preview === \"string\"") && has("setPreviewText(singlePreview)")
            && has("navigator.clipboard.writeText(text)") && has("document.execCommand(\"copy\")")
            && has(".preview-text {");
        record("download_html_preview_markup", ok, syntaxOk ? "" : syntaxErr);
    } catch (e) {
        record("download_html_preview_markup", false, String((e as Error)?.message || e));
    }
    let disk: any = {ran: false};
    const textFilePath = String(opts?.textFilePath || "").trim();
    if (textFilePath) {
        try {
            const snap = await startLanTempDownloadShare(plugin, [textFilePath]);
            const share = sharedDownloadRuntime().share;
            const payload = share ? localSendDownloadListPayload(plugin, share, "sid0576", false) : null;
            const d0 = payload?.files?.d0;
            const expected = opts?.expectedText !== undefined ? String(opts.expectedText) : null;
            const ok = snap.fileCount === 1 && !!d0 && typeof d0.preview === "string" && (expected === null || d0.preview === expected);
            disk = {ran: true, ok, fileCount: snap.fileCount, previewLen: d0 && typeof d0.preview === "string" ? d0.preview.length : -1, expectedLen: expected === null ? -1 : expected.length};
            record("disk_single_text_preview", ok, `fileCount=${snap.fileCount} previewLen=${disk.previewLen} expectedLen=${disk.expectedLen}`);
        } catch (e) {
            disk = {ran: true, ok: false, error: String((e as Error)?.message || e)};
            record("disk_single_text_preview", false, disk.error);
        } finally {
            try { stopLanTempDownloadShare(); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.pass), checks, disk};
}

/** 0.6.596 自检：出站 HTTP 连接收口、上传空闲超时/早响应停传、代理取消信号释放与敏感 URL 脱敏。
 *  浏览器/移动端跑纯逻辑 + fetch 代理桩；桌面端额外起本机 Node HTTP 服务做真实上传测试。 */
export async function lanTempHttpLifecycle0596ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 600)} : {})});
    };
    const fakeHeaders = (obj: Record<string, string> = {}): any => ({
        get(key: string): string | null {
            const k = Object.keys(obj).find(x => x.toLowerCase() === String(key).toLowerCase());
            return k ? String(obj[k]) : null;
        },
        forEach(cb: (value: string, key: string) => void): void {
            for (const [k, v] of Object.entries(obj)) cb(String(v), k);
        },
    });

    // 1) URL 脱敏（纯逻辑）
    try {
        const full = sanitizeLocalHttpUrlForError("http://user:secret@127.0.0.1:53317/api/localsend/v2/upload?pin=2468#frag");
        add("sanitize_url_credentials_query", full === "http://127.0.0.1:53317/api/localsend/v2/upload" && !/secret|pin|2468|frag/.test(full), full);
        const bad = sanitizeLocalHttpUrlForError("http://[bad?pin=9999#x");
        add("sanitize_url_malformed_query", bad === "http://[bad" && !/pin|9999|x/.test(bad), bad);
    } catch (e) {
        add("sanitize_url_credentials_query", false, String((e as Error)?.message || e));
    }

    // 2) 浏览器/内核代理分支：用 fetch 桩验证超时信号、监听清理、404 释放与正文错误不回退
    const originalFetch = (globalThis as any).fetch;
    const isLocalProxyTestUrl = (input: any): boolean => {
        const s = typeof input === "string" ? input : String(input?.url || input || "");
        return s.startsWith("/api/network/proxy") || s.startsWith("/api/fetch/proxy");
    };
    try {
        resetLocalHttpProxyModeForTest();
        let fetchCalls = 0;
        (globalThis as any).fetch = (input: any, init: any) => {
            if (!isLocalProxyTestUrl(input)) return originalFetch(input, init);
            fetchCalls++;
            const sig = init?.signal;
            return new Promise((_resolve, reject) => {
                if (sig?.aborted) {
                    reject((sig as any).reason || Object.assign(new Error("aborted"), {name: "AbortError"}));
                    return;
                }
                sig?.addEventListener?.("abort", () => {
                    reject((sig as any).reason || Object.assign(new Error("aborted"), {name: "AbortError"}));
                }, {once: true});
            });
        };
        const t0 = Date.now();
        let timeoutErr: any = null;
        try {
            await localHttpProxyForTest("http://127.0.0.1:1/slow?pin=secret0596", "GET", {}, null, 40);
        } catch (e) {
            timeoutErr = e;
        }
        const elapsed = Date.now() - t0;
        add("proxy_timeout_aborts_and_no_fallback",
            fetchCalls === 1 && !!timeoutErr && timeoutErr.name === "TimeoutError" && elapsed < 12000
            && !String(timeoutErr?.message || "").includes("secret0596"),
            `calls=${fetchCalls} elapsed=${elapsed} name=${timeoutErr?.name} msg=${timeoutErr?.message}`);

        resetLocalHttpProxyModeForTest();
        let added = 0;
        let removed = 0;
        const external: any = {
            aborted: false,
            reason: undefined,
            addEventListener(type: string) { if (type === "abort") added++; },
            removeEventListener(type: string) { if (type === "abort") removed++; },
        };
        (globalThis as any).fetch = async (input: any, init?: any) => {
            if (!isLocalProxyTestUrl(input)) return originalFetch(input, init);
            return {
                status: 200,
                headers: fakeHeaders({}),
                body: null,
                arrayBuffer: async () => new TextEncoder().encode("ok").buffer,
            };
        };
        const okResp = await localHttpProxyForTest("http://127.0.0.1:1/x", "GET", {}, null, 5000, {signal: external});
        add("proxy_cleanup_removes_external_listener",
            okResp.status === 200 && new TextDecoder().decode(new Uint8Array(okResp.bytes)) === "ok" && added === 1 && removed === 1,
            `added=${added} removed=${removed} status=${okResp.status}`);

        resetLocalHttpProxyModeForTest();
        fetchCalls = 0;
        let cancelled404 = 0;
        (globalThis as any).fetch = async (input: any, init?: any) => {
            if (!isLocalProxyTestUrl(input)) return originalFetch(input, init);
            fetchCalls++;
            if (String(input).startsWith("/api/network/proxy")) {
                return {
                    status: 404,
                    headers: fakeHeaders({}),
                    body: {cancel: async () => { cancelled404++; }},
                    arrayBuffer: async () => new ArrayBuffer(0),
                };
            }
            return {
                status: 200,
                headers: fakeHeaders({}),
                body: null,
                arrayBuffer: async () => new TextEncoder().encode("ok").buffer,
            };
        };
        const fallbackResp = await localHttpProxyForTest("http://127.0.0.1:1/x", "GET", {}, null, 5000);
        add("proxy_fallback_cancels_unused_404_body",
            fetchCalls === 2 && cancelled404 === 1 && fallbackResp.status === 200,
            `calls=${fetchCalls} cancelled=${cancelled404} status=${fallbackResp.status}`);

        resetLocalHttpProxyModeForTest();
        fetchCalls = 0;
        let readerCancelled = 0;
        let readerReleased = 0;
        (globalThis as any).fetch = async (input: any, init?: any) => {
            if (!isLocalProxyTestUrl(input)) return originalFetch(input, init);
            fetchCalls++;
            return {
                status: 200,
                headers: fakeHeaders({}),
                body: {
                    getReader: () => ({
                        read: async () => { throw new Error("body-stream-fail-0596"); },
                        cancel: async () => { readerCancelled++; },
                        releaseLock: () => { readerReleased++; },
                    }),
                },
            };
        };
        let bodyErr: any = null;
        try {
            await localHttpProxyForTest("http://127.0.0.1:1/x", "GET", {}, null, 5000);
        } catch (e) {
            bodyErr = e;
        }
        add("proxy_body_error_cancels_and_no_fallback",
            fetchCalls === 1 && readerCancelled === 1 && readerReleased === 1 && bodyErr?.lanHttpFinal === true
            && /body-stream-fail-0596/.test(String(bodyErr?.message || "")),
            `calls=${fetchCalls} cancelled=${readerCancelled} released=${readerReleased} final=${bodyErr?.lanHttpFinal} msg=${bodyErr?.message}`);
    } catch (e) {
        add("proxy_stub_suite", false, String((e as Error)?.stack || e));
    } finally {
        (globalThis as any).fetch = originalFetch;
        resetLocalHttpProxyModeForTest();
    }

    // 3) 桌面端真实 Node HTTP 服务：上传超时、早响应停传、成功上传、取消信号、Node 请求脱敏/超时
    let nativeRequire: any = null;
    try { nativeRequire = getNativeRequire(); } catch { nativeRequire = null; }
    const isDesktop = !!nativeRequire && typeof Buffer !== "undefined";
    if (isDesktop) {
        let httpMod: any = null;
        let fsMod: any = null;
        let pathMod: any = null;
        let osMod: any = null;
        let tmpDir = "";
        let server: any = null;
        try {
            httpMod = nativeRequire("http");
            fsMod = nativeRequire("fs");
            pathMod = nativeRequire("path");
            osMod = nativeRequire("os");
            tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "syfe-0596-"));
            let receivedOk = 0;
            server = httpMod.createServer((req: any, res: any) => {
                req.on("error", () => { /* 忽略测试客户端主动断开 */ });
                res.on("error", () => { /* 忽略 */ });
                const u = String(req.url || "").split("?")[0];
                if (u === "/slow") {
                    req.resume();
                    req.on("end", () => { /* 永不响应，模拟对端卡住 */ });
                    return;
                }
                if (u === "/early") {
                    // 收到首个分块即回 403 并继续排空请求体；保持连接直到客户端读完响应后主动断开，避免服务端提前销毁导致 RST 丢弃响应。
                    req.once("data", () => {
                        const body = '{"error":"Rejected"}';
                        res.shouldKeepAlive = true;
                        res.writeHead(403, {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "Connection": "keep-alive"});
                        res.end(body);
                    });
                    req.resume();
                    return;
                }
                if (u === "/ok") {
                    let n = 0;
                    req.on("data", (c: any) => { n += c.length; });
                    req.on("end", () => {
                        receivedOk = n;
                        const body = '{"ok":true}';
                        res.writeHead(200, {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(body)});
                        res.end(body);
                    });
                    return;
                }
                res.writeHead(404);
                res.end();
            });
            await new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", () => resolve());
            });
            server.unref?.();
            const baseUrl = `http://127.0.0.1:${server.address().port}`;

            // 3.1 Node 请求无效 URL 脱敏 + 超时
            let badUrlErr = "";
            try {
                await localHttp("http://[bad?pin=secret0596", "GET", {}, null, 500);
            } catch (e) {
                badUrlErr = String((e as Error)?.message || e);
            }
            add("node_invalid_url_redacted", /URL 无效/.test(badUrlErr) && !badUrlErr.includes("secret0596"), badUrlErr);

            const rawStart = Date.now();
            let rawErr = "";
            try {
                await localSendRawRequest(baseUrl, "/slow", "GET", {Accept: "application/json"}, null, 300);
            } catch (e) {
                rawErr = String((e as Error)?.message || e);
            }
            add("node_raw_request_timeout", /超时/.test(rawErr) && Date.now() - rawStart < 12000, `elapsed=${Date.now() - rawStart} msg=${rawErr}`);

            // 3.2 上传空闲超时
            const slowFile = pathMod.join(tmpDir, "slow.bin");
            const slowSize = 64 * 1024;
            fsMod.writeFileSync(slowFile, Buffer.alloc(slowSize, 1));
            const slowEntry = {rel: "slow.bin", absPath: slowFile, size: slowSize, mtimeMs: Date.now()};
            const slowStart = Date.now();
            let slowErr = "";
            try {
                await localSendUploadEntry(baseUrl, "/slow", slowEntry, {timeoutMs: 300});
            } catch (e) {
                slowErr = String((e as Error)?.message || e);
            }
            add("upload_slow_times_out",
                /上传请求超时/.test(slowErr) && /300 毫秒/.test(slowErr) && Date.now() - slowStart < 12000,
                `elapsed=${Date.now() - slowStart} msg=${slowErr}`);

            // 3.3 取消信号能唤醒等待中的上传
            const abortCtrl = new AbortController();
            const abortStart = Date.now();
            setTimeout(() => { try { abortCtrl.abort(); } catch { /* 忽略 */ } }, 40);
            let abortErr: any = null;
            try {
                await localSendUploadEntry(baseUrl, "/slow", slowEntry, {signal: abortCtrl.signal, timeoutMs: 2000});
            } catch (e) {
                abortErr = e;
            }
            add("upload_abort_signal",
                abortErr?.name === "AbortError" && Date.now() - abortStart < 12000,
                `elapsed=${Date.now() - abortStart} name=${abortErr?.name} msg=${abortErr?.message}`);

            // 3.4 对端早返回 403：停止继续读盘/上传
            const earlySize = 32 * 1024 * 1024;
            const earlyFile = pathMod.join(tmpDir, "early.bin");
            fsMod.writeFileSync(earlyFile, Buffer.alloc(earlySize, 0x5a));
            const earlyEntry = {rel: "early.bin", absPath: earlyFile, size: earlySize, mtimeMs: Date.now()};
            let earlySent = 0;
            const earlyStart = Date.now();
            const earlyResp = await localSendUploadEntry(baseUrl, "/early", earlyEntry, {
                timeoutMs: 3000,
                onBytes: (n: number) => { earlySent += Math.max(0, Number(n) || 0); },
            });
            let earlyText = "";
            try { earlyText = new TextDecoder().decode(earlyResp.bytes); } catch { /* 忽略 */ }
            add("upload_early_response_stops_sending",
                earlyResp.status === 403 && /Rejected/.test(earlyText) && earlySent < earlySize && Date.now() - earlyStart < 12000,
                `status=${earlyResp.status} sent=${earlySent}/${earlySize} elapsed=${Date.now() - earlyStart}`);

            // 3.5 正常上传完整送达，完成后主动收口不会把状态翻成失败
            const okFile = pathMod.join(tmpDir, "ok.bin");
            const okSize = 128 * 1024;
            fsMod.writeFileSync(okFile, Buffer.alloc(okSize, 7));
            const okEntry = {rel: "ok.bin", absPath: okFile, size: okSize, mtimeMs: Date.now()};
            const okResp = await localSendUploadEntry(baseUrl, "/ok", okEntry, {timeoutMs: 3000});
            const okText = new TextDecoder().decode(okResp.bytes);
            add("upload_success_consumes_response",
                okResp.status === 200 && /"ok":true/.test(okText) && receivedOk === okSize,
                `status=${okResp.status} received=${receivedOk}/${okSize} body=${okText}`);
        } catch (e) {
            add("desktop_node_suite", false, String((e as Error)?.stack || e));
        } finally {
            try { server?.closeAllConnections?.(); } catch { /* 忽略 */ }
            if (server) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, 800);
                    try { server.close(() => { clearTimeout(timer); resolve(); }); } catch { clearTimeout(timer); resolve(); }
                });
            }
            if (tmpDir) {
                try { fsMod?.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
            }
        }
    }
    return {
        ok: checks.every(c => c.pass),
        skipped: !isDesktop,
        platform: isDesktop ? "desktop" : "mobile",
        checks,
    };
}

/** 0.6.600 自检：LocalSend 文件时间戳（modified/accessed）严格 RFC3339 解析、构造与落盘回写。 */
export async function lanTempFileTimes0600ForTest(plugin?: any): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        let text = "";
        if (detail !== undefined) {
            try { text = typeof detail === "string" ? detail : JSON.stringify(detail); } catch { text = String(detail); }
        }
        checks.push({name, pass: !!pass, ...(text ? {detail: text.slice(0, 460)} : {})});
    };
    const finish = (native: boolean, nativeChecks = 0): any => ({
        ok: checks.every(c => c.pass),
        platform: native ? "desktop" : "mobile",
        skipped: false,
        nativeSkipped: !native,
        nativeChecks,
        checks,
        checksPassed: checks.filter(c => c.pass).length,
        checksTotal: checks.length,
    });

    // 1) 严格 RFC3339 解析（纯逻辑）
    rec("parse_utc_epoch", parseLocalSendTimestamp("2000-01-01T00:00:00Z") === 946684800000, parseLocalSendTimestamp("2000-01-01T00:00:00Z"));
    const fracExpect = Date.UTC(2026, 11, 27, 12, 34, 56, 123);
    rec("parse_fractional_truncates_nanoseconds",
        parseLocalSendTimestamp("2026-12-27T12:34:56.123456789Z") === fracExpect
        && parseLocalSendTimestamp("1970-01-01T00:00:00.500Z") === 500
        && parseLocalSendTimestamp("2026-12-27t12:34:56.123z") === fracExpect,
        {frac: parseLocalSendTimestamp("2026-12-27T12:34:56.123456789Z"), expect: fracExpect});
    rec("parse_offset_equivalence",
        parseLocalSendTimestamp("2000-01-01T01:00:00+01:00") === 946684800000
        && parseLocalSendTimestamp("1999-12-31T19:00:00-05:00") === 946684800000,
        {plus: parseLocalSendTimestamp("2000-01-01T01:00:00+01:00"), minus: parseLocalSendTimestamp("1999-12-31T19:00:00-05:00")});
    const badInputs: any[] = [
        "2000-01-01T00:00:00", "yesterday", "2026-02-30T00:00:00Z", "2000-01-01T00:00:00+25:00",
        " 2000-01-01T00:00:00Z", "2000-01-01T00:00:00Z ", 946684800000, null, undefined, "", "2000-13-01T00:00:00Z",
    ];
    const badResults = badInputs.map(v => parseLocalSendTimestamp(v));
    rec("parse_invalid_ignored", badResults.every(v => v === null), badResults);

    // 2) 格式化 / 归一化 / 发送端 metadata 构造
    rec("format_roundtrip",
        formatLocalSendTimestamp(123456) === "1970-01-01T00:02:03.456Z"
        && parseLocalSendTimestamp(formatLocalSendTimestamp(123456)) === 123456,
        formatLocalSendTimestamp(123456));
    const mt = Date.UTC(2021, 5, 6, 7, 8, 9, 250);
    const at = Date.UTC(2021, 5, 6, 6, 8, 8, 125);
    const normBoth = normalizeLocalSendFileTimestamps({
        modified: "2021-06-06T09:08:09.250+02:00",
        accessed: "2021-06-06T06:08:08.125Z",
    });
    const normLegacy = normalizeLocalSendFileTimestamps({lastModified: "2021-06-06T07:08:09.250Z", accessed: "bad"});
    const normInvalidBlocked = normalizeLocalSendFileTimestamps({modified: "bad", lastModified: "2021-06-06T07:08:09.250Z"});
    const normZero = normalizeLocalSendFileTimestamps({modified: "1970-01-01T00:00:00Z", accessed: "1970-01-01T00:00:00.500Z"});
    rec("normalize_both_and_legacy",
        normBoth.modifiedMs === mt && normBoth.accessedMs === at
        && normLegacy.modifiedMs === mt && normLegacy.accessedMs === undefined
        && normInvalidBlocked.modifiedMs === undefined
        && normZero.modifiedMs === undefined && normZero.accessedMs === 500,
        {normBoth, normLegacy, normInvalidBlocked, normZero});
    const builtBoth = buildLocalSendFileMetadata(mt, at);
    const builtNoAccess = buildLocalSendFileMetadata(mt, NaN);
    const nowBefore = Date.now();
    const builtFallback = buildLocalSendFileMetadata(-5, 0);
    const nowAfter = Date.now();
    const fallbackMs = parseLocalSendTimestamp(builtFallback.modified);
    rec("build_metadata_modified_and_accessed",
        builtBoth.modified === "2021-06-06T07:08:09.250Z"
        && builtBoth.accessed === "2021-06-06T06:08:08.125Z"
        && parseLocalSendTimestamp(builtBoth.modified) === mt
        && parseLocalSendTimestamp(builtBoth.accessed) === at
        && builtNoAccess.modified === builtBoth.modified
        && !("accessed" in builtNoAccess)
        && !("accessed" in builtFallback)
        && fallbackMs !== null && fallbackMs >= nowBefore - 1000 && fallbackMs <= nowAfter + 1000,
        {builtBoth, builtNoAccess, builtFallback});

    // 3) 共享下载清单 metadata 携带 accessed（纯逻辑，不改全局共享状态）
    try {
        const share: any = {
            startedAt: Date.now(), totalBytes: 1, pinRequired: false,
            files: [{id: "d0", fileName: "share.txt", size: 1, fileType: "text/plain", mtimeMs: mt, atimeMs: at, absPath: "share.txt"}],
            allowedRoots: [],
        };
        const payload = localSendDownloadListPayload(plugin || {config: {}}, share, "s0600", false);
        const meta = payload?.files?.d0?.metadata || {};
        rec("prepare_download_metadata_has_accessed",
            meta.modified === builtBoth.modified && meta.accessed === builtBoth.accessed,
            meta);
    } catch (e) {
        rec("prepare_download_metadata_has_accessed", false, String((e as Error)?.message || e));
    }

    const req = getNativeRequire();
    const fsMod = req?.("fs");
    const pathMod = req?.("path");
    const osMod = req?.("os");
    if (!req || !fsMod || !pathMod || !osMod) {
        rec("native_fs_skipped_report", true, "移动端无 Node 文件系统，仅执行纯时间戳解析/构造断言");
        return finish(false, 0);
    }

    let tmpDir = "";
    let nativeCount = 0;
    const native = (name: string, pass: boolean, detail?: any): void => {
        nativeCount += 1;
        rec(name, pass, detail);
    };
    const near = (a: number, b: number): boolean => Math.abs(Number(a) - Number(b)) <= 2000;
    try {
        tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "syfe-times-0600-"));
        const base = Date.UTC(2021, 0, 1, 0, 0, 0, 0);

        // 4) 桌面扫描采集 atime/mtime 并写入 LocalSend metadata
        const srcFile = pathMod.join(tmpDir, "scan-source.txt");
        fsMod.writeFileSync(srcFile, "timestamp-scan-source-0600");
        const scanAt = base + 600000;
        const scanMt = base + 700000;
        fsMod.utimesSync(srcFile, new Date(scanAt), new Date(scanMt));
        const scanned = await scanTempSendPaths([srcFile]);
        const scannedMeta = scanned.length ? buildLocalSendFileMetadata(scanned[0].mtimeMs, scanned[0].atimeMs) : null;
        native("scan_collects_atime_and_metadata",
            scanned.length === 1 && near(scanned[0].atimeMs || 0, scanAt) && near(scanned[0].mtimeMs, scanMt)
            && !!scannedMeta && near(parseLocalSendTimestamp(scannedMeta.modified) ?? 0, scanMt)
            && near(parseLocalSendTimestamp(scannedMeta.accessed) ?? 0, scanAt),
            {entry: scanned[0], scannedMeta});

        // 5) 双时间回写
        const dstFile = pathMod.join(tmpDir, "apply-times.txt");
        fsMod.writeFileSync(dstFile, "timestamp-apply-0600");
        const atTarget = base + 400000;
        const mtTarget = base + 500000;
        applyTempMtimeAbs(fsMod, dstFile, mtTarget, atTarget);
        let st = fsMod.statSync(dstFile);
        native("apply_both_times_on_disk",
            near(st.atimeMs, atTarget) && near(st.mtimeMs, mtTarget),
            {atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, atTarget, mtTarget});

        // 6) 只有 modified 时保留原 atime（不再把 atime 覆盖成 mtime）
        const atKeep = base + 100000;
        const mtOld = base + 150000;
        const mtNew = base + 250000;
        fsMod.utimesSync(dstFile, new Date(atKeep), new Date(mtOld));
        applyTempMtimeAbs(fsMod, dstFile, mtNew);
        st = fsMod.statSync(dstFile);
        native("apply_modified_only_preserves_atime",
            near(st.atimeMs, atKeep) && near(st.mtimeMs, mtNew),
            {atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, atKeep, mtNew});

        // 7) 只有 accessed 时保留原 mtime
        const atOld = base + 310000;
        const mtKeep = base + 350000;
        const atNew = base + 450000;
        fsMod.utimesSync(dstFile, new Date(atOld), new Date(mtKeep));
        applyTempMtimeAbs(fsMod, dstFile, undefined, atNew);
        st = fsMod.statSync(dstFile);
        native("apply_accessed_only_preserves_mtime",
            near(st.atimeMs, atNew) && near(st.mtimeMs, mtKeep),
            {atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, atNew, mtKeep});

        // 8) 非法/缺省时间不改动已有时间
        const atStay = base + 810000;
        const mtStay = base + 820000;
        fsMod.utimesSync(dstFile, new Date(atStay), new Date(mtStay));
        applyTempMtimeAbs(fsMod, dstFile, NaN, -1);
        applyTempMtimeAbs(fsMod, dstFile, 0, 0);
        st = fsMod.statSync(dstFile);
        native("apply_invalid_times_noop",
            near(st.atimeMs, atStay) && near(st.mtimeMs, mtStay),
            {atimeMs: st.atimeMs, mtimeMs: st.mtimeMs, atStay, mtStay});

        // 9) metadata 时间戳归一化结果可直接作为接收条目（含 accessed）
        const entry: LanTempFileEntry = {
            rel: "parsed.txt", size: 1,
            mtimeMs: normBoth.modifiedMs ?? Date.now(),
            ...(normBoth.accessedMs ? {atimeMs: normBoth.accessedMs} : {}),
        };
        native("receive_entry_carries_both_timestamps",
            entry.mtimeMs === mt && entry.atimeMs === at,
            entry);
    } catch (e) {
        native("desktop_timestamp_suite", false, String((e as Error)?.stack || e));
    } finally {
        if (tmpDir) {
            try { fsMod.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return finish(true, nativeCount);
}

/** 调试/测试：0.6.604 接收目录解析为实际落盘路径（参考 LocalSend 1e15f5cd，纯逻辑跨端 + 桌面符号链接校验）。 */
export function lanTempReceivePath0604ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        let text = "";
        if (detail !== undefined) {
            try { text = typeof detail === "string" ? detail : JSON.stringify(detail); } catch { text = String(detail); }
        }
        checks.push({name, pass: !!pass, ...(text ? {detail: text.slice(0, 460)} : {})});
    };
    try {
        const fakeNative = {realpathSync: Object.assign((p: string) => p, {native: (p: string) => p === "/var/Downloads" ? "/private/var/Downloads" : p})};
        rec("native_realpath_resolves_symlinked_downloads",
            resolveLanTempReceiveActualPath("/var/Downloads", fakeNative) === "/private/var/Downloads"
            && resolveLanTempReceiveActualPath("C:\\Users\\a\\Downloads", {realpathSync: {native: () => "D:\\Real\\Downloads"}}) === "D:\\Real\\Downloads",
            resolveLanTempReceiveActualPath("/var/Downloads", fakeNative));
    } catch (e: any) {
        rec("native_realpath_resolves_symlinked_downloads", false, String(e?.stack || e));
    }
    try {
        const fakeLegacy = {realpathSync: (p: string) => p + "/actual"};
        rec("legacy_realpath_fallback",
            resolveLanTempReceiveActualPath("/downloads", fakeLegacy) === "/downloads/actual",
            resolveLanTempReceiveActualPath("/downloads", fakeLegacy));
    } catch (e: any) {
        rec("legacy_realpath_fallback", false, String(e?.stack || e));
    }
    try {
        const throwing = {realpathSync: () => { throw new Error("ENOENT"); }};
        rec("missing_or_unresolvable_keeps_original",
            resolveLanTempReceiveActualPath("/not/exist/Downloads", throwing) === "/not/exist/Downloads"
            && resolveLanTempReceiveActualPath("", throwing) === ""
            && resolveLanTempReceiveActualPath("shared://Download", {realpathSync: {native: () => "/should-not-use"}}) === "shared://Download",
            resolveLanTempReceiveActualPath("/not/exist/Downloads", throwing));
    } catch (e: any) {
        rec("missing_or_unresolvable_keeps_original", false, String(e?.stack || e));
    }
    let nativeCount = 0;
    const native = (name: string, pass: boolean, detail?: any): void => {
        nativeCount += 1;
        rec(name, pass, detail);
    };
    const req = getNativeRequire();
    if (req) {
        let tmpDir = "";
        try {
            const fsMod = req("fs");
            const pathMod = req("path");
            const osMod = req("os");
            tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "syfe-receive-path-0604-"));
            const target = pathMod.join(tmpDir, "TargetDir");
            fsMod.mkdirSync(target);
            const realTarget = fsMod.realpathSync(target);
            native("desktop_existing_dir_resolved", resolveLanTempReceiveActualPath(target) === realTarget,
                {resolved: resolveLanTempReceiveActualPath(target), realTarget});
            const link = pathMod.join(tmpDir, "LinkDir");
            let linked = false;
            try {
                fsMod.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
                linked = true;
            } catch { /* 平台不允许创建目录链接时跳过该断言 */ }
            if (linked) {
                // LinkDir 解析到目标真实目录（Windows junction 可能保留目标原名大小写）。
                const resolvedLink = resolveLanTempReceiveActualPath(link);
                let resolvedExpected = realTarget;
                try { resolvedExpected = fsMod.realpathSync(link); } catch { /* 忽略 */ }
                native("desktop_symlink_dir_resolved", resolvedLink === resolvedExpected, {resolvedLink, resolvedExpected});
            }
        } catch (e: any) {
            native("desktop_existing_dir_resolved", false, String(e?.stack || e));
        } finally {
            if (tmpDir) {
                try { req("fs").rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
            }
        }
    }
    return {
        skipped: false,
        platform: req ? "desktop" : "mobile",
        checks,
        ok: checks.every(c => c.pass),
        checksPassed: checks.filter(c => c.pass).length,
        checksTotal: checks.length,
        nativeChecks: nativeCount,
    };
}

/**
 * 0.6.674 自检：临时收发纳秒级时间戳保真（参考 LocalSend ff2995c9 read file metadata in nanosecs）。
 * 纯逻辑在桌面/移动端均执行（RFC3339 1~9 位小数解析/格式化、metadata/prepare-upload/共享下载透传）；
 * 桌面端额外用 bigint stat 验证落盘回写与扫描保留纳秒级 mtime/atime。
 */
export async function lanTempTimestampPrecision0674ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        let text = "";
        if (detail !== undefined) {
            try { text = typeof detail === "string" ? detail : JSON.stringify(detail); } catch { text = String(detail); }
        }
        checks.push({name, pass: !!pass, ...(text ? {detail: text.slice(0, 500)} : {})});
    };
    const finish = (native: boolean, nativeChecks = 0): any => ({
        ok: checks.every(c => c.pass),
        platform: native ? "desktop" : "mobile",
        skipped: false,
        nativeSkipped: !native,
        nativeChecks,
        checks,
        checksPassed: checks.filter(c => c.pass).length,
        checksTotal: checks.length,
    });

    const MT_NS = "1622963289123456789";
    const AT_NS = "1622959688123456125";
    const MT_MS = Date.UTC(2021, 5, 6, 7, 8, 9, 123);
    const AT_MS = Date.UTC(2021, 5, 6, 6, 8, 8, 123);

    // 1) 严格解析 RFC3339 并保留最多 9 位小数（epoch 纳秒十进制字符串）
    try {
        const p1 = parseLocalSendTimestampNs("1970-01-01T00:00:00.123456789Z");
        const p2 = parseLocalSendTimestampNs("2000-01-01T01:00:00.5+01:00");
        const p3 = parseLocalSendTimestampNs("2021-06-06T07:08:09.123456789Z");
        const pLegacy = parseLocalSendTimestamp("1970-01-01T00:00:00.123456789Z");
        rec("ns_parse_preserves_nanoseconds",
            p1 === "123456789" && p2 === "946684800500000000" && p3 === MT_NS && pLegacy === 123,
            {p1, p2, p3, pLegacy});
    } catch (e: any) {
        rec("ns_parse_preserves_nanoseconds", false, String(e?.stack || e));
    }

    // 2) 非法/缺时区/超过 9 位小数拒绝
    try {
        const badInputs: any[] = [
            undefined, null, "", 123,
            "1970-01-01T00:00:00",
            "1970-01-01T00:00:00.1234567890Z",
            "2026-02-30T00:00:00Z",
            "1970-01-01T00:00:00+25:00",
        ];
        const badResults = badInputs.map(v => parseLocalSendTimestampNs(v));
        rec("ns_parse_rejects_invalid_and_overlong_fraction", badResults.every(v => v === null), badResults);
    } catch (e: any) {
        rec("ns_parse_rejects_invalid_and_overlong_fraction", false, String(e?.stack || e));
    }

    // 3) 格式化输出 UTC RFC3339，去掉末尾零并拒绝 0/非法值
    try {
        const f1 = formatLocalSendTimestampNs("123456789");
        const f2 = formatLocalSendTimestampNs("1500600000");
        const f3 = formatLocalSendTimestampNs("1000000000");
        const roundtrip = parseLocalSendTimestampNs(formatLocalSendTimestampNs(MT_NS));
        rec("ns_format_canonical_and_roundtrip",
            f1 === "1970-01-01T00:00:00.123456789Z"
            && f2 === "1970-01-01T00:00:01.5006Z"
            && f3 === "1970-01-01T00:00:01Z"
            && formatLocalSendTimestampNs("0") === ""
            && formatLocalSendTimestampNs("bad") === ""
            && roundtrip === MT_NS,
            {f1, f2, f3, roundtrip});
    } catch (e: any) {
        rec("ns_format_canonical_and_roundtrip", false, String(e?.stack || e));
    }

    // 4) 接收 metadata 归一化保留纳秒并兼容旧毫秒字段
    try {
        const n1 = normalizeLocalSendFileTimestamps({
            modified: "2021-06-06T09:08:09.123456789+02:00",
            accessed: "2021-06-06T06:08:08.123456125Z",
        });
        const n2 = normalizeLocalSendFileTimestamps({lastModified: "2021-06-06T07:08:09.250Z"});
        const n3 = normalizeLocalSendFileTimestamps({modified: "bad", accessed: "1970-01-01T00:00:00Z"});
        rec("normalize_preserves_ns_and_ms_fallback",
            n1.modifiedNs === MT_NS && n1.modifiedMs === MT_MS
            && n1.accessedNs === AT_NS && n1.accessedMs === AT_MS
            && n2.modifiedNs === "1622963289250000000" && n2.modifiedMs === Date.UTC(2021, 5, 6, 7, 8, 9, 250)
            && n2.accessedNs === undefined
            && n3.modifiedNs === undefined && n3.accessedNs === undefined,
            {n1, n2, n3});
    } catch (e: any) {
        rec("normalize_preserves_ns_and_ms_fallback", false, String(e?.stack || e));
    }

    // 5) 发送端 metadata 优先纳秒，非法/缺失纳秒回退毫秒
    try {
        const b1 = buildLocalSendFileMetadata(MT_MS, AT_MS, MT_NS, AT_NS);
        const b2 = buildLocalSendFileMetadata(MT_MS, AT_MS);
        const b3 = buildLocalSendFileMetadata(MT_MS, AT_MS, "bad", "0");
        const b4 = buildLocalSendFileMetadata(NaN, NaN, MT_NS, AT_NS);
        rec("build_metadata_ns_and_ms_fallback",
            b1.modified === "2021-06-06T07:08:09.123456789Z"
            && b1.accessed === "2021-06-06T06:08:08.123456125Z"
            && parseLocalSendTimestamp(b1.modified) === MT_MS
            && parseLocalSendTimestamp(b1.accessed) === AT_MS
            && b2.modified === "2021-06-06T07:08:09.123Z"
            && b2.accessed === "2021-06-06T06:08:08.123Z"
            && b3.modified === b2.modified && b3.accessed === b2.accessed
            && b4.modified === b1.modified && b4.accessed === b1.accessed,
            {b1, b2, b3, b4});
    } catch (e: any) {
        rec("build_metadata_ns_and_ms_fallback", false, String(e?.stack || e));
    }

    // 6) prepare-upload DTO 透传纳秒时间
    try {
        const built = buildLocalSendPrepareUploadPayload(
            [{rel: "ns.txt", size: 3, mtimeMs: MT_MS, atimeMs: AT_MS, mtimeNs: MT_NS, atimeNs: AT_NS}],
            {messagePreview: "abc"},
        );
        const dto = built.filesDto.f0 || {};
        const meta = dto.metadata || {};
        const fallbackBuilt = buildLocalSendPrepareUploadPayload([{rel: "ms.txt", size: 3, mtimeMs: MT_MS, atimeMs: AT_MS}]);
        const fallbackMeta = fallbackBuilt.filesDto.f0?.metadata || {};
        rec("upload_dto_metadata_carries_ns",
            meta.modified === "2021-06-06T07:08:09.123456789Z"
            && meta.accessed === "2021-06-06T06:08:08.123456125Z"
            && dto.preview === "abc"
            && fallbackMeta.modified === "2021-06-06T07:08:09.123Z"
            && fallbackMeta.accessed === "2021-06-06T06:08:08.123Z",
            {meta, fallbackMeta});
    } catch (e: any) {
        rec("upload_dto_metadata_carries_ns", false, String(e?.stack || e));
    }

    // 7) 共享下载清单 metadata 携带纳秒时间
    try {
        const share: any = {
            startedAt: Date.now(), totalBytes: 3, pinRequired: false,
            files: [{
                id: "f0", fileName: "ns.txt", size: 3, fileType: "text/plain",
                mtimeMs: MT_MS, atimeMs: AT_MS, mtimeNs: MT_NS, atimeNs: AT_NS, absPath: "ns.txt",
            }],
            allowedRoots: [],
        };
        const payload = localSendDownloadListPayload({config: {}}, share, "s0674", false);
        const meta = payload?.files?.f0?.metadata || {};
        rec("shared_download_metadata_carries_ns",
            meta.modified === "2021-06-06T07:08:09.123456789Z"
            && meta.accessed === "2021-06-06T06:08:08.123456125Z",
            meta);
    } catch (e: any) {
        rec("shared_download_metadata_carries_ns", false, String(e?.stack || e));
    }

    const req = getNativeRequire();
    const fsMod = req?.("fs");
    const pathMod = req?.("path");
    const osMod = req?.("os");
    if (!req || !fsMod || !pathMod || !osMod) {
        return finish(false, 0);
    }

    let tmpDir = "";
    let nativeCount = 0;
    const native = (name: string, pass: boolean, detail?: any): void => {
        nativeCount += 1;
        rec(name, pass, detail);
    };
    const nsOfMs = (ms: number): string => (BigInt(Math.trunc(ms)) * BigInt(1_000_000)).toString();
    const within = (actual: any, expect: string): boolean => {
        try {
            if (typeof actual !== "bigint") return false;
            const delta = actual - BigInt(expect);
            return (delta < BigInt(0) ? -delta : delta) <= BigInt(5000);
        } catch {
            return false;
        }
    };
    try {
        tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), "syfe-ns-times-0674-"));

        // 8) 纳秒回写：mtime/atime 均保留亚毫秒精度（Windows NTFS 100ns 粒度下允许 ±5µs 偏差）
        const dstFile = pathMod.join(tmpDir, "ns-target.txt");
        fsMod.writeFileSync(dstFile, "nanosecond-timestamp-0674");
        applyTempMtimeAbs(fsMod, dstFile, undefined, undefined, MT_NS, AT_NS);
        const stA = fsMod.statSync(dstFile, {bigint: true});
        native("apply_ns_mtime_and_atime_roundtrip",
            within(stA.mtimeNs, MT_NS) && within(stA.atimeNs, AT_NS)
            && stA.mtimeNs % BigInt(1_000_000) !== BigInt(0)
            && stA.atimeNs % BigInt(1_000_000) !== BigInt(0),
            {mtimeNs: String(stA.mtimeNs), atimeNs: String(stA.atimeNs), MT_NS, AT_NS});

        // 9) 仅提供 mtime 时保留原 atime 的纳秒精度
        const MT_NS2 = "1622963289234567891";
        const AT_NS2 = "1622959688234567891";
        applyTempMtimeAbs(fsMod, dstFile, undefined, undefined, MT_NS2, undefined);
        const stB = fsMod.statSync(dstFile, {bigint: true});
        native("apply_ns_mtime_only_preserves_atime",
            within(stB.mtimeNs, MT_NS2) && within(stB.atimeNs, AT_NS),
            {mtimeNs: String(stB.mtimeNs), atimeNs: String(stB.atimeNs), MT_NS2, AT_NS});

        // 10) 仅提供 atime 时保留原 mtime 的纳秒精度
        applyTempMtimeAbs(fsMod, dstFile, undefined, undefined, undefined, AT_NS2);
        const stC = fsMod.statSync(dstFile, {bigint: true});
        native("apply_ns_atime_only_preserves_mtime",
            within(stC.mtimeNs, MT_NS2) && within(stC.atimeNs, AT_NS2),
            {mtimeNs: String(stC.mtimeNs), atimeNs: String(stC.atimeNs), MT_NS2, AT_NS2});

        // 11) 单文件扫描返回纳秒级 mtime/atime，并由纳秒换算 mtimeMs
        const scanOne = await scanTempSendPaths([dstFile]);
        const entry = scanOne[0] || {};
        native("scan_send_file_reports_ns",
            scanOne.length === 1
            && entry.mtimeNs === String(stC.mtimeNs) && entry.atimeNs === String(stC.atimeNs)
            && Math.abs(Number(entry.mtimeMs) - Number(stC.mtimeNs) / 1e6) < 0.000001,
            {entry, actualMtimeNs: String(stC.mtimeNs), actualAtimeNs: String(stC.atimeNs)});

        // 12) 目录递归扫描保留纳秒级时间
        const subDir = pathMod.join(tmpDir, "sub");
        fsMod.mkdirSync(subDir);
        const nested = pathMod.join(subDir, "nested.txt");
        fsMod.writeFileSync(nested, "nested-ns-0674");
        applyTempMtimeAbs(fsMod, nested, undefined, undefined, MT_NS, AT_NS);
        const stD = fsMod.statSync(nested, {bigint: true});
        const scanDir = await scanTempSendPaths([tmpDir]);
        const nestedEntry = scanDir.find((f: any) => String(f.rel || "").endsWith("/sub/nested.txt"));
        native("scan_send_directory_preserves_ns",
            !!nestedEntry && nestedEntry.mtimeNs === String(stD.mtimeNs) && nestedEntry.atimeNs === String(stD.atimeNs),
            {rel: nestedEntry?.rel, mtimeNs: nestedEntry?.mtimeNs, atimeNs: nestedEntry?.atimeNs, actualMtimeNs: String(stD.mtimeNs), actualAtimeNs: String(stD.atimeNs)});

        // 13) 非法纳秒回退毫秒级回写
        const mtMs2 = Date.UTC(2021, 5, 6, 8, 8, 8, 500);
        const atMs2 = Date.UTC(2021, 5, 6, 8, 8, 9, 750);
        applyTempMtimeAbs(fsMod, dstFile, mtMs2, atMs2, "not-ns", "0");
        const stE = fsMod.statSync(dstFile, {bigint: true});
        native("apply_invalid_ns_falls_back_ms",
            within(stE.mtimeNs, nsOfMs(mtMs2)) && within(stE.atimeNs, nsOfMs(atMs2)),
            {mtimeNs: String(stE.mtimeNs), atimeNs: String(stE.atimeNs), expectM: nsOfMs(mtMs2), expectA: nsOfMs(atMs2)});
    } catch (e: any) {
        native("desktop_timestamp_precision_suite", false, String(e?.stack || e));
    } finally {
        if (tmpDir) {
            try { fsMod.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return finish(true, nativeCount);
}

/** 0.6.676 自检：临时发送/共享目录扫描的时间片让出、周期进度上报与 AbortSignal 取消（纯逻辑 + 桌面真实目录；移动端跳过磁盘目录用例）。 */
export async function lanTempScanCancellable0676ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("scan_constants", LAN_TEMP_SCAN_YIELD_EVERY === 128 && LAN_TEMP_SCAN_PROGRESS_EVERY === 256,
        {yieldEvery: LAN_TEMP_SCAN_YIELD_EVERY, progressEvery: LAN_TEMP_SCAN_PROGRESS_EVERY});

    // 1) 预取消：磁盘扫描与共享目录扫描都应在执行任何 IO/路径检查前立即抛出 AbortError。
    const pre = new AbortController();
    pre.abort();
    try {
        await scanTempSendPaths(["Z:\\__syfe_0676_not_exist__"], undefined, pre.signal);
        rec("disk_preaborted_rejects", false, "未抛出 AbortError");
    } catch (e: any) {
        rec("disk_preaborted_rejects", e?.name === "AbortError", {name: e?.name, message: e?.message});
    }
    try {
        await scanTempSharedSendPaths(["shared://Download/__syfe_0676_not_exist__"], undefined, pre.signal);
        rec("shared_preaborted_rejects", false, "未抛出 AbortError");
    } catch (e: any) {
        rec("shared_preaborted_rejects", e?.name === "AbortError", {name: e?.name, message: e?.message});
    }

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，磁盘目录时间片/取消用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-scan0676-"));
        const bigDir = pathMod.join(tmpDir, "big");
        fs.mkdirSync(bigDir);
        const total = LAN_TEMP_SCAN_YIELD_EVERY * 3 + 7;
        for (let i = 0; i < total; i++) {
            fs.writeFileSync(pathMod.join(bigDir, `f${String(i).padStart(4, "0")}.txt`), "");
        }

        // 2) 大目录扫描每 128 个条目让出事件循环：扫描开始前排队的 0ms 定时器应在扫描完成前触发。
        let timerFired: boolean = false;
        const timer = setTimeout(() => { timerFired = true; }, 0);
        const progresses: string[] = [];
        const scanned = await scanTempSendPaths([bigDir], p => { progresses.push(String(p?.message || "")); });
        clearTimeout(timer);
        rec("disk_scan_yields_event_loop", (timerFired as boolean) && scanned.length === total,
            {timerFired, count: scanned.length, total});

        // 3) 周期进度上报：至少一次 256 文件进度 + 最终顶层路径进度，且计数准确。
        rec("disk_scan_periodic_progress",
            progresses.length >= 2
            && progresses[0].includes(`已扫描 ${LAN_TEMP_SCAN_PROGRESS_EVERY} 个文件`)
            && progresses[progresses.length - 1].includes(`已扫描 ${total} 个文件`),
            {progresses});

        // 4) 扫描中用户取消（第一次进度上报时取消）：应尽快以 AbortError 结束，不再继续上报。
        const mid = new AbortController();
        const midProgress: string[] = [];
        try {
            await scanTempSendPaths([bigDir], p => {
                midProgress.push(String(p?.message || ""));
                mid.abort();
            }, mid.signal);
            rec("disk_scan_abort_midway", false, "未抛出 AbortError");
        } catch (e: any) {
            rec("disk_scan_abort_midway",
                e?.name === "AbortError" && mid.signal.aborted && midProgress.length === 1,
                {name: e?.name, progressCount: midProgress.length, first: midProgress[0]});
        }

        // 5) 扫描前 0ms 定时取消：在首个让出点（128 条目）即取消，来不及到达 256 周期进度上报。
        const early = new AbortController();
        const earlyProgress: string[] = [];
        const abortTimer = setTimeout(() => { early.abort(); }, 0);
        try {
            await scanTempSendPaths([bigDir], p => { earlyProgress.push(String(p?.message || "")); }, early.signal);
            rec("disk_scan_abort_during_yield", false, "未抛出 AbortError");
        } catch (e: any) {
            rec("disk_scan_abort_during_yield",
                e?.name === "AbortError" && early.signal.aborted && earlyProgress.length === 0,
                {name: e?.name, progressCount: earlyProgress.length});
        } finally {
            clearTimeout(abortTimer);
        }
    } catch (e: any) {
        checks.push({name: "scan0676_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}

/** 0.6.677 自检：共享下载启动扫描的异步文件系统、进度上报与取消（取消不得改写已有共享；移动端仅校验 API 形态）。 */
export async function lanTempShareScanCancellable0677ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("share_scan_api_ready", typeof startLanTempDownloadShare === "function" && startLanTempDownloadShare.length >= 3,
        {arity: typeof startLanTempDownloadShare === "function" ? startLanTempDownloadShare.length : -1});

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，共享下载扫描磁盘用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-share0677-"));
        const oldFile = pathMod.join(tmpDir, "old.txt");
        fs.writeFileSync(oldFile, "old-share");
        const bigDir = pathMod.join(tmpDir, "big");
        fs.mkdirSync(bigDir);
        const total = LAN_TEMP_SCAN_PROGRESS_EVERY + 44;
        for (let i = 0; i < total; i++) {
            fs.writeFileSync(pathMod.join(bigDir, `f${String(i).padStart(4, "0")}.txt`), "x");
        }

        // 1) 异步 stat / readdir 与同步实现语义一致（纳秒时间保真 + Dirent 列表）。
        const asyncInfo = await statTempPathWithNsAsync(fs, oldFile);
        const syncInfo = statTempPathWithNs(fs, oldFile);
        const entries = await readTempDirEntriesAsync(fs, bigDir);
        rec("async_fs_helpers",
            asyncInfo.size === syncInfo.size
            && asyncInfo.mtimeMs === syncInfo.mtimeMs
            && asyncInfo.mtimeNs === syncInfo.mtimeNs
            && Array.isArray(entries) && entries.length === total,
            {asyncSize: asyncInfo.size, syncSize: syncInfo.size, entries: Array.isArray(entries) ? entries.length : -1, total});

        resetLanTempDownloadShareForTest();
        const oldSnap = await startLanTempDownloadShare({}, [oldFile]);
        const oldStartedAt = oldSnap.startedAt;

        // 2) 扫描前已取消：直接 AbortError，不上报进度，且原共享保持不变。
        const pre = new AbortController();
        pre.abort();
        let preProgress = 0;
        let preAborted = false;
        try {
            await startLanTempDownloadShare({}, [bigDir], {
                signal: pre.signal,
                onProgress: () => { preProgress += 1; },
            });
        } catch (e: any) {
            preAborted = e?.name === "AbortError";
        }
        const afterPre = getLanTempDownloadShareSnapshot({});
        rec("share_preaborted_preserves_existing",
            preAborted && preProgress === 0 && !!afterPre
            && afterPre.startedAt === oldStartedAt && afterPre.fileCount === 1 && afterPre.totalBytes === 9,
            {preAborted, preProgress, snapshot: afterPre ? {startedAt: afterPre.startedAt, fileCount: afterPre.fileCount, totalBytes: afterPre.totalBytes} : null, oldStartedAt});

        // 3) 共享扫描进度 + 异步让出：0ms 定时器在完成前触发，周期 256 与最终 300 文件进度齐全，快照正确。
        let timerFired: boolean = false;
        const timer = setTimeout(() => { timerFired = true; }, 0);
        const progress: string[] = [];
        const snap = await startLanTempDownloadShare({}, [bigDir], {
            onProgress: (p) => { progress.push(String(p?.message || "")); },
        });
        clearTimeout(timer);
        rec("share_scan_progress_and_snapshot",
            (timerFired as boolean)
            && progress.length >= 2
            && progress[0].includes(`已扫描 ${LAN_TEMP_SCAN_PROGRESS_EVERY} 个文件`)
            && progress[progress.length - 1].includes(`已扫描 ${total} 个文件`)
            && snap.fileCount === total
            && snap.totalBytes === total,
            {timerFired, progress, fileCount: snap.fileCount, totalBytes: snap.totalBytes, total});

        // 4) 扫描中途取消：首次进度（256）时取消，只上报一次、抛 AbortError，并保留此前已开始的共享。
        resetLanTempDownloadShareForTest();
        const oldSnapMid = await startLanTempDownloadShare({}, [oldFile]);
        const oldStartedAtMid = oldSnapMid.startedAt;
        const mid = new AbortController();
        const midProgress: string[] = [];
        let midAborted = false;
        try {
            await startLanTempDownloadShare({}, [bigDir], {
                signal: mid.signal,
                onProgress: (p) => {
                    midProgress.push(String(p?.message || ""));
                    mid.abort();
                },
            });
        } catch (e: any) {
            midAborted = e?.name === "AbortError";
        }
        const afterMid = getLanTempDownloadShareSnapshot({});
        rec("share_abort_midway_preserves_existing",
            midAborted && mid.signal.aborted && midProgress.length === 1 && midProgress[0].includes(`已扫描 ${LAN_TEMP_SCAN_PROGRESS_EVERY} 个文件`)
            && !!afterMid && afterMid.startedAt === oldStartedAtMid && afterMid.fileCount === 1 && afterMid.totalBytes === 9,
            {midAborted, progressCount: midProgress.length, first: midProgress[0], snapshot: afterMid ? {startedAt: afterMid.startedAt, fileCount: afterMid.fileCount, totalBytes: afterMid.totalBytes} : null, oldStartedAtMid});
    } catch (e: any) {
        checks.push({name: "share0677_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        resetLanTempDownloadShareForTest();
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}

export async function lanTempHashAsync0678ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("hash_api_ready",
        typeof hashTempSendEntry === "function" && hashTempSendEntry.length >= 3
        && typeof hashLocalFileAsync === "function" && hashLocalFileAsync.length >= 6,
        {hashEntryArity: typeof hashTempSendEntry === "function" ? hashTempSendEntry.length : -1,
            hashAsyncArity: typeof hashLocalFileAsync === "function" ? hashLocalFileAsync.length : -1});

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，校验和异步读取磁盘用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-hash0678-"));
        const size = LAN_TEMP_CHUNK_BYTES + 1024 * 1024 + 321;
        const pattern = Buffer.alloc(size, 0x5a);
        pattern.writeUInt32LE(0x12345678, 0);
        pattern.writeUInt32LE(0x9abcdef0, size - 4);
        const bigFile = pathMod.join(tmpDir, "big.bin");
        fs.writeFileSync(bigFile, pattern);
        const expectedHasher = createTempSha256();
        expectedHasher.update(pattern);
        const expected = expectedHasher.hex();
        const bigEntry: TempSendScanEntry = {rel: "big.bin", absPath: bigFile, size, mtimeMs: 0};

        // 1) 异步分片读取：5MB+ 文件分 2 片，分片间让出事件循环（0ms 定时器先触发），摘要与字节进度准确。
        let timerFired = false;
        const timer = setTimeout(() => { timerFired = true; }, 0);
        let bytes = 0;
        let chunkCalls = 0;
        const actual = await hashTempSendEntry(bigEntry, (n) => {
            bytes += n;
            chunkCalls += 1;
        });
        clearTimeout(timer);
        rec("hash_async_yields_and_matches",
            timerFired && actual === expected && bytes === size && chunkCalls === 2,
            {timerFired, hashMatch: actual === expected, bytes, size, chunkCalls, actual, expected});

        // 2) 预取消：未读取任何分片即抛 AbortError。
        const pre = new AbortController();
        pre.abort();
        let preBytes = 0;
        let preCalls = 0;
        let preAborted = false;
        try {
            await hashTempSendEntry(bigEntry, (n) => {
                preBytes += n;
                preCalls += 1;
            }, pre.signal);
        } catch (e: any) {
            preAborted = e?.name === "AbortError";
        }
        rec("hash_preaborted_no_reads",
            preAborted && pre.signal.aborted && preCalls === 0 && preBytes === 0,
            {preAborted, preCalls, preBytes});

        // 3) 首片回调内取消：只上报一次、抛 AbortError，且文件句柄已关闭（Windows 下可立即改名）。
        const mid = new AbortController();
        let midBytes = 0;
        let midCalls = 0;
        let midAborted = false;
        try {
            await hashTempSendEntry(bigEntry, (n) => {
                midBytes += n;
                midCalls += 1;
                if (midCalls === 1) mid.abort();
            }, mid.signal);
        } catch (e: any) {
            midAborted = e?.name === "AbortError";
        }
        let handleClosed = false;
        try {
            fs.renameSync(bigFile, bigFile + ".renamed");
            handleClosed = true;
        } catch { /* 句柄未关闭时 Windows rename 会失败 */ }
        rec("hash_abort_midway_closes_handle",
            midAborted && mid.signal.aborted && midCalls === 1 && midBytes === LAN_TEMP_CHUNK_BYTES && handleClosed,
            {midAborted, midCalls, midBytes, chunk: LAN_TEMP_CHUNK_BYTES, handleClosed});

        // 4) 内存虚拟文件分片哈希同样让出事件循环；空文件返回标准空 SHA-256。
        let vTimerFired = false;
        const vTimer = setTimeout(() => { vTimerFired = true; }, 0);
        let vBytes = 0;
        const virtualEntry: TempSendScanEntry = {
            rel: "virtual.bin", absPath: "virtual.bin", size, mtimeMs: 0,
            bytes: new Uint8Array(pattern.buffer, pattern.byteOffset, pattern.byteLength),
        };
        const virtualActual = await hashTempSendEntry(virtualEntry, (n) => { vBytes += n; });
        clearTimeout(vTimer);
        const emptyFile = pathMod.join(tmpDir, "empty.bin");
        fs.writeFileSync(emptyFile, Buffer.alloc(0));
        let emptyBytes = 0;
        const emptyActual = await hashTempSendEntry(
            {rel: "empty.bin", absPath: emptyFile, size: 0, mtimeMs: 0},
            (n) => { emptyBytes += n; },
        );
        rec("hash_virtual_and_empty",
            vTimerFired && virtualActual === expected && vBytes === size
            && emptyActual === TEMP_SHA256_EMPTY && emptyBytes === 0,
            {vTimerFired, virtualMatch: virtualActual === expected, vBytes, size, emptyMatch: emptyActual === TEMP_SHA256_EMPTY, emptyBytes});
    } catch (e: any) {
        checks.push({name: "hash0678_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}

export async function lanTempPreflightAsync0679ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("preflight_api_ready",
        typeof preflightTempSendEntries === "function"
        && typeof assertTempSendEntryReadable === "function"
        && typeof assertTempDiskSourceReadableAsync === "function"
        && typeof assertTempSharedSourceReadable === "function"
        && typeof formatLanTempPreflightProgress === "function"
        && LAN_TEMP_PREFLIGHT_YIELD_EVERY === 64
        && LAN_TEMP_PREFLIGHT_PROGRESS_EVERY === 128,
        {preflightType: typeof preflightTempSendEntries, diskAsyncType: typeof assertTempDiskSourceReadableAsync,
            yieldEvery: LAN_TEMP_PREFLIGHT_YIELD_EVERY, progressEvery: LAN_TEMP_PREFLIGHT_PROGRESS_EVERY});

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，可读性预检异步磁盘用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-preflight0679-"));
        const smallFile = pathMod.join(tmpDir, "small.bin");
        fs.writeFileSync(smallFile, Buffer.from("0123456789", "utf8"));
        const entries: TempSendScanEntry[] = Array.from({length: 140}, (_, i) => ({
            rel: `f-${i}.bin`, absPath: smallFile, size: 10, mtimeMs: 0,
        }));

        // 1) 批量预检：140 项分成 3 次进度（1/140、128/140、140/140），期间让出事件循环（0ms 定时器先触发）。
        let timerFired = false;
        const timer = setTimeout(() => { timerFired = true; }, 0);
        const progresses: LanTempSendProgress[] = [];
        await preflightTempSendEntries(entries, {onProgress: (p) => { progresses.push(p); }});
        clearTimeout(timer);
        const pMsgs = progresses.map(p => p.message);
        rec("preflight_async_progress_and_yields",
            timerFired && progresses.length === 3
            && progresses[0].stage === "scanning" && progresses[0].current === 1 && progresses[0].total === 140
            && pMsgs[0].includes("正在检查文件可读性 1/140")
            && pMsgs[1].includes("正在检查文件可读性 128/140")
            && pMsgs[2].includes("正在检查文件可读性 140/140")
            && progresses[2].current === 140,
            {timerFired, progressCount: progresses.length, pMsgs});

        // 2) 预取消：不检查任何条目、不上报进度，直接抛 AbortError。
        const pre = new AbortController();
        pre.abort();
        let preCalls = 0;
        let preAborted = false;
        try {
            await preflightTempSendEntries(entries, {signal: pre.signal, onProgress: () => { preCalls += 1; }});
        } catch (e: any) {
            preAborted = e?.name === "AbortError";
        }
        rec("preflight_preaborted_no_checks",
            preAborted && pre.signal.aborted && preCalls === 0,
            {preAborted, preCalls});

        // 3) 进度回调中取消：只上报一次即抛 AbortError；文件句柄已关闭（Windows 下可立即改名）。
        const mid = new AbortController();
        let midCalls = 0;
        let midAborted = false;
        try {
            await preflightTempSendEntries(entries, {
                signal: mid.signal,
                onProgress: () => { midCalls += 1; mid.abort(); },
            });
        } catch (e: any) {
            midAborted = e?.name === "AbortError";
        }
        let handleClosed = false;
        try {
            fs.renameSync(smallFile, smallFile + ".renamed");
            handleClosed = true;
            fs.renameSync(smallFile + ".renamed", smallFile);
        } catch { /* 句柄未关闭时 Windows rename 会失败 */ }
        rec("preflight_cancel_midway_closes_handle",
            midAborted && mid.signal.aborted && midCalls === 1 && handleClosed,
            {midAborted, midCalls, handleClosed});

        // 4) 大小变化、文件缺失与内存虚拟文件：真实错误文案保留，虚拟文件跳过磁盘检查。
        const mismatchEntry: TempSendScanEntry = {rel: "mismatch.bin", absPath: smallFile, size: 11, mtimeMs: 0};
        let mismatchMsg = "";
        try {
            await assertTempSendEntryReadable(mismatchEntry);
        } catch (e: any) {
            mismatchMsg = String(e?.message || "");
        }
        const missingEntry: TempSendScanEntry = {rel: "missing.bin", absPath: pathMod.join(tmpDir, "missing.bin"), size: 10, mtimeMs: 0};
        let missingMsg = "";
        try {
            await assertTempSendEntryReadable(missingEntry);
        } catch (e: any) {
            missingMsg = String(e?.message || "");
        }
        let virtualOk = true;
        try {
            await assertTempSendEntryReadable({
                rel: "virtual.bin", absPath: "virtual.bin", size: 3, mtimeMs: 0, bytes: new Uint8Array([1, 2, 3]),
            });
        } catch { virtualOk = false; }
        rec("preflight_size_and_missing_errors",
            mismatchMsg.includes("文件在发送前发生变化") && mismatchMsg.includes("mismatch.bin")
            && missingMsg.includes("无法读取文件") && missingMsg.includes("missing.bin") && virtualOk,
            {mismatchMsg, missingMsg, virtualOk});

        // 5) fs.promises 不可用时回退同步 statSync/openSync：正常文件通过、大小不符报错、预取消立即中止。
        const fakeFs = {statSync: fs.statSync.bind(fs), openSync: fs.openSync.bind(fs), closeSync: fs.closeSync.bind(fs)};
        let fallbackOk = true;
        try {
            await assertTempDiskSourceReadableAsync(fakeFs, smallFile, 10, "fallback.bin");
        } catch { fallbackOk = false; }
        let fallbackMismatch = false;
        try {
            await assertTempDiskSourceReadableAsync(fakeFs, smallFile, 9, "fallback.bin");
        } catch (e: any) {
            fallbackMismatch = String(e?.message || "").includes("文件在发送前发生变化");
        }
        const pre2 = new AbortController();
        pre2.abort();
        let fallbackPreAborted = false;
        try {
            await assertTempDiskSourceReadableAsync(fakeFs, smallFile, 10, "fallback.bin", pre2.signal);
        } catch (e: any) {
            fallbackPreAborted = e?.name === "AbortError";
        }
        rec("preflight_sync_fallback",
            fallbackOk && fallbackMismatch && fallbackPreAborted,
            {fallbackOk, fallbackMismatch, fallbackPreAborted});
    } catch (e: any) {
        checks.push({name: "preflight0679_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}

export async function lanTempChunkReadAsync0680ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("chunk_read_api_ready",
        typeof readFileChunkAsync === "function" && readFileChunkAsync.length >= 6
        && typeof readFileChunk === "function" && LAN_TEMP_CHUNK_BYTES > 0,
        {chunkAsyncType: typeof readFileChunkAsync, chunkAsyncArity: typeof readFileChunkAsync === "function" ? readFileChunkAsync.length : -1,
            chunkType: typeof readFileChunk, chunkBytes: LAN_TEMP_CHUNK_BYTES});

    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，分片异步读取磁盘用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-chunk0680-"));
        const tail = 12345;
        const size = LAN_TEMP_CHUNK_BYTES + tail;
        const pattern = Buffer.alloc(size, 0x5a);
        pattern.writeUInt32LE(0x12345678, 0);
        pattern.writeUInt32LE(0x9abcdef0, LAN_TEMP_CHUNK_BYTES - 4);
        pattern.writeUInt32LE(0x0badf00d, LAN_TEMP_CHUNK_BYTES);
        pattern.writeUInt32LE(0x13579bdf, size - 4);
        const bigFile = pathMod.join(tmpDir, "big.bin");
        fs.writeFileSync(bigFile, pattern);

        // 1) 异步分片读取跨 4MB 边界：两片内容与源一致，读取期间让出事件循环（0ms 定时器先触发）。
        let timerFired = false;
        const timer = setTimeout(() => { timerFired = true; }, 0);
        const c1 = await readFileChunkAsync(fs, bigFile, 0, LAN_TEMP_CHUNK_BYTES, "big.bin");
        const c2 = await readFileChunkAsync(fs, bigFile, LAN_TEMP_CHUNK_BYTES, tail, "big.bin");
        clearTimeout(timer);
        rec("chunk_async_read_and_yields",
            timerFired && c1.length === LAN_TEMP_CHUNK_BYTES && c2.length === tail
            && c1.equals(pattern.subarray(0, LAN_TEMP_CHUNK_BYTES))
            && c2.equals(pattern.subarray(LAN_TEMP_CHUNK_BYTES, size)),
            {timerFired, c1Len: c1.length, c2Len: c2.length, c1Match: c1.equals(pattern.subarray(0, LAN_TEMP_CHUNK_BYTES)), c2Match: c2.equals(pattern.subarray(LAN_TEMP_CHUNK_BYTES, size))});

        // 2) 预取消：不打开文件、不读取任何字节即抛 AbortError。
        const pre = new AbortController();
        pre.abort();
        let preOpens = 0;
        const preSpy = {promises: {open: async (...args: any[]) => { preOpens += 1; return fs.promises.open(...args); }}};
        let preAborted = false;
        try {
            await readFileChunkAsync(preSpy, bigFile, 0, 16, "pre.bin", pre.signal);
        } catch (e: any) {
            preAborted = e?.name === "AbortError";
        }
        rec("chunk_preaborted_no_open", preAborted && pre.signal.aborted && preOpens === 0, {preAborted, preOpens});

        // 3) 打开后取消：立即抛 AbortError 并在 finally 关闭句柄（Windows 下可立即改名验证）。
        const ac = new AbortController();
        let midOpens = 0;
        const midSpy = {promises: {open: async (...args: any[]) => {
            midOpens += 1;
            const h = await fs.promises.open(...args);
            ac.abort();
            return h;
        }}};
        let midAborted = false;
        try {
            await readFileChunkAsync(midSpy, bigFile, 0, 16, "mid.bin", ac.signal);
        } catch (e: any) {
            midAborted = e?.name === "AbortError";
        }
        let handleClosed = false;
        try {
            fs.renameSync(bigFile, bigFile + ".renamed");
            handleClosed = true;
            fs.renameSync(bigFile + ".renamed", bigFile);
        } catch { /* 句柄未关闭时 Windows rename 会失败 */ }
        rec("chunk_abort_after_open_closes_handle", midAborted && ac.signal.aborted && midOpens === 1 && handleClosed,
            {midAborted, midOpens, handleClosed});

        // 4) 缺失文件与短读保留真实错误，0 字节读取不打开文件。
        let missingMsg = "";
        try {
            await readFileChunkAsync(fs, pathMod.join(tmpDir, "missing.bin"), 0, 16, "missing.bin");
        } catch (e: any) {
            missingMsg = String(e?.message || "");
        }
        let shortMsg = "";
        try {
            await readFileChunkAsync(fs, bigFile, size - 5, 16, "short.bin");
        } catch (e: any) {
            shortMsg = String(e?.message || "");
        }
        let zeroOpens = 0;
        const zeroSpy = {promises: {open: async () => { zeroOpens += 1; throw new Error("不应打开"); }}};
        const zero = await readFileChunkAsync(zeroSpy, bigFile, 0, 0, "zero.bin");
        rec("chunk_errors_and_empty_no_open",
            missingMsg.includes("无法读取文件") && missingMsg.includes("missing.bin")
            && shortMsg.includes("读取文件分片不足") && shortMsg.includes("期望 16 字节，实际 5 字节")
            && zero.length === 0 && zeroOpens === 0,
            {missingMsg, shortMsg, zeroLen: zero.length, zeroOpens});

        // 5) fs.promises 不可用时回退同步读取：偏移读取准确，预取消立即中止。
        const fakeFs = {openSync: fs.openSync.bind(fs), readSync: fs.readSync.bind(fs), closeSync: fs.closeSync.bind(fs)};
        const fb1 = await readFileChunkAsync(fakeFs, bigFile, 0, 64, "fallback.bin");
        const fb2 = await readFileChunkAsync(fakeFs, bigFile, LAN_TEMP_CHUNK_BYTES, 32, "fallback.bin");
        const pre2 = new AbortController();
        pre2.abort();
        let fallbackPreAborted = false;
        try {
            await readFileChunkAsync(fakeFs, bigFile, 0, 16, "fallback.bin", pre2.signal);
        } catch (e: any) {
            fallbackPreAborted = e?.name === "AbortError";
        }
        rec("chunk_sync_fallback",
            fb1.equals(pattern.subarray(0, 64))
            && fb2.equals(pattern.subarray(LAN_TEMP_CHUNK_BYTES, LAN_TEMP_CHUNK_BYTES + 32))
            && fallbackPreAborted,
            {fb1Match: fb1.equals(pattern.subarray(0, 64)), fb2Match: fb2.equals(pattern.subarray(LAN_TEMP_CHUNK_BYTES, LAN_TEMP_CHUNK_BYTES + 32)), fallbackPreAborted});
    } catch (e: any) {
        checks.push({name: "chunk0680_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}
