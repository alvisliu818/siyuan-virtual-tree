// 局域网同步文件:两台设备各跑一份思源 + 本插件互相同步选定的目录。
// 服务端仅桌面端(需要 Node http);**移动端作为客户端** —— 本地文件走思源内核 API
// (/data/... 内核路径),对端请求走 localHttp(桌面 Node 直连,移动端内核代理)。
//
// 协议(HTTP JSON,鉴权头 x-lansync-token):
//   GET  /api/lan-sync/ping                → {device, roots:[{id,name}]}  roots=本机全部任务的 localRoot
//   GET  /api/lan-sync/list?rootId=...     → {files: {rel: {size, mtimeMs}}}
//   GET  /api/lan-sync/read?rootId=&path=[&offset=&length=] → {data,total,offset,eof}
//        无 offset 返回整文件(旧版客户端);带 offset 按 4MB 分片,供断点续传
//   POST /api/lan-sync/write               → {rootId, path, data(base64), mtimeMs[, offset, total]}
//        带 offset/total 时分片写临时文件,收齐后 rename;不带则整文件覆盖(旧版)
//   GET  /api/lan-sync/upload-status?rootId=&path=&total=&mtimeMs= → {offset}
//        查询分片上传已收到多少字节,断线后从这里继续
//   POST /api/lan-sync/delete              → {rootId, path}
//
// 同步模型(与 library-sync 一致的三方比对,刻意不对称的安全边界):
//   基线 = 上次同步成功时两侧的 size/mtime 快照
//   本地删除 → 提交对端删除(本端是用户亲手删的)
//   对端删除 → 只报告,不删本地(不可逆操作宁可不自动做)
//   两侧都改 → 冲突,跳过并列出,绝不静默覆盖
//   无基线且两侧都有 → 冲突跳过(猜哪侧对赌注太大)
import type {Plugin} from "siyuan";
import {getNativeRequire, isNodeModulesAvailable} from "../utils/native-require";
import {decodeBase64} from "../utils/base64";
import {isNativeFsAvailable} from "./native-fs";
import {toSystemPath, getWorkspacePath} from "../utils/system-path";
import {isDesktopSyncIgnoredPath, DEFAULT_SYNC_IGNORE_PATH, effectiveSyncExcludeRules} from "../utils/sync-defaults";
import {resolveTaskSyncScope, syncScopeFilter} from "../utils/sync-scope";
import {compileSyncPathPatterns, isSyncPathIncludedByWhitelist, isSyncPathExcludedByPatterns, isSyncFolderKeptByWhitelist, isSyncFolderExcludedByPatterns} from "../utils/sync-path-filter";
import {isKernelPath, joinPath, basename, dirname} from "../utils/path";
import {isSharedStoragePath, normalizeSharedStorageVPath, sharedStorageParent} from "../utils/shared-storage-path";
import {
    sharedListDir,
    sharedListDirDetailed,
    sharedReadBinaryFile,
    sharedReadRange,
    sharedRemove,
    sharedRename,
    sharedStat,
    sharedMkdir,
    sharedWriteBinaryFile,
    sharedWriteRange,
} from "./shared-storage";
import {parseLanSharedRoots, serializeLanSharedRoots, type LanSharedRoot} from "../utils/lan-shared-roots";
import {isMobileFrontend} from "../utils/platform";
import {detailLog} from "../utils/lan-detail-log";
import {lanSkipCategoryLabel, lanSkipCategorySummary, lanSkipCategory} from "../utils/lan-skip-reason";
import {deviceLocalRoot, type PlatformScopedRoot} from "../utils/sync-root";
import {loadLocalStateJsonMigrated, saveLocalStateJson, saveLocalStateText} from "../utils/local-state";
import {lanSyncDataFolderPath} from "../utils/external-storage";
import {deleteToTrash} from "../utils/trash";
import {setLanDiscoveryAdvertise, isLanOrLocalHost, normalizeLanAllowedRemoteNets, isLanIpInNets, lanDeviceDisplayName, lanLocalDeviceId, getLocalSendIdentity, verifyLocalSendSelfSignedCert, setLocalSendHttpsEndpoint, getLocalSendHttpsEndpoint, normalizeLocalSendHttpsPort, ensureLocalSendIdentityApplied, sanitizeLanRemoteSingleLineText, normalizeLanRemoteAlias} from "./lan-sync-discovery";
import {recordLanPendingDeviceRequest, recordLanPendingFolderRequest} from "./lan-sync-pending";
import {recordLanDeviceSeen} from "./lan-sync-peer-stats";
import {holdScreenAwake} from "../utils/screen-awake";
import {readDir, readBinaryFile, removeFile} from "./file";
import {localHttp} from "./search-service";
import {cleanupStaleLanTempArtifacts, ensureLanTempToken, handleLanTempRequest, handleLanAgentTempOp, handleLocalSendRequest, lanTempTlsMinVersion, lanTempWebShareEnabled, resetLanTempState} from "./lan-sync-temp";
import {DirEntry} from "../types";
import {agentRootsAll, findAgentForRoot, findAgentByTempToken, forwardToAgent, handleAgentUpgrade, sendAgentProgress, waitAgentWritable, type AgentEntry} from "./lan-sync-agent";
import {readDaemonInfo} from "../utils/daemon-client";
import {broadcastLanRevision, handleLanRevisionUpgrade, stopLanRevisionSockets} from "./lan-sync-revision";
import {recordLanSyncEvent, recordLanVerbose, traceLanHttpResponse} from "./lan-sync-events";
import {noteLanTransferRequest, recordLanTransfer, noteLanServerStarting, noteLanServerListening, noteLanServerStopped, noteLanServerFailed, noteLanServerError, noteLanDialAttempt} from "./lan-sync-stats";
import {addLanTombstone, clearLanTombstone, getLanTombstone} from "./lan-sync-tombstones";
import {loadLanIgnoredDeleteStore, saveLanIgnoredDeleteStore, type LanIgnoredDeleteStore, type LanIgnoredRemoteDelete} from "./lan-sync-ignored-deletes";
import {LAN_SYNC_ENC_HEADER, decryptLanJsonText, encryptLanJsonText, encryptLanPayload, lanEncryptionSupported} from "./lan-sync-crypto";
import {mergeTextThreeWay} from "../diff/text-diff";
import {autoSwitchLanSyncTask, scanLanSyncServer} from "../utils/lan-auto-switch";
import {addLink, applyRemoteDeviceNameToLinks, filterPausedLanDialStatuses, lanCompressionLabel, localAgentLink, matchingLanLinksForTask, minLanRateLimit, normalizeLanCompression, normalizeLanGroupName, parseLanLinks, pausedLanLinkForTask, resolveLanLinkRateLimitForTask, resolveLanLinkRequestLimitBytes, resolveLanTaskTarget, serializeLanLinks, withLanOutgoingHeaders, type LanCompressionMode} from "../utils/lan-links";
import {SYNC_TASKS_CHANGED_EVENT} from "../constants";
import {LAN_HISTORY_MAX_SIDE_BYTES, type LanHistoryFileEntry} from "../utils/lan-history";
import {
    LanCollabStore,
    LanTextDoc,
    isValidLanCrdtOp,
    normalizeCollabPath,
    type LanCrdtOp,
} from "./lan-collab-core";

// Plugin 泛型上没有 config 字段(插件实例才有),统一收窄
type PluginWithConfig = Plugin & {config: any};

// 同一批「超限/写入失败」会在每一轮扫描、每一轮收尾里重复出现。
// 以前每轮都逐文件写一遍,几轮之后「跳过」页签就攒到几千条,真正的新问题被淹没。
// 这里按 任务+路径+原因 做时间窗去重:同一个原因 30 分钟内只详细记一次,
// 每轮仍会单独写一条 skip-summary 汇总,所以不会漏掉「这一轮又跳过了多少」。
const SKIP_LOG_TTL_MS = 30 * 60 * 1000;
const skipLogSeen = new Map<string, number>();

function logSkipOnce(
    taskId: string,
    rel: string,
    reason: string,
    event = "skip",
    data?: Record<string, unknown>,
): boolean {
    const now = Date.now();
    const key = `${taskId}\u0000${rel}\u0000${reason}`;
    const last = skipLogSeen.get(key) || 0;
    if (last && now - last < SKIP_LOG_TTL_MS) return false;
    skipLogSeen.set(key, now);
    // 顺手清理过期键,避免长时间运行后 Map 无限增长
    if (skipLogSeen.size > 5000) {
        for (const [k, at] of skipLogSeen) {
            if (now - at >= SKIP_LOG_TTL_MS) skipLogSeen.delete(k);
            if (skipLogSeen.size <= 3000) break;
        }
    }
    detailLog(taskId, "warn", event, reason, {rel, ...(data ? {data} : {})});
    return true;
}

// Node 模块取用(getNativeRequire 可能为 null,统一抛可读错误)
function reqNode(): any {
    const req = getNativeRequire();
    if (!req) throw new Error("Node 集成不可用(需要思源桌面端)");
    return req;
}

function syncHostIsWindows(): boolean {
    try {
        return String((globalThis as any).process?.platform || "") === "win32";
    } catch {
        return false;
    }
}

function syncHostIsDarwin(): boolean {
    try {
        return String((globalThis as any).process?.platform || "") === "darwin";
    } catch {
        return false;
    }
}

// ===== 文件权限位同步（参考 Syncthing FolderConfiguration.IgnorePerms / FileInfo.Permissions） =====
/** 权限位掩码：只同步 rwx 低 9 位，不携带 setuid/setgid/sticky。 */
export const LAN_SYNC_PERMISSIONS_MASK = 0o777;

/** 规范化权限位：整数 0..0o777；空/非法值返回 undefined。 */
export function normalizeLanSyncPermissions(value: unknown): number | undefined {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "number" && typeof value !== "string") return undefined;
    if (typeof value === "string" && !/^\s*\d+\s*$/.test(value)) return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > LAN_SYNC_PERMISSIONS_MASK) return undefined;
    return n;
}

/** 严格解析可选权限位参数：缺省/null 视为未提供；数字只接受 0..0o777 整数；query 字符串只接受十进制整数。 */
function parseLanOptionalPermissions(raw: unknown, allowString = true): {ok: boolean; value?: number} {
    if (raw === undefined || raw === null) return {ok: true};
    if (typeof raw === "string") {
        if (!allowString || !/^\s*\d+\s*$/.test(raw)) return {ok: false};
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > LAN_SYNC_PERMISSIONS_MASK) return {ok: false};
        return {ok: true, value: n};
    }
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > LAN_SYNC_PERMISSIONS_MASK) return {ok: false};
    return {ok: true, value: raw};
}

/**
 * 当前进程是否参与 POSIX 权限位同步：
 * - Windows 不参与（stat.mode 只有合成只读位，同步 0o444/0o666 会破坏可写性）；
 * - 移动端内核/共享存储桥不暴露 chmod，不参与；
 * - 仅桌面原生文件系统（Linux/macOS）参与。
 */
export function lanSyncPermissionsSupported(): boolean {
    if (syncHostIsWindows()) return false;
    try {
        return isNativeFsAvailable() && !isMobileFrontend();
    } catch {
        return false;
    }
}

/** 从 stat 提取 0o777 权限位；不支持/非普通文件返回 undefined。 */
function lanSyncPermissionsFromStat(st: any): number | undefined {
    if (!lanSyncPermissionsSupported() || !st?.isFile?.()) return undefined;
    return normalizeLanSyncPermissions((Number(st?.mode) || 0) & LAN_SYNC_PERMISSIONS_MASK);
}

/** 权限位变化判定：只有两侧都已知时才比较，旧基线/不支持平台不触发变更。 */
function lanSyncPermissionsChanged(a: unknown, b: unknown): boolean {
    const x = normalizeLanSyncPermissions(a);
    const y = normalizeLanSyncPermissions(b);
    return x !== undefined && y !== undefined && x !== y;
}

/** 写盘后 best-effort 应用权限位；FAT/网络盘等不支持 chmod 时不影响内容落盘。 */
function lanSyncApplyPermissionsSync(f: any, abs: string, raw: unknown): number | undefined {
    const p = normalizeLanSyncPermissions(raw);
    if (p === undefined || !lanSyncPermissionsSupported()) return undefined;
    try {
        f.chmodSync(abs, p);
        return p;
    } catch {
        return undefined;
    }
}

/** 文件权限位纯逻辑自检（桌面/移动共用，不依赖真实 chmod）。 */
export function lanSyncPermissions0632ForTest(): Record<string, boolean> {
    const rec: Record<string, boolean> = {};
    const safe = (name: string, fn: () => boolean): void => {
        try { rec[name] = !!fn(); } catch { rec[name] = false; }
    };
    safe("normalize_valid", () => normalizeLanSyncPermissions(0o755) === 0o755
        && normalizeLanSyncPermissions("416") === 0o640
        && normalizeLanSyncPermissions(0) === 0
        && normalizeLanSyncPermissions(0o777) === 0o777);
    safe("normalize_invalid", () => normalizeLanSyncPermissions(undefined) === undefined
        && normalizeLanSyncPermissions(null) === undefined
        && normalizeLanSyncPermissions("") === undefined
        && normalizeLanSyncPermissions(-1) === undefined
        && normalizeLanSyncPermissions(0o1000) === undefined
        && normalizeLanSyncPermissions(1.5) === undefined
        && normalizeLanSyncPermissions("0o644") === undefined
        && normalizeLanSyncPermissions("755x") === undefined
        && normalizeLanSyncPermissions(true) === undefined);
    safe("changed_both_known", () => lanSyncPermissionsChanged(0o755, 0o644) === true
        && lanSyncPermissionsChanged(0o644, 0o644) === false
        && lanSyncPermissionsChanged("644", 0o644) === false);
    safe("changed_unknown_ignored", () => lanSyncPermissionsChanged(undefined, 0o644) === false
        && lanSyncPermissionsChanged(0o644, undefined) === false
        && lanSyncPermissionsChanged(null, 0o600) === false);
    safe("mask_excludes_special_bits", () => normalizeLanSyncPermissions(0o4755 & LAN_SYNC_PERMISSIONS_MASK) === 0o755
        && normalizeLanSyncPermissions(0o1755 & LAN_SYNC_PERMISSIONS_MASK) === 0o755);
    safe("apply_noop_when_unsupported_or_invalid", () => {
        let called = false;
        const fakeFs = {chmodSync: () => { called = true; }};
        const got = lanSyncApplyPermissionsSync(fakeFs, "/tmp/x", "bad");
        return got === undefined && called === false;
    });
    safe("list_accepts_valid_permissions", () => {
        const parsed = parseLanRemoteListPayload({files: {
            "a.txt": {size: 3, mtimeMs: 1000, permissions: 0o640},
            "b.txt": {size: 4, mtimeMs: 2000},
        }});
        return parsed.scanErrors.length === 0
            && parsed.files["a.txt"]?.permissions === 0o640
            && parsed.files["b.txt"] !== undefined
            && !Object.prototype.hasOwnProperty.call(parsed.files["b.txt"], "permissions");
    });
    safe("list_rejects_invalid_permissions", () => {
        const cases: any[] = [0o1000, "644", 1.5, -1, null, true];
        return cases.every((bad, i) => {
            const parsed = parseLanRemoteListPayload({files: {[`bad${i}.txt`]: {size: 1, mtimeMs: 1000, permissions: bad}}});
            return parsed.scanErrors.length === 1 && parsed.scanErrors[0].rel === `bad${i}.txt`
                && !parsed.files[`bad${i}.txt`];
        });
    });
    safe("tunnel_finish_permissions_roundtrip", () => {
        const withPerm = normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 3, mtimeMs: 1000, permissions: 0o755});
        const without = normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 3, mtimeMs: 1000});
        let badRejected = false;
        try { normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 3, mtimeMs: 1000, permissions: "755"}); } catch { badRejected = true; }
        let rangeRejected = false;
        try { normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 3, mtimeMs: 1000, permissions: 0o1000}); } catch { rangeRejected = true; }
        return withPerm.permissions === 0o755 && !("permissions" in without) && badRejected && rangeRejected;
    });
    return rec;
}

// ===== 新建目录/拉取文件沿用父目录属主（参考 Syncthing FolderConfiguration.CopyOwnershipFromParent） =====
/** 判断平台/运行后端是否支持 POSIX 属主复制：仅桌面原生 Linux/macOS（非 Windows、非移动端）生效。 */
export function lanSyncOwnershipPlatformSupported(platform: unknown, nativeFs = true, mobile = false): boolean {
    const p = String(platform || "").trim().toLowerCase();
    if (!nativeFs || mobile || !p) return false;
    return p !== "win32" && p !== "android";
}

/** 当前进程是否参与父目录属主复制：Windows/移动端/无原生 fs 返回 false。 */
export function lanSyncOwnershipSupported(): boolean {
    if (syncHostIsWindows()) return false;
    try {
        return lanSyncOwnershipPlatformSupported((globalThis as any).process?.platform, isNativeFsAvailable(), isMobileFrontend());
    } catch {
        return false;
    }
}

function lanSyncStatOwnership(st: any): {uid: number; gid: number} | undefined {
    if (!st || typeof st.uid !== "number" || typeof st.gid !== "number") return undefined;
    if (!Number.isInteger(st.uid) || !Number.isInteger(st.gid) || st.uid < 0 || st.gid < 0) return undefined;
    return {uid: st.uid, gid: st.gid};
}

/**
 * 把 absPath 的属主/属组调整为父目录的 uid/gid（对齐 Syncthing copyOwnershipFromParent）。
 * 返回属主是否已匹配/调整成功；不支持平台、无 uid/gid、无权限或 chown 失败时返回 false，不抛错。
 * 已是同一 uid/gid 时不调用 chown，避免无意义系统调用与权限失败。
 */
export function lanSyncApplyParentOwnershipSync(f: any, pathMod: any, absPath: string, supported = lanSyncOwnershipSupported()): boolean {
    if (!supported) return false;
    try {
        const parent = pathMod.dirname(absPath);
        if (!parent || parent === absPath) return false;
        const lstat = typeof f?.lstatSync === "function" ? f.lstatSync.bind(f) : (typeof f?.statSync === "function" ? f.statSync.bind(f) : null);
        if (!lstat) return false;
        const want = lanSyncStatOwnership(lstat(parent));
        if (!want) return false;
        let cur: {uid: number; gid: number} | undefined;
        try { cur = lanSyncStatOwnership(lstat(absPath)); } catch { cur = undefined; }
        if (cur && cur.uid === want.uid && cur.gid === want.gid) return true;
        if (typeof f?.chownSync !== "function") return false;
        f.chownSync(absPath, want.uid, want.gid);
        return true;
    } catch {
        return false;
    }
}

/**
 * 安全创建目录；开启 copyOwnership 且平台支持时，按 Syncthing mkdirAllWithOwnership 语义：
 * 自顶向下逐级创建缺失目录，每建一级都沿用其父目录属主后再建下一级；已有目录不改属主。
 * 并发创建遇到 EEXIST 时视为他人已建，保留其属主不 chown。
 */
export function lanSyncMkdirWithOwnershipSync(f: any, pathMod: any, dirAbs: string, copyOwnership: boolean, supported = lanSyncOwnershipSupported()): void {
    if (!copyOwnership || !supported) {
        f.mkdirSync(dirAbs, {recursive: true});
        return;
    }
    const ensure = (dir: string): void => {
        let exists = true;
        try {
            f.lstatSync(dir);
        } catch (e: any) {
            if (e?.code === "ENOENT" || e?.code === "ENOTDIR") exists = false;
            else throw e;
        }
        if (exists) {
            // 已存在时交给 mkdirSync(recursive) 复核是目录并保持原属主；不是目录则按原行为抛错
            f.mkdirSync(dir, {recursive: true});
            return;
        }
        const parent = pathMod.dirname(dir);
        if (!parent || parent === dir) {
            const err: any = new Error(`无法创建目录: ${dir}`);
            err.code = "ENOENT";
            throw err;
        }
        ensure(parent);
        try {
            f.mkdirSync(dir);
        } catch (e: any) {
            if (e?.code === "EEXIST") {
                // 另一进程刚刚创建：保留现有目录属主，仅确认路径可用
                f.mkdirSync(dir, {recursive: true});
                return;
            }
            throw e;
        }
        lanSyncApplyParentOwnershipSync(f, pathMod, dir, supported);
    };
    ensure(dirAbs);
}

/** 落盘后按任务开关把文件属主调整为父目录属主（best-effort，不阻断内容同步）。 */
function lanSyncApplyFileOwnershipSync(f: any, pathMod: any, absPath: string, copyOwnership: boolean): void {
    if (copyOwnership === true) lanSyncApplyParentOwnershipSync(f, pathMod, absPath, lanSyncOwnershipSupported());
}

/** 父目录属主复制纯逻辑自检（桌面/移动共用，不依赖真实 chown）。 */
export function lanSyncOwnership0633ForTest(): Record<string, boolean> {
    const rec: Record<string, boolean> = {};
    const safe = (name: string, fn: () => boolean): void => {
        try { rec[name] = !!fn(); } catch { rec[name] = false; }
    };
    safe("platform_supported", () => lanSyncOwnershipPlatformSupported("linux", true, false) === true
        && lanSyncOwnershipPlatformSupported("darwin", true, false) === true
        && lanSyncOwnershipPlatformSupported("win32", true, false) === false
        && lanSyncOwnershipPlatformSupported("linux", false, false) === false
        && lanSyncOwnershipPlatformSupported("linux", true, true) === false
        && lanSyncOwnershipPlatformSupported("", true, false) === false);
    safe("unsupported_noop", () => {
        let called = false;
        const stats: Record<string, any> = {"/root/a": {uid: 1234, gid: 5678}, "/root/a/file.txt": {uid: 1000, gid: 1000}};
        const fakeFs = {lstatSync: (p: string) => stats[p], chownSync: () => { called = true; }};
        const ok = lanSyncApplyParentOwnershipSync(fakeFs, {dirname: (p: string) => p.slice(0, p.lastIndexOf("/")) || "/"}, "/root/a/file.txt", false);
        return ok === false && called === false;
    });
    safe("copy_calls_chown", () => {
        const calls: Array<[string, number, number]> = [];
        const stats: Record<string, any> = {
            "/root": {uid: 1000, gid: 1000},
            "/root/a": {uid: 1234, gid: 5678},
            "/root/a/file.txt": {uid: 1000, gid: 1000},
        };
        const fakeFs = {
            lstatSync: (p: string) => stats[p],
            chownSync: (p: string, uid: number, gid: number) => { calls.push([p, uid, gid]); },
        };
        const ok = lanSyncApplyParentOwnershipSync(fakeFs, {dirname: (p: string) => p.slice(0, p.lastIndexOf("/")) || "/"}, "/root/a/file.txt", true);
        return ok && calls.length === 1 && calls[0][0] === "/root/a/file.txt" && calls[0][1] === 1234 && calls[0][2] === 5678;
    });
    safe("copy_skip_when_same", () => {
        let called = false;
        const stats: Record<string, any> = {"/root/a": {uid: 1234, gid: 5678}, "/root/a/file.txt": {uid: 1234, gid: 5678}};
        const fakeFs = {lstatSync: (p: string) => stats[p], chownSync: () => { called = true; }};
        const ok = lanSyncApplyParentOwnershipSync(fakeFs, {dirname: (p: string) => p.slice(0, p.lastIndexOf("/")) || "/"}, "/root/a/file.txt", true);
        return ok && called === false;
    });
    safe("copy_chown_failure_best_effort", () => {
        const stats: Record<string, any> = {"/root/a": {uid: 1234, gid: 5678}, "/root/a/file.txt": {uid: 1000, gid: 1000}};
        const fakeFs = {lstatSync: (p: string) => stats[p], chownSync: () => { throw Object.assign(new Error("EPERM"), {code: "EPERM"}); }};
        return lanSyncApplyParentOwnershipSync(fakeFs, {dirname: (p: string) => p.slice(0, p.lastIndexOf("/")) || "/"}, "/root/a/file.txt", true) === false;
    });
    safe("mkdir_chain_inherits_top_down", () => {
        const exists: Record<string, any> = {"/root": {uid: 111, gid: 222, kind: "dir"}};
        const ops: string[] = [];
        const pathMod = {dirname: (p: string) => p.slice(0, p.lastIndexOf("/")) || "/"};
        const fakeFs = {
            lstatSync: (p: string) => {
                if (!(p in exists)) throw Object.assign(new Error("ENOENT"), {code: "ENOENT"});
                return exists[p];
            },
            mkdirSync: (p: string, opts?: any) => {
                if (opts?.recursive) {
                    if (p in exists) return;
                    const parts = p.split("/").filter(Boolean);
                    let cur = "";
                    for (const part of parts) {
                        cur += "/" + part;
                        if (!(cur in exists)) exists[cur] = {uid: 1000, gid: 1000, kind: "dir"};
                    }
                    return;
                }
                if (p in exists) throw Object.assign(new Error("EEXIST"), {code: "EEXIST"});
                exists[p] = {uid: 1000, gid: 1000, kind: "dir"};
                ops.push("mkdir:" + p);
            },
            chownSync: (p: string, uid: number, gid: number) => {
                ops.push("chown:" + p + ":" + uid + ":" + gid);
                exists[p] = {...exists[p], uid, gid};
            },
        };
        lanSyncMkdirWithOwnershipSync(fakeFs, pathMod, "/root/a/b/c", true, true);
        return JSON.stringify(ops) === JSON.stringify([
            "mkdir:/root/a", "chown:/root/a:111:222",
            "mkdir:/root/a/b", "chown:/root/a/b:111:222",
            "mkdir:/root/a/b/c", "chown:/root/a/b/c:111:222",
        ]) && exists["/root/a/b/c"].uid === 111 && exists["/root/a/b/c"].gid === 222;
    });
    safe("mkdir_disabled_uses_recursive_without_chown", () => {
        let recursive = false;
        let chowned = false;
        const fakeFs = {
            mkdirSync: (_p: string, opts?: any) => { recursive = opts?.recursive === true; },
            lstatSync: () => { throw new Error("should not lstat"); },
            chownSync: () => { chowned = true; },
        };
        lanSyncMkdirWithOwnershipSync(fakeFs, {dirname: () => "/"}, "/root/a", false, true);
        return recursive && !chowned;
    });
    safe("mkdir_existing_dir_kept", () => {
        let chowned = false;
        let recursive = false;
        const fakeFs = {
            lstatSync: () => ({uid: 999, gid: 888, isDirectory: () => true}),
            mkdirSync: (_p: string, opts?: any) => { recursive = opts?.recursive === true; },
            chownSync: () => { chowned = true; },
        };
        lanSyncMkdirWithOwnershipSync(fakeFs, {dirname: () => "/root"}, "/root/existing", true, true);
        return recursive && !chowned;
    });
    safe("mkdir_concurrent_exist_preserves", () => {
        let chowned = false;
        let recursiveCalls = 0;
        const fakeFs = {
            lstatSync: (p: string) => {
                if (p === "/root") return {uid: 1, gid: 2, isDirectory: () => true};
                throw Object.assign(new Error("ENOENT"), {code: "ENOENT"});
            },
            mkdirSync: (_p: string, opts?: any) => {
                if (opts?.recursive) { recursiveCalls++; return; }
                throw Object.assign(new Error("EEXIST"), {code: "EEXIST"});
            },
            chownSync: () => { chowned = true; },
        };
        lanSyncMkdirWithOwnershipSync(fakeFs, {dirname: (p: string) => p === "/root" ? "/" : "/root"}, "/root/new", true, true);
        return recursiveCalls >= 1 && !chowned;
    });
    return rec;
}

/** 同步相对路径的安全校验:禁止绝对路径、盘符、空片段与 .. 穿越。 */
function isValidSyncRelPath(rel: string): boolean {
    const s = String(rel || "");
    if (!s || s.startsWith("/") || s.startsWith("\\") || /^[A-Za-z]:/.test(s)) return false;
    if (s.includes("\0")) return false;
    return !s.split(/[\\/]/).some(part => !part || part === "..");
}

const WINDOWS_INVALID_FILENAME_CHARS = /[\x00-\x1f<>:"|?*]/;
const WINDOWS_RESERVED_NAME_PART = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * 校验同步相对路径在 Windows 上是否合法（对齐 Syncthing fs.WindowsInvalidFilename）：
 * - 任意片段含控制字符或 < > : " | ? * 非法；
 * - 任意片段以空格/句点结尾非法；
 * - 任意片段的主名（第一个句点之前，忽略大小写）为 CON/PRN/AUX/NUL/COM0-9/LPT0-9 保留设备名非法。
 * 返回中文原因；合法返回 null。
 */
export function windowsInvalidFilenameReason(rel: string): string | null {
    const norm = String(rel || "").replace(/\\/g, "/");
    for (const part of norm.split("/")) {
        if (!part) continue;
        const badChar = part.match(WINDOWS_INVALID_FILENAME_CHARS);
        if (badChar) {
            const shown = badChar[0] < " " ? `0x${badChar[0].charCodeAt(0).toString(16).padStart(2, "0")}` : badChar[0];
            return `Windows 文件名非法：路径片段「${part}」含不允许字符 ${shown}`;
        }
        if (/[ .]$/.test(part)) {
            return `Windows 文件名非法：路径片段「${part}」以空格或句点结尾`;
        }
        const stem = part.split(".")[0];
        if (WINDOWS_RESERVED_NAME_PART.test(stem)) {
            return `Windows 文件名非法：保留设备名「${stem}」`;
        }
    }
    return null;
}

function formatDiskBytes(n: number): string {
    if (!Number.isFinite(n) || n < 0) return "未知";
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
    if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)}MB`;
    return `${Math.round(n / 1024)}KB`;
}

/** 目录所在磁盘可用/总字节;拿不到(移动端/旧 Node)返回 null,不阻断同步 */
function diskSpaceBytes(dir: string): {free: number; total: number} | null {
    try {
        const f = reqNode()("fs");
        if (typeof f.statfsSync !== "function") return null;
        const st = f.statfsSync(dir);
        const free = Number(st.bavail) * Number(st.bsize);
        const total = Number(st.blocks) * Number(st.bsize);
        if (!Number.isFinite(free) || free < 0) return null;
        return {free, total: Number.isFinite(total) && total > 0 ? total : 0};
    } catch {
        return null;
    }
}

// 测试注入：移动端/无 statfs 的宿主拿不到真实剩余空间时，自检可临时提供磁盘剩余字节数。
let diskFreeBytesForTestOverride: ((dir: string) => number | null) | null = null;

function diskFreeBytes(dir: string): number | null {
    if (diskFreeBytesForTestOverride) return diskFreeBytesForTestOverride(dir);
    const info = diskSpaceBytes(dir);
    return info ? info.free : null;
}

/**
 * 解析任务的最小磁盘余量（参考 Syncthing MinDiskFree，支持固定 MiB 或百分比，如 "256" / "1%"）。
 * 空/非法 = 默认 256MB；百分比拿不到总容量时返回 0（不额外限制，仍保留大文件落盘前 256MB 兜底）。
 */
export function resolveLanMinDiskFreeBytes(spec: unknown, dir: string): number {
    const DEFAULT = 256 * 1024 * 1024;
    if (spec === undefined || spec === null || String(spec).trim() === "") return DEFAULT;
    const text = String(spec).trim();
    if (/%$/.test(text)) {
        const pct = Number(text.replace(/%\s*$/, ""));
        if (!Number.isFinite(pct)) return DEFAULT;
        const info = diskSpaceBytes(dir);
        if (!info || !info.total) return 0;
        const clamped = Math.max(0, Math.min(100, pct));
        return Math.floor(info.total * clamped / 100);
    }
    const n = Number(text);
    return Number.isFinite(n) ? Math.max(0, n) * 1024 * 1024 : DEFAULT;
}

/** 规范化工作空间最小磁盘余量（参考 Syncthing MinHomeDiskFree；支持 MB 或百分比；空/0/非法 = 关闭）。 */
export function normalizeLanMinHomeDiskFree(raw: unknown): string {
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

/** 解析工作空间最小磁盘余量字节数；未配置/关闭/拿不到容量返回 0。 */
export function resolveLanMinHomeDiskFreeBytes(spec: unknown, dir: string): number {
    const normalized = normalizeLanMinHomeDiskFree(spec);
    if (!normalized) return 0;
    if (normalized.endsWith("%")) {
        const info = diskSpaceBytes(dir);
        if (!info || !info.total) return 0;
        const pct = Number(normalized.slice(0, -1));
        return Number.isFinite(pct) && pct > 0 ? Math.floor(info.total * pct / 100) : 0;
    }
    const n = Number(normalized);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 1024 * 1024) : 0;
}

export interface LanMinHomeDiskFreeStatus {
    spec: string;
    dir: string;
    marginBytes: number;
    freeBytes: number | null;
    totalBytes: number | null;
    ok: boolean;
}

/** 读取工作空间最小磁盘余量当前状态（设置页/诊断/实测共用）。 */
export function getLanMinHomeDiskFreeStatus(plugin: any): LanMinHomeDiskFreeStatus {
    const spec = normalizeLanMinHomeDiskFree(plugin?.config?.lanSyncMinHomeDiskFree);
    const dir = getWorkspacePath() || "";
    if (!spec || !dir) {
        return {spec, dir, marginBytes: 0, freeBytes: null, totalBytes: null, ok: true};
    }
    const info = diskSpaceBytes(dir);
    const marginBytes = resolveLanMinHomeDiskFreeBytes(spec, dir);
    const freeBytes = info ? info.free : null;
    const ok = freeBytes === null || marginBytes <= 0 || freeBytes >= marginBytes;
    return {spec, dir, marginBytes, freeBytes, totalBytes: info ? info.total : null, ok};
}

/** 同步/服务端写入前校验工作空间所在磁盘余量（参考 Syncthing MinHomeDiskFree）；不足时抛错阻止写盘。 */
export function checkLanHomeDiskFree(plugin: any, where = "同步"): void {
    const status = getLanMinHomeDiskFreeStatus(plugin);
    if (!status.spec || status.freeBytes === null || status.marginBytes <= 0 || status.ok) return;
    throw new Error(`工作空间磁盘空间不足：需要至少保留 ${formatDiskBytes(status.marginBytes)}，当前可用 ${formatDiskBytes(status.freeBytes)}（${where}）`);
}

/** 大文件落盘前先确认空间:剩余字节 + 256MB 余量,不够就明确报错而不是传一半写爆磁盘 */
function ensureDiskSpace(dir: string, needBytes: number, where: string, marginBytes = 256 * 1024 * 1024): void {
    const free = diskFreeBytes(dir);
    if (free === null) return;
    const margin = Math.max(0, Number.isFinite(marginBytes) ? marginBytes : 256 * 1024 * 1024);
    if (free < needBytes + margin) {
        throw new Error(`${where}空间不足:需要 ${formatDiskBytes(needBytes + margin)},可用 ${formatDiskBytes(free)}`);
    }
}

/**
 * 同步路径 Unicode 折叠（参考 Syncthing lib/fs.folding_test.go 的 toLowerUnicode，
 * 以及 `fix(fs): fold NFC and NFD forms of dotted capital I identically`）：
 * 先 NFC 合并组合字符，再逐码点按「大写后小写」折叠，使 `İ` / `I\u0307` / `i` 等
 * 不同编码形式得到同一个键；ß 保持原样不折叠为 ss，与 Syncthing 保持一致。
 * 仅用于内部路径判定与大小写冲突检测，不改写真实文件名。
 */
export function lanSyncFoldPath(text: string): string {
    const raw = String(text ?? "");
    if (!raw) return "";
    let ascii = true;
    let hasUpper = false;
    for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i);
        if (code > 0x7f) {
            ascii = false;
            break;
        }
        if (code >= 65 && code <= 90) hasUpper = true;
    }
    if (ascii) return hasUpper ? raw.replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32)) : raw;
    const nfc = raw.normalize("NFC");
    let out = "";
    for (const ch of nfc) {
        const cp = ch.codePointAt(0) || 0;
        if (cp <= 0x7f) {
            out += cp >= 65 && cp <= 90 ? String.fromCharCode(cp + 32) : ch;
            continue;
        }
        // Latin-1 除 µ 用默认小写，避免某些字符（如 ß）被错误展开
        if (cp <= 0xff) {
            out += cp === 0xb5 ? ch : ch.toLowerCase();
            continue;
        }
        const lower = ch.toLowerCase();
        const lowerChars = Array.from(lower);
        if (cp === 0x0130) {
            out += "i";
            continue;
        }
        if (lowerChars.length !== 1) {
            out += lower;
            continue;
        }
        const upperChars = Array.from(ch.toUpperCase());
        if (upperChars.length !== 1) {
            out += lower;
            continue;
        }
        const folded = Array.from(upperChars[0].toLowerCase());
        out += folded.length === 1 ? folded[0] : lower;
    }
    return out.normalize("NFC");
}

/**
 * 忽略规则与待匹配路径统一到当前系统的原生 Unicode 规范化形式（参考 Syncthing 605fd6d72）：
 * macOS 文件系统使用 NFD，Windows/Linux/Android 使用 NFC。`.stignore` 里手写的规则通常是 NFC，
 * 而 macOS/Linux 上扫描出的文件名可能是另一种分解形式；两边都按原生形式归一后再编译/匹配，
 * 避免出现「文件名肉眼看一样但规则不生效」的假阴性（保留原始规则文本用于展示，不改写文件本身）。
 */
export function normalizeLanIgnoreUnicode(value: unknown, platform?: string): string {
    const s = String(value ?? "");
    if (!s) return s;
    let p = platform;
    if (p === undefined) {
        try { p = String((globalThis as any)?.process?.platform || "").toLowerCase(); } catch { p = ""; }
    }
    try {
        return p === "darwin" ? s.normalize("NFD") : s.normalize("NFC");
    } catch {
        return s;
    }
}

// 内核内部目录(回收站/快照等)与 Syncthing 内部路径,任何后端都不同步。
// 对齐 lib/fs/filesystem.go IsInternal：根目录的 .stfolder、.stignore、.stversions 只在本机存在。
// 先做 Unicode 折叠，避免 .stVERSIons / .ſtVERSIonſ 之类大小写与编码变体绕过内部路径检查。
// 子目录里的 .stignore 不属于内部路径（与 Syncthing 一致，仍按普通文件同步）。
export function isLanSyncInternalRel(rel: string): boolean {
    const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const folded = lanSyncFoldPath(norm);
    if (!folded) return false;
    if (folded === ".stignore") return true;
    const parts = folded.split("/");
    if (parts.includes(".siyuan")) return true;
    // 版本归档目录只在任务本机保留，绝不能被扫描/同步到对端
    if (parts[0] === ".lansync-versions") return true;
    // Syncthing 默认版本目录同样只在本机保留
    if (parts[0] === ".stversions") return true;
    // Syncthing 文件夹标记目录只在任务本机存在，不能被同步到对端
    return parts[0] === ".stfolder";
}

/** 解析任务的自定义文件夹标记名（参考 Syncthing MarkerName；限制为根目录下的单级名称）。 */
export function resolveFolderMarkerName(task: {markerName?: string} | null | undefined): string {
    const raw = String(task?.markerName ?? "").trim();
    if (!raw || raw === ".") return ".stfolder";
    if (raw === ".." || raw.includes("/") || raw.includes("\\") || /[<>:"|?*\x00-\x1f]/.test(raw)) {
        throw new Error(`文件夹标记名无效（只能是根目录下的单级名称，如 .stfolder）：${raw}`);
    }
    return raw;
}

/** 不抛异常的标记名（扫描/规则过滤时使用；非法配置回退默认 .stfolder）。 */
function safeFolderMarkerName(task: {markerName?: string} | null | undefined): string {
    try {
        return resolveFolderMarkerName(task);
    } catch {
        return ".stfolder";
    }
}

/** 相对路径是否位于任务标记目录（自定义 MarkerName 或默认 .stfolder）内。 */
function isFolderMarkerRel(rel: string, task: {markerName?: string} | null | undefined): boolean {
    const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const top = lanSyncFoldPath(norm.split("/")[0]);
    return top === lanSyncFoldPath(safeFolderMarkerName(task)) || top === ".stfolder";
}

/** 相对路径是否等于目录 dir 或位于其下（忽略首尾斜杠与反斜杠差异）。 */
function isUnderDirRel(rel: string, dir: string): boolean {
    const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const base = String(dir || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm || !base) return false;
    return norm === base || norm.startsWith(base + "/");
}

// ===== Syncthing .stignore 风格忽略规则（glob） =====
// 语义对齐 syncthing/lib/ignore：逐行解析，// 注释与空行忽略；支持前缀 !（取反）、
// (?i)（忽略大小写）、(?d)（deletable 标记，本插件只影响忽略匹配）；/ 开头仅从根锚定；
// 尾部 / 匹配整个目录子树；普通模式同时按「相对任意层」与「目录下全部内容」匹配。
interface LanIgnoreRule {
    negated: boolean;
    regexes: RegExp[];
    raw?: string;
    line?: number;
}

/** 单条已解析忽略规则摘要（供忽略规则编辑器/诊断展示；参考 Syncthing ignore 规则语义） */
export interface LanIgnoreRuleSummary {
    /** 规则在原始文本中的行号（从 1 开始） */
    line: number;
    /** 去掉首尾空白后的原始规则行（含 ! / (?i) / (?d) 前缀） */
    raw: string;
    /** 是否为 ! 取反规则 */
    negated: boolean;
}

/** 路径匹配忽略规则的结果：ignored 为最终结果，matched 为最后一条命中的规则（可能被其后的 ! 规则覆盖） */
export interface LanIgnorePathMatch {
    ignored: boolean;
    matched: LanIgnoreRuleSummary | null;
}

function globToRegExpSource(pattern: string): string {
    const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const convert = (pat: string): string => {
        let re = "";
        for (let i = 0; i < pat.length; i++) {
            const ch = pat[i];
            if (ch === "*") {
                if (pat[i + 1] === "*") {
                    re += ".*";
                    i++;
                    // "**/" 允许匹配零层或多层目录
                    if (pat[i + 1] === "/") {
                        re = re.replace(/\.\*$/, "(?:.*/)?");
                        i++;
                    }
                } else {
                    re += "[^/]*";
                }
            } else if (ch === "?") {
                re += "[^/]";
            } else if (ch === "[") {
                // 字符类：支持范围 [0-9]、否定 [!0-9]/[^0-9]，跳过转义字符后再找闭合 ]
                let j = i + 1;
                if (pat[j] === "!" || pat[j] === "^") j++;
                if (pat[j] === "]") j++;
                while (j < pat.length && pat[j] !== "]") {
                    if (pat[j] === "\\") j++;
                    j++;
                }
                if (j >= pat.length) {
                    re += "\\[";
                    continue;
                }
                let body = pat.slice(i + 1, j);
                let neg = false;
                if (body.startsWith("!") || body.startsWith("^")) {
                    neg = true;
                    body = body.slice(1);
                }
                body = body.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
                re += `[${neg ? "^" : ""}${body || "\\s\\S"}]`;
                i = j;
            } else if (ch === "\\") {
                if (i + 1 < pat.length) {
                    re += escapeRegex(pat[i + 1]);
                    i++;
                } else {
                    re += "\\\\";
                }
            } else if (ch === "{") {
                // gobwas/glob 备选语法：{a,b,c}，支持嵌套、字符类与转义；没有逗号时当作普通字符
                let depth = 1;
                let j = i + 1;
                let inClass = false;
                for (; j < pat.length; j++) {
                    const c = pat[j];
                    if (c === "\\") { j++; continue; }
                    if (c === "[") { inClass = true; continue; }
                    if (c === "]" && inClass) { inClass = false; continue; }
                    if (inClass) continue;
                    if (c === "{") depth++;
                    else if (c === "}") {
                        depth--;
                        if (depth === 0) break;
                    }
                }
                if (j >= pat.length) {
                    re += "\\{";
                    continue;
                }
                const inner = pat.slice(i + 1, j);
                const alts: string[] = [];
                let last = 0;
                depth = 0;
                inClass = false;
                for (let k = 0; k < inner.length; k++) {
                    const c = inner[k];
                    if (c === "\\") { k++; continue; }
                    if (c === "[") { inClass = true; continue; }
                    if (c === "]" && inClass) { inClass = false; continue; }
                    if (inClass) continue;
                    if (c === "{") depth++;
                    else if (c === "}") depth--;
                    else if (c === "," && depth === 0) {
                        alts.push(inner.slice(last, k));
                        last = k + 1;
                    }
                }
                alts.push(inner.slice(last));
                if (alts.length > 1) {
                    re += `(?:${alts.map(part => convert(part)).join("|")})`;
                    i = j;
                } else {
                    re += "\\{";
                }
            } else {
                re += escapeRegex(ch);
            }
        }
        return re;
    };
    return convert(pattern);
}

function compileLanIgnoreRules(raw: string): LanIgnoreRule[] {
    const rules: LanIgnoreRule[] = [];
    let lineNo = 0;
    for (const rawLine of String(raw || "").split(/\r?\n/)) {
        lineNo++;
        const original = rawLine.trim();
        // 规则文本保留 original 供展示；实际编译前按系统原生 Unicode 形式归一（605fd6d72）。
        let line = normalizeLanIgnoreUnicode(original);
        if (!line || line.startsWith("//")) continue;
        if (line.startsWith("#escape=") || line.startsWith("#include")) continue;
        let negated = false;
        let caseInsensitive = false;
        let seenNeg = false;
        let seenCase = false;
        let seenDeletable = false;
        // 与 Syncthing parseLine 一致：! / (?i) / (?d) 可任意顺序、但每种前缀只解析一次；
        // 重复前缀留在模式里当普通字符，不再反复剥离。
        for (;;) {
            if (!seenNeg && line.startsWith("!")) {
                seenNeg = true;
                negated = !negated;
                line = line.slice(1);
            } else if (!seenCase && line.startsWith("(?i)")) {
                seenCase = true;
                caseInsensitive = true;
                line = line.slice(4);
            } else if (!seenDeletable && line.startsWith("(?d)")) {
                seenDeletable = true;
                line = line.slice(4);
            } else {
                break;
            }
        }
        line = line.trim();
        if (!line) continue;
        // 参考 Syncthing b8a255cc9：模式恰好为 "**/" 时只按目录模式匹配目录本身，
        // 不再按目录尾斜杠剥离后展开成无尾斜杠的 "**"（否则 !**/ 会把普通文件也误取消忽略）。
        if (line === "**/") {
            try {
                const re = new RegExp(`^${globToRegExpSource("**/")}/?$`, caseInsensitive ? "i" : "");
                rules.push({negated, regexes: [re], raw: original, line: lineNo});
            } catch { /* 非法模式忽略 */ }
            continue;
        }
        const anchored = line.startsWith("/");
        if (anchored) line = line.slice(1);
        const dirPattern = line.endsWith("/");
        if (dirPattern) line = line.slice(0, -1);
        if (!line) continue;
        // 根锚定模式统一去掉开头 "/" 后按完整相对路径匹配
        const forms = new Set<string>();
        if (dirPattern) {
            forms.add(`${line}/**`);
            if (!anchored) {
                forms.add(`**/${line}/**`);
                forms.add(line);
                forms.add(`**/${line}`);
            } else {
                forms.add(line);
            }
        } else if (line.endsWith("/**")) {
            forms.add(line);
            if (!anchored) {
                forms.add(`**/${line}`);
            }
        } else {
            forms.add(line);
            if (!anchored) forms.add(`**/${line}`);
            forms.add(`${line}/**`);
            if (!anchored) forms.add(`**/${line}/**`);
        }
        const regexes: RegExp[] = [];
        for (const form of forms) {
            try {
                // 目录路径传入时末尾带 "/"；让 "**/x" 同时覆盖 "x/" 与目录本身
                regexes.push(new RegExp(`^${globToRegExpSource(form)}/?$`, caseInsensitive ? "i" : ""));
            } catch { /* 非法模式忽略 */ }
        }
        if (regexes.length) rules.push({negated, regexes, raw: original, line: lineNo});
    }
    return rules;
}

/** 列出可参与匹配的忽略规则（跳过空行、// 注释与 #escape/#include 指令；展开后的规则由调用方负责）。 */
export function listLanIgnoreRuleSummaries(raw: string): LanIgnoreRuleSummary[] {
    return compileLanIgnoreRules(raw).map(rule => ({
        line: rule.line || 0,
        raw: rule.raw || "",
        negated: rule.negated,
    }));
}

/** 用与同步引擎完全一致的 glob 规则测试单个相对路径是否会被忽略，并返回最后命中的规则。 */
export function inspectLanIgnorePath(raw: string, rel: string, isDir = false): LanIgnorePathMatch {
    const rules = compileLanIgnoreRules(raw);
    let norm = String(rel || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
    if (!norm) return {ignored: false, matched: null};
    norm = normalizeLanIgnoreUnicode(norm);
    const candidates = isDir ? [norm, `${norm}/`] : [norm];
    let ignored = false;
    let matched: LanIgnoreRuleSummary | null = null;
    for (const rule of rules) {
        let hit = false;
        for (const re of rule.regexes) {
            for (const cand of candidates) {
                if (re.test(cand)) {
                    hit = true;
                    break;
                }
            }
            if (hit) break;
        }
        if (hit) {
            ignored = !rule.negated;
            matched = {line: rule.line || 0, raw: rule.raw || "", negated: rule.negated};
        }
    }
    return {ignored, matched};
}

const ignoreMatcherCache = new Map<string, (rel: string, isDir?: boolean) => boolean>();

/** 返回 (rel, isDir) => 是否被忽略；按规则顺序后者覆盖前者（! 取反可重新包含）。 */
export function compileSyncthingIgnore(raw: string): (rel: string, isDir?: boolean) => boolean {
    const key = String(raw || "");
    const cached = ignoreMatcherCache.get(key);
    if (cached) return cached;
    const rules = compileLanIgnoreRules(key);
    const matcher = (rel: string, isDir = false): boolean => {
        let norm = String(rel || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
        if (!norm) return false;
        norm = normalizeLanIgnoreUnicode(norm);
        const candidates = isDir ? [norm, `${norm}/`] : [norm];
        let ignored = false;
        for (const rule of rules) {
            let hit = false;
            for (const re of rule.regexes) {
                for (const cand of candidates) {
                    if (re.test(cand)) {
                        hit = true;
                        break;
                    }
                }
                if (hit) break;
            }
            if (hit) ignored = !rule.negated;
        }
        return ignored;
    };
    if (ignoreMatcherCache.size > 32) ignoreMatcherCache.clear();
    ignoreMatcherCache.set(key, matcher);
    return matcher;
}

// ===== 文件夹 .stignore 自动读取（参考 Syncthing lib/ignore） =====
// 与 Syncthing 一致：根目录 `.stignore` 可以不存在；支持 `#include <相对路径>` 递归引入
// （相对当前 ignore 文件所在目录，禁止越出任务根目录）、`#escape=<单字符>` 替换转义符、
// 全文件重复行去重。这里只负责把 include 展开成一段纯规则文本，再交给 glob 编译器。
interface StignoreLoadState {
    files: Set<string>;
    lines: Set<string>;
}

/** 与 Syncthing lib/ignore 一致：Windows 默认用 `|` 作转义符（`\` 是路径分隔符），其它平台默认用 `\`。 */
function stignoreDefaultEscapeChar(): string {
    try {
        const proc = (globalThis as any)?.process || (typeof window !== "undefined" ? (window as any).process : null);
        return String(proc?.platform || "").toLowerCase() === "win32" ? "|" : "\\";
    } catch {
        return "\\";
    }
}

function isStignoreWindowsHost(): boolean {
    try {
        const proc = (globalThis as any)?.process || (typeof window !== "undefined" ? (window as any).process : null);
        return String(proc?.platform || "").toLowerCase() === "win32";
    } catch {
        return false;
    }
}

function normalizeStignoreIncludePath(baseFileRel: string, includeRel: string): string | null {
    const raw = String(includeRel || "").replace(/\\/g, "/").trim();
    if (!raw || raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) return null;
    const baseDir = baseFileRel.includes("/") ? baseFileRel.slice(0, baseFileRel.lastIndexOf("/")) : "";
    const parts = (baseDir ? baseDir.split("/") : []).concat(raw.split("/"));
    const out: string[] = [];
    for (const seg of parts) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (!out.length) return null;
            out.pop();
            continue;
        }
        out.push(seg);
    }
    return out.length ? out.join("/") : null;
}

async function loadStignoreInto(
    fs: SyncFs,
    root: string,
    rel: string,
    out: string[],
    state: StignoreLoadState,
    optional: boolean,
): Promise<boolean> {
    if (state.files.has(rel)) {
        throw new Error(`#include 重复或循环引用: ${rel}`);
    }
    state.files.add(rel);
    let text: string;
    try {
        const raw = await fs.read(root, rel, {allowSymlinkFinal: true});
        text = new TextDecoder("utf-8").decode(base64ToBytes(raw.dataBase64 || "")).replace(/^\uFEFF/, "");
    } catch (e) {
        // 只有「文件不存在」才算可选忽略文件缺失；权限/占用等读取错误必须暴露给上层记日志，
        // 否则 .stignore 静默失效，用户完全看不出忽略规则为什么不生效。
        if (optional && String((e as any)?.code || "").toUpperCase() === "ENOENT") return false;
        throw new Error(`读取 ${optional ? "根目录 .stignore" : `#include 文件「${rel}」`} 失败: ${(e as Error)?.message || e}`);
    }
    let escapeChar = stignoreDefaultEscapeChar();
    let escapeSeen = false;
    let patternLineCount = 0;
    for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith("#escape")) {
            if (escapeSeen) throw new Error(`ignore 文件「${rel}」出现多个 #escape= 指令`);
            // 对齐 Syncthing parseIgnoreFile：本文件已有普通模式后不能再改转义符
            if (patternLineCount > 0) throw new Error(`ignore 文件「${rel}」的 #escape= 指令必须写在规则之前`);
            const m = /^#escape\s*=\s*(\S)$/.exec(trimmed);
            if (!m) throw new Error(`ignore 文件「${rel}」的 #escape= 指令格式无效: ${trimmed}`);
            escapeChar = m[1];
            escapeSeen = true;
            continue;
        }
        if (!trimmed || trimmed.startsWith("//")) continue;
        if (state.lines.has(trimmed)) continue;
        state.lines.add(trimmed);
        let line = trimmed;
        if (escapeChar !== "\\") {
            // 与 Syncthing 一致：Windows 上把反斜杠视为路径分隔符；转义符统一换成反斜杠，
            // 再把成对转义符还原为字面转义符（非 Windows 平台不转换路径分隔符）。
            if (isStignoreWindowsHost()) line = line.replace(/\\/g, "/");
            line = line.split(escapeChar).join("\\").split("\\\\").join("\\" + escapeChar);
        }
        if (line.startsWith("#include")) {
            const includeRel = line.slice("#include".length).trim();
            if (!includeRel) throw new Error(`ignore 文件「${rel}」的 #include 缺少文件名`);
            const normalized = normalizeStignoreIncludePath(rel, includeRel);
            if (!normalized) throw new Error(`ignore 文件「${rel}」的 #include 路径越出任务目录: ${includeRel}`);
            await loadStignoreInto(fs, root, normalized, out, state, false);
            continue;
        }
        patternLineCount++;
        out.push(line);
    }
    return true;
}

/** 读取并解析根目录 `.stignore`（参考 Syncthing `/rest/db/ignores` 的 `ignore`/`expanded`/`error` 结构）。
 *  raw 为文件原文，patterns 为展开 #include/#escape 后的有效规则行；读文件错误与 #include 解析错误都放在 error 中，
 *  同时保留此前已经解析出的规则（与 Syncthing LoadIgnores 部分结果语义一致）。 */
export async function inspectLanStignore(
    fs: SyncFs,
    root: string,
): Promise<{exists: boolean; raw: string; patterns: string[]; error: string}> {
    let raw = "";
    try {
        const res = await fs.read(root, ".stignore", {allowSymlinkFinal: true});
        raw = new TextDecoder("utf-8").decode(base64ToBytes(res.dataBase64 || "")).replace(/^\uFEFF/, "");
    } catch (e) {
        if (String((e as any)?.code || "").toUpperCase() === "ENOENT") {
            return {exists: false, raw: "", patterns: [], error: ""};
        }
        return {exists: false, raw: "", patterns: [], error: `读取根目录 .stignore 失败: ${(e as Error)?.message || e}`};
    }
    const out: string[] = [];
    const state: StignoreLoadState = {files: new Set(), lines: new Set()};
    let error = "";
    try {
        await loadStignoreInto(fs, root, ".stignore", out, state, true);
    } catch (e) {
        error = String((e as Error)?.message || e);
    }
    return {exists: true, raw, patterns: out, error};
}

/** 读取任务根目录 `.stignore` 并展开 #include；不存在或解析失败返回空串（失败只记日志，不阻断同步）。 */
export async function loadLanStignoreRules(fs: SyncFs, root: string): Promise<string> {
    const inspected = await inspectLanStignore(fs, root);
    if (inspected.error) {
        // 与 Syncthing parseIgnoreFile 一致：后面的 #include 失败不应丢掉前面已经解析出的规则；
        // 记录告警并继续使用已收集的部分，避免一个坏 include 让整个 .stignore 静默失效。
        console.warn("[siyuan-virtual-tree] 读取 .stignore 部分规则失败，已保留此前解析出的规则:", inspected.error);
    }
    return inspected.patterns.join("\n");
}

/** 任务黑名单为 glob 模式时，自动叠加本端任务根目录的 `.stignore` 规则（追加在后，可覆盖前面的规则）。 */
async function withFolderStignore<T extends {ignoreSyntax?: "regex" | "glob"; excludeRules: string}>(rules: T, fs: SyncFs, root: string): Promise<T> {
    if (rules.ignoreSyntax !== "glob") return rules;
    const extra = await loadLanStignoreRules(fs, root);
    if (!extra.trim()) return rules;
    return {
        ...rules,
        excludeRules: [String(rules.excludeRules || ""), "// 来自本端目录 .stignore", extra].filter(Boolean).join("\n"),
    };
}

// OneDrive 移动端下载未完成但断点仍在:本轮不能把它记成“已同步”,
// 否则下一轮会跳过这个文件,断点永远不会再被使用。
function isIncompleteDownload(e: unknown): boolean {
    return (e as any)?.code === "OD_BROWSER_DOWNLOAD_INCOMPLETE";
}

/**
 * 瞬时网络/服务端错误:这一轮继续跑下去没有意义,而且绝不能把当前文件
 * 记成“已同步”。调用方应保留基线并尽快重试;已有断点会从原偏移续传。
 *
 * 注意只认真正的传输层故障。401/403/404、单文件超限、哈希不一致等
 * 都不是瞬时错误,仍按原逻辑跳过或报错。
 */
/**
 * 旧版移动端删除 shared:// 下的「文件」时误走目录接口,报 Path is not a directory。
 * 这类错误只影响该单个远端文件删除,不是网络故障;先跳过保留基线,等对端更新插件后自动重试,
 * 不能让整轮同步在最后几个文件处被 502 中断。
 */
function isLegacyRemoteSharedFileDeleteError(e: unknown): boolean {
    const msg = String((e as any)?.message || e || "");
    return /\bdelete\b[\s\S]*读取共享文件夹目录[\s\S]*Path is not a directory/i.test(msg);
}

export function isTransientSyncError(e: unknown): boolean {
    const err = e as any;
    const code = String(err?.code || "");
    if (code === "LAN_LOCAL_READ_FAILED") return false;
    if (code === "OD_BROWSER_DOWNLOAD_INCOMPLETE") return true;
    // 主动取消也要从逐文件 catch 里抛出去,交给同步引擎标记 cancelled;
    // 但 runOdSyncTask 的自动重试会检查 signal.aborted,不会重试取消操作。
    if (err?.name === "AbortError") return true;
    const msg = String(err?.message || e || "");
    // 对端单个文件读不了(云盘占位未下载)不是网络抖动:旧版对端以 500 返回时也只跳过该文件,不能中断整轮
    if (/UNKNOWN: unknown error, read|尚未从云盘下载到本地|无法读取共享根文件/i.test(msg)) return false;
    const status = Number(err?.status);
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    return /(failed to fetch|networkerror|network request failed|fetch failed|load failed|econnreset|econnrefused|etimedout|enetunreach|ehostunreach|epipe|socket hang up|network is unreachable|internet disconnected|err_internet_disconnected|请求超时|下载超时|网络中断|连接被中断|连接超时|请求已取消|network down|offline)/i.test(msg);
}

/**
 * 对端地址不可达(而不是对端业务报错):移动端走思源内核代理时,连不上目标会拿到
 * 502 connect target failed / connection refused;这类错误应当允许自动切换地址。
 * 对端自身返回的「设备隧道失败」等 502 不算地址不可达,避免无意义地扫网段。
 */
function isLanConnectFailureError(e: unknown): boolean {
    const err = e as any;
    // 直连超时后回退内核代理也超时:传输层错误本身已标记为连接失败
    if (err?.lanConnectFailure === true) return true;
    const status = Number(err?.status) || 0;
    if (status !== 502 && status !== 503 && status !== 504) return false;
    const msg = String(err?.message || e || "");
    if (/设备隧道失败|隧道未连接|没有共享根|共享根不存在/.test(msg)) return false;
    if (status === 502) return true;
    return /connect target failed|dial target failed|connection refused|ECONNREFUSED|i\/o timeout|context deadline exceeded|无法连接对端局域网服务/i.test(msg);
}

// 单文件传输上限:桌面端分片后续传,不再设固定上限(实际受磁盘剩余空间与文件系统限制)。
// 移动端仍受内核整文件 base64 通道约束,默认 20MB,可在设置里放宽到 50/100MB。
const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER;
// 设备隧道(agent:xxx 共享根)单文件上限。隧道写入是「自适应分块 + 块哈希 + 断点续传」;
// 超过 128MB 的文件在手机端改走 OPFS 临时文件顺序落盘,收尾时以磁盘 Blob 交给内核 putFile,
// 不再整文件驻留 JS 内存,因此上限可以放宽到 2GB(任务级 maxFileBytes 仍是普通同步的限制,
// 只有用户点「强制同步」时才放行到这个硬上限)。
const AGENT_TUNNEL_MEMORY_MAX_BYTES = 128 * 1024 * 1024;
const AGENT_TUNNEL_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
// 体积未知哨兵:思源内核 readDir 只给 Name/IsDir/IsSymlink/Updated,**不给 size**
// (3.8/3.9 都是这样)。移动端走内核后端扫描时,拿不到真实体积就用 -1 明确表示「未知」。
// 不能退回 0:0 会被当成「真实 0 字节」写进基线,下一轮本端 4MB 文件 vs 基线 0 字节
// 就被判成「本地改过」→ 推;推完基线变真实值,远端扫描又是 0 → 「远端改过」→ 拉,
// 如此反复来回推拉。凡是要用 size 的地方必须先过 sizeKnown()。
const SIZE_UNKNOWN = -1;
function sizeKnown(n: unknown): n is number {
    return typeof n === "number" && Number.isFinite(n) && n >= 0;
}
function sizeLabel(n: unknown): string {
    return sizeKnown(n) ? `${(n / 1024).toFixed(1)}KB` : "体积未知";
}
// 隧道分块大小:照 Syncthing 的做法按文件大小自适应(128KiB / 512KiB / 1MiB)。
// 小文件配小块,单帧(含 base64)不超过 ~700KB —— 1.4MB 的单帧会让渲染进程
// 在处理 self-HTTP 大包时整页卡死(实测),小块则稳定。
const TUNNEL_BLOCK_MIN = 128 * 1024;
const TUNNEL_BLOCK_MID = 512 * 1024;
const TUNNEL_BLOCK_BYTES = 1024 * 1024;
/** Syncthing 式块长:≤16MiB 用 128KiB,≤128MiB 用 512KiB,再大用 1MiB */
function tunnelBlockSize(size: number): number {
    if (size <= 16 * 1024 * 1024) return TUNNEL_BLOCK_MIN;
    if (size <= 128 * 1024 * 1024) return TUNNEL_BLOCK_MID;
    return TUNNEL_BLOCK_BYTES;
}
const MOBILE_MAX_FILE_MB_DEFAULT = 20;
const MOBILE_MAX_FILE_MB_CHOICES = [20, 50, 100];
// 大文件分片大小:base64 后约 5.4MB/请求,断点续传的最小单位
const CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * 解析分片读取查询参数（参考 Syncthing 6be1ff848 "handle zero-size requests"）：
 * - 显式 length=0 必须保留为 0（零字节请求是合法 no-op，供断点/空块调用方确认状态），
 *   不能再用 `Number(x) || CHUNK_BYTES` 回退成整块读取；
 * - 缺省/空串才使用默认长度；负数、小数、非数字、超安全整数直接判非法，由调用方返回 400。
 */
export function parseLanSyncReadOffset(raw: string | null | undefined): number | null {
    if (raw === null || raw === undefined) return 0;
    const s = String(raw).trim();
    if (!s) return 0;
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
}

export function parseLanSyncReadLength(raw: string | null | undefined, fallback = CHUNK_BYTES, max = CHUNK_BYTES): number | null {
    const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : CHUNK_BYTES;
    const fb = Number.isFinite(fallback) && fallback >= 0 ? Math.min(cap, Math.floor(fallback)) : cap;
    if (raw === null || raw === undefined) return fb;
    const s = String(raw).trim();
    if (!s) return fb;
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    if (!Number.isSafeInteger(n)) return null;
    return Math.min(cap, n);
}

/**
 * 构造协议参数错误（参考 Syncthing ab8dcf844：对端坏数据转协议错误而不是 500/静默回退）。
 * 携带 code/status 供 HTTP 与 agent WebSocket 回传后统一映射为 400。
 */
export function lanSyncProtocolError(message: string, status = 400): Error {
    const err: any = new Error(message);
    err.name = "LanSyncProtocolError";
    err.code = "LAN_PROTOCOL_ERROR";
    err.status = status;
    return err;
}

/** 严格解析非负整数；拒绝 Number(x)||0 把 "abc"/""/null 静默当 0（参考 Syncthing ab8dcf844）。 */
function parseLanSyncStrictUint(raw: unknown): number | null {
    if (typeof raw === "number") {
        return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
    }
    if (typeof raw === "string") {
        const s = raw.trim();
        if (!/^\d+$/.test(s)) return null;
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : null;
    }
    return null;
}

/** 隧道分块写入文件大小：必须为正安全整数且不超过隧道上限；缺省/0/负数/小数/非数字一律拒绝。 */
export function parseLanSyncWriteSize(raw: unknown, max = AGENT_TUNNEL_MAX_FILE_BYTES): number | null {
    const n = parseLanSyncStrictUint(raw);
    if (n === null || n <= 0) return null;
    const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : AGENT_TUNNEL_MAX_FILE_BYTES;
    return n <= cap ? n : null;
}

/** 隧道分块偏移：必须显式提供非负安全整数，不再对非法值回退为 0。 */
export function parseLanSyncWriteOffset(raw: unknown): number | null {
    return parseLanSyncStrictUint(raw);
}

/** 隧道写文件 mtime：缺省为 0，否则须为非负有限毫秒数（允许 stat 的小数毫秒，统一向下取整）。 */
export function parseLanSyncWriteMtime(raw: unknown): number | null {
    if (raw === undefined || raw === null || raw === "") return 0;
    if (typeof raw === "number") {
        return Number.isFinite(raw) && raw >= 0 && raw <= 8640000000000000 ? Math.floor(raw) : null;
    }
    if (typeof raw === "string") {
        const s = raw.trim();
        if (!s) return 0;
        if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
        const n = Number(s);
        return Number.isFinite(n) && n >= 0 && n <= 8640000000000000 ? Math.floor(n) : null;
    }
    return null;
}

/** 严格标准 Base64（带完整 = 填充）；拒绝换行、非法字符与缺失填充。 */
export function isLanSyncStrictBase64(raw: unknown): raw is string {
    return typeof raw === "string" && raw.length % 4 === 0
        && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw);
}

/**
 * 统一规范化 HTTP 分块写入请求体并做参数边界校验（参考 Syncthing ab8dcf844 / f1d631d66）。
 * 校验失败抛 lanSyncProtocolError，由路由映射为 400，不再把坏参数转发给 agent 触发 502。
 */
export function normalizeLanTunnelWriteRequest(op: string, body: any): Record<string, unknown> {
    const pathRaw = body?.path;
    if (typeof pathRaw !== "string" || !pathRaw.trim()) throw lanSyncProtocolError("写入路径参数无效");
    const rel = pathRaw;
    const mtimeMs = parseLanSyncWriteMtime(body?.mtimeMs);
    if (mtimeMs === null) throw lanSyncProtocolError("修改时间参数无效");
    if (op === "writeBegin" || op === "writeFinish") {
        const size = parseLanSyncWriteSize(body?.size);
        if (size === null) {
            const n = Number(body?.size);
            if (Number.isFinite(n) && n > AGENT_TUNNEL_MAX_FILE_BYTES) {
                throw lanSyncProtocolError(`文件超过隧道上限 ${Math.round(AGENT_TUNNEL_MAX_FILE_BYTES / 1024 / 1024)}MB`);
            }
            throw lanSyncProtocolError("文件大小无效");
        }
        const out: Record<string, unknown> = {rel, mtimeMs, size};
        if (op === "writeFinish" && body?.permissions !== undefined) {
            const parsed = parseLanOptionalPermissions(body.permissions, false);
            if (!parsed.ok || parsed.value === undefined) throw lanSyncProtocolError("权限位参数无效");
            out.permissions = parsed.value;
        }
        return out;
    }
    if (op === "writeBlock") {
        const offset = parseLanSyncWriteOffset(body?.offset);
        if (offset === null) throw lanSyncProtocolError("分块偏移无效");
        const declaredHash = typeof body?.hash === "string" ? body.hash.trim() : String(body?.hash ?? "").trim();
        const normalizedHash = normalizeLanBlockHash(declaredHash);
        if (!normalizedHash) {
            throw lanSyncProtocolError(lanBlockHashErrorMessage(declaredHash ? "format" : "missing", offset));
        }
        if (typeof body?.data !== "string" || !isLanSyncStrictBase64(body.data)) {
            throw lanSyncProtocolError("分块数据无效");
        }
        return {rel, mtimeMs, offset, dataBase64: body.data, hash: normalizedHash};
    }
    if (op === "writeAbort") return {rel, mtimeMs};
    throw lanSyncProtocolError("不支持的写入操作");
}

/** 计算服务端实际要读取的窗口；ranged=false 保持旧版整文件读取语义。 */
export function planLanSyncReadRange(input: {
    ranged: boolean;
    offsetRaw: string | null | undefined;
    lengthRaw: string | null | undefined;
    fileSize: number;
    maxLength?: number;
}): {offset: number; length: number; eof: boolean} | null {
    const size = Math.max(0, Math.floor(Number(input.fileSize) || 0));
    if (!input.ranged) return {offset: 0, length: size, eof: true};
    const cap = input.maxLength && Number.isFinite(input.maxLength) && input.maxLength > 0
        ? Math.floor(input.maxLength)
        : CHUNK_BYTES;
    const off = parseLanSyncReadOffset(input.offsetRaw);
    const len = parseLanSyncReadLength(input.lengthRaw, cap, cap);
    if (off === null || len === null) return null;
    const offset = Math.min(off, size);
    const length = Math.min(len, size - offset);
    return {offset, length, eof: offset + length >= size};
}

/** 读/写窗口统一钳制：空窗口（含 length=0）返回 start=end 且不触发任何读取。 */
export function clampLanSyncRangeWindow(offset: number, length: number, total: number): {start: number; end: number; length: number} {
    const size = Math.max(0, Math.floor(Number(total) || 0));
    const start = Math.max(0, Math.min(Math.floor(Number(offset) || 0), size));
    const want = Math.max(0, Math.floor(Number(length) || 0));
    const end = Math.min(size, start + want);
    return {start, end, length: Math.max(0, end - start)};
}
// 旧版对端(不支持 offset 分片)单次整文件读取的上限;超过则明确要求升级
const LEGACY_READ_LIMIT = 64 * 1024 * 1024;
// 请求体上限:兼容旧版整文件上传(最大 64MB → base64 约 85MB)
const MAX_BODY_BYTES = 96 * 1024 * 1024;
// 冲突副本要在内存里整读两侧内容,超过这个大小不自动处理,避免把大文件读爆
const CONFLICT_MAX_INLINE = 64 * 1024 * 1024;
// 目录递归扫描的文件数上限(防失控);共享根是整盘同步目录时可能接近 10 万文件，留足余量
const MAX_SCAN_FILES = 200000;

export interface LanSyncTask {
    id: string;             // 本机唯一;服务端把每个任务的 localRoot 作为共享根按 id 暴露
    name: string;
    /** 任务分组标签（参考 Syncthing FolderConfiguration.Group；可选，仅用于分组展示与诊断） */
    group?: string;
    /** 共用本端目录(旧字段;平台专属字段为空时作为回退) */
    localRoot?: string;
    /** 桌面端本端目录:内核路径 /data/... 或系统绝对路径(如 E:\Notes) */
    localRootDesktop?: string;
    /** 移动端本端目录:必须是工作空间内核路径(如 /data/notes、/external) */
    localRootMobile?: string;
    remoteUrl: string;      // 对端 http://host:port(服务端 = 对端桌面端)
    remoteRootId: string;   // 对端共享根 id(ping 返回的 roots)
    remoteToken: string;    // 对端令牌(空 = 用本端令牌)
    direction: "both" | "push" | "pull";
    includeRules: string;   // 白名单正则,每行一条(相对路径,/ 分隔;空 = 全部包含)
    excludeRules: string;   // 黑名单正则,每行一条(命中即排除,优先于白名单)
    /** 自动同步间隔(分钟;0/空 = 关闭) */
    autoMinutes?: number;
    /** 实时同步开启时是否监听本机目录变化（参考 Syncthing FSWatcherEnabled；默认开启；关闭后仍接收对端实时通知，本机改动靠自动/定时重扫发现） */
    fsWatcherEnabled?: boolean;
    /** 本机文件变化后自动同步(桌面端 fs.watch;移动端不生效) */
    liveSync?: boolean;
    /** 本任务单文件上限(空 = 默认:桌面端不限 / 移动端按设置 20/50/100MB) */
    maxFileBytes?: number;
    /** 引用的同步内容配置 id；空 = 用全局默认配置 */
    scopeId?: string;
    /** 显式允许本任务同步桌面端默认忽略路径(如 data/external);仅本任务生效 */
    allowIgnoredPath?: boolean;
    /**
     * 跳过云盘未下载的占位文件（如百度同步盘未下载文件、OneDrive 仅在线文件）：
     * 本端扫描与共享根清单不读取/不上传，也不因对端存在而拉取覆盖；保留基线，待本机下载后再正常同步。
     * 仅 Windows 桌面端本机目录生效（按 FILE_ATTRIBUTE_OFFLINE / RECALL_ON_OPEN / RECALL_ON_DATA_ACCESS 识别）。
     */
    skipCloudPlaceholders?: boolean;
    /**
     * 新建目录与拉取文件沿用父目录属主（参考 Syncthing FolderConfiguration.CopyOwnershipFromParent）。
     * 仅桌面原生 Linux/macOS 生效：创建缺失父目录时自顶向下逐级 chown 成父目录 uid/gid；
     * 落盘文件在应用权限位后再尽量对齐父目录属主。Windows、移动端或权限不足时忽略，不阻断同步。
     */
    copyOwnershipFromParent?: boolean;
    /** 链路加密(AES-256-GCM,密钥由对端令牌派生);两端都需为 0.6.20+ */
    encrypt?: boolean;
    /**
     * 跟随删除:对端删了本端还没改过的文件,本端也移入插件回收站(可恢复),
     * 不再只报告等人确认。默认关闭;桌面端/移动端各自保存本机目录,该开关随任务同步。
     */
    mirrorDeletes?: boolean;
    /**
     * 忽略其他端删除：对端删除文件/文件夹时不在本端跟随删除，而是标记该路径
     * 「对端已删除」，后续同步保留本端文件且不自动回传；对端重新创建该文件后
     * 自动清除标记并恢复正常比较/冲突流程。标记可在管理面板强制同步或清除。
     */
    ignoreRemoteDeletes?: boolean;
    /**
     * 忽略其他端删除（参考 Syncthing FolderConfiguration.IgnoreDelete）：对端发来的删除更新
     * 直接忽略，本端文件保持原样并保留基线；本端修改后仍会正常推送重建对端文件，
     * 本端删除也仍会传播到对端。与 ignoreRemoteDeletes 的区别是不写「对端已删除」标记、不阻断回传。
     */
    ignoreDeletes?: boolean;
    /**
     * 实时协作:打开该任务范围内的 Markdown/文本文件时接入 CRDT 文本合并，
     * 两端可同时编辑同一篇笔记，操作经 /api/lan-sync/collab/* 增量同步。
     */
    collab?: boolean;
    /** 实时协作轮询间隔毫秒（空 = 默认 800ms，范围 200~10000） */
    collabPollMs?: number;
    // ===== Syncthing 兼容高级能力（缺省值均保持旧行为，避免升级后改变既有任务） =====
    /** 黑名单规则语法：regex（默认，逐行正则）或 glob（Syncthing .stignore 风格） */
    ignoreSyntax?: "regex" | "glob";
    /** 文件传输顺序（默认沿用既有顺序） */
    transferOrder?: "default" | "alphabetic" | "smallest" | "largest" | "oldest" | "newest" | "random";
    /** 本端发送压缩（参考 Syncthing DeviceConfiguration.Compression）：未设置跟随连接方式，never=关闭，metadata=仅元数据，always=全部数据（含文件内容与响应） */
    compression?: LanCompressionMode;
    /** 文件版本保留：none（默认）/ simple / staggered / trashcan / external（外部命令，仅桌面端本机目录） */
    versioningType?: "none" | "simple" | "staggered" | "trashcan" | "external";
    /** 版本归档目录（参考 Syncthing FSPath；相对任务根，默认 .lansync-versions，如 history/versions；扫描与同步始终排除） */
    versionDir?: string;
    /** external：归档命令模板，%FILE_PATH% / %FOLDER_PATH% / %RELATIVE_PATH% 占位符；命令需把原文件移走或删除 */
    versionCommand?: string;
    /** external：传给归档命令的额外环境变量（每行 KEY=VALUE；参考 Syncthing Android PREF_ENVIRONMENT_VARIABLES） */
    versionEnv?: string;
    /** 文件复制方式（参考 Syncthing CopyRangeMethod）：standard=标准复制（默认）；all=优先写时复制 reflink，失败自动回退 */
    copyRangeMethod?: "standard" | "all";
    /** 允许访问的远端网段（IP/CIDR，逗号或换行分隔；参考 Syncthing DeviceConfiguration AllowedNetworks；留空不限） */
    allowedRemoteNets?: string;
    /** simple：每个文件最多保留几份（默认 5） */
    versionKeep?: number;
    /** simple / trashcan：超过多少天的旧版本自动清理（0 = 不按天清理） */
    versionCleanoutDays?: number;
    /** staggered：最长保留天数（默认 365） */
    versionMaxAgeDays?: number;
    /** 所有版本目录总大小上限 MiB（0/空 = 不限；0.6.616 支持最多 6 位小数，如 0.5/1.25，按字节四舍五入） */
    versionMaxSizeMb?: number;
    /** 同一路径最多保留的冲突副本数（空 = 默认 10；0 = 不限） */
    maxConflicts?: number;
    /** 发送/接收限速 KB/s（留空跟随设置页全局限速；填 0 = 本任务不限；正数 = 覆盖全局） */
    maxSendKbps?: number;
    maxRecvKbps?: number;
    /** 扫描进度刷新间隔秒（参考 Syncthing ScanProgressIntervalS；空/0 = 默认 0.3 秒） */
    scanProgressIntervalSec?: number;
    /** 拉取写盘前要求的最小磁盘剩余空间：MiB 数字或百分比字符串（如 256 / "1%"；空 = 默认 256MB） */
    minDiskFreeMb?: number | string;
    /** 单轮最大并发传输/写入数（空 = 默认：推送 6 / 拉取 4；1~256，参考 Syncthing maxConcurrentWritesLimit） */
    maxConcurrentWrites?: number;
    /** 拉取待写入内存预算 KiB（参考 Syncthing PullerMaxPendingKiB；空/0 = 默认 32768，最小 16384） */
    maxPendingKiB?: number;
    /** 修改时间容差秒：缺哈希时 |mtime 差| ≤ 容差视为未变化（空 = 0） */
    modTimeWindowSec?: number;
    /** 实时同步本机变化/共享根监听防抖秒数（客户端空 = 3.5；共享根空 = 1.2） */
    watcherDelaySec?: number;
    /** 实时同步监听事件持续不断时的最长等待秒数（客户端与共享根监听共用；空 = 按 Syncthing 自动公式；最小为防抖秒数） */
    fsWatcherTimeoutSec?: number;
    /** 文件夹标记目录名（空/默认 .stfolder；参考 Syncthing MarkerName；扫描与同步时排除） */
    markerName?: string;
    /** 关闭写盘后的 fsync（默认开启；关闭可提速，但断电/崩溃时可能丢最近写入；参考 Syncthing DisableFsync） */
    disableFsync?: boolean;
    /** 假定本机文件系统大小写敏感，关闭大小写冲突检测（默认关闭；Windows/macOS 自动检测仅大小写不同的同名路径） */
    caseSensitiveFS?: boolean;
    /** 将 Windows junction（目录联接）视作普通目录扫描（参考 Syncthing JunctionsAsDirs；默认跳过） */
    junctionsAsDirs?: boolean;
    /** 自动规范化非 NFC/NFD 文件名并改本机磁盘名（参考 Syncthing AutoNormalize；默认开启；规范化后同名已存在时跳过该非规范条目） */
    autoNormalize?: boolean;
    /** 连续失败后的重试退避基数秒（空/0 = 默认 1 秒；每次失败翻倍，上限 60 倍，参考 Syncthing PullerPauseS） */
    pullPauseSec?: number;
    /** 对端变更聚合延迟秒（参考 Syncthing PullerDelayS）：收到对端版本通知后等待该秒数再拉取，期间多次变更合并成一轮；0 = 立即（仍走下一事件循环合并同一批通知）；默认 1 */
    pullDelaySec?: number;
    /** 定时全量重扫间隔秒（参考 Syncthing RescanIntervalS；空/0 = 关闭，正数启用；下一次间隔带 75%~125% 随机抖动） */
    rescanIntervalSec?: number;
    /** 扫描时清理超过该小时数的断点/临时文件（.lansync-part-* / .lansync-upload-*；默认 24；0 = 扫描时立即清理；参考 Syncthing KeepTemporariesH） */
    keepTemporariesHours?: number;
    /** 版本归档清理检查间隔分钟（0/空 = 每次同步后清理；>0 = 距上次清理超过该分钟数才清理，参考 Syncthing CleanupIntervalS） */
    versionCleanupIntervalMin?: number;
    /** 同步完成后执行本端 .stfolder 目录下的 *.sh 脚本（参数 sync_complete，工作目录为任务根；参考 Syncthing Android 文件夹完成脚本） */
    syncCompleteScript?: boolean;
    /** 持久暂停：自动/实时同步跳过该任务（手动「立即同步」仍可运行） */
    paused?: boolean;
    // ===== 同步运行条件（参考 Syncthing Android；空/默认均放行，手动同步不受限） =====
    /** 仅允许非计费网络（Wi‑Fi/有线）；true 时禁用移动数据/计费 Wi‑Fi/漫游 */
    syncWifiOnly?: boolean;
    /** 是否允许移动数据（仅 syncWifiOnly=true 时生效；默认允许） */
    syncAllowMobileData?: boolean;
    /** 是否允许计费 Wi‑Fi（仅 syncWifiOnly=true 时生效；默认允许） */
    syncAllowMeteredWifi?: boolean;
    /** 是否允许漫游网络（默认允许） */
    syncAllowRoaming?: boolean;
    /** 指定 Wi‑Fi SSID 白名单（逗号/换行分隔；空 = 不限制） */
    syncWifiWhitelist?: string;
    /** 是否启用 SSID 白名单（参考 Syncthing Android PREF_USE_WIFI_SSID_WHITELIST；默认开启，白名单为空时不限制） */
    syncUseWifiWhitelist?: boolean;
    /** 仅充电时自动/实时同步 */
    chargingOnly?: boolean;
    /** 仅电池供电时自动/实时同步（未充电；参考 Syncthing Android 电源条件） */
    batteryOnly?: boolean;
    /** 自动/实时同步所需最低电量百分比（0 = 不限；仅电池供电时生效） */
    minBatteryPct?: number;
    /** 系统处于省电模式时跳过自动/实时同步（参考 Syncthing Android respect_battery_saving；默认关） */
    respectBatterySaving?: boolean;
    /** 系统总同步开关关闭时跳过自动/实时同步（参考 Syncthing Android respect_master_sync；默认关） */
    respectMasterSync?: boolean;
    /** 离线/飞行模式时允许按其它条件尝试同步（参考 Syncthing Android run_in_flight_mode；默认关） */
    allowFlightMode?: boolean;
    /** 定时运行窗口开关：等待睡眠间隔后开放一段运行时长，窗口结束后继续等待（参考 Syncthing Android run_on_time_schedule） */
    runOnTimeSchedule?: boolean;
    /** 每个定时运行窗口持续分钟数（默认 5） */
    syncDurationMin?: number;
    /** 两个定时运行窗口之间的睡眠间隔分钟数（默认 60） */
    sleepIntervalMin?: number;
    /** 距上次同步至少间隔多少分钟才允许自动/实时触发（0 = 不限） */
    scheduleIntervalMin?: number;
    lastSyncTs?: number;
}

export interface LanSyncVersionEntry {
    /** 版本文件相对任务根的路径（.lansync-versions/...） */
    archiveRel: string;
    /** 原始文件相对路径 */
    rel: string;
    size: number;
    /** 归档时间（毫秒时间戳） */
    archivedAt: number;
    /** 原文件修改时间 */
    mtimeMs?: number;
    /** 保留版本类型 */
    kind: "simple" | "staggered" | "trashcan";
}

export type SyncPlanKind = "push" | "pull" | "deleteRemote" | "remoteDeleted" | "conflict" | "skip";
export type SyncPlanChoice = "keepLocal" | "keepRemote" | "skip" | "deleteLocal" | "keepBoth";
/** 被批量删除保护拦下的推断删除项（等待用户确认）。 */
export interface LanHeldDeletion {
    path: string;
    direction: "deleteRemote" | "deleteLocal";
    reason: string;
}

/** 单个路径的同步计划项(面板的计划预览/逐项处理用) */
export interface SyncPlanItem {
    path: string;
    kind: SyncPlanKind;
    size?: number;
    remoteSize?: number;
    reason?: string;
    /** 用户选择;缺省按引擎安全默认策略 */
    choice?: SyncPlanChoice;
}

/** 一轮同步的文件夹摘要（参考 Syncthing FolderSummary：本地/对端/待处理/已同步的文件数与字节数）。 */
export interface LanSyncSummaryStats {
    localFiles: number;
    localBytes: number;
    remoteFiles: number;
    remoteBytes: number;
    /** 计划中需要上传/下载/删除/冲突/跳过的文件数（非 0 表示两侧尚未完全一致） */
    needFiles: number;
    needBytes: number;
    /** 扫描范围内无需动作、两侧已同步的文件数 */
    inSyncFiles: number;
    inSyncBytes: number;
    /** 生效的黑名单（忽略规则）条数（参考 FolderSummary.IgnorePatterns） */
    ignoreRules: number;
    /** 无效文件名（Windows 不兼容/换名被跳过）：不计入需处理/已同步，单独统计（参考 Syncthing FolderSummary.InvalidFiles / ed38528d7） */
    invalidFiles: number;
    invalidBytes: number;
    /** 仅拉取（Receive Only）本机未回传的变更数量/字节（参考 Syncthing FolderSummary.ReceiveOnlyChangedFiles/Bytes） */
    receiveOnlyChangedFiles: number;
    receiveOnlyChangedDeletes: number;
    receiveOnlyChangedBytes: number;
    /** 文件夹完成度百分比（0–100，向下取整；参考 Syncthing FolderCompletion / Android LocalCompletion） */
    completion: number;
    /** 对端完成度的还需文件数/字节数（参考 Syncthing /rest/db/completion?device= 与 Android RemoteCompletionInfo） */
    remoteNeedFiles?: number;
    remoteNeedBytes?: number;
    /** 对端完成度百分比（0–100，向下取整）；旧历史记录无此字段时省略 */
    remoteCompletion?: number;
}

/** 对端还需从本端拉取/删除的路径（纯函数；供摘要统计与测试复用）。
 *  - push / deleteRemote：未在 donePaths 中即计入（预览时全部计入）；
 *  - conflict：仅 keepRemote 视为对端已有最新内容，其余计入；
 *  - skip：本机有文件且对端缺失或大小/哈希/mtime 不同才计入（只拉取保护、忽略对端删除、无效文件名等不计）；
 *  - pull / remoteDeleted：对端已有或已删除，不计入。 */
export function collectLanRemotePlannedPaths(input: {
    plannedKinds: Iterable<[string, SyncPlanKind]> | Map<string, SyncPlanKind> | Record<string, SyncPlanKind>;
    planChoices?: Map<string, SyncPlanChoice> | Record<string, SyncPlanChoice>;
    local: Record<string, {size?: number; mtimeMs?: number; hash?: string}>;
    remote: Record<string, {size?: number; mtimeMs?: number; hash?: string}>;
    invalidPaths?: Iterable<string>;
    ignoredPaths?: Iterable<string>;
    donePaths?: Iterable<string>;
    preview?: boolean;
}): string[] {
    const invalid = new Set<string>(input.invalidPaths || []);
    const ignored = new Set<string>(input.ignoredPaths || []);
    const done = input.preview ? new Set<string>() : new Set<string>(input.donePaths || []);
    const choices = input.planChoices instanceof Map
        ? input.planChoices
        : new Map<string, SyncPlanChoice>(Object.entries(input.planChoices || {}));
    const entries: Array<[string, SyncPlanKind]> = input.plannedKinds instanceof Map
        ? Array.from(input.plannedKinds.entries())
        : Symbol.iterator in Object(input.plannedKinds)
            ? Array.from(input.plannedKinds as Iterable<[string, SyncPlanKind]>)
            : Object.entries(input.plannedKinds as Record<string, SyncPlanKind>);
    const differs = (rel: string): boolean => {
        const l = input.local[rel];
        const r = input.remote[rel];
        if (!l) return false;
        if (!r) return true;
        const ls = Number(l.size) || 0;
        const rs = Number(r.size) || 0;
        if (ls !== rs) return true;
        if (l.hash && r.hash) return l.hash !== r.hash;
        return Math.abs((Number(l.mtimeMs) || 0) - (Number(r.mtimeMs) || 0)) > 1000;
    };
    const out: string[] = [];
    for (const [rel, kind] of entries) {
        if (invalid.has(rel) || ignored.has(rel)) continue;
        if (kind === "pull" || kind === "remoteDeleted") continue;
        if (kind === "push" || kind === "deleteRemote") {
            if (!done.has(rel)) out.push(rel);
            continue;
        }
        if (kind === "conflict") {
            const choice = choices.get(rel);
            if (choice !== "keepRemote" && choice !== "deleteLocal" && !done.has(rel)) out.push(rel);
            continue;
        }
        if (kind === "skip") {
            if (differs(rel)) out.push(rel);
        }
    }
    return out;
}

/** 计算文件夹完成度百分比（参考 Syncthing FolderCompletion.setCompletionPct / Android LocalCompletion）：
 *  空全局（0 字节）或无待处理字节时视为 100%；仅剩待处理项且没有字节可算时按 Syncthing 的 95% 处理。 */
export function lanSyncCompletionPercent(globalBytes: number, needBytes: number, needItems = 0): number {
    const global = Math.max(0, Number(globalBytes) || 0);
    const need = Math.max(0, Number(needBytes) || 0);
    if (global <= 0) return 100;
    if (need <= 0) return needItems > 0 ? 95 : 100;
    if (need > global) return 0;
    return Math.max(0, Math.min(100, Math.floor(((global - need) / global) * 100)));
}

/** 按扫描结果与最终计划生成文件夹摘要（参考 Syncthing FolderSummary；纯函数便于诊断/测试复用）。
 *  invalidPaths 为被判定为无效文件名（如 Windows 不兼容）的路径：它们不是可同步项，不计入 need/inSync。
 *  receiveOnlyPaths 为仅拉取模式本机未回传的修改/新增/删除路径（参考 FolderSummary.ReceiveOnlyChanged*）。 */
export function computeLanSyncSummaryStats(
    local: Record<string, {size?: number}>,
    remote: Record<string, {size?: number}>,
    plannedPaths: Iterable<string>,
    ignoreRules = 0,
    invalidPaths?: Iterable<string>,
    receiveOnlyPaths?: Iterable<string>,
    receiveOnlyDeletedPaths?: Iterable<string>,
    remotePlannedPaths?: Iterable<string>,
): LanSyncSummaryStats {
    const planned = new Set<string>();
    for (const rel of plannedPaths) planned.add(rel);
    const invalidSet = new Set<string>();
    for (const rel of invalidPaths || []) invalidSet.add(rel);
    const allRels = new Set<string>([...Object.keys(local), ...Object.keys(remote)]);
    const knownSize = (st?: {size?: number}): number => {
        const n = Number(st?.size);
        return Number.isFinite(n) && n > 0 ? n : 0;
    };
    let localBytes = 0;
    for (const st of Object.values(local)) localBytes += knownSize(st);
    let remoteBytes = 0;
    for (const st of Object.values(remote)) remoteBytes += knownSize(st);
    let needFiles = 0;
    let needBytes = 0;
    let inSyncFiles = 0;
    let inSyncBytes = 0;
    let invalidFiles = 0;
    let invalidBytes = 0;
    for (const rel of allRels) {
        const size = Math.max(knownSize(local[rel]), knownSize(remote[rel]));
        if (invalidSet.has(rel)) {
            invalidFiles++;
            invalidBytes += size;
            continue;
        }
        if (planned.has(rel)) {
            needFiles++;
            needBytes += size;
        } else {
            inSyncFiles++;
            inSyncBytes += size;
        }
    }
    let receiveOnlyChangedFiles = 0;
    let receiveOnlyChangedBytes = 0;
    const receiveOnlyValid = new Set<string>();
    for (const rel of new Set<string>(receiveOnlyPaths || [])) {
        if (!allRels.has(rel) || invalidSet.has(rel)) continue;
        receiveOnlyValid.add(rel);
        receiveOnlyChangedFiles++;
        receiveOnlyChangedBytes += Math.max(knownSize(local[rel]), knownSize(remote[rel]));
    }
    let receiveOnlyChangedDeletes = 0;
    for (const rel of new Set<string>(receiveOnlyDeletedPaths || [])) {
        if (receiveOnlyValid.has(rel)) receiveOnlyChangedDeletes++;
    }
    let remoteNeedFiles = 0;
    let remoteNeedBytes = 0;
    for (const rel of new Set<string>(remotePlannedPaths || [])) {
        if (!allRels.has(rel) || invalidSet.has(rel)) continue;
        remoteNeedFiles++;
        remoteNeedBytes += Math.max(knownSize(local[rel]), knownSize(remote[rel]));
    }
    const globalBytes = inSyncBytes + needBytes;
    return {
        localFiles: Object.keys(local).length,
        localBytes,
        remoteFiles: Object.keys(remote).length,
        remoteBytes,
        needFiles,
        needBytes,
        inSyncFiles,
        inSyncBytes,
        ignoreRules: Math.max(0, Math.floor(Number(ignoreRules) || 0)),
        invalidFiles,
        invalidBytes,
        receiveOnlyChangedFiles,
        receiveOnlyChangedDeletes,
        receiveOnlyChangedBytes,
        completion: lanSyncCompletionPercent(globalBytes, needBytes, needFiles),
        remoteNeedFiles,
        remoteNeedBytes,
        remoteCompletion: lanSyncCompletionPercent(globalBytes, remoteNeedBytes, remoteNeedFiles),
    };
}

export interface LanSyncReport {
    pushed: string[];
    pulled: string[];
    /** 重命名捷径：本机直接重命名（旧路径 → 新路径），未重新下载内容 */
    renamedLocal?: string[];
    /** 重命名捷径：对端直接重命名（旧路径 → 新路径），未重新上传内容 */
    renamedRemote?: string[];
    deletedRemote: string[];
    remoteDeleted: string[];   // 对端已删除但本地保留,仅报告
    /** 本轮忽略的其他端删除（本端保留并记为对端已删除，不自动回传） */
    ignoredRemoteDeletes?: string[];
    /** 任务开启「忽略对端删除」而跳过的远端删除（本端保留文件与基线；参考 Syncthing IgnoreDelete） */
    ignoredDeletes?: string[];
    deletedLocal: string[];    // 用户确认后删除的本机文件(云端已删)
    conflicts: string[];
    conflictCopies: string[];  // 冲突已留副本("原路径 → 副本路径")
    autoMerged?: string[];     // 非重叠文本自动合并
    skipped: string[];         // 超限/读取失败等
    /** 跳过项的结构化明细:路径与原因分开存,文件名里带括号也不会被拆错 */
    skippedDetail?: Array<{rel: string; reason: string}>;
    plan: SyncPlanItem[];
    cancelled?: boolean;
    /** 有文件只下载了一部分(断点仍在),本轮不能算完整同步;调用方应尽快再跑一次续传 */
    incomplete?: boolean;
    /** 本轮时间片用完提前结束,还有剩余差异;调用方应自动续跑下一轮 */
    partial?: boolean;
    /** 收尾校验:本轮已传文件逐个回查是否真的落地(体积一致) */
    verify?: {checked: number; failed: string[]};
    /** 批量删除保护拦下的推断删除（仅计划报告，等待用户确认后再同步） */
    heldDeletions?: LanHeldDeletion[];
    /** 仅拉取(Receive Only)保护：本机已修改、未回传的路径（参考 Syncthing FlagLocalReceiveOnly） */
    localChanges?: string[];
    /** 仅拉取保护：本机多出、未回传的新增文件 */
    localAdditions?: string[];
    /** 仅拉取保护：本机已删除、未跟随远端删除的路径 */
    localDeletions?: string[];
    /** 对端仍需从本端拉取/删除的路径（参考 Syncthing /rest/db/remoteneed；由最终计划与完成情况推导） */
    remoteNeedPaths?: string[];
    /** 「还原本地更改」(Revert) 实际还原的路径（含覆盖修改/移除本机新增/恢复本机删除） */
    revertedLocal?: string[];
    /** 文件夹摘要统计（参考 Syncthing FolderSummary） */
    stats?: LanSyncSummaryStats;
}

export function emptyLanSyncReport(): LanSyncReport {
    return {pushed: [], pulled: [], renamedLocal: [], renamedRemote: [], deletedRemote: [], remoteDeleted: [], ignoredRemoteDeletes: [], ignoredDeletes: [], deletedLocal: [], conflicts: [], conflictCopies: [], autoMerged: [], skipped: [], skippedDetail: [], plan: [], localChanges: [], localAdditions: [], localDeletions: [], revertedLocal: []};
}

// ===== 失败项（参考 Syncthing Failed Items / PullErrors / ScanErrors） =====
// 每个任务把最后一次同步失败的文件单独持久化到本机运行态：普通同步成功该路径自动消失，
// 仍失败的会保留并累加失败次数；面板可筛选、重试所选/全部或手动移除记录。
// 与基线/墓碑一样放在库外 local-state，不参与官方同步；daemon 与渲染层每次直接读写磁盘。
export const LAN_FAILED_ITEMS_STORE = "lan-sync-failed-items.json";
const LAN_FAILED_ITEMS_VERSION = 1;
const MAX_FAILED_ITEMS_PER_TASK = 5000;

export type LanSyncFailedItemKind = "push" | "pull" | "delete" | "verify" | "scan" | "other";

export interface LanSyncFailedItem {
    taskId: string;
    /** 相对同步根的文件/目录路径（/ 分隔） */
    path: string;
    kind: LanSyncFailedItemKind;
    reason: string;
    firstAt: number;
    lastAt: number;
    attempts: number;
}

export interface LanFailedItemsStore {
    version: number;
    /** taskId → 相对路径 → 失败项 */
    tasks: Record<string, Record<string, LanSyncFailedItem>>;
}

export function normalizeLanFailedItemPath(raw: unknown): string {
    return String(raw || "")
        .replace(/\\/g, "/")
        .replace(/^\.?\//, "")
        .replace(/\/{2,}/g, "/")
        .replace(/\/$/, "")
        .trim();
}

function normalizeLanFailedItemKind(raw: unknown): LanSyncFailedItemKind {
    return raw === "push" || raw === "pull" || raw === "delete" || raw === "verify" || raw === "scan" ? raw : "other";
}

function pruneLanFailedItems(store: LanFailedItemsStore): void {
    for (const [taskId, paths] of Object.entries(store.tasks)) {
        const entries = Object.entries(paths);
        if (!entries.length) {
            delete store.tasks[taskId];
            continue;
        }
        if (entries.length <= MAX_FAILED_ITEMS_PER_TASK) continue;
        entries.sort((a, b) => (b[1]?.lastAt || 0) - (a[1]?.lastAt || 0));
        store.tasks[taskId] = Object.fromEntries(entries.slice(0, MAX_FAILED_ITEMS_PER_TASK));
    }
}

export async function loadLanFailedItemsStore(plugin: PluginWithConfig): Promise<LanFailedItemsStore> {
    const store: LanFailedItemsStore = {version: LAN_FAILED_ITEMS_VERSION, tasks: {}};
    try {
        let raw: any = await loadLocalStateJsonMigrated<any>(plugin, LAN_FAILED_ITEMS_STORE);
        if (typeof raw === "string") {
            try { raw = JSON.parse(raw); } catch { raw = null; }
        }
        if (!raw || typeof raw !== "object" || !raw.tasks || typeof raw.tasks !== "object") return store;
        for (const [taskId, paths] of Object.entries(raw.tasks as Record<string, any>)) {
            if (!taskId || !paths || typeof paths !== "object") continue;
            const out: Record<string, LanSyncFailedItem> = {};
            for (const [rawRel, rawEntry] of Object.entries(paths as Record<string, any>)) {
                const rel = normalizeLanFailedItemPath(rawRel);
                if (!rel || !rawEntry || typeof rawEntry !== "object") continue;
                const lastAt = Number(rawEntry.lastAt ?? rawEntry.at) || 0;
                const firstAt = Number(rawEntry.firstAt) || lastAt;
                const attempts = Math.max(1, Math.floor(Number(rawEntry.attempts) || 1));
                out[rel] = {
                    taskId,
                    path: rel,
                    kind: normalizeLanFailedItemKind(rawEntry.kind),
                    reason: String(rawEntry.reason || "").slice(0, 500),
                    firstAt: firstAt > 0 ? firstAt : lastAt,
                    lastAt: lastAt > 0 ? lastAt : firstAt,
                    attempts,
                };
            }
            if (Object.keys(out).length) store.tasks[taskId] = out;
        }
        pruneLanFailedItems(store);
    } catch {
        // 损坏/不存在都当空存储，不阻断同步
    }
    return store;
}

export async function saveLanFailedItemsStore(plugin: PluginWithConfig, store: LanFailedItemsStore): Promise<void> {
    pruneLanFailedItems(store);
    await saveLocalStateJson(LAN_FAILED_ITEMS_STORE, {
        version: LAN_FAILED_ITEMS_VERSION,
        tasks: store.tasks,
    });
}

export async function listLanFailedItems(plugin: PluginWithConfig, taskId?: string): Promise<LanSyncFailedItem[]> {
    const store = await loadLanFailedItemsStore(plugin);
    const out: LanSyncFailedItem[] = [];
    for (const [id, paths] of Object.entries(store.tasks)) {
        if (taskId && id !== taskId) continue;
        for (const item of Object.values(paths)) out.push(item);
    }
    return out.sort((a, b) => b.lastAt - a.lastAt || a.path.localeCompare(b.path, "zh-CN"));
}

/** 移除失败项记录：不传 paths 清空整任务；传 paths 只移除这些路径。返回实际移除条数。 */
export async function clearLanFailedItems(plugin: PluginWithConfig, taskId: string, paths?: string[]): Promise<number> {
    const store = await loadLanFailedItemsStore(plugin);
    const map = store.tasks[taskId];
    if (!map) return 0;
    let removed = 0;
    if (!paths) {
        removed = Object.keys(map).length;
        delete store.tasks[taskId];
    } else {
        for (const raw of paths) {
            const rel = normalizeLanFailedItemPath(raw);
            if (rel && map[rel]) {
                delete map[rel];
                removed++;
            }
        }
        if (!Object.keys(map).length) delete store.tasks[taskId];
    }
    if (removed > 0) await saveLanFailedItemsStore(plugin, store);
    return removed;
}

export async function clearAllLanFailedItems(plugin: PluginWithConfig): Promise<number> {
    const store = await loadLanFailedItemsStore(plugin);
    let count = 0;
    for (const paths of Object.values(store.tasks)) count += Object.keys(paths).length;
    if (count > 0) await saveLanFailedItemsStore(plugin, {version: LAN_FAILED_ITEMS_VERSION, tasks: {}});
    return count;
}

/** 从单轮报告里提取「真正失败」的跳过项（容量超限/用户跳过/保护跳过不算失败项）。 */
export function classifyLanSyncFailureReason(reason: unknown): LanSyncFailedItemKind | null {
    const r = String(reason || "").trim();
    if (!r) return null;
    // 自动合并失败会转人工冲突，属于正常冲突处理而不是失败项
    if (/自动合并失败.*转人工冲突/.test(r)) return null;
    if (!/失败/.test(r) && !/无法删除共享文件/.test(r)) return null;
    if (/扫描.*失败|对端扫描失败/.test(r)) return "scan";
    if (/^推送失败|镜像远端.*推送失败/.test(r)) return "push";
    if (/^拉取失败|镜像远端拉取失败/.test(r)) return "pull";
    if (/删除.*失败|无法删除共享文件/.test(r)) return "delete";
    return "other";
}

export interface LanSyncFailedReportItem {
    rel: string;
    kind: LanSyncFailedItemKind;
    reason: string;
}

export function getLanFailedItemsFromReport(report: LanSyncReport | undefined | null): LanSyncFailedReportItem[] {
    const out: LanSyncFailedReportItem[] = [];
    if (!report) return out;
    const index = new Map<string, number>();
    const add = (rawRel: string, kind: LanSyncFailedItemKind, reason: string): void => {
        const rel = normalizeLanFailedItemPath(rawRel);
        if (!rel) return;
        const at = index.get(rel);
        if (at !== undefined) {
            out[at] = {rel, kind, reason};
            return;
        }
        index.set(rel, out.length);
        out.push({rel, kind, reason});
    };
    for (const d of report.skippedDetail || []) {
        const kind = classifyLanSyncFailureReason(d.reason);
        if (kind) add(d.rel, kind, d.reason);
    }
    for (const rel of report.verify?.failed || []) {
        add(rel, "verify", "收尾校验未通过：文件落盘后体积不一致或查不到文件");
    }
    return out;
}

/** 一轮同步报告中的失败项数量（推送/拉取/删除失败与收尾校验未通过，路径去重）。 */
export function countLanSyncReportFailures(report: LanSyncReport | null | undefined): number {
    return getLanFailedItemsFromReport(report).length;
}

/**
 * 一轮同步是否真正成功收尾（参考 Syncthing f57e92c20 pull(): changed == 0 && pullErrNum == 0）：
 * 取消、时间片未跑完（partial）、断点未续完（incomplete），或存在推送/拉取/删除/校验失败项时
 * 都不能标记完成，也不应更新上次成功时间或通知对端「已同步」。
 */
export function isLanSyncReportCompleteSuccess(report: LanSyncReport | null | undefined): boolean {
    if (!report) return false;
    if (report.cancelled || report.partial || report.incomplete) return false;
    return countLanSyncReportFailures(report) === 0;
}

export interface LanSyncCompletionSummary {
    complete: boolean;
    failureCount: number;
    verifyFailed: number;
    incomplete: boolean;
    partial: boolean;
    message: string;
}

/**
 * 统一各端（进程内/daemon/移动端）对一轮同步完成态的文案与成功判定：
 * 校验未通过或存在失败项时不能显示成「同步完成」，断点未续完也不能显示成完成。
 */
export function summarizeLanSyncReportCompletion(
    report: LanSyncReport | null | undefined,
    opts?: {preview?: boolean; paused?: boolean; cancelled?: boolean},
): LanSyncCompletionSummary {
    const r = report || emptyLanSyncReport();
    const verifyFailed = Array.isArray(r.verify?.failed) ? r.verify!.failed.length : 0;
    const failureCount = countLanSyncReportFailures(r);
    const incomplete = r.incomplete === true;
    const partial = r.partial === true;
    const cancelled = opts?.cancelled === true || r.cancelled === true;
    const preview = opts?.preview === true;
    const paused = opts?.paused === true;
    let message: string;
    if (preview) message = "预览完成";
    else if (paused) message = "同步已暂停,可继续";
    else if (cancelled) message = "同步已取消(已完成部分保留)";
    else if (partial) message = `本轮完成 ${r.pushed.length + r.pulled.length} 个文件,自动续跑…`;
    else if (incomplete) message = "同步未完成：部分文件保留断点，待续传";
    else if (verifyFailed > 0) message = `同步未完成：${verifyFailed} 个文件校验未通过`;
    else if (failureCount > 0) message = `同步未完成：${failureCount} 个文件同步失败`;
    else message = "同步完成";
    return {
        complete: !preview && !paused && !cancelled && !partial && !incomplete && failureCount === 0,
        failureCount,
        verifyFailed,
        incomplete,
        partial,
        message,
    };
}

/** 0.6.627 自检：完成态判定（对齐 Syncthing f57e92c20 的 pullErrNum 语义）与统一文案。 */
export function lanSyncCompletion0627ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: string}>} {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail: any = ""): void => {
        checks.push({name, pass: !!pass, detail: typeof detail === "string" ? detail.slice(0, 500) : JSON.stringify(detail).slice(0, 500)});
    };
    const base = (): LanSyncReport => ({...emptyLanSyncReport(), pushed: ["a.txt"]});
    const clean = base();
    add("clean_success", isLanSyncReportCompleteSuccess(clean) === true
        && countLanSyncReportFailures(clean) === 0
        && summarizeLanSyncReportCompletion(clean).message === "同步完成", summarizeLanSyncReportCompletion(clean));

    const verifyFail: LanSyncReport = {...base(), verify: {checked: 2, failed: ["a.txt"]}};
    const verifyInfo = summarizeLanSyncReportCompletion(verifyFail);
    add("verify_failed_not_success", isLanSyncReportCompleteSuccess(verifyFail) === false
        && verifyInfo.complete === false && verifyInfo.failureCount === 1 && verifyInfo.verifyFailed === 1
        && verifyInfo.message.includes("校验未通过") && !verifyInfo.message.startsWith("同步完成"), verifyInfo);

    const pushFail: LanSyncReport = {...base(), skippedDetail: [{rel: "b.txt", reason: "推送失败: disk full"}], skipped: ["b.txt(推送失败: disk full)"]};
    const pushInfo = summarizeLanSyncReportCompletion(pushFail);
    add("push_failed_not_success", isLanSyncReportCompleteSuccess(pushFail) === false
        && pushInfo.failureCount === 1 && pushInfo.verifyFailed === 0
        && pushInfo.message.includes("1 个文件同步失败"), pushInfo);

    const limitSkip: LanSyncReport = {...base(), skippedDetail: [{rel: "big.bin", reason: "超过上限 10MB"}], skipped: ["big.bin(超过上限 10MB)"]};
    add("capacity_skip_still_success", isLanSyncReportCompleteSuccess(limitSkip) === true
        && summarizeLanSyncReportCompletion(limitSkip).failureCount === 0, summarizeLanSyncReportCompletion(limitSkip));

    const partialReport: LanSyncReport = {...base(), partial: true};
    const partialInfo = summarizeLanSyncReportCompletion(partialReport);
    add("partial_not_success", isLanSyncReportCompleteSuccess(partialReport) === false
        && partialInfo.complete === false && partialInfo.message.includes("自动续跑"), partialInfo);

    const incompleteReport: LanSyncReport = {...base(), incomplete: true};
    const incompleteInfo = summarizeLanSyncReportCompletion(incompleteReport);
    add("incomplete_not_success", isLanSyncReportCompleteSuccess(incompleteReport) === false
        && incompleteInfo.incomplete === true && incompleteInfo.message.includes("待续传"), incompleteInfo);

    const cancelledReport: LanSyncReport = {...base(), cancelled: true};
    const pausedInfo = summarizeLanSyncReportCompletion(cancelledReport, {paused: true});
    add("cancelled_paused_not_success", isLanSyncReportCompleteSuccess(cancelledReport) === false
        && summarizeLanSyncReportCompletion(cancelledReport).complete === false
        && pausedInfo.complete === false && pausedInfo.message.includes("已暂停"), pausedInfo);

    const previewInfo = summarizeLanSyncReportCompletion(clean, {preview: true});
    add("preview_not_complete_success", previewInfo.complete === false && previewInfo.message === "预览完成", previewInfo);

    const dedupReport: LanSyncReport = {
        ...base(),
        skippedDetail: [{rel: "a.txt", reason: "推送失败: timeout"}],
        verify: {checked: 1, failed: ["a.txt"]},
    };
    add("failed_items_dedup_by_path", countLanSyncReportFailures(dedupReport) === 1
        && summarizeLanSyncReportCompletion(dedupReport).verifyFailed === 1, summarizeLanSyncReportCompletion(dedupReport));

    return {ok: checks.every(c => c.pass), checks};
}

/**
 * 根据一轮同步报告更新失败项存储（只在正式同步时调用，预览不会写盘）：
 * - 成功推送/拉取/删除/重命名/冲突副本/还原的路径自动清除失败记录；
 * - 本次仍失败（含扫描报错、收尾校验失败）的路径更新原因并累加失败次数；
 * - 完整跑完且非局部/未取消的同步会清除本轮未再出现的旧失败项（相当于 Syncthing 健康检查后清除错误）。
 */
export async function recordLanSyncFailedItems(
    plugin: PluginWithConfig,
    taskId: string,
    report: LanSyncReport,
    opts?: {scanErrors?: Array<{rel: string; reason: string}>; fullSync?: boolean},
): Promise<void> {
    if (!taskId) return;
    const store = await loadLanFailedItemsStore(plugin);
    const hadTask = Object.prototype.hasOwnProperty.call(store.tasks, taskId);
    const map = store.tasks[taskId] || {};
    const now = Date.now();
    let dirty = false;
    const succeeded = new Set<string>();
    const addSucceeded = (raw: unknown): void => {
        const rel = normalizeLanFailedItemPath(raw);
        if (rel) succeeded.add(rel);
    };
    for (const list of [report.pushed, report.pulled, report.renamedLocal || [], report.renamedRemote || [], report.deletedRemote, report.deletedLocal, report.ignoredRemoteDeletes || [], report.autoMerged || [], report.revertedLocal || []]) {
        for (const rel of list) addSucceeded(rel);
    }
    for (const copy of report.conflictCopies || []) {
        const idx = copy.indexOf(" → ");
        if (idx > 0) addSucceeded(copy.slice(0, idx));
    }
    const failures = new Map<string, LanSyncFailedReportItem>();
    for (const item of getLanFailedItemsFromReport(report)) failures.set(item.rel, item);
    for (const se of opts?.scanErrors || []) {
        const rel = normalizeLanFailedItemPath(se.rel);
        if (!rel || failures.has(rel)) continue;
        failures.set(rel, {rel, kind: "scan", reason: String(se.reason || "扫描失败").slice(0, 500)});
    }
    for (const rel of succeeded) {
        if (map[rel]) {
            delete map[rel];
            dirty = true;
        }
    }
    if (opts?.fullSync) {
        for (const rel of Object.keys(map)) {
            if (!failures.has(rel)) {
                delete map[rel];
                dirty = true;
            }
        }
    }
    for (const item of failures.values()) {
        const prev = map[item.rel];
        map[item.rel] = {
            taskId,
            path: item.rel,
            kind: item.kind,
            reason: String(item.reason || "同步失败").slice(0, 500),
            firstAt: prev?.firstAt || now,
            lastAt: now,
            attempts: (prev?.attempts || 0) + 1,
        };
        dirty = true;
    }
    if (Object.keys(map).length) {
        if (!hadTask || dirty) {
            store.tasks[taskId] = map;
            dirty = true;
        }
    } else if (hadTask) {
        delete store.tasks[taskId];
        dirty = true;
    }
    // 正常且此前没有任何失败项时不写盘，避免实时/自动同步每次都碰一次 local-state。
    if (dirty) await saveLanFailedItemsStore(plugin, store);
}

// ===== 批量删除保护：待确认项持久化（库外 local-state） =====
const HELD_DELETIONS_KEY = "lan-sync-held-deletions.json";
interface HeldDeletionRecord {
    at: number;
    localRoot?: string;
    items: LanHeldDeletion[];
}
type HeldDeletionStore = Record<string, HeldDeletionRecord>;

async function readHeldDeletionStore(plugin: PluginWithConfig): Promise<HeldDeletionStore> {
    try {
        const raw = await loadLocalStateJsonMigrated<HeldDeletionStore>(plugin, HELD_DELETIONS_KEY);
        return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
        return {};
    }
}

/** 读取某任务上一次同步被批量删除保护挂起的删除项。 */
export async function loadLanHeldDeletions(plugin: PluginWithConfig, taskId: string): Promise<LanHeldDeletion[]> {
    const store = await readHeldDeletionStore(plugin);
    return Array.isArray(store[taskId]?.items) ? store[taskId].items : [];
}

/** 保存（覆盖）某任务挂起的删除项。 */
export async function saveLanHeldDeletions(plugin: PluginWithConfig, taskId: string, items: LanHeldDeletion[], localRoot?: string): Promise<void> {
    const store = await readHeldDeletionStore(plugin);
    if (!items.length) delete store[taskId];
    else store[taskId] = {at: Date.now(), ...(localRoot ? {localRoot} : {}), items};
    await saveLocalStateJson(HELD_DELETIONS_KEY, store);
}

/** 清除某任务的挂起删除项（确认执行或恢复正常后）。 */
export async function clearLanHeldDeletions(plugin: PluginWithConfig, taskId: string): Promise<void> {
    const store = await readHeldDeletionStore(plugin);
    if (!(taskId in store)) return;
    delete store[taskId];
    await saveLocalStateJson(HELD_DELETIONS_KEY, store);
}

// ===== 任务存取(配置里的 lanSyncTasks JSON 串) =====

export function parseLanSyncTasks(raw: string | undefined): LanSyncTask[] {
    if (!raw) return [];
    let data: any;
    try {
        data = JSON.parse(raw);
    } catch {
        return [];
    }
    // 历史/手工写入的配置可能是「单条对象」或被二次编码的 JSON 串。
    // 旧实现只认数组，这两种形态会让整个任务列表静默变成空：
    // 表现为面板没有任务、手机端 agent 注册的共享根为 []，排查成本极高。
    for (let depth = 0; depth < 3; depth++) {
        if (typeof data === "string") {
            try {
                data = JSON.parse(data);
            } catch {
                return [];
            }
            continue;
        }
        if (data && !Array.isArray(data) && typeof data === "object" && typeof data.id === "string") {
            data = [data];
        }
        break;
    }
    if (!Array.isArray(data)) return [];
    // 配置在两端共用(官方 S3 同步),本端目录允许按平台拆开存;
    // 只要任一字段给了字符串就认为任务有效,具体取值交给 deviceLocalRoot。
    return data.filter((t: any) => t && typeof t.id === "string"
        && (typeof t.localRoot === "string" || typeof t.localRootDesktop === "string" || typeof t.localRootMobile === "string"))
        .map((t: any) => ({
            ...t,
            group: normalizeLanGroupName(t.group),
            excludeRules: t.ignoreSyntax === "glob" ? String(t.excludeRules || "") : effectiveSyncExcludeRules(t.excludeRules),
            ...(t.ignoreSyntax === "glob" ? {ignoreSyntax: "glob" as const} : {}),
            liveSync: t.liveSync !== false,
            fsWatcherEnabled: t.fsWatcherEnabled !== false,
        })) as LanSyncTask[];
}

export function serializeLanSyncTasks(tasks: LanSyncTask[]): string {
    return JSON.stringify(tasks);
}

/** 解析 external 版本器附加环境变量（参考 Syncthing Android PREF_ENVIRONMENT_VARIABLES：每行 KEY=VALUE）。 */
export function parseLanVersionEnv(raw: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of String(raw ?? "").split(/\r?\n/)) {
        let text = line.trim();
        if (!text || text.startsWith("#")) continue;
        if (/^export\s+/i.test(text)) text = text.replace(/^export\s+/i, "");
        const eq = text.indexOf("=");
        if (eq <= 0) continue;
        const key = text.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        let val = text.slice(eq + 1).trim();
        if (val.length >= 2 && ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'")))) {
            val = val.slice(1, -1);
        }
        out[key] = val;
    }
    return out;
}

/** 规范化任务里的外部版本器环境变量文本（去重、去非法行；空 = 不配置）。 */
export function normalizeLanVersionEnv(raw: unknown): string {
    return Object.entries(parseLanVersionEnv(raw)).map(([k, v]) => `${k}=${v}`).join("\n");
}

/** 规范化文件复制方式（参考 Syncthing CopyRangeMethod：默认 standard；all = 写时复制优先、失败回退）。 */
export function normalizeLanCopyRangeMethod(raw: unknown): "standard" | "all" {
    return String(raw ?? "").trim().toLowerCase() === "all" ? "all" : "standard";
}

function lanRemoteHostOf(rawUrl: string): string {
    const text = String(rawUrl || "").trim();
    if (!text) return "";
    try {
        const u = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`);
        return u.hostname.replace(/^\[|\]$/g, "").split("%")[0];
    } catch {
        return "";
    }
}

/**
 * 校验任务允许访问的远端网段（参考 Syncthing DeviceConfiguration AllowedNetworks）。
 * 留空/无远端 URL（设备隧道）放行；主机名按当前 DNS 解析结果逐地址校验，任一地址命中即放行。
 */
export async function assertLanRemoteAllowed(
    task: Pick<LanSyncTask, "remoteUrl" | "remoteRootId" | "allowedRemoteNets">,
    urlOverride?: string,
): Promise<void> {
    const nets = normalizeLanAllowedRemoteNets(task.allowedRemoteNets);
    if (!nets.length) return;
    const url = String(urlOverride || task.remoteUrl || "").trim();
    if (!url) return;
    const host = lanRemoteHostOf(url);
    if (!host) throw new Error("远端地址格式无效，无法校验允许的远端网段");
    let addresses: string[] = [];
    try {
        const dns = reqNode()("dns");
        const list = await dns.promises.lookup(host, {all: true});
        addresses = (Array.isArray(list) ? list : [list]).map((item: any) => String(item?.address || "")).filter(Boolean);
    } catch {
        addresses = [];
    }
    if (!addresses.length && host === "localhost") addresses = ["127.0.0.1", "::1"];
    if (!addresses.length && isLanIpInNets(host, nets)) {
        recordLanVerbose("allowed-net", `远端 ${host} 命中允许网段`, {nets});
        return;
    }
    if (!addresses.length) throw new Error(`无法解析远端主机 ${host}，无法校验允许的远端网段`);
    if (!addresses.some(ip => isLanIpInNets(ip, nets))) {
        throw new Error(`远端地址 ${host}（${addresses.join(", ")}）不在任务允许的远端网段内：${nets.join(", ")}`);
    }
    recordLanVerbose("allowed-net", `远端 ${host} 命中允许网段`, {addresses, nets});
}

export async function saveLanSyncTasks(plugin: PluginWithConfig, tasks: LanSyncTask[]): Promise<void> {
    plugin.config.lanSyncTasks = serializeLanSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
    // 虚拟文档树行末圆点依赖任务范围,任务变化后立即重绘
    window.dispatchEvent(new CustomEvent(SYNC_TASKS_CHANGED_EVENT));
    // 任务增删/换根后,服务端共享根监听也要跟着换
    if (server) watchServerRoots(plugin);
}

/**
 * 全部暂停/继续所有局域网同步任务（参考 Syncthing Web GUI setAllFoldersPause）。
 * 只修改任务的 paused 标记并落盘；运行中的任务暂停由调用方先调用 pauseLanSyncTask，
 * 实时监听随任务变化由调用方重建。返回受影响的任务数量。
 */
export async function setAllLanSyncTasksPaused(plugin: PluginWithConfig, paused: boolean): Promise<{total: number; changed: number; pausedCount: number; paused: boolean}> {
    const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
    let changed = 0;
    let pausedCount = 0;
    const next = tasks.map(task => {
        const wasPaused = task.paused === true;
        if (wasPaused !== paused) changed++;
        if (paused) pausedCount++;
        if (paused) return {...task, paused: true};
        if (!wasPaused) return task;
        const copy = {...task};
        delete copy.paused;
        return copy;
    });
    if (changed > 0) await saveLanSyncTasks(plugin, next);
    return {total: next.length, changed, pausedCount, paused};
}

// ===== 独立共享根(不与同步任务绑定) =====

export type {LanSharedRoot};

export function listLanSharedRoots(plugin?: PluginWithConfig): LanSharedRoot[] {
    const p = plugin || (window as any).syfePlugin;
    return parseLanSharedRoots(p?.config?.lanSyncSharedRoots);
}

export async function saveLanSharedRoots(plugin: PluginWithConfig, roots: LanSharedRoot[]): Promise<void> {
    plugin.config.lanSyncSharedRoots = serializeLanSharedRoots(roots);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
    // 共享根增删后立即重挂 fs.watch;HTTP ping 是动态读 serverRoots,无需重启服务
    if (server) watchServerRoots(plugin);
    window.dispatchEvent(new CustomEvent(SYNC_TASKS_CHANGED_EVENT));
}

/** 设置页/共享根对话框保存后手动刷新监听(服务未启动时也安全) */
export function refreshLanSyncRootWatchers(plugin: PluginWithConfig): void {
    watchServerRoots(plugin);
}

// ===== 规则匹配(白/黑名单:普通路径前缀或 /正则/flags,每行一条,匹配相对路径) =====

/** 相对路径是否通过任务的规则(黑名单优先;白名单空 = 全部包含)。 */
export function relPathAllowed(task: {includeRules: string; excludeRules: string; localRoot?: string; localRootDesktop?: string; localRootMobile?: string; allowIgnoredPath?: boolean; ignoreSyntax?: "regex" | "glob"; markerName?: string; versionDir?: string}, rel: string): boolean {
    const norm = rel.replace(/\\/g, "/");
    // 内核内部目录(.siyuan:回收站/快照/索引)绝不同步 —— 远端列表若含它们,
    // 不拦会把内核内部文件当"对端新文件"拉到本地 .siyuan,污染内核数据
    if (isLanSyncInternalRel(norm)) return false;
    // 自定义文件夹标记目录（MarkerName）同样只在任务本机存在，绝不同步
    if (isFolderMarkerRel(norm, task)) return false;
    // 版本归档目录（默认 .lansync-versions 或任务自定义的相对目录）只在本机保留，不扫描/同步
    if (isLanVersionDirPath(norm, task)) return false;
    // 固定默认排除工作空间 data/external:移动端 OneDrive 外部资料暂存目录。
    // 路径来自设置(默认 data/external,留空关闭),与任务黑名单无关;移动端任务不受影响。
    // 任务显式勾选 allowIgnoredPath 时只为本任务放行,不改变全局设置与其他任务。
    const localRoot = deviceLocalRoot(task);
    if (localRoot && task.allowIgnoredPath !== true) {
        const cfg = (window as any)?.syfePlugin?.config;
        const ignorePath = typeof cfg?.syncIgnorePath === "string" ? cfg.syncIgnorePath : DEFAULT_SYNC_IGNORE_PATH;
        if (isDesktopSyncIgnoredPath(localRoot, norm, getWorkspacePath(), isMobileFrontend(), ignorePath)) {
            return false;
        }
    }
    const isDir = norm.endsWith("/");
    const normKey = norm.replace(/^\/+|\/+$/g, "");
    if (task.ignoreSyntax === "glob") {
        if (compileSyncthingIgnore(String(task.excludeRules || ""))(normKey, isDir)) return false;
    } else {
        const excludes = compileSyncPathPatterns(effectiveSyncExcludeRules(task.excludeRules));
        if (isSyncPathExcludedByPatterns(norm, excludes)) return false;
        if (isDir && isSyncFolderExcludedByPatterns(norm, excludes)) return false;
    }
    const includes = compileSyncPathPatterns(task.includeRules);
    // 目录扫描标记带尾部 "/"：白名单正则(如 \.md$)不能直接匹配目录名，
    // 这里用目录剪枝判断是否继续遍历（普通路径按祖先/前缀剪枝，正则保守保留）。
    if (isDir) return isSyncFolderKeptByWhitelist(norm, includes) || isSyncPathIncludedByWhitelist(norm, includes);
    return isSyncPathIncludedByWhitelist(norm, includes);
}

// 服务端 /list 用的规则过滤器:由客户端把任务 include/exclude 规则带过来,遍历时直接剪掉
// node_modules/.git 等黑名单目录、不 stat 白名单不匹配的文件(否则大云盘目录每次扫描都要 stat 十几万文件)。
// 与 relPathAllowed 的规则语义一致;客户端拿到清单后仍会按完整任务规则再过滤一遍。
function buildLanRuleAllow(includeRules: string, excludeRules: string, ignoreSyntax: "regex" | "glob" = "regex"): (rel: string) => boolean {
    const globExcludes = ignoreSyntax === "glob" ? compileSyncthingIgnore(excludeRules) : null;
    const excludes = globExcludes ? [] : compileSyncPathPatterns(excludeRules);
    const includes = compileSyncPathPatterns(includeRules);
    const hasRegexInclude = includes.some(p => p.kind === "regex");
    const matchPatterns = (patterns: typeof includes, norm: string, lower?: string): boolean => {
        for (const p of patterns) {
            if (p.kind === "plain") {
                const s = lower ?? norm.toLowerCase();
                if (s === p.normalizedLower || s.startsWith(`${p.normalizedLower}/`)) return true;
            } else {
                p.regex.lastIndex = 0;
                if (p.regex.test(norm)) return true;
            }
        }
        return false;
    };
    return (rel: string): boolean => {
        let norm = String(rel || "").replace(/\\/g, "/").replace(/\/+/g, "/");
        const isDir = norm.endsWith("/");
        norm = norm.replace(/^\/+|\/+$/g, "");
        if (!norm) return false;
        if (isLanSyncInternalRel(norm)) return false;
        const lower = isDir ? undefined : norm.toLowerCase();
        if (globExcludes) {
            if (globExcludes(norm, isDir)) return false;
        } else {
            if (matchPatterns(excludes, norm, lower)) return false;
            if (isDir) {
                // 目录额外用带尾部 "/" 的形式判断 (^|/)目录/ 这类正则
                for (const p of excludes) {
                    if (p.kind !== "regex") continue;
                    p.regex.lastIndex = 0;
                    if (p.regex.test(`${norm}/`)) return false;
                }
            }
        }
        if (!includes.length) return true;
        return matchPatterns(includes, norm, lower);
    };
}

// ===== 服务端 =====

let server: any = null;
let localSendHttpsServer: any = null;
// ===== HTTP 连接限额（参考 LocalSend http/server/connection_limit.rs） =====
// 总并发连接 64，单 IP 最多 8；回环地址只计入总数不限制单 IP；IPv4-mapped IPv6 规范成 IPv4；超限直接断开。
export const LAN_HTTP_MAX_CONNECTIONS = 64;
export const LAN_HTTP_MAX_CONNECTIONS_PER_IP = 8;
// 参考 LocalSend 612aeef2 的服务端接入加固：关闭 Nagle，并启用 60 秒空闲 TCP keepalive，
// 让掉线/离开局域网但没正常关连接的半开连接尽快释放，避免长期占用连接名额。
export const LAN_HTTP_KEEPALIVE_DELAY_MS = 60000;
export function tuneLanHttpAcceptedSocket(socket: any): boolean {
    let tuned = false;
    try {
        if (typeof socket?.setNoDelay === "function") {
            socket.setNoDelay(true);
            tuned = true;
        }
    } catch { /* 忽略单个设置失败，保持其余加固继续执行 */ }
    try {
        if (typeof socket?.setKeepAlive === "function") {
            socket.setKeepAlive(true, LAN_HTTP_KEEPALIVE_DELAY_MS);
            tuned = true;
        }
    } catch { /* 忽略单个设置失败 */ }
    return tuned;
}
export interface LanHttpConnectionLimitStats {
    total: number;
    maxTotal: number;
    perIpPeers: number;
    maxPerIp: number;
    acceptedTotal: number;
    rejectedTotal: number;
    rejectedPerIp: number;
}
function normalizeLanHttpPeerIp(raw: unknown): string {
    let ip = String(raw || "").trim();
    if (!ip) return "unknown";
    if (ip.toLowerCase().startsWith("::ffff:")) ip = ip.slice(7);
    const zone = ip.indexOf("%");
    if (zone > 0) ip = ip.slice(0, zone);
    return ip.toLowerCase() || "unknown";
}
function isLanHttpLoopbackIp(ip: string): boolean {
    return ip === "::1" || /^127\./.test(ip);
}
class LanHttpConnectionLimiter {
    private total = 0;
    private perIp = new Map<string, number>();
    private acceptedTotal = 0;
    private rejectedTotal = 0;
    private rejectedPerIp = 0;
    tryAcquire(rawIp: unknown): (() => void) | null {
        const ip = normalizeLanHttpPeerIp(rawIp);
        if (this.total >= LAN_HTTP_MAX_CONNECTIONS) {
            this.rejectedTotal++;
            return null;
        }
        const limited = !isLanHttpLoopbackIp(ip);
        const current = limited ? (this.perIp.get(ip) || 0) : 0;
        if (limited && current >= LAN_HTTP_MAX_CONNECTIONS_PER_IP) {
            this.rejectedTotal++;
            this.rejectedPerIp++;
            return null;
        }
        this.total++;
        this.acceptedTotal++;
        if (limited) this.perIp.set(ip, current + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (this.total > 0) this.total--;
            if (!limited) return;
            const cur = this.perIp.get(ip);
            if (cur === undefined) return;
            if (cur <= 1) this.perIp.delete(ip);
            else this.perIp.set(ip, cur - 1);
        };
    }
    snapshot(): LanHttpConnectionLimitStats {
        return {
            total: this.total,
            maxTotal: LAN_HTTP_MAX_CONNECTIONS,
            perIpPeers: this.perIp.size,
            maxPerIp: LAN_HTTP_MAX_CONNECTIONS_PER_IP,
            acceptedTotal: this.acceptedTotal,
            rejectedTotal: this.rejectedTotal,
            rejectedPerIp: this.rejectedPerIp,
        };
    }
    resetForTest(): void {
        this.total = 0;
        this.perIp.clear();
        this.acceptedTotal = 0;
        this.rejectedTotal = 0;
        this.rejectedPerIp = 0;
    }
}
const httpConnectionLimiter = new LanHttpConnectionLimiter();
function attachLanHttpConnectionLimit(srv: any): void {
    if (!srv || typeof srv.on !== "function" || srv.__syfeConnLimitAttached) return;
    srv.__syfeConnLimitAttached = true;
    srv.on("connection", (socket: any) => {
        let release: (() => void) | null = null;
        try { release = httpConnectionLimiter.tryAcquire(socket?.remoteAddress); } catch { release = null; }
        if (!release) {
            try { socket?.destroy?.(); } catch { /* 忽略 */ }
            return;
        }
        tuneLanHttpAcceptedSocket(socket);
        let done = false;
        const onDone = (): void => {
            if (done) return;
            done = true;
            try { release!(); } catch { /* 忽略 */ }
        };
        try {
            socket.once("close", onDone);
            socket.once("error", onDone);
        } catch {
            onDone();
        }
    });
}
export function getLanHttpConnectionLimitStats(): LanHttpConnectionLimitStats {
    return httpConnectionLimiter.snapshot();
}
export function resetLanHttpConnectionLimiterForTest(): void {
    httpConnectionLimiter.resetForTest();
}

export interface LanClientErrorGuardStats {
    count: number;
    badRequest: number;
    reset: number;
    lastCode: string;
    lastMessage: string;
}
const LAN_CLIENT_ERROR_BAD_REQUEST_RESPONSE = "HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 11\r\n\r\nBad Request";
const lanClientErrorGuardStats = new WeakMap<object, LanClientErrorGuardStats>();

/** 参考 LocalSend d1075458：单个连接解析失败/accept 失败后服务端继续接受后续连接。
 *  Node HTTP 服务对畸形请求默认直接销毁 socket；这里显式回 400 并保留监听，同时记录违规计数供诊断。 */
export function attachLanServerClientErrorGuard(srv: any, opts: {label?: string} = {}): boolean {
    if (!srv || typeof srv.on !== "function" || (srv as any).__syfeClientErrorGuardAttached) return false;
    (srv as any).__syfeClientErrorGuardAttached = true;
    const stats: LanClientErrorGuardStats = {count: 0, badRequest: 0, reset: 0, lastCode: "", lastMessage: ""};
    try { lanClientErrorGuardStats.set(srv, stats); } catch { /* 忽略 */ }
    srv.on("clientError", (err: any, socket: any) => {
        const code = String(err?.code || "ERR_HTTP_CLIENT_ERROR");
        stats.count++;
        stats.lastCode = code;
        stats.lastMessage = String(err?.message || err || "").slice(0, 200);
        try {
            recordLanVerbose("server", `${opts.label || "http"} 收到无效 HTTP 请求，已忽略该连接并继续监听`, {code});
        } catch { /* 日志失败不影响监听 */ }
        if (code === "ECONNRESET") {
            stats.reset++;
            try { socket?.destroy?.(); } catch { /* 忽略 */ }
            return;
        }
        if (!socket || socket.destroyed || socket.writable === false) {
            stats.reset++;
            try { socket?.destroy?.(); } catch { /* 忽略 */ }
            return;
        }
        try {
            stats.badRequest++;
            socket.end(LAN_CLIENT_ERROR_BAD_REQUEST_RESPONSE);
        } catch {
            stats.reset++;
            try { socket?.destroy?.(); } catch { /* 忽略 */ }
        }
    });
    return true;
}

export function getLanClientErrorGuardStats(srv: any): LanClientErrorGuardStats | null {
    try { return srv ? (lanClientErrorGuardStats.get(srv) || null) : null; } catch { return null; }
}

/** 0.6.601 自检：畸形 HTTP 请求返回 400 且监听继续接受后续连接（参考 LocalSend d1075458）。 */
export async function lanSyncServerAcceptResilience0601ForTest(): Promise<{
    ok: boolean;
    skipped: boolean;
    platform: string;
    liveChecked: boolean;
    checks: Array<{name: string; pass: boolean; detail?: string}>;
}> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const add = (name: string, pass: boolean, detail?: string): void => { checks.push({name, pass: !!pass, ...(detail ? {detail} : {})}); };
    let current: any = null;
    const cleanup = (): void => {
        try { current?.close?.(); } catch { /* 忽略 */ }
        current = null;
    };
    try {
        const nreq = getNativeRequire();
        const http = nreq?.("http");
        const net = nreq?.("net");
        if (!http?.createServer || !net?.connect) {
            add("node_http_runtime_skipped", true, "移动端不提供 Node HTTP 监听运行时，服务端畸形请求保护仅桌面端生效");
            return {ok: true, skipped: true, platform: "mobile", liveChecked: false, checks};
        }
        const rawExchange = (port: number, payload: string, timeoutMs = 2500): Promise<string> => new Promise(resolve => {
            let buf = "";
            let done = false;
            let sock: any = null;
            const finish = (): void => {
                if (done) return;
                done = true;
                try { sock?.destroy?.(); } catch { /* 忽略 */ }
                resolve(buf);
            };
            try {
                sock = net.connect({host: "127.0.0.1", port});
                sock.setTimeout?.(timeoutMs, finish);
                sock.on("connect", () => { try { sock.write(payload); } catch { finish(); } });
                sock.on("data", (d: any) => { buf += d.toString("utf8"); });
                sock.on("end", finish);
                sock.on("close", finish);
                sock.on("error", finish);
            } catch {
                finish();
            }
        });
        const httpGet = (port: number, path: string, headers: Record<string, string> = {}): Promise<{status: number; body: string}> => new Promise((resolve, reject) => {
            const req = http.get({host: "127.0.0.1", port, path, headers, timeout: 3000}, (res: any) => {
                let body = "";
                res.on("data", (d: any) => { body += d.toString("utf8"); });
                res.on("end", () => resolve({status: Number(res.statusCode) || 0, body}));
                res.on("error", reject);
            });
            req.on("timeout", () => { try { req.destroy(new Error("timeout")); } catch { /* 忽略 */ } });
            req.on("error", reject);
        });

        // 1. 独立 HTTP 服务：畸形请求回 400，同一监听继续处理正常 GET，二次畸形仍回 400 且计数累加
        try {
            const srv = http.createServer((req: any, res: any) => {
                if (req.url === "/ok") {
                    res.writeHead(200, {"Content-Type": "application/json"});
                    res.end(JSON.stringify({ok: true}));
                    return;
                }
                res.writeHead(404, {"Content-Type": "application/json"});
                res.end(JSON.stringify({error: "not found"}));
            });
            current = srv;
            const attached = attachLanServerClientErrorGuard(srv, {label: "test"});
            const attachedAgain = attachLanServerClientErrorGuard(srv, {label: "test"});
            await new Promise<void>((resolve, reject) => {
                srv.once("error", reject);
                srv.listen(0, "127.0.0.1", () => resolve());
            });
            const port = Number(srv.address?.()?.port) || 0;
            const bad1 = await rawExchange(port, "GET /ok HTTP/1.1\r\nHost: 127.0.0.1\r\nBrokenHeaderWithoutColon\r\n\r\n");
            const ok1 = await httpGet(port, "/ok");
            const stats1 = getLanClientErrorGuardStats(srv);
            const pass1 = attached === true && attachedAgain === false && port > 0
                && /^HTTP\/1\.1 400 Bad Request\r\n/.test(bad1) && /Bad Request$/.test(bad1)
                && ok1.status === 200 && ok1.body.includes('"ok":true')
                && stats1?.count === 1 && stats1?.badRequest === 1 && stats1?.lastCode === "HPE_INVALID_HEADER_TOKEN";
            add("malformed_request_400_then_valid_200", pass1, JSON.stringify({attached, attachedAgain, port, bad1, ok1, stats1}));

            // 2. 再发两条畸形请求并穿插正常请求：监听保持可用且每次都回 400
            const bad2 = await rawExchange(port, "GET /ok HTTP/1.1\r\nHost: 127.0.0.1\r\nBad Header\r\n\r\n");
            const bad3 = await rawExchange(port, "G@T /ok HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
            const ok2 = await httpGet(port, "/ok");
            const stats2 = getLanClientErrorGuardStats(srv);
            const pass2 = /^HTTP\/1\.1 400 Bad Request\r\n/.test(bad2) && bad3.length > 0
                && ok2.status === 200 && ok2.body.includes('"ok":true')
                && stats2?.count === 3 && stats2?.badRequest === 3;
            add("repeated_bad_connections_keep_listening", pass2, JSON.stringify({bad2, bad3, ok2, stats2}));
            cleanup();
        } catch (e) { add("standalone_http_resilience", false, String((e as Error)?.stack || e)); cleanup(); }

        // 3. 真实局域网服务（运行中时）：畸形请求回 400 后仍能用正确令牌访问 /api/lan-sync/ping
        let liveChecked = false;
        try {
            if (isLanSyncServerRunning() && serverPort > 0) {
                liveChecked = true;
                const guardBefore = getLanClientErrorGuardStats(server)?.count || 0;
                const bad = await rawExchange(serverPort, "GET /api/lan-sync/ping HTTP/1.1\r\nHost: 127.0.0.1\r\nBrokenHeaderWithoutColon\r\n\r\n");
                const ping = await httpGet(serverPort, "/api/lan-sync/ping", serverToken ? {"x-lansync-token": serverToken} : {});
                const guard = getLanClientErrorGuardStats(server);
                let pingJson: any = null;
                try { pingJson = JSON.parse(ping.body); } catch { /* 忽略 */ }
                const pass = /^HTTP\/1\.1 400 Bad Request\r\n/.test(bad) && ping.status === 200 && pingJson?.device === "SiYuan"
                    && guard?.count === guardBefore + 1;
                add("live_server_malformed_keeps_accepting", pass, JSON.stringify({port: serverPort, badPrefix: bad.slice(0, 80), pingStatus: ping.status, pingDevice: pingJson?.device, guard}));
            } else {
                add("live_server_not_running", true, "局域网服务未运行，跳过真实监听检查");
            }
        } catch (e) { add("live_server_malformed_keeps_accepting", false, String((e as Error)?.stack || e)); }
        return {ok: checks.every(c => c.pass), skipped: false, platform: "desktop", liveChecked, checks};
    } catch (e) {
        add("accept_resilience_test_exception", false, String((e as Error)?.stack || e));
        return {ok: false, skipped: false, platform: "desktop", liveChecked: false, checks};
    }
}
let localSendHttpsPort = 0;
let serverPort = 0;
let serverListenHost = "";
let serverToken = "";
let serverTempToken = "";
let serverStartPromise: Promise<void> | null = null;
// 服务端实例 id + 共享根版本号:对端实时同步轮询 /revision 判断「有没有新改动」。
// 版本号来自两条:① 经本服务端写入/删除(含 agent 隧道);② 共享根被本机其他程序
// 直接改动(fs.watch 监听)。服务端重启后 instance 变化,对端会重新比对一轮,不会漏掉。
let serverInstanceId = "srv" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
// 本插件实例标识：客户端请求带 x-lansync-client-id，服务端把它放进 revision 广播（origin）。
// 实时监听据此识别「自己写入对端触发的版本回显」，避免多文件推送时误当成对端新改动再补跑一轮。
export const LAN_SYNC_CLIENT_HEADER = "x-lansync-client-id";
// 配对链路标识：客户端请求带 x-lansync-link-pair（连接方式的 pairId），
// 服务端据此把请求归到对应设备链路，应用连接方式级 MaxRequestKiB 入站请求预算。
export const LAN_SYNC_LINK_PAIR_HEADER = "x-lansync-link-pair";
// 设备身份头：未配对设备访问本机服务时用于生成「待确认设备」记录（参考 Syncthing /rest/cluster/pending/devices）。
export const LAN_SYNC_DEVICE_ID_HEADER = "x-lansync-device-id";
export const LAN_SYNC_DEVICE_NAME_HEADER = "x-lansync-device-name";
const localClientInstanceId = "cli" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
export function lanSyncLocalClientId(): string {
    return localClientInstanceId;
}
const rootRevisions = new Map<string, {revision: number; updatedAt: number}>();
// /list 扫描根目录时收集子路径读取失败（参考 Syncthing scanErrors）：上报给同步端，
// 防止「对端某目录暂时不可读」被误判成「对端已删除该目录下的文件」而删除本端文件。
const LAN_LIST_SCAN_ERRORS_MAX = 500;
export interface LanRemoteListScanError {
    /** 相对共享根的路径；空字符串表示整个根目录状态未知（根不可读/错误列表被截断） */
    rel: string;
    reason: string;
}
export interface LanRemoteListInfo {
    scanErrors: LanRemoteListScanError[];
    scanErrorsTruncated: boolean;
}
export interface LanRemoteListResult extends LanRemoteListInfo {
    files: Record<string, {size: number; mtimeMs: number; permissions?: number}>;
}
function normalizeLanRemoteListScanErrorRel(raw: unknown): string {
    const s = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!s || s === "." || s === "/" || s === "./") return "";
    const norm = normalizeLanFailedItemPath(s);
    return norm === "." ? "" : norm;
}
function createLanListScanErrorCollector(): {
    scanErrors: LanRemoteListScanError[];
    truncated: boolean;
    add: (rel: string, reason: string) => void;
} {
    const scanErrors: LanRemoteListScanError[] = [];
    const seen = new Set<string>();
    let truncated = false;
    return {
        scanErrors,
        get truncated(): boolean { return truncated; },
        add(rel: string, reason: string): void {
            if (truncated) return;
            const norm = normalizeLanRemoteListScanErrorRel(rel);
            if (seen.has(norm)) return;
            if (scanErrors.length >= LAN_LIST_SCAN_ERRORS_MAX) {
                truncated = true;
                return;
            }
            seen.add(norm);
            scanErrors.push({rel: norm, reason: String(reason || "扫描失败").slice(0, 500)});
        },
    };
}
function isValidLanRemoteListRelPath(rel: string): boolean {
    if (!rel || rel === "." || rel.includes("\\") || rel.includes("\0")) return false;
    if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel === "__proto__") return false;
    return rel.split("/").every(part => !!part && part !== "." && part !== "..");
}
function isValidLanRemoteListEntry(entry: unknown): entry is {size: number; mtimeMs: number; permissions?: number} {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const e = entry as any;
    // size = -1 是移动端内核 readDir 无体积时的「未知」哨兵；mtimeMs = 0 表示时间未知。
    const sizeOk = typeof e.size === "number" && Number.isFinite(e.size)
        && Number.isInteger(e.size) && (e.size >= 0 || e.size === SIZE_UNKNOWN);
    const mtimeOk = typeof e.mtimeMs === "number" && Number.isFinite(e.mtimeMs) && e.mtimeMs >= 0;
    // 权限位可选：旧对端/Windows/移动端不携带；一旦携带必须是 0..0o777 的整数（拒绝字符串/超范围值）。
    const permissionsOk = e.permissions === undefined
        || (typeof e.permissions === "number" && Number.isInteger(e.permissions)
            && normalizeLanSyncPermissions(e.permissions) !== undefined);
    return sizeOk && mtimeOk && permissionsOk;
}
/**
 * 严格解析对端 /list 清单（参考 Syncthing 协议消息严格校验 + LocalSend 请求边界加固）：
 * - 响应或 files 字段形态非法时记根级 scanError（fail-closed，远端状态未知，不触发误删）；
 * - 清单路径必须是规范相对路径（禁止绝对路径/盘符/反斜杠/./.. 片段与 __proto__）；
 * - 单条目元数据异常时给该路径记 scanError，跳过该路径并保留既有基线；
 * - 合法条目（含移动端 size=-1 未知体积、mtimeMs=0 时间未知）继续正常处理。
 */
function parseLanRemoteListPayload(raw: unknown): LanRemoteListResult {
    const data: any = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    const scanErrors: LanRemoteListScanError[] = [];
    const seen = new Set<string>();
    let truncated = data?.scanErrorsTruncated === true;
    if (data && data.scanErrors !== undefined && data.scanErrors !== null) {
        if (!Array.isArray(data.scanErrors)) {
            truncated = true;
        } else {
            for (const item of data.scanErrors) {
                if (!item || typeof item !== "object") {
                    truncated = true;
                    continue;
                }
                const rel = normalizeLanRemoteListScanErrorRel((item as any).rel);
                if (seen.has(rel)) continue;
                if (scanErrors.length >= LAN_LIST_SCAN_ERRORS_MAX) {
                    truncated = true;
                    break;
                }
                seen.add(rel);
                scanErrors.push({rel, reason: String((item as any).reason || "对端扫描失败").slice(0, 500)});
            }
        }
    }
    const addScanError = (rel: string, reason: string): void => {
        if (seen.has(rel)) return;
        if (scanErrors.length >= LAN_LIST_SCAN_ERRORS_MAX) {
            truncated = true;
            return;
        }
        seen.add(rel);
        scanErrors.push({rel, reason: reason.slice(0, 500)});
    };
    const addRootError = (reason: string): void => {
        if (!seen.has("")) {
            seen.add("");
            scanErrors.unshift({rel: "", reason});
        }
    };
    const files: Record<string, {size: number; mtimeMs: number; permissions?: number}> = {};
    if (!data || !data.files || typeof data.files !== "object" || Array.isArray(data.files)) {
        addRootError("对端清单格式无效：缺少有效的 files 清单，远端目录状态未知");
    } else {
        let invalidPath = false;
        for (const rel of Object.keys(data.files)) {
            if (!isValidLanRemoteListRelPath(rel)) {
                invalidPath = true;
                break;
            }
        }
        if (invalidPath) {
            addRootError("对端清单包含非法路径，远端目录状态未知");
        } else {
            for (const rel of Object.keys(data.files)) {
                const entry = (data.files as any)[rel];
                if (!isValidLanRemoteListEntry(entry)) {
                    addScanError(rel, "对端清单条目格式无效，已跳过该路径");
                    continue;
                }
                const permissions = normalizeLanSyncPermissions(entry.permissions);
                files[rel] = {size: entry.size, mtimeMs: entry.mtimeMs, ...(permissions !== undefined ? {permissions} : {})};
            }
        }
    }
    if (truncated) {
        addRootError("对端扫描错误列表不完整，远端目录状态未知");
    }
    return {files, scanErrors, scanErrorsTruncated: truncated};
}
// 大目录清单缓存:51k 文件逐个 stat 很慢,同一瞬间多个客户端/多轮请求命中同一版本时复用结果;
// 版本号变化(fs.watch / 写入接口)立即失效,外部云盘同步带来的改动靠 watcher 推进版本号。
const rootListCache = new Map<string, {
    at: number;
    revision: number;
    updatedAt: number;
    files: Record<string, {size: number; mtimeMs: number; permissions?: number}>;
}>();
const rootListInflight = new Map<string, Promise<LanRemoteListResult>>();
const ROOT_LIST_CACHE_MS = 4000;

// ===== 共享根监听事件聚合（参考 Syncthing lib/watchaggregator） =====
// 对齐 watchaggregator.go：同一路径重复事件合并（remove + non-remove => mixed）；
// 目录事件覆盖其子树；单目录/整根事件数达到上限时折叠为整根刷新，避免逐个路径堆积。
export const LAN_ROOT_WATCH_MAX_EVENTS = 512;
export const LAN_ROOT_WATCH_MAX_PER_DIR = 128;
export const LAN_ROOT_WATCH_DEFAULT_DELAY_MS = 1200;
/** 定时器延迟上限（32 位有符号毫秒），避免浮点秒换算/超长配置溢出后 setTimeout 退化为 1ms 忙轮询。 */
export const LAN_ROOT_WATCH_MAX_DELAY_MS = 2147483647;
export type LanRootWatchEventKind = "change" | "remove" | "mixed";
export type LanRootWatchCollapseReason = "root-event" | "total-limit" | "per-dir-limit";
export interface LanRootWatchAggregatorSummary {
    collapsed: boolean;
    collapsedReason?: LanRootWatchCollapseReason;
    total: number;
    removes: number;
    nonRemoves: number;
    paths: string[];
    firstAt: number;
    lastAt: number;
}
export interface LanRootWatchAddResult {
    collapsed: boolean;
    dropped: boolean;
    updated: boolean;
    total: number;
    path: string;
    reason?: LanRootWatchCollapseReason;
}
export interface LanRootWatchAggregator {
    add(rel: string, eventType?: string, now?: number): LanRootWatchAddResult;
    summary(): LanRootWatchAggregatorSummary;
    reset(): void;
}

/**
 * 实时监听最长等待（参考 Syncthing FSWatcherTimeoutS / aggregator.go notifyTimeout）：
 * 事件持续不断时防抖定时器会一直被重置，超过该上限必须强制触发一轮同步。
 * 显式配置 > 0 时取 max(配置, 防抖)；否则短延迟(<10s)→6×，10~60s→60s，≥60s→原值。
 */
export function resolveLanWatcherTimeoutMs(task: Pick<LanSyncTask, "fsWatcherTimeoutSec"> | undefined | null, delaySec: number): number {
    const raw = Number(task?.fsWatcherTimeoutSec);
    const delay = Math.max(0, Number.isFinite(delaySec) ? delaySec : 3.5);
    const clampTimerMs = (ms: number): number => Math.min(LAN_ROOT_WATCH_MAX_DELAY_MS, Math.max(0, Math.round(ms)));
    if (Number.isFinite(raw) && raw > 0) return clampTimerMs(Math.max(raw, delay) * 1000);
    if (delay < 10) return clampTimerMs(delay * 6 * 1000);
    if (delay < 60) return 60_000;
    return clampTimerMs(delay * 1000);
}

/**
 * 共享根服务端监听防抖：默认沿用 1.2 秒；任务显式配置 watcherDelaySec 时跟随该值（参考 FSWatcherDelayS）。
 * 参考 Syncthing 9bb4747df：浮点秒先换算为整数毫秒再传给定时器，避免 0.3 秒变成 300.00000000000006 毫秒；
 * 同时限制在 32 位定时器上限内，极大/溢出值不再退化为 1ms 忙轮询（参考 9bb4747df 正确的浮点时长转换）。
 */
export function resolveLanRootWatchDelayMs(task?: Pick<LanSyncTask, "watcherDelaySec"> | null): number {
    const raw = task?.watcherDelaySec;
    if (raw === undefined || raw === null || String(raw) === "") return LAN_ROOT_WATCH_DEFAULT_DELAY_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return LAN_ROOT_WATCH_DEFAULT_DELAY_MS;
    return Math.min(LAN_ROOT_WATCH_MAX_DELAY_MS, Math.max(0, Math.round(n * 1000)));
}

export function createLanRootWatchAggregator(opts?: {maxTotal?: number; maxPerDir?: number}): LanRootWatchAggregator {
    const maxTotal = Math.max(1, Math.floor(Number(opts?.maxTotal) || LAN_ROOT_WATCH_MAX_EVENTS));
    const maxPerDir = Math.max(1, Math.floor(Number(opts?.maxPerDir) || LAN_ROOT_WATCH_MAX_PER_DIR));
    const events = new Map<string, {rel: string; kind: LanRootWatchEventKind; firstAt: number; lastAt: number}>();
    let collapsedReason: LanRootWatchCollapseReason | undefined;
    const normalizeRel = (raw: unknown): string => String(raw ?? "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
    const kindOf = (eventType: unknown): LanRootWatchEventKind => {
        const t = String(eventType || "").toLowerCase();
        return t.includes("remove") || t.includes("delete") ? "remove" : "change";
    };
    const mergeKind = (a: LanRootWatchEventKind, b: LanRootWatchEventKind): LanRootWatchEventKind => a === b ? a : "mixed";
    const collapseToRoot = (reason: LanRootWatchCollapseReason, eventType: string, now: number): LanRootWatchAddResult => {
        let kind = kindOf(eventType);
        let first = now;
        let last = now;
        for (const ev of events.values()) {
            kind = mergeKind(kind, ev.kind);
            if (ev.firstAt < first) first = ev.firstAt;
            if (ev.lastAt > last) last = ev.lastAt;
        }
        events.clear();
        collapsedReason = reason;
        events.set(".", {rel: ".", kind, firstAt: first, lastAt: last});
        return {collapsed: true, dropped: false, updated: false, total: 1, path: ".", reason};
    };
    const dirChildren = (): Map<string, Set<string>> => {
        const map = new Map<string, Set<string>>();
        for (const key of events.keys()) {
            if (key === ".") continue;
            const segs = key.split("/");
            let dir = "";
            for (const seg of segs) {
                let set = map.get(dir);
                if (!set) {
                    set = new Set<string>();
                    map.set(dir, set);
                }
                set.add(seg);
                dir = dir ? `${dir}/${seg}` : seg;
            }
        }
        return map;
    };
    const exceedsPerDirLimit = (rel: string): boolean => {
        const map = dirChildren();
        const segs = rel.split("/");
        let dir = "";
        for (const seg of segs) {
            const limit = dir === "" ? maxTotal : maxPerDir;
            const set = map.get(dir);
            const exists = !!set && set.has(seg);
            if (!exists && (set?.size || 0) >= limit) return true;
            dir = dir ? `${dir}/${seg}` : seg;
        }
        return false;
    };
    return {
        add(rawRel, eventType = "change", now = Date.now()) {
            const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
            const rel = normalizeRel(rawRel);
            if (events.has(".")) {
                return {collapsed: true, dropped: true, updated: false, total: events.size, path: ".", reason: collapsedReason};
            }
            if (!rel || rel === ".") return collapseToRoot("root-event", eventType, at);
            // 已跟踪的祖先目录事件已经覆盖该路径，后续子事件无需重复入队
            const segs = rel.split("/");
            for (let i = 1; i < segs.length; i++) {
                const ancestor = segs.slice(0, i).join("/");
                if (events.has(ancestor)) {
                    return {collapsed: false, dropped: true, updated: false, total: events.size, path: ancestor};
                }
            }
            const existing = events.get(rel);
            if (existing) {
                existing.kind = mergeKind(existing.kind, kindOf(eventType));
                if (at > existing.lastAt) existing.lastAt = at;
                return {collapsed: false, dropped: false, updated: true, total: events.size, path: rel};
            }
            if (events.size >= maxTotal) return collapseToRoot("total-limit", eventType, at);
            if (exceedsPerDirLimit(rel)) return collapseToRoot("per-dir-limit", eventType, at);
            events.set(rel, {rel, kind: kindOf(eventType), firstAt: at, lastAt: at});
            return {collapsed: false, dropped: false, updated: false, total: events.size, path: rel};
        },
        summary() {
            let removes = 0;
            let nonRemoves = 0;
            let firstAt = Infinity;
            let lastAt = 0;
            for (const ev of events.values()) {
                if (ev.firstAt < firstAt) firstAt = ev.firstAt;
                if (ev.lastAt > lastAt) lastAt = ev.lastAt;
                if (ev.kind === "remove") removes++;
                else if (ev.kind === "change") nonRemoves++;
                else {
                    removes++;
                    nonRemoves++;
                }
            }
            return {
                collapsed: events.has(".") || !!collapsedReason,
                collapsedReason,
                total: events.size,
                removes,
                nonRemoves,
                paths: Array.from(events.keys()).sort(),
                firstAt: events.size ? firstAt : 0,
                lastAt: events.size ? lastAt : 0,
            };
        },
        reset() {
            events.clear();
            collapsedReason = undefined;
        },
    };
}

export type LanRootWatchFireReason = "debounce" | "timeout";
export interface LanRootWatchFireInfo {
    reason: LanRootWatchFireReason;
    collapsed: boolean;
    collapsedReason?: LanRootWatchCollapseReason;
    total: number;
    removes: number;
    nonRemoves: number;
    paths: string[];
    firstEventAt: number;
    firedAt: number;
}
export interface LanRootWatchCollapseInfo {
    reason: LanRootWatchCollapseReason;
    path: string;
    total: number;
    maxTotal: number;
    maxPerDir: number;
}
export interface LanRootWatchSchedulerOptions {
    delayMs: number;
    timeoutMs: number;
    maxTotal?: number;
    maxPerDir?: number;
    onFire: (info: LanRootWatchFireInfo) => void;
    onCollapse?: (info: LanRootWatchCollapseInfo) => void;
    now?: () => number;
    setTimeout?: (handler: () => void, ms: number) => any;
    clearTimeout?: (handle: any) => void;
}
export interface LanRootWatchScheduler {
    record(rel: string, eventType?: string): void;
    cancel(): void;
}
/**
 * 共享根监听调度器：每批事件按 delayMs 防抖；同批事件持续到达时受 timeoutMs 上限约束强制触发，
 * 避免大文件连续写入/高频变更一直重置防抖导致版本号永不推进（参考 watchaggregator notifyTimer）。
 */
export function createLanRootWatchScheduler(options: LanRootWatchSchedulerOptions): LanRootWatchScheduler {
    const delayMs = Math.max(0, Number(options.delayMs) || 0);
    const timeoutMs = Math.max(delayMs, Number(options.timeoutMs) || 0);
    const maxTotal = Math.max(1, Math.floor(Number(options.maxTotal) || LAN_ROOT_WATCH_MAX_EVENTS));
    const maxPerDir = Math.max(1, Math.floor(Number(options.maxPerDir) || LAN_ROOT_WATCH_MAX_PER_DIR));
    const now = options.now || (() => Date.now());
    const setTimer = options.setTimeout || ((handler: () => void, ms: number) => setTimeout(handler, ms));
    const clearTimer = options.clearTimeout || ((handle: any) => clearTimeout(handle));
    const aggregator = createLanRootWatchAggregator({maxTotal, maxPerDir});
    let timer: any = null;
    let timerGen = 0;
    let pending = false;
    let firstEventAt = 0;
    let collapseNotified = false;
    const arm = (waitMs: number): void => {
        if (timer !== null) {
            clearTimer(timer);
            timer = null;
        }
        const gen = ++timerGen;
        timer = setTimer(() => {
            if (gen !== timerGen) return;
            timer = null;
            if (!pending) return;
            const firedAt = now();
            const startedAt = firstEventAt;
            const elapsed = Math.max(0, firedAt - startedAt);
            const summary = aggregator.summary();
            const reason: LanRootWatchFireReason = timeoutMs > 0 && elapsed >= timeoutMs ? "timeout" : "debounce";
            pending = false;
            firstEventAt = 0;
            collapseNotified = false;
            aggregator.reset();
            options.onFire({
                reason,
                collapsed: summary.collapsed,
                collapsedReason: summary.collapsedReason,
                total: summary.total,
                removes: summary.removes,
                nonRemoves: summary.nonRemoves,
                paths: summary.paths,
                firstEventAt: startedAt,
                firedAt,
            });
        }, Math.max(0, waitMs));
    };
    return {
        record(rel, eventType = "change") {
            const at = now();
            if (!pending) {
                pending = true;
                firstEventAt = at;
                collapseNotified = false;
            }
            const result = aggregator.add(rel, eventType, at);
            if (result.collapsed && !collapseNotified) {
                collapseNotified = true;
                options.onCollapse?.({
                    reason: result.reason || aggregator.summary().collapsedReason || "root-event",
                    path: result.path || ".",
                    total: aggregator.summary().total,
                    maxTotal,
                    maxPerDir,
                });
            }
            const remaining = Math.max(0, firstEventAt + timeoutMs - at);
            arm(Math.min(delayMs, remaining));
        },
        cancel() {
            timerGen++;
            if (timer !== null) {
                clearTimer(timer);
                timer = null;
            }
            pending = false;
            firstEventAt = 0;
            collapseNotified = false;
            aggregator.reset();
        },
    };
}

const rootWatchSuppressUntil = new Map<string, number>();
// 每个共享根最近一次「确认真实内容变化」的时间基线。
// 云盘(百度网盘等)会周期性刷新占位文件的属性并触发 fs.watch change,但文件 mtime 仍停留在旧时间;
// 这类事件若也推进版本号,监听方会误以为远端有改动,反复全量扫描/拉取(手机上表现为一直同步中)。
const rootWatchBaseTs = new Map<string, number>();
const rootWatchSchedulers = new Map<string, LanRootWatchScheduler>();
// 共享根监听失败后的自动重连（对齐 Syncthing monitorWatch：1 分钟起、指数退避、最长 1 小时）
const rootWatchRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const rootWatchRetryPauseMs = new Map<string, number>();
const rootWatchStartedAt = new Map<string, number>();
const ROOT_WATCH_RETRY_MIN_MS = 60_000;
const ROOT_WATCH_RETRY_MAX_MS = 60 * 60_000;
let rootWatchGeneration = 0;
// 同步引擎自己写盘时挂起监听:这些写入只是把对端内容落到本机,
// 不应再被当成「本机新改动」推回对端,否则两端会来回触发。
const rootWatchHolds = new Set<string>();

// ===== 局域网实时协作服务端存储 =====
// 每个共享根 × 相对路径一个房间，保存按 seq 递增的 CRDT 操作日志。
// 日志落在库外 local-state（lan-vault-sync 子目录），服务端重启后可恢复房间；
// 收到新操作时同时把合并后的文本写回共享根对应文件，便于未开协作编辑器的端也拿到最新内容。
const LAN_COLLAB_STATE_FILE = "lan-sync-collab-ops.json";
const lanCollabStore = new LanCollabStore();
let lanCollabStoreLoaded = false;
let lanCollabStoreLoading: Promise<void> | null = null;
let lanCollabSaveTimer: ReturnType<typeof setTimeout> | null = null;
let lanCollabSaveChain: Promise<void> = Promise.resolve();

async function ensureLanCollabStore(plugin: PluginWithConfig): Promise<void> {
    if (lanCollabStoreLoaded) return;
    if (!lanCollabStoreLoading) {
        lanCollabStoreLoading = (async () => {
            try {
                const raw = await loadLocalStateJsonMigrated<any>(plugin, LAN_COLLAB_STATE_FILE);
                if (raw) lanCollabStore.hydrate(raw);
            } catch (e) {
                console.warn("[siyuan-file-editor] 读取局域网协作房间失败，按空房间启动:", e);
            }
            lanCollabStoreLoaded = true;
            lanCollabStoreLoading = null;
        })();
    }
    await lanCollabStoreLoading;
}

function scheduleLanCollabStoreSave(plugin: PluginWithConfig): void {
    if (lanCollabSaveTimer) return;
    lanCollabSaveTimer = setTimeout(() => {
        lanCollabSaveTimer = null;
        if (!lanCollabStore.takeDirty()) return;
        const snapshot = lanCollabStore.serialize();
        lanCollabSaveChain = lanCollabSaveChain
            .then(() => saveLocalStateJson(LAN_COLLAB_STATE_FILE, snapshot))
            .catch(e => console.warn("[siyuan-file-editor] 保存局域网协作房间失败:", e));
    }, 900);
}

export async function flushLanCollabStore(plugin: PluginWithConfig): Promise<void> {
    if (lanCollabSaveTimer) {
        clearTimeout(lanCollabSaveTimer);
        lanCollabSaveTimer = null;
    }
    await lanCollabSaveChain;
    if (lanCollabStore.takeDirty()) {
        await saveLocalStateJson(LAN_COLLAB_STATE_FILE, lanCollabStore.serialize());
    }
}

export function holdLanSyncRootWatch(rootId: string): void {
    const key = String(rootId || "");
    if (key) rootWatchHolds.add(key);
}

export function releaseLanSyncRootWatch(rootId: string, quietMs = 2500): void {
    const key = String(rootId || "");
    if (!key) return;
    rootWatchHolds.delete(key);
    rootWatchSuppressUntil.set(key, Date.now() + quietMs);
    rootWatchBaseTs.set(key, Date.now());
}

function touchRootRevision(rootId: string, fromApi = false, origin = ""): void {
    const key = String(rootId || "");
    if (!key) return;
    // API 写入会同时触发 fs.watch;短暂忽略同一次写入的监听回调,避免版本号翻倍
    if (fromApi) rootWatchSuppressUntil.set(key, Date.now() + 2500);
    rootWatchBaseTs.set(key, Date.now());
    const prev = rootRevisions.get(key);
    const revision = (prev?.revision || 0) + 1;
    const updatedAt = Date.now();
    rootRevisions.set(key, {revision, updatedAt});
    for (const cacheKey of Array.from(rootListCache.keys())) {
        if (cacheKey === key || cacheKey.startsWith(key + "|")) rootListCache.delete(cacheKey);
    }
    // 有客户端订阅这个根时立刻推送;没有订阅者时这个调用是空操作。
    broadcastLanRevision({serverId: serverInstanceId, rootId: key, revision, updatedAt, origin: origin || undefined});
    recordLanSyncEvent({
        source: "server",
        kind: "revision",
        taskId: key,
        message: "共享根版本更新",
        detail: `revision ${revision}${fromApi ? " · API" : " · 文件监听"}`,
    });
}

// 服务端本机目录也可能被资源管理器/其他程序直接改动,不经过 /write 接口。
// 这些改动同样要推进版本号,否则作为客户端的另一端轮询永远看不到。
const rootWatchers = new Map<string, any>();

function stopRootWatchers(): void {
    rootWatchGeneration++;
    for (const scheduler of rootWatchSchedulers.values()) scheduler.cancel();
    rootWatchSchedulers.clear();
    for (const timer of rootWatchRetryTimers.values()) clearTimeout(timer);
    rootWatchRetryTimers.clear();
    rootWatchRetryPauseMs.clear();
    rootWatchStartedAt.clear();
    rootWatchBaseTs.clear();
    for (const watcher of rootWatchers.values()) {
        try {
            watcher?.close?.();
        } catch {
            // 忽略
        }
    }
    rootWatchers.clear();
}

// change 事件但文件 mtime 不晚于上次确认的内容基线 → 云盘占位属性刷新/元数据抖动噪声,不推进版本号。
// rename(新增/删除/改名,含 0 时间戳的云盘新文件)与 stat 失败的已删除文件仍按真实改动处理。
function isMetadataOnlyRootWatchEvent(fs: any, pathMod: any, rootAbs: string, rel: string, eventType: string, baseTs: number): boolean {
    if (!baseTs || eventType !== "change" || !rel) return false;
    try {
        const st = fs.statSync(pathMod.join(rootAbs, rel));
        const mt = Number(st?.mtimeMs) || 0;
        return mt > 0 && mt <= baseTs;
    } catch {
        return false;
    }
}

function watchServerRoots(plugin: PluginWithConfig): void {
    stopRootWatchers();
    if (!isNativeFsAvailable()) return;
    let fs: any;
    let pathMod: any;
    try {
        const nreq = reqNode();
        fs = nreq("fs");
        pathMod = nreq("path");
    } catch {
        return;
    }
    const platform = String((window as any).process?.platform || "");
    const taskById = new Map(parseLanSyncTasks(plugin.config?.lanSyncTasks).map(t => [t.id, t] as [string, LanSyncTask]));
    const gen = rootWatchGeneration;
    const active = (): boolean => gen === rootWatchGeneration;

    const attachRoot = (root: {id: string; name: string; abs: string}): void => {
        if (!active()) return;
        const staleScheduler = rootWatchSchedulers.get(root.id);
        if (staleScheduler) {
            staleScheduler.cancel();
            rootWatchSchedulers.delete(root.id);
        }
        const rootTask = taskById.get(root.id);
        const rootVersionDir = safeLanVersionDir(rootTask);
        const scheduleRestart = (reason: string): void => {
            if (!active()) return;
            const previousScheduler = rootWatchSchedulers.get(root.id);
            if (previousScheduler) {
                previousScheduler.cancel();
                rootWatchSchedulers.delete(root.id);
            }
            const now = Date.now();
            let pause = rootWatchRetryPauseMs.get(root.id) || ROOT_WATCH_RETRY_MIN_MS;
            const started = rootWatchStartedAt.get(root.id) || 0;
            const ran = started > 0 ? now - started : 0;
            rootWatchStartedAt.delete(root.id);
            let next: number;
            if (started > 0 && ran > pause) {
                // 监听稳定运行超过当前退避间隔后再失败：重置为 1 分钟并立即重试（对齐 monitorWatch）
                pause = ROOT_WATCH_RETRY_MIN_MS;
                next = 0;
            } else {
                next = Math.max(0, pause - ran);
                if (pause < ROOT_WATCH_RETRY_MAX_MS) pause = Math.min(ROOT_WATCH_RETRY_MAX_MS, pause * 2);
            }
            rootWatchRetryPauseMs.set(root.id, pause);
            const waitText = next > 0 ? `${Math.max(1, Math.round(next / 1000))} 秒后重试` : "立即重试";
            console.warn("[siyuan-file-editor] 局域网共享根监听失败，将自动重连:", root.name || root.id, reason, waitText);
            recordLanSyncEvent({
                source: "server",
                kind: "ws",
                taskId: root.id,
                taskName: root.name || root.id,
                message: "共享根文件监听失败，将自动重连",
                detail: `${reason}；${waitText}`,
            });
            const oldTimer = rootWatchRetryTimers.get(root.id);
            if (oldTimer) clearTimeout(oldTimer);
            const timer = setTimeout(() => {
                rootWatchRetryTimers.delete(root.id);
                if (!active()) return;
                attachRoot(root);
            }, next);
            rootWatchRetryTimers.set(root.id, timer);
        };
        try {
            if (!fs.statSync(root.abs).isDirectory()) throw new Error("目录不存在或不是文件夹");
            rootWatchBaseTs.set(root.id, Date.now());
            const rootWatchDelayMs = resolveLanRootWatchDelayMs(rootTask);
            const rootWatchTimeoutMs = resolveLanWatcherTimeoutMs(rootTask, rootWatchDelayMs / 1000);
            const scheduler = createLanRootWatchScheduler({
                delayMs: rootWatchDelayMs,
                timeoutMs: rootWatchTimeoutMs,
                onFire: () => {
                    if (active()) touchRootRevision(root.id);
                },
                onCollapse: (info) => {
                    if (!active()) return;
                    detailLog(root.id, "info", "watch-aggregate-collapse",
                        "共享根监听事件达到上限，已折叠为整根刷新",
                        {data: {原因: info.reason, 路径: info.path, 事件数: info.total, 总上限: info.maxTotal, 单目录上限: info.maxPerDir}});
                },
            });
            rootWatchSchedulers.set(root.id, scheduler);
            const onEvent = (eventType: string, filename: string | Buffer | null): void => {
                if (!active() || rootWatchHolds.has(root.id)) return;
                if (Date.now() < (rootWatchSuppressUntil.get(root.id) || 0)) return;
                const rel = String(filename ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
                // 任务规则/忽略规则排除的路径变化不广播给对端；根 .stignore 例外：服务端 /list 会读取它，
                // 修改后需要推进版本号让对端重新获取清单（对齐 Syncthing 忽略文件变更触发重扫）。
                if (rel) {
                    if (rootTask) {
                        if (rel !== ".stignore" && !relPathAllowed(rootTask, rel)) return;
                    } else if (isLanSyncInternalRel(rel)) {
                        return;
                    }
                }
                // 思源内部目录/同步临时文件/云盘临时文件/版本归档目录的变化不广播给对端,否则会一直空转
                if (rel && /(^|\/)(\.siyuan|\.git|node_modules|\.cache|temp|\.baiduyun\.)/i.test(rel)) return;
                if (/(^|\/)\.(lansync-part-|syfe-lansync-)/i.test(rel)) return;
                if (rel && (isUnderDirRel(rel, LAN_VERSIONS_DIR) || isUnderDirRel(rel, rootVersionDir))) return;
                const kind = String(eventType || "change").toLowerCase();
                if (isMetadataOnlyRootWatchEvent(fs, pathMod, root.abs, rel, kind, rootWatchBaseTs.get(root.id) || 0)) return;
                // 同一次保存常连发多个 rename/change(Windows 上可能分成几批延迟送达);
                // 按 Syncthing watchaggregator 聚合：防抖合并成一次版本推进，持续事件受最长等待上限约束，
                // 事件过多时折叠为整根刷新，避免对端连续触发多轮同步或因防抖不断重置而永不推进。
                const currentScheduler = rootWatchSchedulers.get(root.id);
                if (!currentScheduler) return;
                currentScheduler.record(rel || ".", kind);
            };
            const attach = (recursive: boolean): any => fs.watch(root.abs, {recursive}, onEvent);
            let watcher: any;
            try {
                watcher = attach(platform === "win32" || platform === "darwin");
            } catch {
                watcher = attach(false);
            }
            watcher.on?.("error", (e: Error) => {
                const reason = String(e?.message || e || "监听中断");
                console.warn("[siyuan-file-editor] 局域网共享根监听失败，将自动重连:", root.name || root.id, reason);
                try {
                    watcher.close();
                } catch {
                    // 忽略
                }
                if (rootWatchers.get(root.id) === watcher) rootWatchers.delete(root.id);
                scheduleRestart(reason);
            });
            rootWatchers.set(root.id, watcher);
            const wasRetrying = rootWatchRetryPauseMs.has(root.id);
            rootWatchStartedAt.set(root.id, Date.now());
            rootWatchRetryPauseMs.delete(root.id);
            if (wasRetrying) {
                // 监听中断期间可能漏掉文件变化：重连成功后推进一次版本，让客户端重新比对补漏
                touchRootRevision(root.id);
            }
        } catch (e) {
            scheduleRestart(String((e as Error)?.message || e));
        }
    };

    for (const root of serverRoots(plugin)) attachRoot(root);
}


export function lanSyncServerPort(): number {
    return serverPort;
}

export function lanSyncServerListenHost(): string {
    return serverListenHost;
}

/** 规范化服务端监听地址（参考 Syncthing ListenAddresses）；空/非法回退 0.0.0.0，localhost 视为 127.0.0.1。 */
export function normalizeLanSyncListenHost(raw: unknown): string {
    let text = String(raw ?? "").trim();
    if (!text || /^(default|\*|any)$/i.test(text)) return "0.0.0.0";
    if (/^localhost$/i.test(text)) return "127.0.0.1";
    text = text.replace(/^\[([^\]]+)\]$/, "$1").split("%")[0];
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) {
        const nums = text.split(".").map(Number);
        return nums.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? nums.join(".") : "0.0.0.0";
    }
    if (text.includes(":") && /^[0-9a-f:]+$/i.test(text) && text.split(":").length >= 2) {
        return text.toLowerCase();
    }
    return "0.0.0.0";
}

export function isLoopbackListenHost(raw: unknown): boolean {
    const host = normalizeLanSyncListenHost(raw);
    return host === "::1" || host === "127.0.0.1" || host.startsWith("127.");
}

// 内核路径(/data/...)转系统绝对路径;已是绝对路径原样返回
function resolveRootAbs(localRoot: string): string {
    return toSystemPath(localRoot, getWorkspacePath()) || localRoot;
}

// 本机共享根:全部任务的 localRoot + 独立共享根(id → 系统绝对路径)。
function serverRoots(plugin?: PluginWithConfig): Array<{id: string; name: string; abs: string}> {
    const p = plugin || (window as any).syfePlugin;
    if (!p) return [];
    const tasks = parseLanSyncTasks(p.config?.lanSyncTasks);
    const out: Array<{id: string; name: string; abs: string}> = [];
    const ids = new Set<string>();
    for (const t of tasks) {
        if (ids.has(t.id)) continue;
        ids.add(t.id);
        out.push({
            id: t.id,
            name: t.name || t.id,
            abs: resolveRootAbs(deviceLocalRoot(t)),
        });
    }
    // 独立共享根只用于文件级读写;id 与任务冲突时任务优先,避免同一 id 指到两个目录
    for (const root of parseLanSharedRoots(p.config?.lanSyncSharedRoots)) {
        if (ids.has(root.id)) continue;
        ids.add(root.id);
        out.push({id: root.id, name: root.name || root.id, abs: resolveRootAbs(root.path)});
    }
    return out;
}

/** 服务端写入时按所属任务解析最小磁盘余量（参考 Syncthing MinDiskFree：本端任务配置在接收对端推送时同样生效）。 */
function serverDiskMarginBytes(plugin: any, rootId: string, abs: string): number {
    const task = parseLanSyncTasks(plugin?.config?.lanSyncTasks).find(t => t.id === rootId);
    return resolveLanMinDiskFreeBytes(task?.minDiskFreeMb, abs);
}

const LAN_SYNC_GZIP_HEADER = "x-lansync-gzip";
const LAN_SYNC_ACCEPT_GZIP_HEADER = "x-lansync-accept-gzip";
const LAN_COMPRESS_MIN_BYTES = 512;
// 参考 Syncthing fd129825b：解压前校验压缩报文长度；这里在流式解压时统计解压后字节数，
// 上限与普通 JSON 请求体一致（MAX_BODY_BYTES），避免极小的 gzip 炸弹解压成超大文本耗尽内存。
const LAN_MAX_DECOMPRESSED_BYTES = MAX_BODY_BYTES;
const lanCompressionStats = {
    requestCompressed: 0,
    requestRawBytes: 0,
    requestWireBytes: 0,
    responseCompressed: 0,
    responseRawBytes: 0,
    responseWireBytes: 0,
    encodeErrors: 0,
    decodeErrors: 0,
};

/** 测试/诊断：同步传输压缩统计（gzip 压缩次数与压缩前后字节数）。 */
export function lanCompressionStatsForTest(): typeof lanCompressionStats {
    return {...lanCompressionStats};
}

/** 测试：清空压缩统计。 */
export function resetLanCompressionStatsForTest(): void {
    lanCompressionStats.requestCompressed = 0;
    lanCompressionStats.requestRawBytes = 0;
    lanCompressionStats.requestWireBytes = 0;
    lanCompressionStats.responseCompressed = 0;
    lanCompressionStats.responseRawBytes = 0;
    lanCompressionStats.responseWireBytes = 0;
    lanCompressionStats.encodeErrors = 0;
    lanCompressionStats.decodeErrors = 0;
}

/** 测试：验证 gzip+base64 压缩/解压闭环与真实体积变化。 */
export async function lanCompressionSelfTestForTest(text: string): Promise<{compressed: boolean; rawBytes: number; wireBytes: number; decodedMatches: boolean}> {
    const rawBytes = new TextEncoder().encode(String(text || "")).length;
    const gz = await lanGzipTextToBase64(String(text || ""));
    if (!gz) return {compressed: false, rawBytes, wireBytes: rawBytes, decodedMatches: true};
    let decodedMatches = false;
    try {
        decodedMatches = (await lanGunzipBase64ToText(gz.b64)) === String(text || "");
    } catch { /* 由 decodedMatches=false 反映 */ }
    return {compressed: true, rawBytes: gz.rawBytes, wireBytes: gz.wireBytes, decodedMatches};
}

/** 测试：调用客户端 remoteJson（不导出到公开插件 API，仅供 CDP 实测压缩请求/响应）。 */
export async function lanSyncRemoteJsonForTest(task: LanSyncTask, pathQuery: string, method: "GET" | "POST", body?: string, timeoutMs = 30000, opts?: {data?: boolean}): Promise<any> {
    return await remoteJson(task, pathQuery, method, body, timeoutMs, opts);
}

/** 把 UTF-8 文本 gzip 后编成 base64 文本（请求体走 JSON/内核代理均为字符串，避免二进制兼容问题）。 */
async function lanGzipTextToBase64(text: string): Promise<{b64: string; rawBytes: number; wireBytes: number} | null> {
    try {
        if (typeof CompressionStream === "undefined" || typeof Blob === "undefined" || typeof Response === "undefined") return null;
        const raw = new TextEncoder().encode(text);
        if (raw.length < LAN_COMPRESS_MIN_BYTES) return null;
        const stream = new Blob([raw as any]).stream().pipeThrough(new CompressionStream("gzip"));
        const gz = new Uint8Array(await new Response(stream).arrayBuffer());
        const b64 = bytesToBase64(gz);
        // 只有真实变小才发送压缩体，避免小对象/不可压缩内容反而变大
        if (b64.length >= raw.length) return null;
        return {b64, rawBytes: raw.length, wireBytes: b64.length};
    } catch {
        lanCompressionStats.encodeErrors++;
        return null;
    }
}

/** 解压 base64(gzip(文本))；不依赖 Node zlib，桌面端与 Android WebView 通用。 */
async function lanGunzipBase64ToText(b64: string, maxBytes = LAN_MAX_DECOMPRESSED_BYTES): Promise<string> {
    if (typeof DecompressionStream === "undefined" || typeof Blob === "undefined" || typeof Response === "undefined") {
        throw new Error("当前环境不支持解压 gzip 压缩传输");
    }
    const clean = String(b64 || "").trim();
    if (!clean) throw new Error("压缩内容为空");
    const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
    const gz = base64ToBytes(clean);
    const stream = new Blob([gz as any]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = typeof (stream as any)?.getReader === "function" ? (stream as any).getReader() : null;
    if (reader) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            for (;;) {
                const {done, value} = await reader.read();
                if (done) break;
                if (!value) continue;
                total += value.byteLength;
                if (total > limit) {
                    try { await reader.cancel(); } catch { /* 忽略取消异常 */ }
                    throw new Error(`压缩报文解压后超过上限（${Math.ceil(limit / 1024 / 1024)} MiB）`);
                }
                chunks.push(value);
            }
        } finally {
            try { reader.releaseLock?.(); } catch { /* 忽略 */ }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return new TextDecoder("utf-8").decode(merged);
    }
    const buf = new Uint8Array(await new Response(stream).arrayBuffer());
    if (buf.byteLength > limit) {
        throw new Error(`压缩报文解压后超过上限（${Math.ceil(limit / 1024 / 1024)} MiB）`);
    }
    return new TextDecoder("utf-8").decode(buf);
}

/** 测试：验证 gzip 解压体积上限（可指定较小上限，无需构造超大报文）；`lanCompressionDecodeLimitsForTest` 用于核对默认上限。 */
export async function lanCompressionDecodeBoundForTest(text: string, maxBytes: number): Promise<{compressed: boolean; rawBytes: number; decodedMatches: boolean; overLimitRejected: boolean; error: string}> {
    const source = String(text ?? "");
    const rawBytes = new TextEncoder().encode(source).length;
    const gz = await lanGzipTextToBase64(source);
    if (!gz) return {compressed: false, rawBytes, decodedMatches: false, overLimitRejected: false, error: ""};
    const requested = Number(maxBytes);
    const decodeLimit = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : Math.max(rawBytes, 1);
    let decodedMatches = false;
    try {
        decodedMatches = (await lanGunzipBase64ToText(gz.b64, decodeLimit)) === source;
    } catch { /* 由 decodedMatches=false 反映 */ }
    let overLimitRejected = false;
    let error = "";
    try {
        await lanGunzipBase64ToText(gz.b64, Math.max(0, rawBytes - 1));
    } catch (e) {
        error = String((e as Error)?.message || e);
        overLimitRejected = /超过上限/.test(error);
    }
    return {compressed: true, rawBytes, decodedMatches, overLimitRejected, error};
}

export function lanCompressionDecodeLimitsForTest(): {maxBodyBytes: number; maxDecompressedBytes: number} {
    return {maxBodyBytes: MAX_BODY_BYTES, maxDecompressedBytes: LAN_MAX_DECOMPRESSED_BYTES};
}

export function lanCorsHeaders(): Record<string, string> {
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, x-lansync-token, x-lansync-enc, x-lansync-temp-token, x-lansync-client-id, x-lansync-link-pair, x-lansync-gzip, x-lansync-accept-gzip",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Private-Network": "true",
        "Access-Control-Expose-Headers": "x-lansync-total, x-lansync-mtime, x-lansync-offset, x-lansync-size, x-lansync-eof, x-lansync-package-version, x-lansync-package-size, x-lansync-package-name, x-lansync-gzip",
    };
}

function json(res: any, code: number, data: any): void {
    const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        ...lanCorsHeaders(),
    };
    const acceptGzip = (res as any).__lansyncAcceptGzip === true;
    const secret = (res as any).__lansyncEncSecret;
    if (secret) {
        // 加密响应是异步的:调用方无需 await;错误仍以明文 JSON 返回,
        // 避免客户端因为解密失败而看不到真正的 401/404。
        void encryptLanPayload(data, secret).then(async payload => {
            let text = JSON.stringify(payload);
            const outHeaders: Record<string, string> = {...headers, [LAN_SYNC_ENC_HEADER]: "1"};
            if (acceptGzip) {
                const gz = await lanGzipTextToBase64(text);
                if (gz) {
                    lanCompressionStats.responseCompressed++;
                    lanCompressionStats.responseRawBytes += gz.rawBytes;
                    lanCompressionStats.responseWireBytes += gz.wireBytes;
                    outHeaders[LAN_SYNC_GZIP_HEADER] = "1";
                    text = gz.b64;
                }
            }
            res.writeHead(code, outHeaders);
            res.end(text);
        }).catch(e => {
            res.writeHead(500, headers);
            res.end(JSON.stringify({error: `加密响应失败: ${(e as Error)?.message || e}`}));
        });
        return;
    }
    const text = JSON.stringify(data);
    if (!acceptGzip || text.length < LAN_COMPRESS_MIN_BYTES) {
        res.writeHead(code, headers);
        res.end(text);
        return;
    }
    void lanGzipTextToBase64(text).then(gz => {
        if (gz) {
            lanCompressionStats.responseCompressed++;
            lanCompressionStats.responseRawBytes += gz.rawBytes;
            lanCompressionStats.responseWireBytes += gz.wireBytes;
            res.writeHead(code, {...headers, [LAN_SYNC_GZIP_HEADER]: "1"});
            res.end(gz.b64);
        } else {
            res.writeHead(code, headers);
            res.end(text);
        }
    }).catch(() => {
        res.writeHead(code, headers);
        res.end(text);
    });
}

async function readJsonBody(req: any, res: any): Promise<any> {
    const bodyBuf = await readBody(req);
    let raw = bodyBuf.toString("utf8") || "{}";
    if (String(req?.headers?.[LAN_SYNC_GZIP_HEADER] || "").trim() === "1") {
        try {
            raw = await lanGunzipBase64ToText(raw);
        } catch (e) {
            lanCompressionStats.decodeErrors++;
            throw new Error(`解压对端压缩请求失败: ${(e as Error)?.message || e}`);
        }
    }
    const secret = (res as any).__lansyncEncSecret;
    if (secret) return JSON.parse(await decryptLanJsonText(raw, secret) || "{}");
    return JSON.parse(raw);
}

function lanSyncBodyLimitLabel(maxBytes: number): string {
    if (maxBytes >= 1024 * 1024 && maxBytes % (1024 * 1024) === 0) return `${maxBytes / (1024 * 1024)} MiB`;
    if (maxBytes >= 1024 && maxBytes % 1024 === 0) return `${maxBytes / 1024} KiB`;
    return `${maxBytes} 字节`;
}

function declaredLanSyncContentLength(req: any): number {
    const raw = req?.headers?.["content-length"];
    const text = typeof raw === "number" ? String(raw) : (typeof raw === "string" ? raw.trim() : "");
    if (!text) return NaN;
    const n = Number(text);
    return Number.isFinite(n) ? n : NaN;
}

/** 入站请求体状态映射：413 保持 413，读取被中断按 400 回包，其余沿用调用场景默认状态码。 */
export function lanSyncBodyErrorStatus(e: any, fallback: number): number {
    const n = Number((e as any)?.status || (e as any)?.statusCode);
    if (n === 413) return 413;
    if (n === 400 || String((e as any)?.code || "") === "LAN_PROTOCOL_ERROR") return 400;
    if ((e as any)?.code === "LAN_SYNC_BODY_ABORTED") return 400;
    if (["LAN_SYMLINK_TRAVERSAL", "LAN_NOT_REGULAR_FILE", "LAN_INVALID_REL_PATH"].includes(String((e as any)?.code || ""))) return 403;
    return fallback;
}

/** 读取同步服务端入站请求体（参考 LocalSend/Rust 入站边界：声明长度预检、分块累计限流、超限回 413 且不销毁连接、连接中断及时收口）。 */
function readBody(req: any, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const chunks: Buffer[] = [];
        let size = 0;
        const cleanup = (): void => {
            try {
                req.removeListener?.("data", onData);
                req.removeListener?.("end", onEnd);
                req.removeListener?.("error", onError);
                req.removeListener?.("aborted", onAborted);
                req.removeListener?.("close", onClose);
            } catch { /* 忽略 */ }
        };
        const fail = (status: number, code: string, message: string): void => {
            if (settled) return;
            settled = true;
            chunks.length = 0;
            cleanup();
            const err: any = new Error(message);
            err.status = status;
            err.code = code;
            reject(err);
            // 不再 req.destroy()：保留连接把 413/400 正常回给对端；剩下来的请求体丢弃，避免污染同连接后续请求。
            try { req.resume?.(); } catch { /* 忽略 */ }
        };
        const onData = (c: any): void => {
            if (settled) return;
            const chunk: Buffer = Buffer.isBuffer(c) ? c : Buffer.from(c);
            size += chunk.length;
            if (size > maxBytes) {
                fail(413, "LAN_SYNC_BODY_TOO_LARGE", `请求体过大（上限 ${lanSyncBodyLimitLabel(maxBytes)}）`);
                return;
            }
            chunks.push(chunk);
        };
        const onEnd = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(Buffer.concat(chunks));
        };
        const onAborted = (): void => fail(400, "LAN_SYNC_BODY_ABORTED", "请求体读取中断");
        const onError = (e: any): void => {
            if (e?.code === "ECONNRESET" || /aborted/i.test(String(e?.message || ""))) {
                onAborted();
                return;
            }
            fail(400, "LAN_SYNC_BODY_ERROR", `读取请求体失败: ${e?.message || e}`);
        };
        const onClose = (): void => {
            if (!settled && req.complete !== true) onAborted();
        };
        req.on("data", onData);
        req.once("end", onEnd);
        req.once("error", onError);
        req.once("aborted", onAborted);
        req.once("close", onClose);
        const declared = declaredLanSyncContentLength(req);
        if (Number.isFinite(declared) && declared > maxBytes) {
            fail(413, "LAN_SYNC_BODY_TOO_LARGE", `请求体过大（上限 ${lanSyncBodyLimitLabel(maxBytes)}）`);
        }
    });
}

/** 同步服务端 Expect: 100-continue 预检：声明长度超限直接回 413，不先发送 100 Continue 诱导对端上传。 */
function attachLanSyncExpectContinueGuard(srv: any, onRequest: (req: any, res: any) => void, maxBytes = MAX_BODY_BYTES): void {
    srv?.on?.("checkContinue", (req: any, res: any) => {
        const declared = declaredLanSyncContentLength(req);
        if (Number.isFinite(declared) && declared > maxBytes) {
            try { res.setHeader?.("Connection", "close"); } catch { /* 忽略 */ }
            json(res, 413, {error: `请求体过大（上限 ${lanSyncBodyLimitLabel(maxBytes)}）`, code: "LAN_SYNC_BODY_TOO_LARGE"});
            return;
        }
        try { res.writeContinue?.(); } catch { /* 忽略 */ }
        onRequest(req, res);
    });
}

/** 调试/测试：0.6.570 入站请求体读取边界（可注入小上限验证预检/分块/中断）。 */
export function readLanSyncBodyForTest(req: any, maxBytes?: number): Promise<Buffer> {
    const limit = Number(maxBytes);
    return readBody(req, Number.isFinite(limit) && limit > 0 ? limit : MAX_BODY_BYTES);
}

/** 调试/测试：给临时本地 HTTP 服务挂上与正式同步服务一致的 Expect: 100-continue 预检守卫。 */
export function attachLanSyncExpectContinueGuardForTest(srv: any, onRequest: (req: any, res: any) => void, maxBytes?: number): void {
    const limit = Number(maxBytes);
    attachLanSyncExpectContinueGuard(srv, onRequest, Number.isFinite(limit) && limit > 0 ? limit : MAX_BODY_BYTES);
}

export function lanSyncRequestBodyLimitsForTest(): {maxBodyBytes: number; label: string} {
    return {maxBodyBytes: MAX_BODY_BYTES, label: lanSyncBodyLimitLabel(MAX_BODY_BYTES)};
}

// 递归收集 {rel: {size, mtimeMs}};跳过符号链接;上限 MAX_SCAN_FILES。
// allow 在遍历期生效:被黑名单排除的大目录(.obsidian 等)整棵跳过,
// 否则扫描上限会被排除内容吃光,真正的同步文件一个都进不来。
function walkFiles(
    f: any,
    pathMod: any,
    abs: string,
    rel: string,
    out: Record<string, {size: number; mtimeMs: number; ctimeMs?: number; permissions?: number}>,
    allow?: (rel: string) => boolean,
): void {
    if (Object.keys(out).length >= MAX_SCAN_FILES) return;
    let entries: any[];
    try {
        entries = f.readdirSync(abs, {withFileTypes: true});
    } catch {
        return;
    }
    for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        // 分片传输的中间文件(.lansync-part-*/.lansync-upload-*)永远不同步
        if (e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
        const childAbs = pathMod.join(abs, e.name);
        const childRel = rel ? rel + "/" + e.name : e.name;
        if (isLanSyncInternalRel(childRel)) continue;
        if (allow && !allow(e.isDirectory() ? childRel + "/" : childRel)) continue;
        if (e.isDirectory()) {
            walkFiles(f, pathMod, childAbs, childRel, out, allow);
            if (Object.keys(out).length >= MAX_SCAN_FILES) return;
        } else if (e.isFile()) {
            try {
                const st = f.statSync(childAbs);
                const permissions = lanSyncPermissionsFromStat(st);
                out[childRel] = {size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ...(permissions !== undefined ? {permissions} : {})};
            } catch { /* 单文件失败忽略 */ }
        }
    }
}

// 异步版目录遍历(桌面端):E: 这类被云盘客户端挂着的盘,readdirSync/statSync
// 会因为机会锁(oplock)争用阻塞几十秒到几分钟,而渲染进程的 Node 事件循环
// 就是 UI 主线程 —— 一旦同步调用卡住,整个页面连同局域网 HTTP 服务一起假死。
// 这里改走 fs.promises + 目录并发,并把单次 stat 包上超时。
const WALK_CONCURRENCY = 16;
interface WalkLimiter {
    active: number;
    queue: Array<() => void>;
    head: number;
    /** 已收集文件数(缓存计数,避免每个目录都 Object.keys(out) 复制几万键拖成 CPU 瓶颈) */
    files: number;
}
function acquireWalkSlot(slot: WalkLimiter): Promise<void> {
    if (slot.active < WALK_CONCURRENCY) {
        slot.active++;
        return Promise.resolve();
    }
    return new Promise<void>(resolve => slot.queue.push(resolve));
}
function releaseWalkSlot(slot: WalkLimiter): void {
    slot.active--;
    // 队列可能有上万个等待者(大目录单层几千个文件),用游标避免 Array.shift 的 O(n²)
    while (slot.head < slot.queue.length) {
        const next = slot.queue[slot.head];
        slot.queue[slot.head] = undefined as any;
        slot.head++;
        if (next) {
            slot.active++;
            next();
            break;
        }
    }
    if (slot.head > 4096 && slot.head * 2 > slot.queue.length) {
        slot.queue.splice(0, slot.head);
        slot.head = 0;
    }
}
/** Windows junction/符号链接候选：用 fsutil reparsepoint query 的 tag 精确识别 Mount Point（0xA0000003）。 */
function isWindowsJunction(abs: string): Promise<boolean> {
    return new Promise(resolve => {
        try {
            const cp = reqNode()("child_process");
            cp.execFile("fsutil", ["reparsepoint", "query", abs], {windowsHide: true, timeout: 3000}, (err: any, stdout: any) => {
                if (err) return resolve(false);
                const m = /0x([0-9a-fA-F]+)/.exec(String(stdout || ""));
                resolve(!!m && parseInt(m[1], 16) === 0xa0000003);
            });
        } catch {
            resolve(false);
        }
    });
}

// Windows 云盘按需占位文件属性位（FILE_ATTRIBUTE_OFFLINE 0x1000 / RECALL_ON_OPEN 0x40000 / RECALL_ON_DATA_ACCESS 0x400000）。
// 百度同步盘未下载文件实测为 0x501620（OFFLINE + RECALL_ON_DATA_ACCESS + SPARSE/REPARSE + UNPINNED），
// OneDrive 仅在线文件也带 RECALL_ON_DATA_ACCESS；仅查询属性不会触发下载。
const WINDOWS_CLOUD_PLACEHOLDER_PS = [
    "$ErrorActionPreference='SilentlyContinue';",
    "$root=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SYFE_CLOUD_ROOT_B64));",
    "$i=0;",
    "foreach($line in $input){",
    "$b=$line.Trim();",
    "if($b){",
    "try{",
    "$rel=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b));",
    "$p=[IO.Path]::Combine($root,$rel.Replace('/','\\'));",
    "$a=[int][IO.File]::GetAttributes($p);",
    "if((($a -band 0x1000) -ne 0) -or (($a -band 0x40000) -ne 0) -or (($a -band 0x400000) -ne 0)){[Console]::Out.WriteLine($i)}",
    "}catch{}",
    "};",
    "$i++",
    "}",
].join(" ");

/**
 * 批量检测 Windows 云盘占位文件的相对路径（不读取文件内容、不触发下载）。
 * 输入/输出路径均用 base64 经过 stdin/stdout，避开控制台编码与中文/空格路径问题。
 * 失败时抛错（fail-closed）：开启开关后绝不静默放行占位文件去读盘/上传。
 */
function detectWindowsCloudPlaceholderRels(root: string, rels: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!syncHostIsWindows() || !rels.length) return Promise.resolve(out);
    return new Promise((resolve, reject) => {
        let cp: any;
        let NodeBuffer: any;
        try {
            const nreq = reqNode();
            cp = nreq("child_process");
            NodeBuffer = nreq("buffer").Buffer;
        } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        const env: Record<string, string | undefined> = {...((globalThis as any).process?.env || {})};
        env.SYFE_CLOUD_ROOT_B64 = NodeBuffer.from(String(root || ""), "utf8").toString("base64");
        let child: any;
        try {
            child = cp.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_CLOUD_PLACEHOLDER_PS], {
                windowsHide: true,
                stdio: ["pipe", "pipe", "pipe"],
                env,
            });
        } catch (e) {
            reject(new Error(`无法启动 PowerShell 检测云盘占位文件: ${(e as Error)?.message || e}`));
            return;
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finishErr = (err: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        };
        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* 忽略 */ }
            finishErr(new Error("检测云盘占位文件超时（PowerShell 未在限定时间内完成）"));
        }, Math.min(120000, 20000 + rels.length * 0.05));
        child.on("error", (e: any) => finishErr(new Error(`无法启动 PowerShell 检测云盘占位文件: ${e?.message || e}`)));
        child.stdout.on("data", (d: any) => { stdout += d.toString(); });
        child.stderr.on("data", (d: any) => { if (stderr.length < 2000) stderr += d.toString(); });
        child.on("close", (code: number) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`检测云盘占位文件失败（PowerShell 退出码 ${code}）: ${stderr.trim().slice(0, 300)}`));
                return;
            }
            for (const line of stdout.split(/\r?\n/)) {
                const text = line.trim();
                if (!/^\d+$/.test(text)) continue;
                const idx = Number(text);
                if (idx >= 0 && idx < rels.length) out.add(rels[idx]);
            }
            resolve(out);
        });
        try {
            for (const rel of rels) {
                child.stdin.write(NodeBuffer.from(String(rel), "utf8").toString("base64") + "\n");
            }
            child.stdin.end();
        } catch (e) {
            finishErr(new Error(`向 PowerShell 传递文件列表失败: ${(e as Error)?.message || e}`));
        }
    });
}

/** 单个相对路径是否命中「未下载云盘占位文件」且当前任务开启了跳过开关（读取/隧道端点的兜底防护）。 */
async function isLanCloudPlaceholderSkipped(task: {skipCloudPlaceholders?: boolean} | null | undefined, root: string, rel: string): Promise<boolean> {
    if (task?.skipCloudPlaceholders !== true || !syncHostIsWindows() || !rel) return false;
    try {
        return (await detectWindowsCloudPlaceholderRels(root, [rel])).has(rel);
    } catch {
        // 读取前检测失败时按占位处理，避免误读触发云盘下载；扫描阶段本身是 fail-closed 直接报错。
        return true;
    }
}

/** 调试/测试：返回 root 下 rels 命中 Windows 云盘占位属性的相对路径（不读文件内容）。 */
export async function detectLanCloudPlaceholderRelsForTest(root: string, rels: string[]): Promise<string[]> {
    return Array.from(await detectWindowsCloudPlaceholderRels(root, rels));
}

// 参考 Syncthing scanner/walk.go + scanner/walk.go:applyNormalization：
// 遇到非规范 Unicode 文件名（Linux/Windows 非 NFC、macOS 非 NFD）时改本机磁盘名；
// 规范化后同名已存在则跳过该非规范条目（避免把同一路径当两份文件互相覆盖）。
async function normalizeWalkedEntryName(
    fsp: any,
    pathMod: any,
    dirAbs: string,
    name: string,
    normalized: string,
): Promise<boolean | null> {
    const fromAbs = pathMod.join(dirAbs, name);
    const toAbs = pathMod.join(dirAbs, normalized);
    try {
        await withFsTimeout(fsp.lstat(toAbs), 5000, normalized);
        return false;
    } catch (err: any) {
        const code = err && err.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return false;
    }
    try {
        await withFsTimeout(fsp.rename(fromAbs, toAbs), 10000, name);
        return true;
    } catch {
        return false;
    }
}

// 参考 Syncthing scanner/walk.go：命中断点/临时文件且 mtime 超过 KeepTemporariesH 时清理；
// 正在传输的临时文件 mtime 很新，不会被误删。
async function cleanupStaleWalkTemp(fsp: any, absFile: string, keepTemporariesMs?: number): Promise<void> {
    if (typeof keepTemporariesMs !== "number" || !Number.isFinite(keepTemporariesMs) || keepTemporariesMs < 0) return;
    try {
        const st: any = await withFsTimeout(fsp.stat(absFile), 5000, absFile);
        if (Date.now() - Number(st.mtimeMs || 0) > keepTemporariesMs) {
            await withFsTimeout(fsp.unlink(absFile), 5000, absFile);
        }
    } catch { /* 正在写入/已被删除/无权限：忽略，下次扫描再试 */ }
}

/** 扫描期间子项瞬时消失（被删除/改名/云盘占位切换）不是扫描错误，静默跳过（参考 Syncthing c904140b3）。 */
function isLanWalkTransientMissingError(e: any): boolean {
    const code = String(e?.code || "").toUpperCase();
    return code === "ENOENT" || code === "ENOTDIR";
}

/** 扫描取消信号：命中后抛 AbortError，由同步引擎统一按「已取消」收尾（参考 Syncthing f7f2e7c70 扫描期间检查取消）。 */
function throwIfLanScanAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    const err: any = new Error("同步扫描已取消");
    err.name = "AbortError";
    throw err;
}

async function walkFilesAsync(
    fsp: any,
    pathMod: any,
    abs: string,
    rel: string,
    out: Record<string, {size: number; mtimeMs: number; ctimeMs?: number}>,
    allow?: (rel: string) => boolean,
    limiter?: WalkLimiter,
    onScan?: (dir: string, files: number) => void,
    visitedDirs?: Set<string>,
    junctionsAsDirs = false,
    autoNormalize = false,
    keepTemporariesMs?: number,
    onScanError?: (rel: string, reason: string) => void,
    signal?: AbortSignal,
): Promise<void> {
    throwIfLanScanAborted(signal);
    const slot: WalkLimiter = limiter || {active: 0, queue: [] as Array<() => void>, head: 0, files: Object.keys(out).length};
    if (slot.files >= MAX_SCAN_FILES) return;
    if (junctionsAsDirs) {
        // junction 可能指向祖先目录形成环，也可能让同一目标被多个路径扫到：按真实路径去重。
        let real = abs;
        try { real = await withFsTimeout(fsp.realpath(abs), 10000, rel || abs); } catch { /* 拿不到真实路径时按原路径 */ }
        const key = String((globalThis as any).process?.platform || "") === "win32" ? real.toLowerCase() : real;
        const seen = visitedDirs || (visitedDirs = new Set<string>());
        if (seen.has(key)) return;
        seen.add(key);
    }
    await acquireWalkSlot(slot);
    let entries: any[] = [];
    try {
        entries = await withFsTimeout(fsp.readdir(abs, {withFileTypes: true}), 30000, abs);
    } catch (e) {
        // 子目录在遍历期间消失（ENOENT/ENOTDIR）按正常并发变更静默跳过；其它失败按 Syncthing scanErrors 上报，
        // 不静默吞掉。根目录（rel 为空）无论是权限错误还是瞬时消失都必须上报：空清单会被对端误判成目录被清空。
        if (onScanError && (!rel || !isLanWalkTransientMissingError(e))) onScanError(rel, `读取目录失败: ${(e as Error)?.message || e}`);
        entries = [];
    } finally {
        releaseWalkSlot(slot);
    }
    const pending: Array<Promise<void>> = [];
    // 逐目录汇报扫描进度:目录很多时界面不再只显示「扫描本地…」,能看到具体走到哪
    onScan?.(rel || "/", slot.files);
    throwIfLanScanAborted(signal);
    for (const e of entries) {
        throwIfLanScanAborted(signal);
        if (slot.files >= MAX_SCAN_FILES) break;
        const isSymlink = e.isSymbolicLink();
        let junctionIsDir = false;
        if (isSymlink) {
            if (!junctionsAsDirs) continue;
            try {
                const st: any = await withFsTimeout(fsp.stat(pathMod.join(abs, e.name)), 5000, e.name);
                junctionIsDir = st.isDirectory() && String((globalThis as any).process?.platform || "") === "win32"
                    && await isWindowsJunction(pathMod.join(abs, e.name));
            } catch { /* 断链或读不到目标的链接按普通符号链接跳过 */ }
            if (!junctionIsDir) continue;
        }
        let entryName = String(e.name || "");
        const originalAbs = pathMod.join(abs, entryName);
        // 分片传输的中间文件(.lansync-part-*/.lansync-upload-*)永远不同步；
        // 同时按 Syncthing KeepTemporariesH 清理超过保留时长的旧临时文件（正在写入的 mtime 很新，不会误删）。
        if (entryName.includes(".lansync-part-") || entryName.includes(".lansync-upload-")) {
            if (e.isFile()) await cleanupStaleWalkTemp(fsp, originalAbs, keepTemporariesMs);
            continue;
        }
        // 自动规范化放在忽略规则判断之后（与 Syncthing walk.go 一致）：被忽略的路径不改名、不进入扫描。
        let normalizedName = entryName;
        if (autoNormalize && !isSymlink && entryName) {
            const platform = String((globalThis as any).process?.platform || "");
            const normalized = platform === "darwin" ? entryName.normalize("NFD") : entryName.normalize("NFC");
            if (normalized) normalizedName = normalized;
        }
        const candidateRel = rel ? rel + "/" + normalizedName : normalizedName;
        if (isLanSyncInternalRel(candidateRel)) continue;
        if (allow && !allow((e.isDirectory() || junctionIsDir) ? candidateRel + "/" : candidateRel)) continue;
        if (normalizedName !== entryName) {
            const ok = await normalizeWalkedEntryName(fsp, pathMod, abs, entryName, normalizedName);
            if (!ok) continue;
            entryName = normalizedName;
        }
        const childAbs = pathMod.join(abs, entryName);
        const childRel = rel ? rel + "/" + entryName : entryName;
        if (e.isDirectory() || junctionIsDir) {
            pending.push(walkFilesAsync(fsp, pathMod, childAbs, childRel, out, allow, slot, onScan, visitedDirs, junctionsAsDirs, autoNormalize, keepTemporariesMs, onScanError, signal));
            continue;
        }
        if (!e.isFile()) continue;
        if (slot.files >= MAX_SCAN_FILES) break;
        slot.files++;
        // 单文件 stat 也走全局并发池:云盘上每文件 stat 有固定延迟,串行等 5 万次会拖几分钟
        pending.push((async () => {
            await acquireWalkSlot(slot);
            try {
                throwIfLanScanAborted(signal);
                const st: any = await withFsTimeout(fsp.stat(childAbs), 20000, childRel);
                const permissions = lanSyncPermissionsFromStat(st);
                out[childRel] = {size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ...(permissions !== undefined ? {permissions} : {})};
            } catch (e) {
                // 文件在扫描期间被删除/改名（ENOENT/ENOTDIR）静默跳过，其他失败按 scanErrors 上报。
                if (!isLanWalkTransientMissingError(e)) onScanError?.(childRel, `读取文件信息失败: ${(e as Error)?.message || e}`);
                slot.files--;
            } finally {
                releaseWalkSlot(slot);
            }
        })());
    }
    if (pending.length > 0) await Promise.all(pending);
}

/** 测试：遍历期间子目录/文件瞬时消失（ENOENT/ENOTDIR）不记为扫描错误，权限等真实错误仍上报。 */
export async function lanSyncWalkTransientMissingForTest(): Promise<{files: string[]; errors: Array<{rel: string; reason: string}>}> {
    const req = reqNode();
    const pathMod = req("path");
    const makeErr = (code: string, message: string): Error => Object.assign(new Error(message), {code});
    const mkEntry = (name: string, kind: "file" | "dir"): any => ({
        name,
        isFile: () => kind === "file",
        isDirectory: () => kind === "dir",
        isSymbolicLink: () => false,
    });
    const fakePromises = {
        readdir: async (abs: string): Promise<any[]> => {
            const base = pathMod.basename(String(abs || ""));
            if (base === "vanish-dir") throw makeErr("ENOENT", "vanish-dir disappeared");
            if (base === "denied-dir") throw makeErr("EACCES", "denied-dir permission denied");
            return [
                mkEntry("ok.txt", "file"),
                mkEntry("vanish-file.txt", "file"),
                mkEntry("vanish-dir", "dir"),
                mkEntry("denied-file.txt", "file"),
                mkEntry("denied-dir", "dir"),
            ];
        },
        stat: async (abs: string): Promise<any> => {
            const base = pathMod.basename(String(abs || ""));
            if (base === "vanish-file.txt") throw makeErr("ENOENT", "vanish-file.txt disappeared");
            if (base === "denied-file.txt") throw makeErr("EACCES", "denied-file.txt permission denied");
            return {size: 1, mtimeMs: 1700000000000, ctimeMs: 1700000000000};
        },
    };
    const files: Record<string, {size: number; mtimeMs: number; ctimeMs?: number}> = {};
    const errors: Array<{rel: string; reason: string}> = [];
    await walkFilesAsync(
        fakePromises,
        pathMod,
        pathMod.join("/virtual-walk-root"),
        "",
        files,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        false,
        undefined,
        (rel, reason) => errors.push({rel, reason}),
    );
    return {files: Object.keys(files).sort(), errors};
}

function ensureParentDirs(f: any, pathMod: any, absFile: string, opts?: {copyOwnershipFromParent?: boolean}): void {
    const dir = pathMod.dirname(absFile);
    lanSyncMkdirWithOwnershipSync(f, pathMod, dir, opts?.copyOwnershipFromParent === true);
}

// 异步建父目录(桌面端写路径用):与读一样,同步 mkdir 在云盘目录下可能被拖住
// 开启 CopyOwnershipFromParent 时按 Syncthing mkdirAllWithOwnership 逐级建目录并沿用父目录属主。
async function ensureParentDirsAsync(f: any, pathMod: any, absFile: string, opts?: {copyOwnershipFromParent?: boolean}): Promise<void> {
    const dir = pathMod.dirname(absFile);
    if (opts?.copyOwnershipFromParent === true && lanSyncOwnershipSupported()) {
        lanSyncMkdirWithOwnershipSync(f, pathMod, dir, true);
        return;
    }
    try { await f.promises.mkdir(dir, {recursive: true}); } catch { await f.mkdirSync(dir, {recursive: true}); }
}

/** 冲突副本时间戳（本机文件/目录类型冲突另存名字，与同步引擎冲突副本模板一致） */
function nativeConflictStamp(now = Date.now()): string {
    const d = new Date(now);
    const p2 = (n: number): string => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}${p2(d.getMinutes())}`;
}

/** 为原生文件系统里的本地原条目生成不重名的「冲突副本」绝对路径 */
function nextNativeConflictCopyPath(f: any, pathMod: any, absPath: string, now = Date.now()): string {
    const dir = pathMod.dirname(absPath);
    const base = pathMod.basename(absPath);
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    const stamp = nativeConflictStamp(now);
    let candidate = "";
    for (let i = 0; i < 100; i++) {
        const suffix = i === 0 ? "" : ` ${i + 1}`;
        candidate = pathMod.join(dir, `${stem}（冲突副本 ${stamp}${suffix}）${ext}`);
        try {
            f.lstatSync(candidate);
        } catch (e: any) {
            if (e?.code === "ENOENT") return candidate;
            throw e;
        }
    }
    return pathMod.join(dir, `${stem}（冲突副本 ${stamp} ${Date.now().toString(36)}）${ext}`);
}

function nativeFsPair(f?: any, pathMod?: any): {f: any; pathMod: any} {
    // 仅补齐缺失项：移动端（无 Node 集成）调用带显式 f/pathMod 的纯逻辑 helper 时不应触发 reqNode。
    let nreq: any = null;
    const need = (name: string): any => {
        if (!nreq) nreq = reqNode();
        return nreq(name);
    };
    return {f: f || need("fs"), pathMod: pathMod || need("path")};
}

function syncRelSegments(rel: string): string[] {
    return String(rel || "").replace(/\\/g, "/").split("/").filter(Boolean);
}

/**
 * 检查同步相对路径的所有父级目录是否经过符号链接/junction（参考 Syncthing
 * osutil.TraversesSymlink / TestDeleteBehindSymlink）：命中返回该符号链接绝对路径，
 * 未命中返回 null。根目录本身允许是符号链接，只检查任务根内的相对父级。
 */
export function lanSyncNativeSymlinkParent(root: string, rel: string, f?: any, pathMod?: any): string | null {
    const pair = nativeFsPair(f, pathMod);
    const absRoot = pair.pathMod.resolve(root);
    const segs = syncRelSegments(rel);
    if (segs.length <= 1) return null;
    let cur = absRoot;
    for (let i = 0; i < segs.length - 1; i++) {
        cur = pair.pathMod.join(cur, segs[i]);
        let st: any;
        try {
            st = pair.f.lstatSync(cur);
        } catch (e: any) {
            if (e?.code === "ENOENT" || e?.code === "ENOTDIR") break;
            throw e;
        }
        if (st.isSymbolicLink()) return cur;
    }
    return null;
}

function symlinkTraversalError(rel: string, linkAbs: string): Error {
    const err: any = new Error(`路径经过符号链接，已拒绝越界访问: ${rel}`);
    err.code = "LAN_SYMLINK_TRAVERSAL";
    err.link = linkAbs;
    return err;
}

function lanSyncRootEscapeError(rel: string, targetAbs: string): Error {
    const err: any = new Error(`路径越出同步根，已拒绝访问: ${rel}`);
    err.code = "LAN_SYMLINK_TRAVERSAL";
    err.link = targetAbs;
    return err;
}

function lanSyncCallRealpathSync(f: any, p: string): string {
    const fn = f?.realpathSync;
    const native = fn?.native;
    if (typeof native === "function") return String(native(p));
    if (typeof fn === "function") return String(fn(p));
    throw new Error("realpathSync unavailable");
}

interface LanSyncAbsPathParts {
    volume: string;
    segments: string[];
}

function lanSyncParseAbsPathParts(raw: string, windows: boolean): LanSyncAbsPathParts | null {
    let p = String(raw ?? "");
    if (!p) return null;
    if (windows) {
        p = p.replace(/\\/g, "/");
        if (p.startsWith("//?/UNC/")) p = "//" + p.slice(8);
        else if (p.startsWith("//?/")) p = p.slice(4);
    }
    let volume = "";
    let rest = "";
    if (windows) {
        const drive = /^([A-Za-z]):(?:\/|$)/.exec(p);
        if (drive) {
            volume = drive[1] + ":";
            rest = p.slice(drive[0].length);
        } else if (p.startsWith("//")) {
            const body = p.slice(2).split("/").filter(Boolean);
            if (body.length < 2) return null;
            volume = `//${body[0]}/${body[1]}`;
            rest = body.slice(2).join("/");
        } else {
            return null;
        }
    } else {
        if (!p.startsWith("/")) return null;
        volume = "/";
        rest = p.slice(1);
    }
    const segments: string[] = [];
    for (const seg of rest.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") return null;
        segments.push(seg);
    }
    return {volume, segments};
}

/**
 * 参考 Syncthing 8b76c4fae：判断已解析的绝对目标是否位于同步根内并返回剩余相对路径（保留目标原大小写与 Unicode 形式）。
 * 不依赖 path.relative 的字符串长度切片：Windows 大小写、长 s（ſ）、NFC/NFD 等价字符折叠后会改变路径长度，
 * 逐段折叠比较可避免把根内路径误判为 `..` 越界；不在根内/非绝对路径返回 null，根自身返回空字符串。
 */
export function lanSyncPathRelUnderRoot(targetAbs: string, rootAbs: string, windows = false): string | null {
    const root = lanSyncParseAbsPathParts(rootAbs, windows);
    const target = lanSyncParseAbsPathParts(targetAbs, windows);
    if (!root || !target) return null;
    const fold = (s: string): string => windows ? lanSyncFoldPath(s) : s;
    if (fold(root.volume) !== fold(target.volume)) return null;
    if (root.segments.length > target.segments.length) return null;
    for (let i = 0; i < root.segments.length; i++) {
        if (fold(root.segments[i]) !== fold(target.segments[i])) return null;
    }
    return target.segments.slice(root.segments.length).join("/");
}

/**
 * 同步根真实路径边界（参考 Syncthing 738262989 的 os.Root 沙箱）：
 * lstat 链检查只防已知名称的链接，无法识别在检查后被替换的父目录/Windows junction/内存文件系统别名。
 * 这里再按真实路径做一次包含校验，缺失目标向上找最近已存在祖先，最终路径必须仍在根的真实路径内。
 */
export function lanSyncAssertNativePathWithinRoot(
    root: string,
    targetAbs: string,
    rel: string,
    f?: any,
    pathMod?: any,
    opts?: {allowFinalSymlink?: boolean},
): string {
    const pair = nativeFsPair(f, pathMod);
    const absRoot = pair.pathMod.resolve(root);
    const absTarget = pair.pathMod.resolve(targetAbs);
    const windowsPath = pair.pathMod.sep === "\\";
    const lexRel = lanSyncPathRelUnderRoot(absTarget, absRoot, windowsPath);
    if (lexRel === null) throw lanSyncRootEscapeError(rel, absTarget);
    if (typeof pair.f?.realpathSync !== "function") return absTarget;
    const realRoot = lanSyncCallRealpathSync(pair.f, absRoot);
    let finalIsSymlink = false;
    if (opts?.allowFinalSymlink === true) {
        try {
            finalIsSymlink = pair.f.lstatSync(absTarget)?.isSymbolicLink?.() === true;
        } catch (e: any) {
            if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
        }
    }
    const resolveNearest = (target: string): string => {
        try {
            return lanSyncCallRealpathSync(pair.f, target);
        } catch (e: any) {
            if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
        }
        const tail: string[] = [];
        let cur = target;
        while (true) {
            const parent = pair.pathMod.dirname(cur);
            if (!parent || parent === cur) return pair.pathMod.resolve(target);
            tail.unshift(pair.pathMod.basename(cur));
            cur = parent;
            try {
                const rp = lanSyncCallRealpathSync(pair.f, cur);
                return pair.pathMod.join(rp, ...tail);
            } catch (e: any) {
                if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
            }
        }
    };
    const realTarget = finalIsSymlink
        ? pair.pathMod.join(resolveNearest(pair.pathMod.dirname(absTarget)), pair.pathMod.basename(absTarget))
        : resolveNearest(absTarget);
    const realRel = lanSyncPathRelUnderRoot(realTarget, realRoot, windowsPath);
    if (realRel === null) {
        throw lanSyncRootEscapeError(rel, absTarget);
    }
    return absTarget;
}

/** 只校验父级符号链接（删除/重命名/续传分片等不应顺带改动本地目录结构的操作使用） */
export function lanSyncGuardNativePathParents(root: string, rel: string, f?: any, pathMod?: any): void {
    const hit = lanSyncNativeSymlinkParent(root, rel, f, pathMod);
    if (hit) throw symlinkTraversalError(rel, hit);
}

/**
 * 写入前路径准备（参考 Syncthing checkParent / TraversesSymlink 与
 * TestSRConflictReplaceFileByDir 的文件↔目录替换语义）：
 *  - 父级经过符号链接/junction：抛错拒绝，避免写到任务根外；
 *  - 父级路径被同名文件占用：把该本地文件另存为冲突副本，再让目录结构建立；
 *  - 目标路径被同名目录占用：把该本地目录整体另存为冲突副本，再写入远端文件。
 * 这样文件/目录类型替换不会直接失败，也不会丢失本地已有内容。
 */
export function lanSyncPrepareNativeWritePath(root: string, rel: string, f?: any, pathMod?: any): {full: string; moved: Array<{from: string; to: string}>} {
    if (!isValidSyncRelPath(rel)) throw new Error(`路径非法: ${rel}`);
    const pair = nativeFsPair(f, pathMod);
    const absRoot = pair.pathMod.resolve(root);
    const segs = syncRelSegments(rel);
    const moved: Array<{from: string; to: string}> = [];
    let cur = absRoot;
    for (let i = 0; i < segs.length - 1; i++) {
        cur = pair.pathMod.join(cur, segs[i]);
        let st: any;
        try {
            st = pair.f.lstatSync(cur);
        } catch (e: any) {
            if (e?.code === "ENOENT" || e?.code === "ENOTDIR") break;
            throw e;
        }
        if (st.isSymbolicLink()) throw symlinkTraversalError(rel, cur);
        if (!st.isDirectory()) {
            const conflict = nextNativeConflictCopyPath(pair.f, pair.pathMod, cur);
            pair.f.renameSync(cur, conflict);
            moved.push({from: cur, to: conflict});
            break;
        }
    }
    const full = pair.pathMod.join(absRoot, rel);
    let target: any = null;
    try {
        target = pair.f.lstatSync(full);
    } catch (e: any) {
        if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw e;
    }
    if (target && target.isDirectory()) {
        const conflict = nextNativeConflictCopyPath(pair.f, pair.pathMod, full);
        pair.f.renameSync(full, conflict);
        moved.push({from: full, to: conflict});
    }
    if (moved.length) {
        recordLanVerbose("fs", "文件/目录类型冲突：本地原条目已另存为冲突副本", {
            rel,
            moved: moved.map(m => ({
                from: pair.pathMod.relative(absRoot, m.from).replace(/\\/g, "/"),
                to: pair.pathMod.relative(absRoot, m.to).replace(/\\/g, "/"),
            })),
        });
    }
    // 写入目标可能是将被替换的符号链接本身（不跟随），此时校验父目录真实路径仍位于根内。
    lanSyncAssertNativePathWithinRoot(root, full, rel, pair.f, pair.pathMod, {allowFinalSymlink: true});
    return {full, moved};
}

function lanSyncNotRegularFileError(rel: string): Error {
    const err: any = new Error(`路径不是普通文件，已拒绝访问: ${rel}`);
    err.code = "LAN_NOT_REGULAR_FILE";
    return err;
}

function lanSyncInvalidRelPathError(rel: string): Error {
    const err: any = new Error(`路径非法: ${rel}`);
    err.code = "LAN_INVALID_REL_PATH";
    return err;
}

/**
 * 本地共享根读取/stat 路径边界（参考 Syncthing 738262989 的 os.Root + O_NOFOLLOW 混合思路）：
 *  - 父级目录经过符号链接/junction 拒绝；
 *  - 最终项本身是符号链接/junction 或不是普通文件也拒绝；
 *  - 返回校验后的绝对路径，调用方再以无跟随 open 读取，减轻先检查后替换的竞态。
 */
export function lanSyncGuardNativeReadPath(root: string, rel: string, f?: any, pathMod?: any): string {
    if (!isValidSyncRelPath(rel)) throw lanSyncInvalidRelPathError(rel);
    const pair = nativeFsPair(f, pathMod);
    const parentHit = lanSyncNativeSymlinkParent(root, rel, pair.f, pair.pathMod);
    if (parentHit) throw symlinkTraversalError(rel, parentHit);
    const absRoot = pair.pathMod.resolve(root);
    const full = pair.pathMod.join(absRoot, rel);
    let st: any;
    try {
        st = pair.f.lstatSync(full);
    } catch (e: any) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
            const err: any = new Error(`文件不存在: ${rel}`);
            err.code = e.code;
            throw err;
        }
        throw e;
    }
    if (st.isSymbolicLink()) throw symlinkTraversalError(rel, full);
    if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
    lanSyncAssertNativePathWithinRoot(root, full, rel, pair.f, pair.pathMod);
    return full;
}

/** 对齐 Syncthing OptFollow：仅忽略规则文件允许最终项为符号链接，父级仍禁止穿越链接。 */
export function lanSyncGuardNativeFollowFinalPath(root: string, rel: string, f?: any, pathMod?: any): string {
    if (!isValidSyncRelPath(rel)) throw lanSyncInvalidRelPathError(rel);
    const pair = nativeFsPair(f, pathMod);
    const parentHit = lanSyncNativeSymlinkParent(root, rel, pair.f, pair.pathMod);
    if (parentHit) throw symlinkTraversalError(rel, parentHit);
    return pair.pathMod.join(pair.pathMod.resolve(root), rel);
}

/** 打开本地文件读取句柄：Unix 优先 O_NOFOLLOW 内核级拒绝最终项符号链接，并在打开后复查 lstat 与 fstat。
 *  allowSymlinkFinal 仅用于 .stignore/#include：允许最终项符号链接，但仍校验打开后的句柄是普通文件。 */
async function lanSyncOpenReadHandleAsync(f: any, full: string, rel: string, opts?: {allowSymlinkFinal?: boolean; root?: string; pathMod?: any}): Promise<any> {
    const c = f?.constants || {};
    const noFollow = Number(c.O_NOFOLLOW) || 0;
    let fh: any;
    if (opts?.allowSymlinkFinal === true) {
        fh = await f.promises.open(full, "r");
        try {
            const st = await fh.stat();
            if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
            return fh;
        } catch (e) {
            try { await fh.close(); } catch { /* 忽略 */ }
            throw e;
        }
    }
    if (!syncHostIsWindows() && noFollow > 0) {
        try {
            fh = await f.promises.open(full, (Number(c.O_RDONLY) || 0) | noFollow);
        } catch (e: any) {
            if (e?.code === "ELOOP") throw symlinkTraversalError(rel, full);
            throw e;
        }
    } else {
        fh = await f.promises.open(full, "r");
    }
    try {
        const lst = await f.promises.lstat(full);
        if (lst.isSymbolicLink()) throw symlinkTraversalError(rel, full);
        const st = await fh.stat();
        if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, full, rel, f, opts.pathMod);
        return fh;
    } catch (e) {
        try { await fh.close(); } catch { /* 忽略 */ }
        throw e;
    }
}

/** 原子写临时文件/覆盖目标时打开写句柄：独占新建用 wx，覆盖写 Unix 用 O_NOFOLLOW，拒绝最终项符号链接；打开后再次复核真实路径边界。 */
async function lanSyncOpenWriteNoFollowAsync(
    f: any,
    target: string,
    rel: string,
    exclusive: boolean,
    opts?: {root?: string; pathMod?: any},
): Promise<any> {
    if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, target, rel, f, opts.pathMod);
    let fh: any;
    if (exclusive) {
        try {
            fh = await f.promises.open(target, "wx", 0o666);
        } catch (e: any) {
            if (e?.code === "EEXIST") {
                const err: any = new Error(`临时文件已存在或为符号链接，已拒绝覆盖: ${rel}`);
                err.code = "LAN_SYMLINK_TRAVERSAL";
                throw err;
            }
            throw e;
        }
    } else {
        const c = f?.constants || {};
        const noFollow = Number(c.O_NOFOLLOW) || 0;
        if (!syncHostIsWindows() && noFollow > 0) {
            try {
                fh = await f.promises.open(target, (Number(c.O_WRONLY) || 0) | (Number(c.O_CREAT) || 0) | noFollow, 0o666);
            } catch (e: any) {
                if (e?.code === "ELOOP") throw symlinkTraversalError(rel, target);
                throw e;
            }
        } else {
            let st: any = null;
            try { st = await f.promises.lstat(target); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
            if (st?.isSymbolicLink()) throw symlinkTraversalError(rel, target);
            if (st) {
                // 不用 "w" 避免在边界复核前截断；由调用方校验句柄后再 truncate(0)。
                fh = await f.promises.open(target, "r+");
            } else {
                try {
                    fh = await f.promises.open(target, "wx", 0o666);
                } catch (e: any) {
                    if (e?.code === "EEXIST") {
                        const cur = await f.promises.lstat(target);
                        if (cur?.isSymbolicLink()) throw symlinkTraversalError(rel, target);
                    }
                    throw e;
                }
            }
        }
    }
    try {
        const st = await fh.stat();
        if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, target, rel, f, opts.pathMod);
        return fh;
    } catch (e) {
        try { await fh.close(); } catch { /* 忽略 */ }
        throw e;
    }
}

/** 检查分片临时文件：不存在返回 exists=false；符号链接/非普通文件抛出边界错误。 */
export function lanSyncInspectChunkPartSync(f: any, tmp: string, rel: string): {exists: boolean; size: number} {
    let st: any;
    try {
        st = f.lstatSync(tmp);
    } catch (e: any) {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return {exists: false, size: 0};
        throw e;
    }
    if (st.isSymbolicLink()) throw symlinkTraversalError(rel, tmp);
    if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
    return {exists: true, size: Number(st.size) || 0};
}

/**
 * 追加写分片临时文件（参考 Syncthing 738262989：新文件 O_EXCL 创建，断点续传用 O_NOFOLLOW 打开；
 * 防止任务根内被放置符号链接把分片内容写到根外）。给出 root 时全程复核真实路径边界，
 * 并可在写入前把更长分片截断到指定长度（断点回退），写入使用显式偏移而非路径级 O_APPEND。
 */
export async function lanSyncAppendChunkPartAsync(
    f: any,
    tmp: string,
    rel: string,
    bytes: Buffer | Uint8Array,
    opts?: {fsync?: boolean; root?: string; pathMod?: any; truncateTo?: number},
): Promise<{size: number; existed: boolean}> {
    if (opts?.root) {
        lanSyncGuardNativePathParents(opts.root, rel, f, opts.pathMod);
        lanSyncAssertNativePathWithinRoot(opts.root, tmp, rel, f, opts.pathMod);
    }
    const part = lanSyncInspectChunkPartSync(f, tmp, rel);
    const openExisting = async (): Promise<any> => {
        const c = f?.constants || {};
        const noFollow = Number(c.O_NOFOLLOW) || 0;
        if (!syncHostIsWindows() && noFollow > 0) {
            try {
                return await f.promises.open(tmp, (Number(c.O_RDWR) || 0) | (Number(c.O_CREAT) || 0) | noFollow, 0o666);
            } catch (e: any) {
                if (e?.code === "ELOOP") throw symlinkTraversalError(rel, tmp);
                throw e;
            }
        }
        const cur = f.lstatSync(tmp);
        if (cur.isSymbolicLink()) throw symlinkTraversalError(rel, tmp);
        if (!cur.isFile()) throw lanSyncNotRegularFileError(rel);
        try {
            return await f.promises.open(tmp, "r+");
        } catch (e: any) {
            if (e?.code === "ENOENT") return await f.promises.open(tmp, "wx", 0o666);
            throw e;
        }
    };
    let fh: any;
    if (!part.exists) {
        try {
            fh = await f.promises.open(tmp, "wx", 0o666);
        } catch (e: any) {
            if (e?.code !== "EEXIST") throw e;
            fh = await openExisting();
        }
    } else {
        fh = await openExisting();
    }
    try {
        const st = await fh.stat();
        if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, tmp, rel, f, opts.pathMod);
        let pos = Number(st.size) || 0;
        const truncateTo = opts?.truncateTo;
        if (truncateTo !== undefined) {
            const targetSize = Math.max(0, Number(truncateTo) || 0);
            if (pos > targetSize) {
                if (typeof fh.truncate === "function") await fh.truncate(targetSize);
                else if (typeof fh.truncateSync === "function") fh.truncateSync(targetSize);
                else throw new Error(`无法截断分片临时文件: ${rel}`);
                pos = targetSize;
            }
        }
        const data: any = bytes;
        let written = 0;
        while (written < data.length) {
            if (typeof fh.write === "function") {
                const r = await fh.write(data, written, data.length - written, pos + written);
                const n = Number(r?.bytesWritten ?? r);
                if (!Number.isFinite(n) || n <= 0) throw new Error(`写入分片临时文件失败: ${rel}`);
                written += n;
            } else {
                await fh.writeFile(data);
                written = data.length;
                pos = 0;
                break;
            }
        }
        if (opts?.fsync) await fh.sync();
        const st2 = await fh.stat();
        return {size: Number(st2.size) || (written ? pos + written : 0), existed: part.exists};
    } finally {
        try { await fh.close(); } catch { /* 忽略 */ }
    }
}

/** 新建独占临时文件并写入（不会跟随已存在的符号链接，用于原子写临时文件）。 */
export function lanSyncWriteNewTempSync(
    f: any,
    tmp: string,
    rel: string,
    bytes: Buffer | Uint8Array,
    fsync = false,
    opts?: {root?: string; pathMod?: any},
): number {
    if (opts?.root) {
        lanSyncGuardNativePathParents(opts.root, rel, f, opts.pathMod);
        lanSyncAssertNativePathWithinRoot(opts.root, tmp, rel, f, opts.pathMod);
    }
    let fd = -1;
    try {
        try {
            fd = f.openSync(tmp, "wx", 0o666);
        } catch (e: any) {
            if (e?.code === "EEXIST") throw symlinkTraversalError(rel, tmp);
            throw e;
        }
        const fst = f.fstatSync(fd);
        if (!fst.isFile()) throw lanSyncNotRegularFileError(rel);
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, tmp, rel, f, opts.pathMod);
        let written = 0;
        while (written < bytes.length) {
            const n = f.writeSync(fd, bytes, written, bytes.length - written, null);
            if (!n || n <= 0) throw new Error(`写入临时文件失败: ${rel}`);
            written += n;
        }
        if (fsync) f.fsyncSync(fd);
        return Number(f.fstatSync(fd).size) || written;
    } finally {
        if (fd >= 0) {
            try { f.closeSync(fd); } catch { /* 忽略 */ }
        }
    }
}

/** 覆盖写已有/新建目标但不跟随最终项符号链接（Unix 用 O_NOFOLLOW，其他平台先 lstat/打开后复核再 truncate）。 */
export function lanSyncWriteFileNoFollowSync(
    f: any,
    full: string,
    rel: string,
    bytes: Buffer | Uint8Array,
    fsync = false,
    opts?: {root?: string; pathMod?: any},
): number {
    if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, full, rel, f, opts.pathMod);
    let fd = -1;
    try {
        const c = f?.constants || {};
        const noFollow = Number(c.O_NOFOLLOW) || 0;
        if (!syncHostIsWindows() && noFollow > 0) {
            try {
                fd = f.openSync(full, (Number(c.O_WRONLY) || 0) | (Number(c.O_CREAT) || 0) | noFollow, 0o666);
            } catch (e: any) {
                if (e?.code === "ELOOP") throw symlinkTraversalError(rel, full);
                throw e;
            }
        } else {
            let st: any = null;
            try { st = f.lstatSync(full); } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
            if (st?.isSymbolicLink()) throw symlinkTraversalError(rel, full);
            if (st) {
                fd = f.openSync(full, "r+");
            } else {
                try {
                    fd = f.openSync(full, "wx", 0o666);
                } catch (e: any) {
                    if (e?.code === "EEXIST") {
                        let cur: any = null;
                        try { cur = f.lstatSync(full); } catch { /* 保持原错误 */ }
                        if (cur?.isSymbolicLink()) throw symlinkTraversalError(rel, full);
                    }
                    throw e;
                }
            }
        }
        const fst = f.fstatSync(fd);
        if (!fst.isFile()) throw lanSyncNotRegularFileError(rel);
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, full, rel, f, opts.pathMod);
        // 先完成类型与根边界复核，再截断，避免竞态下误清空根外文件。
        if (typeof f.ftruncateSync === "function") f.ftruncateSync(fd, 0);
        else f.truncateSync(full, 0);
        let written = 0;
        while (written < bytes.length) {
            const n = f.writeSync(fd, bytes, written, bytes.length - written, null);
            if (!n || n <= 0) throw new Error(`写入目标文件失败: ${rel}`);
            written += n;
        }
        if (fsync) f.fsyncSync(fd);
        return Number(f.fstatSync(fd).size) || written;
    } finally {
        if (fd >= 0) {
            try { f.closeSync(fd); } catch { /* 忽略 */ }
        }
    }
}

/**
 * 首轮（无基线）同内容快捷判定（参考 Syncthing f07853b51：应用元数据快捷路径前必须验证本地变化；
 * 参考 d6d0181f7：条目一致性必须比较内容证据，不能只凭 mtime 忽略大小/块差异）：
 * - 两侧体积都已知且不同 → 直接判定不同内容（即使哈希声明相同也不采信）；
 * - 两侧哈希算法一致时按哈希结论拍板（相同→同内容，不同→绝不能因 mtime 接近而跳过）；
 * - 仅当两侧体积都已知且相等、mtime 接近（≤2s）时才保留「自己写过去的」快捷路径；
 * - 体积未知（如移动端内核扫描返回 -1）时不凭 mtime 拍板，返回 null 继续探体积/读内容比对。
 */
export function lanSyncFirstSyncFastSameContent(
    l: {size?: number; mtimeMs?: number; hash?: string},
    r: {size?: number; mtimeMs?: number; hash?: string},
): boolean | null {
    const lSize = sizeKnown(l?.size);
    const rSize = sizeKnown(r?.size);
    if (lSize && rSize && l.size !== r.size) return false;
    const lh = String(l?.hash || "").trim();
    const rh = String(r?.hash || "").trim();
    const lc = lh.indexOf(":");
    const rc = rh.indexOf(":");
    if (lc > 0 && rc > 0 && lh.slice(0, lc) === rh.slice(0, rc)) {
        return lh.slice(lc + 1) === rh.slice(rc + 1);
    }
    const lm = Number(l?.mtimeMs || 0);
    const rm = Number(r?.mtimeMs || 0);
    if (lSize && rSize && lm > 0 && rm > 0 && Math.abs(lm - rm) <= 2000) return true;
    return null;
}

/**
 * 应用「同内容仅补基线」快捷路径前，核对本地扫描快照是否仍是当前磁盘状态（参考 Syncthing f07853b51）：
 * 文件消失、大小与扫描时已知大小不一致、或 mtime 偏离扫描快照超过 2 秒时返回 false，
 * 调用方应跳过本轮并等待下一轮重新扫描，避免拿过期的本机元数据直接提交基线或覆盖新改动。
 */
export async function lanSyncVerifyScannedLocalItem(
    localFs: Pick<SyncFs, "stat">,
    localRoot: string,
    rel: string,
    meta: {size?: number; mtimeMs?: number},
): Promise<boolean> {
    if (!localFs || typeof localFs.stat !== "function") return false;
    try {
        const st = await localFs.stat(localRoot, rel);
        if (!st) return false;
        if (sizeKnown(meta?.size)) {
            if (!sizeKnown(st.size) || st.size !== meta.size) return false;
        }
        const expectedM = Number(meta?.mtimeMs || 0);
        const actualM = Number(st.mtimeMs || 0);
        if (expectedM > 0) {
            if (!Number.isFinite(actualM) || actualM <= 0) return false;
            if (Math.abs(actualM - expectedM) > 2000) return false;
        }
        return true;
    } catch {
        return false;
    }
}

/** 判断 candidate 是否 origRel 的冲突副本（兼容本插件中文名与 Syncthing .sync-conflict- 命名） */
export function lanSyncIsConflictCopyForOrigin(origRel: string, candidate: string): boolean {
    if (!origRel || !candidate || origRel === candidate) return false;
    const slash = origRel.lastIndexOf("/");
    const dir = slash >= 0 ? origRel.slice(0, slash + 1) : "";
    const base = slash >= 0 ? origRel.slice(slash + 1) : origRel;
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : "";
    if (candidate.startsWith(`${dir}${stem}（冲突副本 `) && candidate.endsWith(`）${ext}`)) return true;
    return candidate.startsWith(`${dir}${stem}.sync-conflict-`) && candidate.endsWith(ext);
}

/** 调试/测试：0.6.504 路径安全与文件/目录类型冲突另存、Syncthing .sync-conflict- 副本识别 */
export async function lanSyncReferenceEnhancements0504ForTest(): Promise<string> {
    const nreq = reqNode();
    const fs = nreq("fs");
    const pathMod = nreq("path");
    const os = nreq("os");
    const base = pathMod.join(os.tmpdir(), `syfe-lan-0504-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`);
    const root = pathMod.join(base, "root");
    const realDir = pathMod.join(root, "real");
    const linkPath = pathMod.join(root, "link");
    try {
        fs.mkdirSync(realDir, {recursive: true});
        fs.writeFileSync(pathMod.join(realDir, "keep.txt"), "KEEP-CONTENT");
        fs.writeFileSync(pathMod.join(realDir, "target.txt"), "TARGET-CONTENT");
        let linkType = "";
        for (const kind of (syncHostIsWindows() ? ["junction", "dir"] : ["dir"])) {
            try {
                fs.symlinkSync(realDir, linkPath, kind);
                linkType = kind;
                break;
            } catch (e: any) {
                linkType = `failed:${kind}:${String(e?.code || e?.message || e)}`;
            }
        }
        const out: any = {linkType};
        if (linkType && !linkType.startsWith("failed")) {
            const hit = lanSyncNativeSymlinkParent(root, "link/new.txt", fs, pathMod);
            out.symlinkDetected = !!hit && pathMod.basename(hit) === "link";
            try {
                lanSyncPrepareNativeWritePath(root, "link/new.txt", fs, pathMod);
                out.guardWriteRejected = false;
            } catch (e: any) {
                out.guardWriteRejected = e?.code === "LAN_SYMLINK_TRAVERSAL" && /符号链接/.test(String(e?.message || ""));
            }
            try {
                await nativeSyncFs.write(root, "link/new.txt", Buffer.from("EVIL").toString("base64"), Date.now());
                out.nativeWriteRejected = false;
            } catch (e: any) {
                out.nativeWriteRejected = /符号链接/.test(String(e?.message || ""));
            }
            out.outsideWriteUntouched = !fs.existsSync(pathMod.join(realDir, "new.txt"));
            try {
                await nativeSyncFs.remove!(root, "link/keep.txt");
                out.nativeRemoveRejected = false;
            } catch (e: any) {
                out.nativeRemoveRejected = /符号链接/.test(String(e?.message || ""));
            }
            out.outsideRemoveUntouched = fs.existsSync(pathMod.join(realDir, "keep.txt"));
            try {
                await nativeSyncFs.rename!(root, "link/target.txt", "renamed.txt");
                out.nativeRenameRejected = false;
            } catch (e: any) {
                out.nativeRenameRejected = /符号链接/.test(String(e?.message || ""));
            }
            out.outsideRenameUntouched = fs.existsSync(pathMod.join(realDir, "target.txt")) && !fs.existsSync(pathMod.join(root, "renamed.txt"));
        }
        // 父级路径被同名文件占用：本地文件另存为冲突副本，再写入远端子文件
        fs.writeFileSync(pathMod.join(root, "docs"), "LOCAL-DOCS-FILE");
        await nativeSyncFs.write(root, "docs/child.md", Buffer.from("REMOTE-CHILD").toString("base64"), Date.now());
        const docsConflict = fs.readdirSync(root).find((n: string) =>
            n.startsWith("docs（冲突副本 ") && fs.statSync(pathMod.join(root, n)).isFile());
        out.parentFileConflict = {
            childWritten: fs.existsSync(pathMod.join(root, "docs", "child.md")) && fs.statSync(pathMod.join(root, "docs")).isDirectory()
                && fs.readFileSync(pathMod.join(root, "docs", "child.md"), "utf8") === "REMOTE-CHILD",
            conflictCopy: docsConflict || "",
            originalPreserved: !!docsConflict && fs.readFileSync(pathMod.join(root, docsConflict), "utf8") === "LOCAL-DOCS-FILE",
        };
        // 目标路径被同名目录占用：本地目录整体另存为冲突副本，再写入远端文件
        fs.mkdirSync(pathMod.join(root, "folder"), {recursive: true});
        fs.writeFileSync(pathMod.join(root, "folder", "inside.txt"), "LOCAL-INSIDE");
        await nativeSyncFs.write(root, "folder", Buffer.from("REMOTE-FILE").toString("base64"), Date.now());
        const folderConflict = fs.readdirSync(root).find((n: string) =>
            n.startsWith("folder（冲突副本 ") && fs.statSync(pathMod.join(root, n)).isDirectory());
        out.targetDirConflict = {
            targetIsFile: fs.statSync(pathMod.join(root, "folder")).isFile(),
            content: fs.readFileSync(pathMod.join(root, "folder"), "utf8") === "REMOTE-FILE",
            conflictDir: folderConflict || "",
            originalPreserved: !!folderConflict && fs.existsSync(pathMod.join(root, folderConflict, "inside.txt"))
                && fs.readFileSync(pathMod.join(root, folderConflict, "inside.txt"), "utf8") === "LOCAL-INSIDE",
        };
        out.conflictMatcher = {
            chinese: lanSyncIsConflictCopyForOrigin("docs/a.md", "docs/a（冲突副本 2026-12-25 1000）.md"),
            syncthing: lanSyncIsConflictCopyForOrigin("docs/a.md", "docs/a.sync-conflict-20261225-100000-ABCDEF.md"),
            original: !lanSyncIsConflictCopyForOrigin("docs/a.md", "docs/a.md"),
            otherStem: !lanSyncIsConflictCopyForOrigin("docs/a.md", "docs/b.sync-conflict-20261225-100000-ABCDEF.md"),
            otherExt: !lanSyncIsConflictCopyForOrigin("docs/a.md", "docs/a.sync-conflict-20261225-100000-ABCDEF.txt"),
            nested: !lanSyncIsConflictCopyForOrigin("docs/a.md", "other/a.sync-conflict-20261225-100000-ABCDEF.md"),
        };
        return JSON.stringify(out);
    } finally {
        try { fs.unlinkSync(linkPath); } catch { /* 忽略 */ }
        try { fs.rmSync(base, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
}

/** 调试/测试：0.6.505 连接方式暂停/分组（Syncthing DeviceConfiguration.Paused/Group）与 FolderSummary 摘要统计 */
export async function lanSyncReferenceEnhancements0505ForTest(): Promise<string> {
    const groupNorm = normalizeLanGroupName("  办公室 \t 手机  组  ");
    const groupLong = normalizeLanGroupName("组".repeat(60)) || "";
    const store = parseLanLinks("");
    const serverLink = addLink(store, "server", {
        url: "http://192.168.1.10:39199",
        token: "pair-token-0505",
        port: 39199,
        group: " 办公室  主 ",
        paused: true,
    });
    const agentLink = addLink(store, "agent", {
        url: "http://192.168.1.10:39199",
        token: "pair-token-0505",
        group: "办公室",
        conditions: {enabled: true, syncWifiOnly: false, powerSource: "any"},
    });
    const config = {lanLinks: serializeLanLinks(store)};
    const parsed = parseLanLinks(config.lanLinks);
    const parsedAgent = parsed.links.find(l => l.id === agentLink.id);
    const parsedServer = parsed.links.find(l => l.id === serverLink.id);
    const task = {remoteUrl: "http://192.168.1.10:39199", remoteRootId: "task-root-0505"};
    const pausedHit = pausedLanLinkForTask(config, task);
    const allMatched = matchingLanLinksForTask(config, task, true);
    // 默认仅按条件匹配 agent；同 pairId 的 server 暂停也应阻止自动/实时同步
    const defaultMatched = matchingLanLinksForTask(config, task);
    const allMatchedServerPaused = matchingLanLinksForTask(config, task, true);
    const serverPausedHit = pausedLanLinkForTask(config, task);
    const stats = computeLanSyncSummaryStats(
        {a: {size: 10}, b: {size: 20}},
        {a: {size: 10}, c: {size: 30}},
        ["b", "c"],
        2,
    );
    const report = {
        pushed: ["b.md"],
        pulled: ["c.md"],
        deletedRemote: [],
        deletedLocal: [],
        remoteDeleted: [],
        ignoredRemoteDeletes: [],
        conflicts: [],
        conflictCopies: [],
        skipped: [],
        localChanges: [],
        localAdditions: [],
        localDeletions: [],
        plan: [{path: "b.md", kind: "push"}, {path: "c.md", kind: "pull"}],
        stats,
    } as any;
    const formatted = formatLanSyncReport(report);
    return JSON.stringify({
        groupNorm,
        groupLongLen: Array.from(groupLong).length,
        paired: serverLink.pairId === agentLink.pairId && parsed.links.length === 2,
        parsedGroup: parsedServer?.group || "",
        parsedPaused: parsedServer?.paused === true && parsedAgent?.paused !== true,
        allMatchedIds: allMatched.map(l => l.id).sort(),
        pairIds: {server: serverLink.id, agent: agentLink.id},
        pausedHitId: pausedHit?.id || "",
        pausedHitIsServer: pausedHit?.id === serverLink.id,
        defaultMatchedCount: defaultMatched.length,
        defaultMatchedIsAgentOnly: defaultMatched.length === 1 && defaultMatched[0].id === agentLink.id,
        allMatchedServerPausedCount: allMatchedServerPaused.length,
        serverPausedHitIsServer: serverPausedHit?.id === serverLink.id,
        stats,
        formattedHasStats: formatted.includes("同步统计") && formatted.includes("需处理 2 个"),
        ignoreRules: stats.ignoreRules,
    });
}

/** 调试/测试：0.6.507 设备级入站请求预算（Syncthing DeviceConfiguration.MaxRequestKiB）与任务级 FSWatcherEnabled */
export async function lanSyncReferenceEnhancements0507ForTest(): Promise<string> {
    const store = parseLanLinks("");
    const linkDefault = addLink(store, "server", {url: "http://192.168.1.20:39199", token: "req-token-default", port: 39199});
    const linkCustom = addLink(store, "server", {url: "http://peer-custom-0507.test:39199", token: "req-token-custom", port: 39199, maxRequestKiB: 1});
    const linkUnlimited = addLink(store, "server", {url: "http://192.168.1.22:39199", token: "req-token-unlimited", port: 39199, maxRequestKiB: -1});
    addLink(store, "agent", {url: "http://peer-custom-0507.test:39199", token: "req-token-custom", port: 39199});
    const config = {lanLinks: serializeLanLinks(store), lanSyncMaxConcurrentIncomingMb: 32};
    const parsed = parseLanLinks(config.lanLinks);
    const parsedDefault = parsed.links.find(l => l.id === linkDefault.id);
    const parsedCustom = parsed.links.find(l => l.id === linkCustom.id);
    const parsedUnlimited = parsed.links.find(l => l.id === linkUnlimited.id);
    const effective = {
        default: resolveLanLinkRequestLimitBytes(config, linkDefault.pairId),
        custom: resolveLanLinkRequestLimitBytes(config, linkCustom.pairId),
        unlimited: resolveLanLinkRequestLimitBytes(config, linkUnlimited.pairId),
        unknown: resolveLanLinkRequestLimitBytes(config, "pair-not-exist"),
    };
    const tasks = parseLanSyncTasks(JSON.stringify([
        {id: "t-default", name: "默认", localRoot: "E:/tmp/a", remoteUrl: "http://127.0.0.1:39199", remoteRootId: "r"},
        {id: "t-off", name: "关监听", localRoot: "E:/tmp/b", remoteUrl: "http://127.0.0.1:39199", remoteRootId: "r", fsWatcherEnabled: false},
    ]));
    const fsWatcherDefault = tasks.find(t => t.id === "t-default")?.fsWatcherEnabled === true;
    const fsWatcherOff = tasks.find(t => t.id === "t-off")?.fsWatcherEnabled === false;
    const matchedPair = matchingLanLinksForTask(config, {remoteUrl: "http://peer-custom-0507.test:39199", remoteRootId: "r-0507"}, true)[0]?.pairId === linkCustom.pairId;

    // 入站预算调度：同配对链路 1 KiB 配额下第二条排队，但其他配对（默认 32 MiB）不被队首阻塞
    const plugin = {config};
    const fakeRes = () => {
        const listeners: Record<string, Array<() => void>> = {};
        return {
            once(ev: string, fn: () => void): void {
                (listeners[ev] ||= []).push(fn);
            },
            off(ev: string, fn: () => void): void {
                const arr = listeners[ev];
                if (!arr) return;
                const i = arr.indexOf(fn);
                if (i >= 0) arr.splice(i, 1);
            },
            emit(ev: string): void {
                const arr = (listeners[ev] || []).splice(0);
                for (const fn of arr) {
                    try { fn(); } catch { /* 忽略测试回调异常 */ }
                }
            },
        };
    };
    resetLanIncomingRequestBudgetDebug();
    const res1 = fakeRes(), res2 = fakeRes(), resOther = fakeRes();
    const p1 = acquireLanIncomingRequestBudget(plugin, res1, 1024, linkCustom.pairId);
    const p2 = acquireLanIncomingRequestBudget(plugin, res2, 1024, linkCustom.pairId);
    const pOther = acquireLanIncomingRequestBudget(plugin, resOther, 1024, linkDefault.pairId);
    const firstOk = await p1;
    const otherOk = await pOther;
    let secondSettled = false;
    void p2.then(() => { secondSettled = true; });
    await new Promise(resolve => setTimeout(resolve, 30));
    const secondBlockedWhileSamePairBusy = !secondSettled;
    const debugBusy = getLanIncomingRequestBudgetDebug();
    res1.emit("finish");
    const secondOk = await p2;
    const debugAfterRelease = getLanIncomingRequestBudgetDebug();
    res2.emit("finish");
    resOther.emit("finish");
    await new Promise(resolve => setTimeout(resolve, 10));
    const debugDone = getLanIncomingRequestBudgetDebug();
    return JSON.stringify({
        parsed: {
            defaultUndefined: parsedDefault?.maxRequestKiB === undefined,
            custom: parsedCustom?.maxRequestKiB === 1,
            unlimited: parsedUnlimited?.maxRequestKiB === -1,
        },
        effective,
        matchedPair,
        fsWatcherDefault,
        fsWatcherOff,
        budget: {
            firstOk,
            otherOk,
            secondBlockedWhileSamePairBusy,
            secondOk,
            debugBusy,
            debugAfterRelease,
            debugDone,
        },
    });
}

/** 调试/测试：0.6.508 只读文件/目录写入兼容（Syncthing inWritableDir / BasicFilesystem.Remove） */
export async function lanSyncReferenceEnhancements0508ForTest(): Promise<string> {
    const nreq = reqNode();
    const f = nreq("fs");
    const pathMod = nreq("path");
    const os = nreq("os");
    const dir = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-ro-0508-"));
    try {
        // 1) 原子写覆盖只读目标
        const rel = "readonly.txt";
        const abs = pathMod.join(dir, rel);
        f.writeFileSync(abs, "old-content");
        f.chmodSync(abs, 0o444);
        const modeBefore = f.statSync(abs).mode & 0o777;
        await nativeSyncFs.write(dir, rel, Buffer.from("new-content").toString("base64"), 1700000000000, {disableFsync: true});
        const writeContent = f.readFileSync(abs, "utf8");
        const writeModeAfter = f.statSync(abs).mode & 0o777;

        // 2) 分片断点 + 提交覆盖只读目标
        const relChunk = "chunk.txt";
        const chunkAbs = pathMod.join(dir, relChunk);
        f.writeFileSync(chunkAbs, "chunk-old");
        f.chmodSync(chunkAbs, 0o444);
        const chunkBuf = Buffer.from("chunk-new-content");
        await nativeSyncFs.appendPart!(dir, relChunk, chunkBuf.toString("base64"), 0, chunkBuf.length, 1700000001000);
        await nativeSyncFs.commitPart!(dir, relChunk, chunkBuf.length, 1700000001000, {disableFsync: true});
        const chunkContent = f.readFileSync(chunkAbs, "utf8");

        // 3) 重命名替换只读目标
        const renameSrc = pathMod.join(dir, "rename-src.txt");
        const renameDst = pathMod.join(dir, "rename-dst.txt");
        f.writeFileSync(renameSrc, "renamed-content");
        f.writeFileSync(renameDst, "old-target");
        f.chmodSync(renameDst, 0o444);
        lanSyncRenameReplaceSync(f, pathMod, renameSrc, renameDst);
        const renameContent = f.readFileSync(renameDst, "utf8");

        // 4) 强制删除只读文件
        const delAbs = pathMod.join(dir, "delete-readonly.txt");
        f.writeFileSync(delAbs, "delete-me");
        f.chmodSync(delAbs, 0o444);
        lanSyncUnlinkForceSync(f, delAbs);
        const deletedReadonly = !f.existsSync(delAbs);

        const tmpFilesLeft = f.readdirSync(dir).filter((n: string) => /lansync-part|lansync-upload/.test(n));

        // 5) POSIX 只读父目录：临时放宽写入后恢复原权限（Windows 无此目录语义，跳过）
        let posixParent: any = {real: false, skippedOnWindows: true};
        if (!syncHostIsWindows()) {
            const roDir = pathMod.join(dir, "ro-parent");
            f.mkdirSync(roDir, 0o755);
            f.writeFileSync(pathMod.join(roDir, "p.txt"), "old");
            f.chmodSync(roDir, 0o555);
            const parentModeBefore = f.statSync(roDir).mode & 0o777;
            await nativeSyncFs.write(roDir, "p.txt", Buffer.from("new").toString("base64"), 1700000002000, {disableFsync: true});
            const parentModeRestored = (f.statSync(roDir).mode & 0o777) === parentModeBefore;
            const content = f.readFileSync(pathMod.join(roDir, "p.txt"), "utf8");
            f.chmodSync(roDir, 0o755);
            posixParent = {real: true, parentModeBefore: parentModeBefore.toString(8), parentModeRestored, content};
        }

        return JSON.stringify({
            platform: String((globalThis as any).process?.platform || ""),
            modeBefore,
            writeContent,
            writeModeAfter,
            chunkContent,
            renameContent,
            deletedReadonly,
            tmpFilesLeft,
            posixParent,
        });
    } finally {
        try {
            const walk = (d: string): void => {
                for (const e of f.readdirSync(d, {withFileTypes: true})) {
                    const p = pathMod.join(d, e.name);
                    try { f.chmodSync(p, 0o700); } catch { /* 忽略 */ }
                    if (e.isDirectory()) walk(p);
                }
            };
            walk(dir);
        } catch { /* 忽略 */ }
        try { f.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
}

/**
 * 原生文件系统重命名（不覆盖已有目标）：
 * - 目标不存在：直接 rename，连同父目录按需创建；
 * - 目标存在但 realpath 是同一文件（仅大小写/规范化不同的重命名）：允许；
 * - 目标存在且是另一个文件：拒绝，避免并发创建的同名文件被覆盖；
 * - Windows/macOS 直接 rename 改大小写失败时，经同目录临时名两步完成，失败尽量回滚。
 */
async function renameNativeFile(f: any, pathMod: any, fromAbs: string, toAbs: string, fromLabel = ""): Promise<void> {
    if (fromAbs === toAbs) return;
    const label = fromLabel || pathMod.basename(fromAbs);
    // 对齐 Syncthing a5cbeeafe：重命名捷径在改名前后都要求源/目标是普通文件，且拒绝链接项。
    let srcStat: any;
    try {
        srcStat = await f.promises.lstat(fromAbs);
    } catch (e: any) {
        if (e?.code === "ENOENT") throw e;
        throw e;
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        const err: any = new Error(`重命名源不是普通文件，已跳过: ${label}`);
        err.code = "LAN_NOT_REGULAR_FILE";
        throw err;
    }
    await ensureParentDirsAsync(f, pathMod, toAbs);
    let dstStat: any = null;
    try {
        dstStat = await f.promises.lstat(toAbs);
    } catch (e: any) {
        if (e?.code !== "ENOENT") throw e;
    }
    if (dstStat) {
        if (dstStat.isSymbolicLink()) throw new Error(`重命名目标为符号链接，已跳过: ${pathMod.basename(toAbs)}`);
        let sameEntry = false;
        if (dstStat.isFile()) {
            try {
                const [rpFrom, rpTo] = await Promise.all([f.promises.realpath(fromAbs), f.promises.realpath(toAbs)]);
                const norm = (p: string): string => (syncHostIsWindows() || syncHostIsDarwin()) ? String(p).toLowerCase() : String(p);
                sameEntry = norm(rpFrom) === norm(rpTo);
            } catch { /* 无法确认是同一文件时按冲突处理 */ }
        }
        if (!sameEntry) throw new Error(`目标已存在，跳过重命名: ${pathMod.basename(toAbs)}`);
    }
    try {
        await f.promises.rename(fromAbs, toAbs);
    } catch (e) {
        const lowerEq = String(fromAbs).toLowerCase() === String(toAbs).toLowerCase();
        if (!lowerEq) throw e;
        const tmp = `${toAbs}.lansync-part-rename-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        await f.promises.rename(fromAbs, tmp);
        try {
            await f.promises.rename(tmp, toAbs);
        } catch (e2) {
            try { await f.promises.rename(tmp, fromAbs); } catch { /* 回滚失败保留原错误 */ }
            throw e2;
        }
    }
    const post = await f.promises.lstat(toAbs);
    if (post.isSymbolicLink() || !post.isFile()) {
        const err: any = new Error(`重命名后目标不是普通文件: ${pathMod.basename(toAbs)}`);
        err.code = "LAN_NOT_REGULAR_FILE";
        throw err;
    }
}

// ===== 局域网一键更新插件:服务端按需把当前已安装插件目录打成 .syplugin.zip =====
// 思源内核没有内置 zip 写入器;这里用 Node 自带 zlib 生成标准 ZIP(deflate),
// 目录结构与 scripts/zip-dist.js 的 package.zip 一致(plugin.json 位于包根)。
let zipCrcTable: Uint32Array | null = null;
function zipCrc32(buf: Buffer): number {
    if (!zipCrcTable) {
        const table = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            table[n] = c >>> 0;
        }
        zipCrcTable = table;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = (zipCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    return (crc ^ 0xffffffff) >>> 0;
}

function zipDosDateTime(d: Date): {time: number; date: number} {
    let year = d.getFullYear();
    if (year < 1980) year = 1980;
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
    const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return {time, date};
}

function buildZipFromDir(dir: string): {buf: Buffer; version: string; count: number} {
    const nreq = reqNode();
    const f = nreq("fs");
    const pathMod = nreq("path");
    const zlib = nreq("zlib");
    const rels: string[] = [];
    const walk = (abs: string, rel: string): void => {
        let entries: any[];
        try {
            entries = f.readdirSync(abs, {withFileTypes: true});
        } catch {
            return;
        }
        for (const e of entries) {
            if (String(e.name || "").startsWith(".")) continue;
            if (e.isSymbolicLink()) continue;
            const childAbs = pathMod.join(abs, e.name);
            const childRel = rel ? rel + "/" + e.name : e.name;
            if (e.isDirectory()) walk(childAbs, childRel);
            else if (e.isFile()) rels.push(childRel);
        }
    };
    walk(dir, "");
    if (!rels.includes("plugin.json")) throw new Error(`插件目录缺少 plugin.json: ${dir}`);
    rels.sort((a, b) => (a === "plugin.json" ? -1 : b === "plugin.json" ? 1 : a.localeCompare(b)));
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;
    let version = "";
    for (const rel of rels) {
        const abs = pathMod.join(dir, ...rel.split("/"));
        let st: any;
        try { st = f.statSync(abs); } catch { continue; }
        if (!st.isFile()) continue;
        const data: Buffer = f.readFileSync(abs);
        if (rel === "plugin.json") {
            try { version = String(JSON.parse(data.toString("utf8")).version || ""); } catch { /* 保持空 */ }
        }
        const crc = zipCrc32(data);
        let method = 8;
        let payload: Buffer = zlib.deflateRawSync(data, {level: 6});
        if (payload.length >= data.length) {
            method = 0;
            payload = data;
        }
        const nameBuf = Buffer.from(rel, "utf8");
        const {time, date} = zipDosDateTime(st.mtime instanceof Date ? st.mtime : new Date());
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
        local.writeUInt16LE(method, 8);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(payload.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        localParts.push(local, nameBuf, payload);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(0x031e, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0x0800, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt16LE(time, 12);
        central.writeUInt16LE(date, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(payload.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30); // extra
        central.writeUInt16LE(0, 32); // comment
        central.writeUInt16LE(0, 34); // disk
        central.writeUInt16LE(0, 36); // internal attr
        central.writeUInt32LE(0, 38); // external attr
        central.writeUInt32LE(offset, 42);
        centralParts.push(central, nameBuf);
        offset += local.length + nameBuf.length + payload.length;
    }
    const cdSize = centralParts.reduce((n, b) => n + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralParts.length / 2, 8);
    eocd.writeUInt16LE(centralParts.length / 2, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    const buf = Buffer.concat([...localParts, ...centralParts, eocd]);
    return {buf, version, count: centralParts.length / 2};
}

let pluginPackageCache: {key: string; at: number; buf: Buffer; version: string; count: number} | null = null;

function pluginInstallDir(plugin?: Plugin): string {
    const nreq = reqNode();
    const pathMod = nreq("path");
    const direct = String((window as any).__SIYUAN_FILE_EDITOR_DIR__ || "").trim();
    if (direct) return direct;
    const ws = getWorkspacePath();
    const name = String((plugin as any)?.name || "siyuan-virtual-tree");
    if (ws) return pathMod.join(ws, "data", "plugins", name);
    throw new Error("无法定位当前插件安装目录");
}

function getPluginPackage(plugin?: Plugin): {buf: Buffer; version: string; count: number} {
    const dir = pluginInstallDir(plugin);
    const now = Date.now();
    if (pluginPackageCache && pluginPackageCache.key === dir && now - pluginPackageCache.at < 20000) {
        return pluginPackageCache;
    }
    const built = buildZipFromDir(dir);
    pluginPackageCache = {key: dir, at: now, ...built};
    return pluginPackageCache;
}

async function handleAgentTempProxy(plugin: Plugin, req: any, res: any, pathname: string, query: URLSearchParams, agent: AgentEntry): Promise<void> {
    const suffix = pathname.slice("/api/lan-sync/temp/".length);
    const method = String(req.method || "GET").toUpperCase();
    const pin = String(query.get("pin") || req.headers["x-lansync-temp-pin"] || "").trim();
    const remoteAddr = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
    let payload: Record<string, unknown>;
    if (suffix === "ping") {
        payload = {op: "tempPing"};
    } else if (suffix === "status") {
        payload = {op: "tempStatus", id: query.get("id") || ""};
    } else if (method === "POST" && (suffix === "offer" || suffix === "upload" || suffix === "cancel")) {
        let body: any;
        try {
            const raw = (await readBody(req)).toString("utf8") || "{}";
            body = JSON.parse(raw);
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 400), {error: (e as Error)?.message || "请求体不是有效 JSON"});
            return;
        }
        payload = {
            op: suffix === "offer" ? "tempOffer" : suffix === "upload" ? "tempUpload" : "tempCancel",
            ...body,
            pin,
            senderAddress: remoteAddr,
        };
    } else {
        json(res, 404, {error: "未知临时传送端点"});
        return;
    }
    try {
        const result = await forwardToAgent(agent, payload);
        if (result && typeof result.__status === "number" && result.__status >= 400) {
            const {__status, ...rest} = result;
            json(res, __status, rest);
            return;
        }
        json(res, 200, result);
    } catch (e) {
        json(res, 502, {error: `移动端临时接收失败: ${(e as Error)?.message || e}`});
    }
}

// ===== 服务端最大并发入站请求数据量（参考 Syncthing MaxConcurrentIncomingRequestKiB / globalRequestLimiter） =====
// 配置单位 MB：0/留空 = 默认 256MB；负数 = 不限；正数最低按 32MB 生效（对应 Syncthing 最小 2×MaxBlockSize）。
const LAN_INCOMING_REQUEST_DEFAULT_MB = 256;
const LAN_INCOMING_REQUEST_MIN_MB = 32;
const LAN_INCOMING_REQUEST_MAX_MB = 1024 * 1024;

export function resolveLanSyncMaxConcurrentIncomingMb(raw: unknown): number {
    if (raw === undefined || raw === null || String(raw).trim() === "") return LAN_INCOMING_REQUEST_DEFAULT_MB;
    const n = Number(raw);
    if (!Number.isFinite(n)) return LAN_INCOMING_REQUEST_DEFAULT_MB;
    if (n < 0) return 0;
    if (n === 0) return LAN_INCOMING_REQUEST_DEFAULT_MB;
    return Math.max(LAN_INCOMING_REQUEST_MIN_MB, Math.min(LAN_INCOMING_REQUEST_MAX_MB, Math.floor(n)));
}

export function resolveLanSyncMaxConcurrentIncomingBytes(raw: unknown): number {
    return resolveLanSyncMaxConcurrentIncomingMb(raw) * 1024 * 1024;
}

interface LanIncomingBudgetWaiter {
    need: number;
    res: any;
    resolve: (ok: boolean) => void;
    cleanup: () => void;
    /** 设备/连接方式级预算键（连接方式 pairId）；为空表示只受全局容量约束 */
    deviceKey?: string;
    /** 设备/连接方式级预算字节数（参考 Syncthing DeviceConfiguration.MaxRequestKiB） */
    deviceCap?: number;
}
let lanIncomingBudgetUsed = 0;
let lanIncomingBudgetQueue: LanIncomingBudgetWaiter[] = [];
let lanIncomingBudgetCapacity = 0;
const lanIncomingBudgetUsedByDevice = new Map<string, number>();
const lanIncomingBudgetDeviceCaps = new Map<string, number>();
const lanIncomingBudgetStats = {
    maxUsedBytes: 0,
    queuedTotal: 0,
    peakQueued: 0,
    closedWhileQueued: 0,
    deviceQueuedTotal: 0,
    devicePeakQueued: 0,
};

function lanIncomingBudgetStart(need: number, res: any, deviceKey = "", deviceCap = 0): void {
    lanIncomingBudgetUsed += need;
    if (lanIncomingBudgetUsed > lanIncomingBudgetStats.maxUsedBytes) {
        lanIncomingBudgetStats.maxUsedBytes = lanIncomingBudgetUsed;
    }
    if (deviceKey && deviceCap > 0) {
        lanIncomingBudgetDeviceCaps.set(deviceKey, deviceCap);
        lanIncomingBudgetUsedByDevice.set(deviceKey, (lanIncomingBudgetUsedByDevice.get(deviceKey) || 0) + need);
    }
    let released = false;
    const release = (): void => {
        if (released) return;
        released = true;
        lanIncomingBudgetUsed = Math.max(0, lanIncomingBudgetUsed - need);
        if (deviceKey && deviceCap > 0) {
            const left = Math.max(0, (lanIncomingBudgetUsedByDevice.get(deviceKey) || 0) - need);
            if (left <= 0) lanIncomingBudgetUsedByDevice.delete(deviceKey);
            else lanIncomingBudgetUsedByDevice.set(deviceKey, left);
        }
        lanIncomingBudgetDrain();
    };
    res.once?.("finish", release);
    res.once?.("close", release);
}

function lanIncomingBudgetWaiterFits(waiter: LanIncomingBudgetWaiter): boolean {
    const cap = lanIncomingBudgetCapacity;
    if (cap > 0 && lanIncomingBudgetUsed + waiter.need > cap) return false;
    if (waiter.deviceKey && waiter.deviceCap && waiter.deviceCap > 0) {
        const usedDevice = lanIncomingBudgetUsedByDevice.get(waiter.deviceKey) || 0;
        if (usedDevice + waiter.need > waiter.deviceCap) return false;
    }
    return true;
}

function lanIncomingBudgetDrain(): void {
    while (lanIncomingBudgetQueue.length) {
        // 队列不要求严格 FIFO：队首被某个设备预算挡住时，让后面其他设备/无设备限制的请求先通过，避免整体饿死
        const idx = lanIncomingBudgetQueue.findIndex(lanIncomingBudgetWaiterFits);
        if (idx < 0) break;
        const waiter = lanIncomingBudgetQueue.splice(idx, 1)[0];
        waiter.cleanup();
        lanIncomingBudgetStart(waiter.need, waiter.res, waiter.deviceKey || "", waiter.deviceCap || 0);
        waiter.resolve(true);
    }
}

/**
 * 为本条入站请求预留数据量预算；超过全局容量或对应设备/连接方式预算时排队，响应结束/断开后释放。
 * 单条请求重量会被钳到各限制上限，避免大请求永远等不到足够预算而死锁。
 * 参考 Syncthing：全局 globalRequestLimiter + 设备级 deviceRequestLimiter（DeviceConfiguration.MaxRequestKiB）。
 */
async function acquireLanIncomingRequestBudget(plugin: any, res: any, expectedBytes: number, devicePairId = ""): Promise<boolean> {
    const cap = resolveLanSyncMaxConcurrentIncomingBytes(plugin?.config?.lanSyncMaxConcurrentIncomingMb);
    lanIncomingBudgetCapacity = cap;
    const pairId = String(devicePairId || "").trim();
    const deviceCap = pairId ? resolveLanLinkRequestLimitBytes(plugin?.config, pairId) : 0;
    if (pairId && deviceCap > 0) lanIncomingBudgetDeviceCaps.set(pairId, deviceCap);
    const limits = [cap, deviceCap].filter(n => n > 0);
    if (!limits.length) {
        lanIncomingBudgetDrain();
        return true;
    }
    const maxAllowed = Math.min(...limits);
    const rawNeed = Number.isFinite(expectedBytes) && expectedBytes > 0 ? Math.ceil(expectedBytes) : CHUNK_BYTES;
    const need = Math.min(maxAllowed, Math.max(1, rawNeed));
    const fitsNow = (cap <= 0 || lanIncomingBudgetUsed + need <= cap)
        && (!pairId || deviceCap <= 0 || (lanIncomingBudgetUsedByDevice.get(pairId) || 0) + need <= deviceCap);
    if (!lanIncomingBudgetQueue.length && fitsNow) {
        lanIncomingBudgetStart(need, res, pairId, deviceCap);
        return true;
    }
    lanIncomingBudgetStats.queuedTotal += 1;
    if (deviceCap > 0) lanIncomingBudgetStats.deviceQueuedTotal += 1;
    return await new Promise<boolean>(resolve => {
        let settled = false;
        const waiter: LanIncomingBudgetWaiter = {
            need,
            res,
            deviceKey: deviceCap > 0 ? pairId : undefined,
            deviceCap: deviceCap > 0 ? deviceCap : undefined,
            resolve: (ok: boolean): void => {
                if (settled) return;
                settled = true;
                resolve(ok);
            },
            cleanup: () => {},
        };
        const onClose = (): void => {
            if (settled) return;
            settled = true;
            waiter.cleanup();
            lanIncomingBudgetStats.closedWhileQueued += 1;
            resolve(false);
        };
        waiter.cleanup = (): void => {
            res.off?.("close", onClose);
            res.off?.("finish", onClose);
            const idx = lanIncomingBudgetQueue.indexOf(waiter);
            if (idx >= 0) lanIncomingBudgetQueue.splice(idx, 1);
        };
        res.once?.("close", onClose);
        res.once?.("finish", onClose);
        lanIncomingBudgetQueue.push(waiter);
        lanIncomingBudgetStats.peakQueued = Math.max(lanIncomingBudgetStats.peakQueued, lanIncomingBudgetQueue.length);
        lanIncomingBudgetStats.devicePeakQueued = Math.max(
            lanIncomingBudgetStats.devicePeakQueued,
            lanIncomingBudgetQueue.filter(w => !!w.deviceCap).length,
        );
        lanIncomingBudgetDrain();
    });
}

export function getLanIncomingRequestBudgetDebug(): {
    capacityBytes: number;
    usedBytes: number;
    queued: number;
    maxUsedBytes: number;
    queuedTotal: number;
    peakQueued: number;
    closedWhileQueued: number;
    deviceQueuedTotal: number;
    devicePeakQueued: number;
    deviceLimits: Array<{pairId: string; capacityBytes: number; usedBytes: number}>;
} {
    return {
        capacityBytes: lanIncomingBudgetCapacity,
        usedBytes: lanIncomingBudgetUsed,
        queued: lanIncomingBudgetQueue.length,
        ...lanIncomingBudgetStats,
        deviceLimits: Array.from(lanIncomingBudgetDeviceCaps.entries()).map(([pairId, capacityBytes]) => ({
            pairId,
            capacityBytes,
            usedBytes: lanIncomingBudgetUsedByDevice.get(pairId) || 0,
        })),
    };
}

export function resetLanIncomingRequestBudgetDebug(): void {
    lanIncomingBudgetStats.maxUsedBytes = lanIncomingBudgetUsed;
    lanIncomingBudgetStats.queuedTotal = 0;
    lanIncomingBudgetStats.peakQueued = lanIncomingBudgetQueue.length;
    lanIncomingBudgetStats.closedWhileQueued = 0;
    lanIncomingBudgetStats.deviceQueuedTotal = 0;
    lanIncomingBudgetStats.devicePeakQueued = lanIncomingBudgetQueue.filter(w => !!w.deviceCap).length;
}

async function handleRequest(plugin: Plugin, req: any, res: any): Promise<void> {
    const url = String(req.url || "");
    const pathname = url.split("?")[0];
    (res as any).__lansyncAcceptGzip = String(req?.headers?.[LAN_SYNC_ACCEPT_GZIP_HEADER] || "").trim() === "1";
    const isTransferHttpPath = pathname.startsWith("/api/localsend/")
        || pathname.startsWith("/api/lan-sync/temp/")
        || pathname === "/"
        || pathname === "/index.html"
        || pathname === "/i18n.json"
        || pathname === "/favicon.ico";
    if (isTransferHttpPath) {
        traceLanHttpResponse(req, res, {
            direction: "in",
            tls: false,
            source: pathname.startsWith("/api/localsend/") ? "localsend" : pathname.startsWith("/api/lan-sync/temp/") ? "temp" : "web-share",
        });
    }
    const remoteAddrForStats = String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "");
    const rawClientDeviceName = String(req.headers[LAN_SYNC_DEVICE_NAME_HEADER] || "").trim();
    let clientDeviceName = rawClientDeviceName;
    try {
        clientDeviceName = decodeURIComponent(rawClientDeviceName).trim();
    } catch { /* 不是合法 percent-encoding 时按原文使用 */ }
    // 参考 LocalSend 564389bd：远端设备名写入待确认/统计/日志前清理控制字符，避免伪造换行或转义序列。
    clientDeviceName = sanitizeLanRemoteSingleLineText(clientDeviceName).trim().slice(0, 120);
    const clientDeviceId = String(req.headers[LAN_SYNC_DEVICE_ID_HEADER] || "").trim().slice(0, 100);
    // 只有真正的远端入站请求才计入服务端传输统计：桌面端自己的同步任务会通过
    // 127.0.0.1 访问本机服务，若连回环请求也统计会和客户端侧重复计数。
    const countServerTransfer = !!remoteAddrForStats && remoteAddrForStats !== "127.0.0.1" && remoteAddrForStats !== "::1" && remoteAddrForStats !== "localhost";
    recordLanVerbose("server", `${String(req.method || "GET").toUpperCase()} ${pathname}`, {from: remoteAddrForStats});
    const query = new URLSearchParams(url.split("?")[1] || "");
    // 跨源预检不带令牌，且浏览器/WebView 只认 2xx 的 OPTIONS 响应；必须放在鉴权之前
    if (req.method === "OPTIONS") {
        json(res, 200, {ok: true});
        return;
    }
    if (pathname.startsWith("/api/localsend/")) {
        // LocalSend v2 兼容接收：官方客户端不携带插件令牌，由 handleLocalSendRequest 校验
        // 临时接收开关、LocalSend 兼容开关与 PIN，并复用现有临时接收状态机。
        await handleLocalSendRequest(plugin, req, res, pathname, query, {json});
        return;
    }
    if (pathname === "/" || pathname === "/index.html" || pathname === "/i18n.json" || pathname === "/favicon.ico") {
        // 网页互传（参考 LocalSend Web Share）：浏览器不需要插件令牌，由 handleLocalSendRequest
        // 校验网页互传开关、临时接收/共享下载状态并返回上传/下载/403 页面或 i18n。
        await handleLocalSendRequest(plugin, req, res, pathname, query, {json});
        return;
    }
    if (pathname.startsWith("/api/lan-sync/temp/")) {
        const tempToken = String(req.headers["x-lansync-temp-token"] || "");
        // 移动端不监听 TCP:凭已登记 agent 的临时令牌把请求转给手机端执行
        const tempAgent = findAgentByTempToken(tempToken);
        if (tempAgent) {
            await handleAgentTempProxy(plugin, req, res, pathname, query, tempAgent);
            return;
        }
        if (!serverTempToken || tempToken !== serverTempToken) {
            json(res, 401, {error: "临时传送令牌不匹配"});
            return;
        }
        await handleLanTempRequest(plugin, req, res, pathname, query, {json});
        return;
    }
    const token = String(req.headers["x-lansync-token"] || "");
    if (!serverToken || token !== serverToken) {
        // 参考 Syncthing /rest/cluster/pending/devices：记录带设备身份的未配对访问申请，
        // 便于在「局域网设备」待确认窗口忽略或排查令牌不一致；普通端口扫描不带身份头不记录。
        try {
            recordLanPendingDeviceRequest({
                deviceId: clientDeviceId,
                deviceName: clientDeviceName,
                address: remoteAddrForStats,
                path: pathname,
            });
        } catch { /* 记录失败不影响鉴权响应 */ }
        json(res, 401, {error: "令牌不匹配"});
        return;
    }
    // 参考 Syncthing /rest/stats/device：鉴权通过后记录远端设备最近访问/连接会话/请求次数；
    // 本机回环任务（设备 ID 等于本机）不按远端设备统计。
    try {
        if (clientDeviceId || clientDeviceName) {
            const selfDeviceId = lanLocalDeviceId();
            if (!clientDeviceId || clientDeviceId !== selfDeviceId) {
                recordLanDeviceSeen({
                    deviceId: clientDeviceId,
                    deviceName: clientDeviceName,
                    address: remoteAddrForStats,
                });
            }
        }
    } catch { /* 设备统计失败不影响同步请求 */ }
    const clientOrigin = String(req.headers[LAN_SYNC_CLIENT_HEADER] || "").trim();
    const incomingLinkPair = String(req.headers[LAN_SYNC_LINK_PAIR_HEADER] || "").trim();
    // 一键局域网更新插件:下载服务端当前已安装插件的 .syplugin.zip
    if (pathname === "/api/lan-sync/plugin-package" && req.method === "GET") {
        try {
            const pkg = getPluginPackage(plugin);
            const fname = `siyuan-virtual-tree-${pkg.version || "latest"}.syplugin.zip`;
            res.writeHead(200, {
                ...lanCorsHeaders(),
                "Content-Type": "application/zip",
                "Content-Length": String(pkg.buf.length),
                "Content-Disposition": `attachment; filename="${fname}"`,
                "x-lansync-package-version": pkg.version || "",
                "x-lansync-package-size": String(pkg.buf.length),
                "x-lansync-package-name": encodeURIComponent(fname),
            });
            res.end(pkg.buf);
        } catch (e) {
            json(res, 500, {error: `生成插件更新包失败: ${(e as Error)?.message || e}`});
        }
        return;
    }
    // 客户端要求加密:用同一个令牌派生 AES 密钥,响应由 json() 统一加密。
    if (String(req.headers[LAN_SYNC_ENC_HEADER] || "") === "1") {
        (res as any).__lansyncEncSecret = serverToken;
    }
    const roots = serverRoots();
    const findRoot = (id: string) => {
        const t = roots.find(r => r.id === id);
        if (!t && id) {
            // 参考 Syncthing /rest/cluster/pending/folders：已认证对端请求未知共享目录时记录待确认项。
            try {
                recordLanPendingFolderRequest({
                    rootId: id,
                    deviceId: clientDeviceId,
                    deviceName: clientDeviceName,
                    address: remoteAddrForStats,
                    path: pathname,
                });
            } catch { /* 记录失败不影响 404 响应 */ }
        }
        return t ? t.abs : null;
    };

    // 设备隧道:rootId 命中某个 agent 注册的根时,请求整条转发给该 agent 执行
    // (移动端没有 Node,用内核 API 在隧道另一端执行,结果形状与本地实现一致)
    const tryAgentRoute = async (op: string, rootId: string, args: Record<string, unknown>): Promise<boolean> => {
        const agent = findAgentForRoot(rootId);
        if (!agent) return false;
        try {
            const result = await forwardToAgent(agent, {op, rootId, ...args});
            // 隧道写入/删除/重命名也推进版本号,桌面端实时轮询才能看到手机侧的新改动
            if (op === "write" || op === "delete" || op === "rename") touchRootRevision(rootId, true, clientOrigin);
            json(res, 200, result);
        } catch (e) {
            json(res, 502, {error: `设备隧道失败: ${(e as Error)?.message || e}`});
        }
        return true;
    };

    if (pathname === "/api/lan-sync/ping" && req.method === "GET") {
        json(res, 200, {
            device: "SiYuan",
            // 本地任务根 + 各 agent 设备上报的根(移动端经隧道接入)
            // chunked 表示该根支持分片/断点续传;agent 需在注册时声明 readRange 能力
            // windows 表示该根落盘环境是 Windows(用于非法文件名防护);rename 表示支持重命名捷径
            roots: [
                ...roots.map(r => ({id: r.id, name: r.name, chunked: true, rename: true, windows: syncHostIsWindows()})),
                ...agentRootsAll().map(r => ({id: r.id, name: r.name, chunked: r.chunked === true, rename: r.rename === true, windows: r.windows === true, ip: r.ip || ""})),
            ],
        });
        return;
    }
    if (pathname === "/api/lan-sync/revision" && req.method === "GET") {
        const rootId = query.get("rootId") || "";
        // agent 隧道根在手机离线时 findAgentForRoot 会返回空,但任务仍然有效;
        // 这里按前缀认作已知根,避免把「暂时离线」误判成旧版对端而停掉实时轮询。
        const known = roots.some(r => r.id === rootId) || rootId.startsWith("agent:") || rootRevisions.has(rootId);
        if (!known) {
            try {
                recordLanPendingFolderRequest({
                    rootId,
                    deviceId: clientDeviceId,
                    deviceName: clientDeviceName,
                    address: remoteAddrForStats,
                    path: pathname,
                });
            } catch { /* 记录失败不影响 404 响应 */ }
            json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
            return;
        }
        const rev = rootRevisions.get(rootId);
        json(res, 200, {
            serverId: serverInstanceId,
            revision: rev?.revision || 0,
            updatedAt: rev?.updatedAt || 0,
        });
        return;
    }
    // POST /api/lan-sync/list: 扫描共享目录的大目录补齐线索(hintDirs)可能有几十万字节,
    // 走 query 会超 URL 上限;daemon 进程没有本机 agent 连接,也必须经这里转给 renderer 再转发给手机。
    if (pathname === "/api/lan-sync/list" && req.method === "POST") {
        let body: any = {};
        try {
            body = await readJsonBody(req, res);
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 400), {error: (e as Error)?.message || "请求体不是有效 JSON"});
            return;
        }
        const rootId = String(body?.rootId || "");
        const hintDirs = body?.hintDirs && typeof body.hintDirs === "object" ? body.hintDirs : undefined;
        if (await tryAgentRoute("list", rootId, hintDirs ? {hintDirs} : {})) return;
        if (rootId && !roots.some(r => r.id === rootId)) {
            try {
                recordLanPendingFolderRequest({
                    rootId,
                    deviceId: clientDeviceId,
                    deviceName: clientDeviceName,
                    address: remoteAddrForStats,
                    path: pathname,
                });
            } catch { /* 记录失败不影响响应 */ }
        }
        // 本地根不需要截断补齐,让客户端退回 GET(保持旧对端/本地根兼容)
        json(res, 405, {error: "POST list 仅用于 agent 隧道根"});
        return;
    }
    if (pathname === "/api/lan-sync/list" && req.method === "GET") {
        const rootId = query.get("rootId") || "";
        if (await tryAgentRoute("list", rootId, {})) return;
        const abs = findRoot(rootId);
        if (!abs) {
            json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
            return;
        }
        // 必须异步遍历:同步 readdirSync/statSync 扫 5 万文件会把渲染进程主线程(同时是局域网 HTTP 服务线程)
        // 卡住几十秒,期间对端 ping/分片请求全部排队超时,手机端内核代理随后报 HTTP 502。
        // 同时把进度写到 scan-state,让对端界面能显示「正在扫哪个目录」。
        // 客户端把任务的 include/exclude 规则随请求带过来:遍历期直接剪掉被排除的大目录、
        // 不 stat 白名单不匹配的文件(客户端仍会按完整任务规则再过滤一遍,结果不变)。
        let allow: ((rel: string) => boolean) | undefined;
        const rawRules = query.get("rules") || "";
        if (rawRules) {
            try {
                const parsed = JSON.parse(rawRules);
                if (parsed && typeof parsed.include === "string" && typeof parsed.exclude === "string") {
                    allow = buildLanRuleAllow(parsed.include, parsed.exclude, parsed.ignoreSyntax === "glob" ? "glob" : "regex");
                }
            } catch { /* 规则参数无效时退回全量清单 */ }
        }
        // 本地共享根若对应某个任务，扫描时同样排除该任务的自定义 MarkerName 目录，
        // 并按任务的 JunctionsAsDirs 决定是否遍历 Windows junction。
        const rootTask = parseLanSyncTasks((window as any)?.syfePlugin?.config?.lanSyncTasks).find(t => t.id === rootId);
        const rootMarker = safeFolderMarkerName(rootTask);
        const rootVersionDir = safeLanVersionDir(rootTask);
        // 对齐 Syncthing：.stignore 是每台设备本地生效的忽略规则，服务端共享根自己的 .stignore
        // 与本端任务规则同样要在 /list 生效，否则本端忽略的文件仍会被列给对端并被拉走。
        const serverStignoreRules = rootTask?.ignoreSyntax === "glob"
            ? await loadLanStignoreRules(nativeSyncFs, abs)
            : "";
        const ownExclude = rootTask
            ? (rootTask.ignoreSyntax === "glob"
                ? [String(rootTask.excludeRules || ""), serverStignoreRules].filter(Boolean).join("\n")
                : effectiveSyncExcludeRules(rootTask.excludeRules))
            : "";
        const ownAllow = rootTask
            ? buildLanRuleAllow(String(rootTask.includeRules || ""), ownExclude, rootTask.ignoreSyntax === "glob" ? "glob" : "regex")
            : null;
        const baseAllow = allow;
        allow = (rel: string): boolean => {
            if (isFolderMarkerRel(rel, {markerName: rootMarker})) return false;
            if (isUnderDirRel(rel, LAN_VERSIONS_DIR) || isUnderDirRel(rel, rootVersionDir)) return false;
            if (ownAllow && !ownAllow(rel)) return false;
            return baseAllow ? baseAllow(rel) : true;
        };
        const ownRulesKey = JSON.stringify([rootTask?.ignoreSyntax || "regex", String(rootTask?.includeRules || ""), ownExclude]);
        const rootSkipCloud = rootTask?.skipCloudPlaceholders === true;
        const cacheKey = `${rootId}|${rootMarker}|${rootVersionDir}|${rootTask?.junctionsAsDirs === true ? "j" : "n"}|${rootTask?.autoNormalize === false ? "A" : "a"}|${resolveLanKeepTemporariesMs(rootTask)}|${ownRulesKey}|${rawRules}|${rootSkipCloud ? "c" : "n"}`;
        const rev = rootRevisions.get(rootId);
        const currentRevision = rev?.revision || 0;
        const cached = rootListCache.get(cacheKey);
        if (cached && Date.now() - cached.at < ROOT_LIST_CACHE_MS
            && cached.revision === currentRevision && cached.updatedAt === (rev?.updatedAt || 0)) {
            json(res, 200, {files: cached.files});
            return;
        }
        let pending = rootListInflight.get(cacheKey);
        if (!pending) {
            // 先锁定本次扫描开始前的版本号:扫描期间若文件变化,缓存版本与当前版本不一致,下次自动重扫
            const startedRevision = currentRevision;
            const startedUpdatedAt = rev?.updatedAt || 0;
            pending = (async (): Promise<LanRemoteListResult> => {
                const nreq = reqNode();
                const f = nreq("fs");
                const pathMod = nreq("path");
                const files: Record<string, {size: number; mtimeMs: number; permissions?: number}> = {};
                const startedAt = Date.now();
                const scanCollector = createLanListScanErrorCollector();
                markAgentScan({running: true, dir: "", files: 0, startedAt});
                try {
                    await walkFilesAsync(f.promises, pathMod, abs, "", files as any, allow, undefined, (dir, count) => {
                        markAgentScan({running: true, dir, files: count});
                    }, undefined, rootTask?.junctionsAsDirs === true, rootTask?.autoNormalize !== false, resolveLanKeepTemporariesMs(rootTask), (rel, reason) => scanCollector.add(rel, reason));
                    if (rootSkipCloud) {
                        const skippedCloud = await detectWindowsCloudPlaceholderRels(abs, Object.keys(files));
                        for (const rel of skippedCloud) delete files[rel];
                    }
                } finally {
                    markAgentScan({running: false, dir: "", files: Object.keys(files).length});
                }
                // 根目录本身不可读/消失：不能返回空清单（会被对端当成目录被清空并传播删除），直接按 500 报错。
                const rootError = scanCollector.scanErrors.find(item => item.rel === "");
                if (rootError) throw new Error(rootError.reason || "读取共享根目录失败");
                const clean = scanCollector.scanErrors.length === 0 && !scanCollector.truncated;
                if (clean) {
                    rootListCache.set(cacheKey, {
                        at: Date.now(),
                        revision: startedRevision,
                        updatedAt: startedUpdatedAt,
                        files,
                    });
                }
                return {
                    files,
                    scanErrors: scanCollector.scanErrors.slice(),
                    scanErrorsTruncated: scanCollector.truncated,
                };
            })();
            rootListInflight.set(cacheKey, pending);
            void pending.catch(() => undefined).finally(() => {
                if (rootListInflight.get(cacheKey) === pending) rootListInflight.delete(cacheKey);
            });
        }
        try {
            const result = await pending;
            const body: any = {files: result.files};
            if (result.scanErrors.length) body.scanErrors = result.scanErrors;
            if (result.scanErrorsTruncated) body.scanErrorsTruncated = true;
            json(res, 200, body);
        } catch (e) {
            json(res, 500, {error: `扫描共享根失败: ${(e as Error)?.message || e}`});
        }
        return;
    }
    if (pathname === "/api/lan-sync/scan-state" && req.method === "GET") {
        // 对端扫描进度:list 是一次长请求,对端靠轮询这里显示「正在扫哪个目录」
        if (await tryAgentRoute("scanState", query.get("rootId") || "", {})) return;
        json(res, 200, readAgentScanState());
        return;
    }
    if (pathname === "/api/lan-sync/stat" && req.method === "GET") {
        // 单文件体积:设备隧道对端的内核 readDir 不给 size,拉取大文件前用它判断上限,
        // 避免「体积未知」直接整文件读进内存。
        if (await tryAgentRoute("stat", query.get("rootId") || "", {rel: query.get("path") || ""})) return;
        const abs = findRoot(query.get("rootId") || "");
        const rel = query.get("path") || "";
        if (!abs || !rel || rel.includes("..")) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = lanSyncGuardNativeReadPath(abs, rel, f, pathMod);
            const st = f.lstatSync(full);
            const permissions = st.isFile() ? lanSyncPermissionsFromStat(st) : undefined;
            json(res, 200, {size: st.size, mtimeMs: Math.round(st.mtimeMs), ...(permissions !== undefined ? {permissions} : {})});
        } catch {
            json(res, 200, {size: -1, mtimeMs: 0});
        }
        return;
    }
    if (pathname === "/api/lan-sync/read-bin" && req.method === "GET") {
        // 裸二进制分片读取:移动端 WebView 直连时省掉 JSON + base64 的 33% 膨胀与两次编解码。
        // 设备隧道仍走 JSON;加密链路继续走 JSON(read),这里只服务明文直连快路径。
        if (findAgentForRoot(query.get("rootId") || "")) {
            json(res, 400, {error: "设备隧道不支持二进制分片读取"});
            return;
        }
        if (String(req.headers[LAN_SYNC_ENC_HEADER] || "") === "1") {
            json(res, 400, {error: "加密链路不支持二进制分片读取"});
            return;
        }
        const abs = findRoot(query.get("rootId") || "");
        const rel = query.get("path") || "";
        if (!abs || !rel || rel.includes("..")) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        const readBinRootTask = parseLanSyncTasks((window as any)?.syfePlugin?.config?.lanSyncTasks).find(t => t.id === query.get("rootId"));
        if (await isLanCloudPlaceholderSkipped(readBinRootTask, abs, rel)) {
            json(res, 409, {error: "文件尚未从云盘下载到本地（占位文件），已按任务开关跳过读取", code: "LAN_CLOUD_PLACEHOLDER"});
            return;
        }
        const plannedOffset = parseLanSyncReadOffset(query.get("offset"));
        const plannedLength = parseLanSyncReadLength(query.get("length"), CHUNK_BYTES);
        if (plannedOffset === null || plannedLength === null) {
            json(res, 400, {error: "读取范围参数无效"});
            return;
        }
        // 零长度请求不需要占用入站读取预算，也不会触发文件读取（参考 Syncthing 6be1ff848）。
        if (plannedLength > 0 && !(await acquireLanIncomingRequestBudget(plugin, res, plannedLength, incomingLinkPair))) return;
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = lanSyncGuardNativeReadPath(abs, rel, f, pathMod);
            const fh: any = await withFsTimeout(lanSyncOpenReadHandleAsync(f, full, rel), 20000, rel);
            let body: Buffer;
            let st2: any;
            let usedOffset = 0;
            try {
                const st: any = await withFsTimeout(fh.stat(), 20000, rel);
                const offset = Math.min(plannedOffset, st.size);
                usedOffset = offset;
                const length = Math.min(plannedLength, st.size - offset);
                const data = Buffer.allocUnsafe(length);
                let read = 0;
                // 异步读分片:同步 readSync 遇到云盘占用会把整个局域网服务线程一起卡住
                while (read < length) {
                    const r: any = await withFsTimeout<any>(fh.read(data, read, length - read, offset + read), 60000, rel);
                    const n = Number(r?.bytesRead) || 0;
                    if (!n || n <= 0) break;
                    read += n;
                }
                body = data.subarray(0, read);
                st2 = await withFsTimeout(fh.stat(), 20000, rel);
            } finally {
                await fh.close().catch(() => undefined);
            }
            detailLog(netTaskId(query.get("rootId") || ""), "net", "net:read-bin",
                `对端二进制分片读取 ${(body.length / 1024).toFixed(0)}KB`, {
                    rel,
                    data: {字节: body.length, 起点: usedOffset, 总大小: st2.size},
                });
            res.writeHead(200, {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(body.length),
                "Cache-Control": "no-store",
                "x-lansync-size": String(body.length),
                "x-lansync-total": String(st2.size),
                "x-lansync-mtime": String(st2.mtimeMs),
                "x-lansync-offset": String(usedOffset),
                "x-lansync-eof": usedOffset + body.length >= Number(st2.size) ? "1" : "0",
                ...lanCorsHeaders(),
            });
            res.end(body);
            if (countServerTransfer) recordLanTransfer("up", body.length);
        } catch (e) {
            if (["LAN_SYMLINK_TRAVERSAL", "LAN_NOT_REGULAR_FILE", "LAN_INVALID_REL_PATH"].includes(String((e as any)?.code || ""))) {
                json(res, 403, {error: String((e as Error)?.message || e), code: String((e as any)?.code || "LAN_SYMLINK_TRAVERSAL")});
                return;
            }
            // 云盘占位文件(仅在线、未下载到本地)读取会抛 UNKNOWN: unknown error, read。
            // 用 409 而不是 500:5xx 会被客户端当成网络瞬时错误并中断整轮同步,4xx 则只跳过该文件。
            json(res, 409, {error: `无法读取共享根文件（可能尚未从云盘下载到本地）: ${String((e as Error)?.message || e)}`, code: "LAN_LOCAL_READ_FAILED"});
        }
        return;
    }
    if (pathname === "/api/lan-sync/read" && req.method === "GET") {
        const rootId = query.get("rootId") || "";
        const rel = query.get("path") || "";
        // 设备隧道分片读取:仅对已声明 readRange 能力的新版 agent 开放;旧版返回 400 提示升级
        if (query.has("offset") && findAgentForRoot(rootId)) {
            const agent = findAgentForRoot(rootId)!;
            if (!(Array.isArray(agent.caps) && agent.caps.includes("readRange"))) {
                json(res, 400, {error: "对端插件版本过旧,不支持设备隧道分片读取,请升级对端插件"});
                return;
            }
            if (!rel || rel.includes("..")) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            const offset = parseLanSyncReadOffset(query.get("offset"));
            const length = parseLanSyncReadLength(query.get("length"), CHUNK_BYTES);
            if (offset === null || length === null) {
                json(res, 400, {error: "读取范围参数无效"});
                return;
            }
            try {
                const result = await forwardToAgent(agent, {op: "readRange", rootId, rel, offset, length});
                const size = Number(result?.size) || 0;
                const total = Number(result?.total) || 0;
                detailLog(netTaskId(rootId), "net", "net:read",
                    `对端读取 分片 ${(size / 1024).toFixed(0)}KB`, {
                        rel,
                        data: {字节: size, 起点: offset, 总大小: total},
                    });
                json(res, 200, {
                    data: String(result?.data || ""),
                    mtimeMs: Number(result?.mtimeMs) || 0,
                    size,
                    total,
                    offset,
                    eof: result?.eof === true || offset + size >= total,
                });
            } catch (e) {
                json(res, 502, {error: `设备隧道失败: ${(e as Error)?.message || e}`});
            }
            return;
        }
        if (await tryAgentRoute("read", rootId, {rel})) return;
        const abs = findRoot(rootId);
        if (!abs || !rel || rel.includes("..")) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        const readRootTask = parseLanSyncTasks((window as any)?.syfePlugin?.config?.lanSyncTasks).find(t => t.id === rootId);
        if (await isLanCloudPlaceholderSkipped(readRootTask, abs, rel)) {
            json(res, 409, {error: "文件尚未从云盘下载到本地（占位文件），已按任务开关跳过读取", code: "LAN_CLOUD_PLACEHOLDER"});
            return;
        }
        const ranged = query.has("offset");
        const plannedOffset = ranged ? parseLanSyncReadOffset(query.get("offset")) : 0;
        const plannedLength = ranged ? parseLanSyncReadLength(query.get("length"), CHUNK_BYTES) : CHUNK_BYTES;
        if (plannedOffset === null || plannedLength === null) {
            json(res, 400, {error: "读取范围参数无效"});
            return;
        }
        // 显式 length=0 为合法零字节请求：不占入站预算、不读取文件内容。
        if (plannedLength > 0 && !(await acquireLanIncomingRequestBudget(plugin, res, plannedLength, incomingLinkPair))) return;
        let fh: any = null;
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = lanSyncGuardNativeReadPath(abs, rel, f, pathMod);
            fh = await withFsTimeout(lanSyncOpenReadHandleAsync(f, full, rel, {root: abs, pathMod}), 20000, rel);
            const st: any = await withFsTimeout(fh.stat(), 20000, rel);
            if (st.size > MAX_FILE_BYTES) {
                json(res, 413, {error: `文件超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB 上限`});
                return;
            }
            // offset 存在即分片读取;旧版客户端不带 offset,仍返回整文件,
            // 但超过 LEGACY_READ_LIMIT 会被整文件 base64 撑爆内存,直接要求升级。
            if (!ranged && st.size > LEGACY_READ_LIMIT) {
                json(res, 413, {error: `文件超过 ${Math.round(LEGACY_READ_LIMIT / 1024 / 1024)}MB,对端插件版本过旧,请升级后使用分片传输`});
                return;
            }
            const plan = planLanSyncReadRange({
                ranged,
                offsetRaw: query.get("offset"),
                lengthRaw: query.get("length"),
                fileSize: st.size,
            });
            if (!plan) {
                json(res, 400, {error: "读取范围参数无效"});
                return;
            }
            const offset = plan.offset;
            const length = plan.length;
            const buf = Buffer.alloc(length);
            let read = 0;
            while (read < length) {
                const r: any = await withFsTimeout<any>(fh.read(buf, read, length - read, offset + read), 60000, rel);
                const n = Number(r?.bytesRead) || 0;
                if (!n || n <= 0) break;
                read += n;
            }
            const data = buf.subarray(0, read);
            const st2: any = await withFsTimeout(fh.stat(), 20000, rel);
            await fh.close().catch(() => undefined);
            fh = null;
            detailLog(netTaskId(query.get("rootId") || ""), "net", "net:read",
                `对端读取 ${ranged ? "分片" : "整文件"} ${(data.length / 1024).toFixed(0)}KB`, {
                    rel,
                    data: {字节: data.length, 起点: offset, 总大小: st2.size},
                });
            json(res, 200, {
                data: data.toString("base64"),
                mtimeMs: st2.mtimeMs,
                size: ranged ? data.length : st2.size,
                total: st2.size,
                offset,
                eof: offset + data.length >= st2.size,
            });
            if (countServerTransfer) recordLanTransfer("up", data.length);
        } catch (e) {
            if (["LAN_SYMLINK_TRAVERSAL", "LAN_NOT_REGULAR_FILE", "LAN_INVALID_REL_PATH"].includes(String((e as any)?.code || ""))) {
                json(res, 403, {error: String((e as Error)?.message || e), code: String((e as any)?.code || "LAN_SYMLINK_TRAVERSAL")});
                return;
            }
            json(res, 409, {error: `无法读取共享根文件（可能尚未从云盘下载到本地）: ${String((e as Error)?.message || e)}`, code: "LAN_LOCAL_READ_FAILED"});
        } finally {
            if (fh) {
                try { await fh.close(); } catch { /* 忽略 */ }
            }
        }
        return;
    }
    // ===== 设备隧道的分块写入端点(块协议) =====
    // 只在 rootId 命中 agent 共享根时可用;本地共享根走 /api/lan-sync/write 的分片分支。
    if (req.method === "POST" && (pathname === "/api/lan-sync/write-begin"
        || pathname === "/api/lan-sync/write-block"
        || pathname === "/api/lan-sync/write-finish"
        || pathname === "/api/lan-sync/write-abort")) {
        try {
            const body = await readJsonBody(req, res);
            if (!body || typeof body !== "object" || Array.isArray(body)) throw lanSyncProtocolError("请求体需为 JSON 对象");
            const rootId = String(body.rootId || "");
            const agent = findAgentForRoot(rootId);
            if (!agent) {
                json(res, 400, {error: "只有设备隧道共享根支持分块写入"});
                return;
            }
            const opMap: Record<string, string> = {
                "/api/lan-sync/write-begin": "writeBegin",
                "/api/lan-sync/write-block": "writeBlock",
                "/api/lan-sync/write-finish": "writeFinish",
                "/api/lan-sync/write-abort": "writeAbort",
            };
            const op = opMap[pathname];
            const args = normalizeLanTunnelWriteRequest(op, body);
            if (countServerTransfer && typeof args.dataBase64 === "string" && args.dataBase64) {
                recordLanTransfer("down", lanBase64ByteLength(args.dataBase64));
            }
            // 背压:队列里积压超过 4MB 就先等它排空,再推下一块
            await waitAgentWritable(agent, 4 * 1024 * 1024, 15000);
            const result = await forwardToAgent(agent, {op, rootId, ...args});
            if (op === "writeFinish") touchRootRevision(rootId, true, clientOrigin);
            json(res, 200, result);
        } catch (e) {
            const status = lanSyncBodyErrorStatus(e, 502);
            const msg = String((e as Error)?.message || e);
            json(res, status, {error: status === 413 ? msg : status === 400 ? msg : `设备隧道失败: ${msg}`});
        }
        return;
    }
    if (pathname === "/api/lan-sync/write-bin" && req.method === "POST") {
        // 裸二进制分片写入:与 /read-bin 配套,明文直连时省掉 base64 JSON。
        // rootId/path/offset/total/mtimeMs 走 query,body 就是本片原始字节。
        const rootId = query.get("rootId") || "";
        try {
            if (findAgentForRoot(rootId)) {
                json(res, 400, {error: "设备隧道不支持二进制分片上传"});
                return;
            }
            if (String(req.headers[LAN_SYNC_ENC_HEADER] || "") === "1") {
                json(res, 400, {error: "加密链路不支持二进制分片上传"});
                return;
            }
            const abs = findRoot(rootId);
            const rel = query.get("path") || "";
            const total = Number(query.get("total")) || 0;
            if (!abs || !rel || rel.includes("..") || !Number.isFinite(total) || total <= 0 || total > MAX_FILE_BYTES) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            const binPerm = parseLanOptionalPermissions(query.get("permissions"));
            if (!binPerm.ok) {
                json(res, 400, {error: "权限位参数无效"});
                return;
            }
            if (!(await acquireLanIncomingRequestBudget(plugin, res, Number(req.headers["content-length"]) || CHUNK_BYTES, incomingLinkPair))) return;
            const mtimeMs = Number(query.get("mtimeMs")) || 0;
            const mtimeKey = Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.round(mtimeMs) : 0;
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = pathMod.join(abs, rel);
            // 参考 Syncthing CopyOwnershipFromParent：按接收任务配置决定新建父目录与落盘文件是否沿用父目录属主
            const binTask = parseLanSyncTasks((plugin as any)?.config?.lanSyncTasks).find(t => t.id === String(rootId || ""));
            const binCopyOwnership = binTask?.copyOwnershipFromParent === true;
            // 参考 Syncthing inWritableDir / 738262989：只读父目录临时放宽前先做链接与根真实路径复核
            lanSyncGuardNativePathParents(abs, rel, f, pathMod);
            lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
            const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
            try {
                // 参考 Syncthing TraversesSymlink / TestSRConflictReplaceFileByDir：拒绝父级符号链接越界，文件/目录类型冲突先另存本地原条目
                lanSyncPrepareNativeWritePath(abs, rel, f, pathMod);
                await ensureParentDirsAsync(f, pathMod, full, {copyOwnershipFromParent: binCopyOwnership});
                lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
                const tmp = `${full}.lansync-upload-${total}-${mtimeKey}`;
                lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                const partState = lanSyncInspectChunkPartSync(f, tmp, rel);
                const cur = partState.size;
                const offset = Number(query.get("offset")) || 0;
                if (offset !== cur) {
                    // 丢弃本次请求体,但连接可复用;让客户端回到真实偏移继续
                    req.resume();
                    json(res, 200, {ok: true, resync: true, offset: cur, size: cur, mtimeMs: 0, done: false});
                    return;
                }
                checkLanHomeDiskFree(plugin, `接收 ${rel}`);
                ensureDiskSpace(pathMod.dirname(full), Math.max(0, total - cur), "同步目录所在磁盘", serverDiskMarginBytes(plugin, rootId, abs));
                const buf = await readBody(req);
                if (countServerTransfer) recordLanTransfer("down", buf.length);
                if (cur + buf.length > total) {
                    json(res, 400, {error: "分片长度超出文件总大小"});
                    return;
                }
                if (buf.length > 0) await lanSyncAppendChunkPartAsync(f, tmp, rel, buf, {root: abs, pathMod});
                const after = cur + buf.length;
                if (after < total) {
                    json(res, 200, {ok: true, offset: after, size: after, mtimeMs: 0, done: false});
                    return;
                }
                lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                await lanSyncRenameReplace(f, pathMod, tmp, full);
                lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                    try {
                        await f.promises.utimes(full, new Date(mtimeMs), new Date(mtimeMs));
                    } catch { /* utimes 失败不影响写入 */ }
                }
                lanSyncApplyPermissionsSync(f, full, binPerm.value);
                lanSyncApplyFileOwnershipSync(f, pathMod, full, binCopyOwnership);
                const st: any = await withFsTimeout(f.promises.lstat(full), 20000, rel);
                if (st.isSymbolicLink() || !st.isFile()) throw lanSyncNotRegularFileError(rel);
                const permissions = lanSyncPermissionsFromStat(st);
                touchRootRevision(rootId, true, clientOrigin);
                detailLog(netTaskId(rootId), "net", "net:write-bin",
                    `对端二进制分片写完成 ${(st.size / 1024).toFixed(1)}KB`, {rel, data: {字节: st.size}});
                json(res, 200, {ok: true, done: true, size: st.size, mtimeMs: st.mtimeMs, ...(permissions !== undefined ? {permissions} : {})});
            } finally {
                restoreWritable();
            }
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 500), {error: String((e as Error)?.message || e)});
        }
        return;
    }
    if (pathname === "/api/lan-sync/write" && req.method === "POST") {
        try {
            if (!(await acquireLanIncomingRequestBudget(plugin, res, Number(req.headers["content-length"]) || CHUNK_BYTES, incomingLinkPair))) return;
            const body = await readJsonBody(req, res);
            if (countServerTransfer && body.data) recordLanTransfer("down", lanBase64ByteLength(body.data));
            if (body.offset !== undefined && body.offset !== null && findAgentForRoot(String(body.rootId || ""))) {
                json(res, 400, {error: "设备隧道不支持分片上传,请使用桌面端共享根"});
                return;
            }
            const writePerm = parseLanOptionalPermissions(body.permissions, false);
            if (!writePerm.ok) {
                json(res, 400, {error: "权限位参数无效"});
                return;
            }
            if (await tryAgentRoute("write", String(body.rootId || ""), {
                rel: String(body.path || ""),
                dataBase64: String(body.data || ""),
                mtimeMs: Number(body.mtimeMs) || 0,
                ...(writePerm.value !== undefined ? {permissions: writePerm.value} : {}),
            })) return;
            const abs = findRoot(String(body.rootId || ""));
            const rel = String(body.path || "");
            if (!abs || !rel || rel.includes("..")) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            // 参考 Syncthing DisableFsync：默认在 rename 前 fsync 临时文件；任务显式关闭时跳过
            const writeTask = parseLanSyncTasks((plugin as any)?.config?.lanSyncTasks).find(t => t.id === String(body.rootId || ""));
            const disableFsync = writeTask?.disableFsync === true;
            const writeCopyOwnership = writeTask?.copyOwnershipFromParent === true;
            const writeDiskMargin = resolveLanMinDiskFreeBytes(writeTask?.minDiskFreeMb, abs);
            checkLanHomeDiskFree(plugin, `接收 ${rel}`);
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = pathMod.join(abs, rel);
            // 参考 Syncthing inWritableDir / 738262989：只读父目录临时放宽前先做链接与根真实路径复核
            lanSyncGuardNativePathParents(abs, rel, f, pathMod);
            lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
            const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
            try {
                lanSyncPrepareNativeWritePath(abs, rel, f, pathMod);
                ensureParentDirs(f, pathMod, full, {copyOwnershipFromParent: writeCopyOwnership});
                lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
                const mtimeMs = Number(body.mtimeMs);
                const hasOffset = body.offset !== undefined && body.offset !== null;
                if (hasOffset) {
                    // 分片写入:先落到 `<目标>.lansync-upload-<total>-<mtime>` 临时文件,
                    // 全部到齐后 rename 覆盖目标 —— 中途断网不会留下半个“正式文件”。
                    const total = Number(body.total) || 0;
                    if (!Number.isFinite(total) || total <= 0 || total > MAX_FILE_BYTES) {
                        json(res, 400, {error: "分片参数无效"});
                        return;
                    }
                    const mtimeKey = Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.round(mtimeMs) : 0;
                    const tmp = `${full}.lansync-upload-${total}-${mtimeKey}`;
                    lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                    const partState = lanSyncInspectChunkPartSync(f, tmp, rel);
                    const cur = partState.size;
                    const offset = Number(body.offset) || 0;
                    if (offset !== cur) {
                        // 客户端与服务端进度不一致:把真实偏移回给客户端,让它从断点继续
                        json(res, 200, {ok: true, resync: true, offset: cur, size: cur, mtimeMs: 0, done: false});
                        return;
                    }
                    // 写盘前先确认对端磁盘空间,别把服务端磁盘写满（按接收任务的 MinDiskFree 配置，含百分比/自定义值）
                    ensureDiskSpace(pathMod.dirname(full), Math.max(0, total - cur), "同步目录所在磁盘", writeDiskMargin);
                    const buf = Buffer.from(String(body.data || ""), "base64");
                    if (cur + buf.length > total) {
                        json(res, 400, {error: "分片长度超出文件总大小"});
                        return;
                    }
                    if (buf.length > 0) await lanSyncAppendChunkPartAsync(f, tmp, rel, buf, {fsync: !disableFsync, root: abs, pathMod});
                    else if (!disableFsync) fsyncNativeFileSync(f, tmp, rel, {root: abs, pathMod});
                    const after = cur + buf.length;
                    if (after < total) {
                        json(res, 200, {ok: true, offset: after, size: after, mtimeMs: 0, done: false});
                        return;
                    }
                    lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                    lanSyncRenameReplaceSync(f, pathMod, tmp, full);
                    lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                        try {
                            f.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
                        } catch { /* utimes 失败不影响写入 */ }
                    }
                    lanSyncApplyPermissionsSync(f, full, writePerm.value);
                    lanSyncApplyFileOwnershipSync(f, pathMod, full, writeCopyOwnership);
                    const st = f.lstatSync(full);
                    if (st.isSymbolicLink() || !st.isFile()) throw lanSyncNotRegularFileError(rel);
                    const permissions = lanSyncPermissionsFromStat(st);
                    touchRootRevision(String(body.rootId || ""), true, clientOrigin);
                    detailLog(netTaskId(String(body.rootId || "")), "net", "net:write",
                        `对端分片写完成 ${(st.size / 1024).toFixed(1)}KB`, {rel, data: {字节: st.size}});
                    json(res, 200, {ok: true, done: true, size: st.size, mtimeMs: st.mtimeMs, ...(permissions !== undefined ? {permissions} : {})});
                    return;
                }
                const buf = Buffer.from(String(body.data || ""), "base64");
                ensureDiskSpace(pathMod.dirname(full), buf.length, "同步目录所在磁盘", writeDiskMargin);
                // Syncthing 式原子写:先写同目录临时文件(沿用协议跳过扫描的 .lansync-part- 前缀),
                // 再 rename 覆盖;Windows 目标被占用时退化为直接覆盖,任何失败都清理临时文件。
                const atomicTmp = `${full}.lansync-part-atomic-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
                let renamed = false;
                try {
                    lanSyncWriteNewTempSync(f, atomicTmp, rel, buf, !disableFsync, {root: abs, pathMod});
                    lanSyncAssertNativePathWithinRoot(abs, atomicTmp, rel, f, pathMod);
                    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                        try {
                            f.utimesSync(atomicTmp, new Date(mtimeMs), new Date(mtimeMs));
                        } catch { /* 忽略 */ }
                    }
                    try {
                        lanSyncRenameReplaceSync(f, pathMod, atomicTmp, full);
                        renamed = true;
                    } catch (renameErr) {
                        try { f.unlinkSync(atomicTmp); } catch { /* 忽略 */ }
                        // 目标若是符号链接，先移除链接本身再直接写，避免写穿到任务根外
                        try { if (f.lstatSync(full).isSymbolicLink()) f.unlinkSync(full); } catch { /* 忽略 */ }
                        lanSyncClearReadonlyBitSync(f, full);
                        lanSyncWriteFileNoFollowSync(f, full, rel, buf, !disableFsync, {root: abs, pathMod});
                        lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                    }
                    if (renamed) {
                        lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                        const post: any = f.lstatSync(full);
                        if (post.isSymbolicLink() || !post.isFile()) throw lanSyncNotRegularFileError(rel);
                    }
                } catch (writeErr) {
                    try { f.unlinkSync(atomicTmp); } catch { /* 忽略 */ }
                    throw writeErr;
                }
                // 对齐对端的 mtime,后续三方比对的基线才有稳定参照
                if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                    try {
                        f.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
                    } catch { /* utimes 失败不影响写入 */ }
                }
                lanSyncApplyPermissionsSync(f, full, writePerm.value);
                lanSyncApplyFileOwnershipSync(f, pathMod, full, writeCopyOwnership);
                const st = f.lstatSync(full);
                if (st.isSymbolicLink() || !st.isFile()) throw lanSyncNotRegularFileError(rel);
                const permissions = lanSyncPermissionsFromStat(st);
                touchRootRevision(String(body.rootId || ""), true, clientOrigin);
                detailLog(netTaskId(String(body.rootId || "")), "net", "net:write",
                    `对端整文件写入 ${(st.size / 1024).toFixed(1)}KB`, {rel, data: {字节: st.size}});
                json(res, 200, {ok: true, done: true, size: st.size, mtimeMs: st.mtimeMs, ...(permissions !== undefined ? {permissions} : {})});
            } finally {
                restoreWritable();
            }
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 500), {error: String((e as Error)?.message || e)});
        }
        return;
    }
    // 分片续传进度:客户端重试前先问服务端已经收到多少字节
    if (pathname === "/api/lan-sync/upload-status" && req.method === "GET") {
        const abs = findRoot(query.get("rootId") || "");
        const rel = query.get("path") || "";
        if (!abs || !rel || rel.includes("..")) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = pathMod.join(abs, rel);
            const total = Number(query.get("total")) || 0;
            const mtimeKey = Math.round(Number(query.get("mtimeMs")) || 0);
            let offset = 0;
            try {
                lanSyncGuardNativePathParents(abs, rel, f, pathMod);
                const tmp = `${full}.lansync-upload-${total}-${mtimeKey}`;
                lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                const part = lanSyncInspectChunkPartSync(f, tmp, rel);
                offset = part.exists && (total <= 0 || part.size <= total) ? part.size : 0;
            } catch (partErr: any) {
                const code = String(partErr?.code || "");
                if (["LAN_SYMLINK_TRAVERSAL", "LAN_NOT_REGULAR_FILE", "LAN_INVALID_REL_PATH"].includes(code)) {
                    json(res, 403, {error: String(partErr?.message || partErr), code});
                    return;
                }
                throw partErr;
            }
            json(res, 200, {offset, total});
        } catch (e) {
            json(res, 500, {error: String((e as Error)?.message || e)});
        }
        return;
    }
    if (pathname === "/api/lan-sync/delete" && req.method === "POST") {
        try {
            const body = await readJsonBody(req, res);
            if (await tryAgentRoute("delete", String(body.rootId || ""), {rel: String(body.path || "")})) return;
            const abs = findRoot(String(body.rootId || ""));
            const rel = String(body.path || "");
            if (!abs || !rel || rel.includes("..")) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = pathMod.join(abs, rel);
            // 参考 Syncthing TestDeleteBehindSymlink：父级经过符号链接时拒绝删除，避免删到共享根外
            lanSyncGuardNativePathParents(abs, rel, f, pathMod);
            lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
            // 参考 Syncthing inWritableDir：只读父目录临时放宽，删除进回收站结束后恢复
            const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
            try {
                // 同步删除进插件回收站（不物理删除，可一键恢复）
                let isDir = false;
                try {
                    isDir = f.lstatSync(full).isDirectory();
                } catch { /* 已不存在，交给 deleteToTrash 报错 */ }
                await deleteToTrash(full, isDir, {forcePluginTrash: true});
            } finally {
                restoreWritable();
            }
            touchRootRevision(String(body.rootId || ""), true, clientOrigin);
            json(res, 200, {ok: true});
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 500), {error: String((e as Error)?.message || e)});
        }
        return;
    }
    // 重命名捷径:客户端把本机已改名的新路径直接通知对端改名,避免「删旧 + 整份重传新」
    if (pathname === "/api/lan-sync/rename" && req.method === "POST") {
        try {
            const body = await readJsonBody(req, res);
            const rootId = String(body.rootId || "");
            const fromRel = String(body.from ?? body.path ?? "");
            const toRel = String(body.to ?? body.newPath ?? "");
            if (await tryAgentRoute("rename", rootId, {from: fromRel, to: toRel})) return;
            const abs = findRoot(rootId);
            if (!abs || !isValidSyncRelPath(fromRel) || !isValidSyncRelPath(toRel) || fromRel === toRel) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const fromAbs = pathMod.join(abs, fromRel);
            const toAbs = pathMod.join(abs, toRel);
            lanSyncGuardNativePathParents(abs, fromRel, f, pathMod);
            lanSyncGuardNativePathParents(abs, toRel, f, pathMod);
            lanSyncAssertNativePathWithinRoot(abs, fromAbs, fromRel, f, pathMod);
            lanSyncAssertNativePathWithinRoot(abs, toAbs, toRel, f, pathMod, {allowFinalSymlink: true});
            // 参考 Syncthing inWritableDir：源/目标父目录只读时临时放宽，改名结束恢复
            const restoreFrom = lanSyncBeginWritableParent(f, pathMod, fromAbs);
            const restoreTo = lanSyncBeginWritableParent(f, pathMod, toAbs);
            try {
                await renameNativeFile(f, pathMod, fromAbs, toAbs, fromRel);
                try {
                    lanSyncAssertNativePathWithinRoot(abs, toAbs, toRel, f, pathMod);
                } catch (verifyErr) {
                    try { await f.promises.rename(toAbs, fromAbs); } catch { /* 尽力回滚 */ }
                    throw verifyErr;
                }
            } finally {
                restoreTo();
                restoreFrom();
            }
            const st: any = await f.promises.lstat(toAbs);
            if (st.isSymbolicLink() || !st.isFile()) throw lanSyncNotRegularFileError(toRel);
            touchRootRevision(rootId, true, clientOrigin);
            detailLog(netTaskId(rootId), "net", "net:rename",
                `对端重命名 ${fromRel} → ${toRel}`, {rel: toRel, data: {原路径: fromRel, 新路径: toRel}});
            json(res, 200, {ok: true, size: st.size, mtimeMs: st.mtimeMs});
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 500), {error: String((e as Error)?.message || e)});
        }
        return;
    }
    // ---- 局域网实时协作（CRDT 文本合并）----
    if (pathname === "/api/lan-sync/collab/pull" && req.method === "GET") {
        const rootId = String(query.get("rootId") || "");
        const rel = normalizeCollabPath(String(query.get("path") || ""));
        if (!rootId || !rel) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        const absRoot = findRoot(rootId);
        if (!absRoot) {
            json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
            return;
        }
        await ensureLanCollabStore(plugin as PluginWithConfig);
        // 首次打开协作：若房间还不存在，用共享根里的当前文件内容建立初始房间。
        // 这样两端同时打开同一篇已有文件时都以服务端基线为起点，不会各自整篇播种导致内容翻倍。
        if (!lanCollabStore.hasRoom(rootId, rel) && /\.(md|markdown|txt)$/i.test(rel)) {
            try {
                const nreq = reqNode();
                const f = nreq("fs");
                const pathMod = nreq("path");
                const full = lanSyncGuardNativeReadPath(absRoot, rel, f, pathMod);
                const fh: any = await lanSyncOpenReadHandleAsync(f, full, rel, {root: absRoot, pathMod});
                try {
                    const st = await fh.stat();
                    if (st && st.isFile() && st.size > 0 && st.size <= 4096 * 1024) {
                        const raw: any = await fh.readFile();
                        const seedText = String(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
                        if (seedText) {
                            const seedDoc = new LanTextDoc();
                            const seedOps = seedDoc.createLocalOps(seedText, "server");
                            if (seedOps.length) {
                                lanCollabStore.push(rootId, rel, seedOps);
                                scheduleLanCollabStoreSave(plugin as PluginWithConfig);
                            }
                        }
                    }
                } finally {
                    try { await fh.close(); } catch { /* 忽略 */ }
                }
            } catch { /* 文件不存在/不可读：保留空房间，由客户端播种 */ }
        }
        const since = Math.max(0, Math.floor(Number(query.get("since") || 0) || 0));
        const result = lanCollabStore.pull(rootId, rel, since);
        json(res, 200, {
            exists: result.exists,
            latest: result.latest,
            ops: result.ops.map(entry => ({seq: entry.seq, op: entry.op})),
        });
        return;
    }
    if (pathname === "/api/lan-sync/collab/push" && req.method === "POST") {
        try {
            const body = await readJsonBody(req, res);
            const rootId = String(body?.rootId || "");
            const rel = normalizeCollabPath(String(body?.path || ""));
            const ops: LanCrdtOp[] = Array.isArray(body?.ops) ? body.ops : [];
            if (!rootId || !rel || !ops.length || ops.length > 500) {
                json(res, 400, {error: "参数无效"});
                return;
            }
            if (!ops.every(isValidLanCrdtOp)) {
                json(res, 400, {error: "包含无效的协作操作"});
                return;
            }
            if (!findRoot(rootId)) {
                json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
                return;
            }
            await ensureLanCollabStore(plugin as PluginWithConfig);
            const result = lanCollabStore.push(rootId, rel, ops);
            if (result.accepted > 0) {
                scheduleLanCollabStoreSave(plugin as PluginWithConfig);
                // 服务端落盘合并后的文本：即使此刻服务端没人打开这篇笔记，
                // 共享根里也能看到最新内容，后续整文件同步/重开编辑器不会回退。
                const abs = findRoot(rootId);
                if (abs && result.text.length <= MAX_FILE_BYTES) {
                    try {
                        const nreq = reqNode();
                        const f = nreq("fs");
                        const pathMod = nreq("path");
                        const full = pathMod.join(abs, rel);
                        const collabTask = parseLanSyncTasks((plugin as any)?.config?.lanSyncTasks).find(t => t.id === rootId);
                        const collabCopyOwnership = collabTask?.copyOwnershipFromParent === true;
                        // 参考 Syncthing inWritableDir / 738262989：只读父目录放宽前先做链接与根真实路径复核
                        lanSyncGuardNativePathParents(abs, rel, f, pathMod);
                        lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
                        const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
                        try {
                            lanSyncPrepareNativeWritePath(abs, rel, f, pathMod);
                            ensureParentDirs(f, pathMod, full, {copyOwnershipFromParent: collabCopyOwnership});
                            lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod, {allowFinalSymlink: true});
                            const textBuf: Buffer = Buffer.from(result.text, "utf8");
                            const tmp = `${full}.lan-collab-${Date.now().toString(36)}.tmp`;
                            try {
                                lanSyncWriteNewTempSync(f, tmp, rel, textBuf, false, {root: abs, pathMod});
                                lanSyncAssertNativePathWithinRoot(abs, tmp, rel, f, pathMod);
                                lanSyncRenameReplaceSync(f, pathMod, tmp, full);
                                lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                            } catch {
                                try { f.unlinkSync?.(tmp); } catch { /* 忽略 */ }
                                // 目标若是符号链接，先移除链接本身再写，避免写穿到任务根外
                                try { if (f.lstatSync(full).isSymbolicLink()) f.unlinkSync(full); } catch { /* 忽略 */ }
                                lanSyncClearReadonlyBitSync(f, full);
                                lanSyncWriteFileNoFollowSync(f, full, rel, textBuf, false, {root: abs, pathMod});
                                lanSyncAssertNativePathWithinRoot(abs, full, rel, f, pathMod);
                            }
                            lanSyncApplyFileOwnershipSync(f, pathMod, full, collabCopyOwnership);
                        } finally {
                            restoreWritable();
                        }
                        touchRootRevision(rootId, true, clientOrigin);
                    } catch (e) {
                        console.warn("[siyuan-file-editor] 协作合并文本写入共享根失败:", rel, e);
                    }
                }
            }
            json(res, 200, {accepted: result.accepted, latest: result.latest, text: result.text});
        } catch (e) {
            json(res, lanSyncBodyErrorStatus(e, 400), {error: String((e as Error)?.message || e)});
        }
        return;
    }
    if (pathname === "/api/lan-sync/collab/state" && req.method === "GET") {
        const rootId = String(query.get("rootId") || "");
        const rel = normalizeCollabPath(String(query.get("path") || ""));
        if (!rootId || !rel) {
            json(res, 400, {error: "参数无效"});
            return;
        }
        if (!findRoot(rootId)) {
            json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
            return;
        }
        await ensureLanCollabStore(plugin as PluginWithConfig);
        const exists = lanCollabStore.hasRoom(rootId, rel);
        const latest = lanCollabStore.pull(rootId, rel, 0).latest;
        json(res, 200, {
            exists,
            latest,
            chars: exists ? lanCollabStore.text(rootId, rel).length : 0,
            text: exists ? lanCollabStore.text(rootId, rel) : "",
        });
        return;
    }
    if (pathname === "/api/lan-sync/collab/docs" && req.method === "GET") {
        await ensureLanCollabStore(plugin as PluginWithConfig);
        const rootId = String(query.get("rootId") || "");
        json(res, 200, {docs: lanCollabStore.list(rootId || undefined)});
        return;
    }
    json(res, 404, {error: "未知端点"});
}

// 后台 daemon 负责真正跑同步并持有「x/y」进度;agent 共享根(手机)自己没有任务运行态,
// 由服务端轮询 daemon 状态后经隧道转发给 agent,让对端也能显示 41441/80507 这种进度。
let agentProgressTimer: any = null;
let agentProgressPolling = false;
let agentProgressPollStartedAt = 0;
const agentProgressLast = new Map<string, {sig: string; at: number}>();
const agentProgressSeen = new Set<string>();
const agentProgressXY = new Map<string, {current: number; total: number; rel: string}>();
const agentProgressSnapshotCache = new Map<string, Record<string, any>>();

function compactReportSummary(report: any): Record<string, any> {
    const count = (k: string): number => Array.isArray(report?.[k]) ? report[k].length : 0;
    return {
        pushed: count("pushed"),
        pulled: count("pulled"),
        renamedLocal: count("renamedLocal"),
        renamedRemote: count("renamedRemote"),
        deletedRemote: count("deletedRemote"),
        deletedLocal: count("deletedLocal"),
        ignoredRemoteDeletes: count("ignoredRemoteDeletes"),
        conflicts: count("conflicts"),
        conflictCopies: count("conflictCopies"),
        skipped: count("skipped"),
        localChanges: count("localChanges"),
        localAdditions: count("localAdditions"),
        localDeletions: count("localDeletions"),
        revertedLocal: count("revertedLocal"),
        verifyFailed: Array.isArray(report?.verify?.failed) ? report.verify.failed.length : 0,
        failedItems: countLanSyncReportFailures(report),
        incomplete: report?.incomplete === true,
        partial: report?.partial === true,
        stats: report?.stats && typeof report.stats === "object" ? report.stats : undefined,
        cancelled: report?.cancelled === true,
    };
}

// 把 daemon 的完成态整理成手机端可展示的轻量结果;brief=1 时 daemon 只回 summary 计数,
// 旧 daemon 若带了完整 report 则现场压缩;绝不把几 MB 的明细数组经隧道发出去。
function buildAgentJobFinal(job: any): Record<string, any> | null {
    if (!job) return null;
    const summary = job.summary && typeof job.summary === "object"
        ? job.summary
        : compactReportSummary(job.report || {});
    const phase = summary?.cancelled === true ? "cancelled" : (job.error ? "error" : "done");
    const finishedAt = Number(job.finishedAt) || Number(job.startedAt) || Date.now();
    return {
        phase,
        finishedAt,
        error: String(job.error || ""),
        preview: job.preview === true,
        summary,
    };
}

function parseAgentProgressXY(progress: string): {current: number; total: number; rel: string} | null {
    const xyMatch = /^同步中\s+(\d+)\/(\d+)：(.*)$/.exec(progress);
    const verifyMatch = /^校验落地\s+(\d+)\/(\d+)(?:\s*[·:：]\s*(.*))?$/.exec(progress);
    if (xyMatch) return {current: Number(xyMatch[1]) || 0, total: Number(xyMatch[2]) || 0, rel: xyMatch[3] || ""};
    if (verifyMatch) return {current: Number(verifyMatch[1]) || 0, total: Number(verifyMatch[2]) || 0, rel: verifyMatch[3] || ""};
    return null;
}

// 移动端通过 agent 隧道主动查询时的实时快照;渲染进程定时器在窗口最小化时会被系统节流,
// 因此不能只靠桌面侧 setInterval 推进度,必须让手机按需拉取。
async function queryAgentProgressSnapshot(plugin: PluginWithConfig, remoteRootId: string): Promise<Record<string, any> | null> {
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const task = tasks.find(t => String(t.remoteRootId || "") === remoteRootId)
        || tasks.find(t => !!remoteRootId && String(t.remoteRootId || "").endsWith(`:${remoteRootId}`));
    if (!task) return null;
    const info = readDaemonInfo();
    if (!info?.port || !info?.token) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
        const resp = await fetch(`http://127.0.0.1:${info.port}/lan-sync/state?taskId=${encodeURIComponent(task.id)}&brief=1`, {
            headers: {"x-syfe-token": info.token},
            signal: ctrl.signal,
        });
        if (!resp.ok) {
            try { await (resp as any).body?.cancel?.(); } catch { /* 忽略 */ }
            return agentProgressSnapshotCache.get(remoteRootId) || null;
        }
        const data = await resp.json() as any;
        const job = data?.job;
        if (!job) {
            agentProgressSnapshotCache.delete(remoteRootId);
            return {final: true};
        }
        if (job.done || job.error) {
            agentProgressSnapshotCache.delete(remoteRootId);
            return {final: true, result: buildAgentJobFinal(job)};
        }
        // 运行中即使进度还没吐出第一行,也要给手机一个活跃信号,否则初始扫描阶段会被误判为空闲。
        const progress = String(job.progress || "").trim() || "准备中…";
        const parsed = parseAgentProgressXY(progress);
        if (parsed && parsed.total > 0 && parsed.current > 0) {
            agentProgressXY.set(remoteRootId, parsed);
        }
        const xy = parsed || agentProgressXY.get(remoteRootId) || null;
        const payload: Record<string, any> = {progress};
        if (xy && xy.total > 0 && xy.current > 0) {
            payload.current = xy.current;
            payload.total = xy.total;
            payload.rel = xy.rel;
        }
        agentProgressSnapshotCache.set(remoteRootId, payload);
        return payload;
    } catch {
        // daemon 短暂繁忙/超时:回上一次仍处于运行中的快照,避免手机端出现「同步中 → 预览完成」闪烁
        return agentProgressSnapshotCache.get(remoteRootId) || null;
    } finally {
        clearTimeout(timer);
    }
}

function stopAgentProgressBridge(): void {
    if (agentProgressTimer) {
        clearInterval(agentProgressTimer);
        agentProgressTimer = null;
    }
    agentProgressPolling = false;
    agentProgressPollStartedAt = 0;
    agentProgressLast.clear();
    agentProgressSeen.clear();
    agentProgressXY.clear();
    agentProgressSnapshotCache.clear();
}

function startAgentProgressBridge(plugin: PluginWithConfig): void {
    stopAgentProgressBridge();
    agentProgressTimer = setInterval(() => {
        void pollAgentProgressBridge(plugin).catch(() => {
            agentProgressPolling = false;
        });
    }, 1000);
    try { agentProgressTimer?.unref?.(); } catch { /* 忽略 */ }
}

async function pollAgentProgressBridge(plugin: PluginWithConfig): Promise<void> {
    const started = Date.now();
    // 单次轮询卡住超过 6 秒时允许下一轮兜底接管,避免一次挂起的响应永久停掉进度桥
    if (agentProgressPolling && started - agentProgressPollStartedAt < 6000) return;
    agentProgressPolling = true;
    agentProgressPollStartedAt = started;
    try {
        if (!agentRootsAll().length) return;
        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks)
            .filter(t => String(t.remoteRootId || "").startsWith("agent:"));
        if (!tasks.length) return;
        const info = readDaemonInfo();
        if (!info?.port || !info?.token) return;
        for (const task of tasks) {
            const rootId = String(task.remoteRootId || "");
            if (!findAgentForRoot(rootId)) continue;
            let job: any = null;
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 2500);
            try {
                // brief=1:新 daemon 跳过 6000 条明细 items 与 state,只回进度/完成态;
                // 旧 daemon 会忽略该参数,但仍受下面的中止超时约束(包括读取响应体阶段)。
                const resp = await fetch(`http://127.0.0.1:${info.port}/lan-sync/state?taskId=${encodeURIComponent(task.id)}&brief=1`, {
                    headers: {"x-syfe-token": info.token},
                    signal: ctrl.signal,
                });
                if (!resp.ok) {
                    try { await (resp as any).body?.cancel?.(); } catch { /* 忽略 */ }
                    continue;
                }
                const data = await resp.json() as any;
                job = data?.job || null;
            } catch {
                // daemon 暂时不可达/超时:保留上一次手机端状态,等下一轮
                continue;
            } finally {
                clearTimeout(timer);
            }
            const progress = String(job?.progress || "").trim() || (job && !job.done && !job.error ? "准备中…" : "");
            const parsedXY = parseAgentProgressXY(progress);
            if (parsedXY && parsedXY.total > 0 && parsedXY.current > 0) {
                agentProgressXY.set(rootId, parsedXY);
            }
            const xy = parsedXY || agentProgressXY.get(rootId) || null;
            if (job && !job.done && !job.error && progress) {
                const payload: {progress: string; current?: number; total?: number; rel?: string} = {progress};
                if (xy && xy.total > 0 && xy.current > 0) {
                    payload.current = xy.current;
                    payload.total = xy.total;
                    payload.rel = xy.rel;
                }
                // 任何阶段(逐条 x/y、校验 x/y、单文件推送/拉取百分比)都算同步中;
                // 相同进度每 5 秒补发一次,既刷新手机端活跃时间,也避免拉取/校验大文件超过 30 秒时状态掉回旧预览结果。
                const sig = progress;
                const prev = agentProgressLast.get(rootId);
                const now = Date.now();
                if (prev && prev.sig === sig && now - prev.at < 5000) continue;
                agentProgressLast.set(rootId, {sig, at: now});
                agentProgressSeen.add(rootId);
                sendAgentProgress(rootId, payload);
                continue;
            }
            if (!job || job.done || job.error) {
                if (agentProgressSeen.delete(rootId)) {
                    agentProgressLast.delete(rootId);
                    agentProgressXY.delete(rootId);
                    const result = buildAgentJobFinal(job);
                    sendAgentProgress(rootId, result ? {final: true, result} : {final: true});
                }
            }
        }
    } catch {
        // 配置解析/daemon 探测异常不打断下一轮
    } finally {
        agentProgressPolling = false;
    }
}

// 启动服务端(幂等 + 并发合并:已运行直接返回;启动中复用同一个 Promise)。
// 显式重启(设置里改端口/令牌)需先 stopLanSyncServer() 再调用。
export async function startLanSyncServer(plugin: PluginWithConfig): Promise<void> {
    if (isLanSyncServerRunning()) return;
    if (serverStartPromise) return serverStartPromise;
    serverStartPromise = doStartLanSyncServer(plugin).finally(() => {
        serverStartPromise = null;
    });
    return serverStartPromise;
}

/** 关闭 LocalSend HTTPS/mTLS 旁路服务（与主 HTTP 服务同生命周期）。 */
function stopLocalSendHttpsServer(): void {
    if (localSendHttpsServer) {
        try { localSendHttpsServer.close(); } catch { /* 忽略 */ }
        localSendHttpsServer = null;
    }
    localSendHttpsPort = 0;
    try { setLocalSendHttpsEndpoint(0, ""); } catch { /* 忽略 */ }
}

/** 启动 LocalSend v2 HTTPS/mTLS 旁路服务：官方客户端默认 HTTPS，强制客户端证书并校验自签/有效期。
 *  端口被占用等失败不阻断主局域网服务，仅记录错误并回退 HTTP 组播公告。 */
async function startLocalSendHttpsServer(plugin: PluginWithConfig, nreq: any, listenHost: string): Promise<void> {
    stopLocalSendHttpsServer();
    if (plugin.config?.lanTempLocalSendHttps === false) {
        setLocalSendHttpsEndpoint(0, "");
        return;
    }
    const port = normalizeLocalSendHttpsPort(plugin.config?.lanTempLocalSendHttpsPort);
    const identity = getLocalSendIdentity(plugin);
    if (!identity?.certPem || !identity?.keyPem || !identity?.fingerprint) {
        setLocalSendHttpsEndpoint(0, "局域网互传 HTTPS 证书不可用");
        recordLanVerbose("server", "局域网互传 HTTPS 旁路未启动: 证书不可用");
        return;
    }
    const https = nreq("https");
    if (!https?.createServer) {
        setLocalSendHttpsEndpoint(0, "当前环境不支持 HTTPS");
        return;
    }
    let srv: any;
    try {
        srv = https.createServer({
            key: identity.keyPem,
            cert: identity.certPem,
            requestCert: true,
            rejectUnauthorized: false,
            minVersion: lanTempTlsMinVersion(plugin),
        }, (req: any, res: any) => {
            const url = String(req.url || "");
            const pathname = url.split("?")[0];
            traceLanHttpResponse(req, res, {direction: "in", tls: true, source: "localsend"});
            // 参考 LocalSend Web Share：网页互传开启时浏览器无法提供客户端证书，
            // 对页面与 /api/localsend/* 放行；原生客户端仍走 mTLS（__syfeTlsVerified）。
            if (req?.socket?.__syfeTlsVerified !== true) {
                const webPath = pathname === "/" || pathname === "/index.html" || pathname === "/i18n.json" || pathname === "/favicon.ico";
                if (!lanTempWebShareEnabled(plugin) || (!webPath && !pathname.startsWith("/api/localsend/"))) {
                    try { res.writeHead(403, {"Content-Type": "application/json"}); res.end(JSON.stringify({error: "需要有效的客户端证书"})); } catch { /* 忽略 */ }
                    try { req?.socket?.destroy?.(); } catch { /* 忽略 */ }
                    return;
                }
            }
            if (!pathname.startsWith("/api/localsend/") && pathname !== "/" && pathname !== "/index.html" && pathname !== "/i18n.json" && pathname !== "/favicon.ico") {
                json(res, 404, {error: "not found"});
                return;
            }
            const query = new URLSearchParams(url.split("?")[1] || "");
            void handleLocalSendRequest(plugin, req, res, pathname, query, {json}).catch((e: any) => {
                try { json(res, 500, {error: String(e?.message || e)}); } catch { /* 响应已发出 */ }
            });
        });
    } catch (e) {
        const msg = String((e as Error)?.message || e).slice(0, 200);
        setLocalSendHttpsEndpoint(0, msg);
        recordLanVerbose("server", `局域网互传 HTTPS 旁路创建失败: ${msg}`);
        return;
    }
    attachLanHttpConnectionLimit(srv);
    attachLanServerClientErrorGuard(srv, {label: "localsend-https"});
    srv.on("secureConnection", (socket: any) => {
        try {
            const peerRaw = socket.getPeerCertificate?.(true)?.raw;
            const allowBrowser = lanTempWebShareEnabled(plugin);
            if (!peerRaw) {
                if (allowBrowser) {
                    // 网页互传开启时允许无客户端证书的浏览器访问；native 客户端仍按已验证标记走 mTLS 逻辑
                    socket.__syfeTlsNoClientCert = true;
                    return;
                }
                socket.destroy();
                return;
            }
            const checked = verifyLocalSendSelfSignedCert(peerRaw);
            if (!checked.ok || !checked.fingerprint) {
                if (allowBrowser) {
                    socket.__syfeTlsNoClientCert = true;
                    return;
                }
                socket.destroy();
                return;
            }
            socket.__syfeTlsVerified = true;
            socket.__syfeTlsPeerFp = checked.fingerprint;
        } catch {
            try { socket?.destroy?.(); } catch { /* 忽略 */ }
        }
    });
    srv.on("tlsClientError", (_err: any, socket: any) => {
        try { socket?.destroy?.(); } catch { /* 忽略 */ }
    });
    const listening = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (ok: boolean, err?: any): void => {
            if (done) return;
            done = true;
            if (ok) {
                resolve(true);
                return;
            }
            setLocalSendHttpsEndpoint(0, String(err?.message || err).slice(0, 200));
            recordLanVerbose("server", `局域网互传 HTTPS 旁路启动失败: ${err?.message || err}`);
            try { srv.close?.(); } catch { /* 忽略 */ }
            resolve(false);
        };
        srv.once("error", (e: any) => finish(false, e));
        try {
            srv.listen(port, listenHost, () => finish(true));
        } catch (e) {
            finish(false, e);
        }
    });
    if (!listening) return;
    localSendHttpsServer = srv;
    localSendHttpsPort = port;
    setLocalSendHttpsEndpoint(port, "");
    srv.on("error", (e: any) => {
        try { setLocalSendHttpsEndpoint(localSendHttpsPort, `HTTPS 端口 ${localSendHttpsPort}: ${e?.message || e}`); } catch { /* 忽略 */ }
    });
    recordLanVerbose("server", `局域网互传 HTTPS 旁路已启动 端口 ${port}`, {fingerprint: identity.fingerprint});
}

/** 重置证书身份后重启 LocalSend HTTPS 旁路（不影响主 HTTP 同步服务）；主服务未运行则仅在下次启动生效。
 *  应用自定义证书时传入期望指纹：重启后核验实际生效身份，若证书被回退（如加载失败回退自动生成）或旁路启动失败，
 *  恢复上一份证书身份并重新启动（参考 Syncthing Android applyCertChangeWithVerify）。 */
export async function restartLocalSendHttpsServer(
    plugin: PluginWithConfig,
    opts?: {expectedFingerprint?: string},
): Promise<{port: number; error: string; rolledBack?: boolean; fingerprint?: string}> {
    const expected = String(opts?.expectedFingerprint || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (!isLanSyncServerRunning()) {
        if (expected) {
            const ensured = await ensureLocalSendIdentityApplied(plugin, expected);
            if (!ensured.ok) {
                return {port: 0, error: ensured.error || "自定义证书未能生效", rolledBack: ensured.rolledBack === true, fingerprint: ensured.fingerprint};
            }
        }
        return {port: 0, error: ""};
    }
    try {
        await startLocalSendHttpsServer(plugin, reqNode(), normalizeLanSyncListenHost(plugin.config?.lanSyncListenHost));
    } catch (e) {
        setLocalSendHttpsEndpoint(0, String((e as Error)?.message || e).slice(0, 200));
    }
    const ep = getLocalSendHttpsEndpoint();
    if (expected) {
        const ensured = await ensureLocalSendIdentityApplied(
            plugin,
            expected,
            ep.error ? {forceReason: `HTTPS 互传旁路重启失败：${ep.error}`} : undefined,
        );
        if (!ensured.ok) {
            if (ensured.rolledBack === true) {
                try {
                    await startLocalSendHttpsServer(plugin, reqNode(), normalizeLanSyncListenHost(plugin.config?.lanSyncListenHost));
                } catch (e) {
                    setLocalSendHttpsEndpoint(0, String((e as Error)?.message || e).slice(0, 200));
                }
                const restoredEp = getLocalSendHttpsEndpoint();
                const extra = restoredEp.error ? `；恢复原证书后 HTTPS 旁路仍不可用：${restoredEp.error}` : "";
                return {
                    port: restoredEp.port,
                    error: `${ensured.error || "自定义证书未能生效，已恢复原证书身份"}${extra}`,
                    rolledBack: true,
                    fingerprint: ensured.fingerprint,
                };
            }
            return {port: ep.port, error: ensured.error || "自定义证书未能生效", rolledBack: false};
        }
        return {port: ep.port, error: ep.error, fingerprint: ensured.fingerprint};
    }
    return {port: ep.port, error: ep.error};
}

async function doStartLanSyncServer(plugin: PluginWithConfig): Promise<void> {
    if (!isNativeFsAvailable()) {
        throw new Error("局域网同步需要思源桌面端");
    }
    stopLanSyncServer();
    const nreq = reqNode();
    const http = nreq("http");
    const port = Number(plugin.config?.lanSyncPort) || 39099;
    const listenHost = normalizeLanSyncListenHost(plugin.config?.lanSyncListenHost);
    // 令牌:空则自动生成一次并落盘
    let token = String(plugin.config?.lanSyncToken || "");
    let configDirty = false;
    if (!token) {
        token = "lst" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
        plugin.config.lanSyncToken = token;
        configDirty = true;
    }
    serverToken = token;
    const hadTempToken = String(plugin.config?.lanTempToken || "").trim();
    serverTempToken = ensureLanTempToken(plugin as any);
    if (!hadTempToken && serverTempToken) configDirty = true;
    if (configDirty) {
        const {saveConfig} = await import("../utils/config");
        await saveConfig(plugin, plugin.config);
    }
    const onRequest = (req: any, res: any): void => {
        void handleRequest(plugin, req, res).catch(e => {
            try {
                const status = lanSyncBodyErrorStatus(e, 500);
                json(res, status, {error: String((e as Error)?.message || e)});
            } catch { /* 响应已发出 */ }
        });
    };
    const srv = http.createServer(onRequest);
    server = srv;
    attachLanSyncExpectContinueGuard(srv, onRequest);
    attachLanHttpConnectionLimit(srv);
    attachLanServerClientErrorGuard(srv, {label: "lan-sync-http"});
    noteLanServerStarting(listenHost, port);
    // 参考 Syncthing /rest/system/status 的 connectionServiceStatus.error：监听及运行期错误都保留给诊断面板
    srv.on("error", (e: any) => {
        noteLanServerError(`端口 ${port}: ${e?.message || e}`);
    });
    // 参考 LocalSend 89303dcf HttpServerListenerFailedEvent：监听意外关闭时清空运行状态并留给自动连接重启，
    // 避免 server 对象仍非空导致 isLanSyncServerRunning 永远为真、不再重建监听。
    // 主动 stopLanSyncServer 会先把 server 置空，这里只处理「当前服务自己关闭」。
    srv.on("close", () => {
        if (server !== srv) return;
        if (silentServerClosesForTest.has(srv)) {
            silentServerClosesForTest.delete(srv);
            return;
        }
        server = null;
        serverPort = 0;
        serverListenHost = "";
        stopAgentProgressBridge();
        stopLanRevisionSockets();
        stopLocalSendHttpsServer();
        resetLanTempState();
        stopRootWatchers();
        setLanDiscoveryAdvertise(0);
        noteLanServerFailed(listenHost, port, "监听已意外关闭，等待自动重启");
        recordLanSyncEvent({
            source: "server",
            kind: "server",
            message: "局域网同步服务监听意外关闭，将自动重启",
            detail: `端口 ${port}`,
        });
    });
    // 两个 WebSocket 入口:
    //   /api/lan-sync/agent  移动端注册共享根(双向文件操作隧道)
    //   /api/lan-sync/ws     同步客户端订阅根 revision(只推“有改动”通知)
    srv.on("upgrade", (req: any, socket: any) => {
        const pathname = String(req?.url || "").split("?")[0];
        if (pathname === "/api/lan-sync/ws") {
            handleLanRevisionUpgrade({
                req,
                socket,
                token: serverToken,
                serverId: serverInstanceId,
                revisionOf: (rootId: string) => rootRevisions.get(rootId) || {revision: 0, updatedAt: 0},
            });
            return;
        }
        if (pathname === "/api/lan-sync/agent") {
            handleAgentUpgrade(req, socket, serverToken, (remoteRootId) => queryAgentProgressSnapshot(plugin, remoteRootId), (rootIds) => {
                // 设备隧道重连后递增其共享根版本并广播:等待设备接入的实时监听
                // 收到版本通知后立即补一轮同步,不用等下一次轮询/手动点击。
                for (const rootId of rootIds) touchRootRevision(rootId, true);
            }, (info) => {
                // 参考 Syncthing OverwriteRemoteDeviceNamesOnConnect：设备名称为空时补全，开启覆盖开关则用对端名称覆盖
                try {
                    if (applyRemoteDeviceNameToLinks(plugin, {deviceName: normalizeLanRemoteAlias(info.deviceName), deviceId: info.deviceId, token: serverToken})) {
                        void (async () => {
                            const {saveConfig} = await import("../utils/config");
                            await saveConfig(plugin, plugin.config);
                        })().catch(() => undefined);
                    }
                } catch { /* 名称更新失败不影响连接 */ }
            });
            return;
        }
        try {
            socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            socket.destroy();
        } catch { /* 忽略 */ }
    });
    await new Promise<void>((resolve, reject) => {
        srv.once("error", (e: any) => reject(new Error(`端口 ${port} 监听失败: ${e?.message || e}`)));
        srv.listen(port, listenHost, () => resolve());
    }).catch((e) => {
        try { srv.close?.(); } catch { /* 忽略 */ }
        server = null;
        serverPort = 0;
        serverListenHost = "";
        noteLanServerFailed(listenHost, port, String((e as Error)?.message || e));
        throw e;
    });
    serverPort = port;
    serverListenHost = listenHost;
    noteLanServerListening(listenHost, port);
    // 重启服务端 = 新实例,旧版本号不能复用;对端看到 instance 变化会重新比对一轮
    serverInstanceId = "srv" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    rootRevisions.clear();
    await startLocalSendHttpsServer(plugin, nreq, listenHost);
    setLanDiscoveryAdvertise(isLoopbackListenHost(listenHost) ? 0 : port);
    watchServerRoots(plugin);
    startAgentProgressBridge(plugin);
    recordLanSyncEvent({
        source: "server",
        kind: "server",
        message: "局域网同步服务已启动",
        detail: `端口 ${port} · ${serverRoots(plugin).length} 个共享根`,
    });
    // 服务启动后异步清理崩溃/断电遗留的临时传送暂存目录与共享下载 .part 文件（只清理 24 小时前的条目）。
    void cleanupStaleLanTempArtifacts(plugin).then(res => {
        if (res.removed > 0) {
            recordLanVerbose("server", `已清理过期临时传送文件 ${res.removed} 个`, {errors: res.errors.slice(0, 5)});
        }
    }).catch(() => undefined);
}

export function stopLanSyncServer(): void {
    stopAgentProgressBridge();
    stopLanRevisionSockets();
    stopLocalSendHttpsServer();
    resetLanTempState();
    if (server) {
        recordLanSyncEvent({source: "server", kind: "server", message: "局域网同步服务已停止"});
        try {
            server.close();
        } catch { /* 忽略 */ }
        server = null;
    }
    serverPort = 0;
    serverListenHost = "";
    noteLanServerStopped();
    serverToken = "";
    serverTempToken = "";
    stopRootWatchers();
    rootWatchHolds.clear();
    rootWatchSuppressUntil.clear();
    rootWatchBaseTs.clear();
    setLanDiscoveryAdvertise(0);
}

export function isLanSyncServerRunning(): boolean {
    return server !== null && serverPort > 0;
}

/**
 * 参考 LocalSend 63efbe6b ServerService.ensureRunning：连接到本机正在监听的端口，
 * 确认监听 socket 仍能接受连接（应用挂起/系统回收 socket 时 Node 不一定收到 error/close）。
 * 返回 false 表示不可达或服务未运行。
 */
export function probeLanSyncServerListener(timeoutMs = 2000): Promise<boolean> {
    if (!isLanSyncServerRunning()) return Promise.resolve(false);
    const port = serverPort;
    let host = serverListenHost || "127.0.0.1";
    if (host === "0.0.0.0" || host === "*" || host === "localhost") host = "127.0.0.1";
    else if (host === "::" || host === "[::]") host = "::1";
    else host = host.replace(/^\[([^\]]+)\]$/, "$1").split("%")[0];
    let net: any;
    try {
        const nreq = reqNode();
        net = nreq?.("net");
    } catch {
        return Promise.resolve(false);
    }
    if (!net?.connect) return Promise.resolve(false);
    const wait = Math.max(200, Math.min(5000, Number(timeoutMs) || 2000));
    return new Promise(resolve => {
        let done = false;
        let sock: any = null;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            try { sock?.destroy?.(); } catch { /* 忽略 */ }
            resolve(ok);
        };
        try {
            sock = net.connect({host, port});
            sock.setTimeout?.(wait, () => finish(false));
            sock.once?.("connect", () => finish(true));
            sock.once?.("error", () => finish(false));
            sock.once?.("timeout", () => finish(false));
            sock.once?.("close", () => finish(false));
        } catch {
            finish(false);
        }
    });
}

const silentServerClosesForTest = new WeakSet<object>();
/** 测试：模拟监听 socket 失效。silent=true 时保留 server 运行标记走回环探测恢复；false 时走 close 事件清状态恢复。 */
export function simulateLanSyncServerListenerDeathForTest(silent = false): boolean {
    if (!server) return false;
    try {
        if (silent) silentServerClosesForTest.add(server);
        server.close();
        return true;
    } catch {
        silentServerClosesForTest.delete(server);
        return false;
    }
}

// ===== 客户端(对端 HTTP 调用) =====

function remoteHeaders(task: LanSyncTask): Record<string, string> {
    let pairId = "";
    try {
        const config = (window as any)?.syfePlugin?.config;
        if (config) {
            const links = matchingLanLinksForTask(config, task, true);
            pairId = links.find(l => l.pairId)?.pairId || "";
        }
    } catch { /* 取不到配置时按未配对请求，服务端只走全局请求预算 */ }
    let deviceId = "";
    let deviceName = "";
    try {
        deviceId = lanLocalDeviceId();
        deviceName = lanDeviceDisplayName((window as any)?.syfePlugin);
    } catch { /* 设备身份头失败不影响普通请求 */ }
    return {
        "x-lansync-token": task.remoteToken || (window as any).syfePlugin?.config?.lanSyncToken || "",
        [LAN_SYNC_CLIENT_HEADER]: localClientInstanceId,
        [LAN_SYNC_LINK_PAIR_HEADER]: pairId,
        ...(deviceId ? {[LAN_SYNC_DEVICE_ID_HEADER]: deviceId} : {}),
        ...(deviceName ? {[LAN_SYNC_DEVICE_NAME_HEADER]: encodeURIComponent(deviceName)} : {}),
    };
}

// 本轮运行内已切换/固定地址的任务(预览模式不落盘,不能被配置里的旧地址再解析回去)
const lanAddressPinnedTasks = new WeakSet<LanSyncTask>();

/** 按当前连接方式/链路解析任务对端地址;兼容云同步下来、仍带 127.0.0.1/旧 IP 的任务。 */
function taskWithResolvedAddress(task: LanSyncTask): LanSyncTask {
    if (lanAddressPinnedTasks.has(task)) return task;
    try {
        const config = (window as any)?.syfePlugin?.config;
        if (!config) return task;
        // 只解析配置里真实存在的同步任务;发送探针等临时任务(手动填地址)保持原样
        const configured = parseLanSyncTasks(config.lanSyncTasks).find(t => t.id === task.id);
        if (!configured) return task;
        const target = resolveLanTaskTarget(config, task);
        const oldUrl = String(task.remoteUrl || "").trim().replace(/\/+$/, "");
        const newUrl = String(target.remoteUrl || "").trim().replace(/\/+$/, "");
        const oldToken = String(task.remoteToken || "");
        const newToken = String(target.remoteToken || "");
        if ((newUrl && newUrl !== oldUrl) || (newToken && newToken !== oldToken)) {
            return {...task, remoteUrl: newUrl || task.remoteUrl, remoteToken: newToken || task.remoteToken};
        }
    } catch { /* 解析失败时沿用任务自身地址 */ }
    return task;
}

function remoteUrl(task: LanSyncTask, pathQuery: string): string {
    const base = (task.remoteUrl || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) return "http://" + base + pathQuery;
    return base + pathQuery;
}

// ===== 传输层:移动端 WebView 直连优先,失败回退内核代理 =====
// 移动端以前所有请求都走思源内核 /api/network/proxy,每个 4MB 分片要在
// WebView → 内核 → 对端 → 内核 → WebView 多绕两圈并整包转 JSON。
// 服务端已支持 CORS(含预检与 Private-Network),WebView 直连可去掉这层中转;
// 旧版对端没有 CORS 时首个请求失败后自动标回内核代理,不影响兼容。
interface LanHttpResponse {
    status: number;
    bytes: ArrayBuffer;
    headers: Record<string, string>;
    direct: boolean;
}

type LanHttpBody = string | Uint8Array | ArrayBuffer | Blob | null;

const lanDirectState = new Map<string, {ok: boolean; at: number; timeout?: boolean}>();
const lanBinaryState = new Map<string, boolean>();
// 旧版对端没有 CORS 时直连会一直失败,缓存 60s 避免每个分片都白试一次;
// 但服务端临时卡顿导致的「直连超时」只冷却 2s,让重试尽快重新尝试直连,别长期困在会报 502 的内核代理上。
const LAN_DIRECT_RETRY_MS = 60000;
const LAN_DIRECT_TIMEOUT_RETRY_MS = 2000;

function lanOriginOf(url: string): string {
    try {
        return new URL(url, typeof location !== "undefined" ? location.href : undefined).origin;
    } catch {
        return "";
    }
}

function lanCanUseDirect(url: string): boolean {
    if (isNodeModulesAvailable() || typeof fetch !== "function") return false;
    const origin = lanOriginOf(url);
    if (!origin) return false;
    const state = lanDirectState.get(origin);
    if (!state || state.ok) return true;
    const retryMs = state.timeout ? LAN_DIRECT_TIMEOUT_RETRY_MS : LAN_DIRECT_RETRY_MS;
    return Date.now() - state.at > retryMs;
}

function lanRememberDirect(url: string, ok: boolean, timeout = false): void {
    const origin = lanOriginOf(url);
    if (origin) lanDirectState.set(origin, {ok, at: Date.now(), timeout});
}

function lanBinaryUsable(task: LanSyncTask): boolean {
    if (isNodeModulesAvailable() || typeof fetch !== "function") return false;
    // 设备隧道根(agent:)没有 /read-bin 裸二进制入口,分片读取统一走 JSON /read?offset
    if (String(task.remoteRootId || "").startsWith("agent:")) return false;
    if (task.encrypt === true && lanEncryptionSupported()) return false;
    const url = remoteUrl(task, "/");
    if (!lanCanUseDirect(url)) return false;
    const origin = lanOriginOf(url);
    return !!origin && lanBinaryState.get(origin) !== false;
}

// 参考 LocalSend d99988eb：局域网对端不应重定向到别的主机/地址。浏览器直连 fetch 默认会跟随 3xx，
// 这里改为 manual 并显式返回最终错误，避免令牌/文件内容被转发到重定向目标；Node 客户端本身不跟随重定向。
const LAN_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export function isLanSyncRedirectStatus(status: unknown): boolean {
    const n = Number(status);
    return Number.isInteger(n) && LAN_REDIRECT_STATUSES.has(n);
}
function lanSyncRedirectError(status = 0): Error & {lanHttpFinal: boolean; status?: number} {
    const err = Object.assign(new Error(status > 0 ? `对端返回重定向 HTTP ${status}，已拒绝跟随` : "对端返回重定向，已拒绝跟随"), {
        name: "RedirectError",
        lanHttpFinal: true,
        ...(status > 0 ? {status} : {}),
    });
    return err;
}
function isLanSyncFinalDirectError(e: unknown): boolean {
    return (e as any)?.name === "RedirectError" || (e as any)?.lanHttpFinal === true;
}
async function lanFetchDirect(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LanHttpBody,
    timeoutMs: number,
): Promise<LanHttpResponse> {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false;
    const timer = ctrl ? setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, Math.max(1000, timeoutMs)) : null;
    try {
        const resp = await fetch(url, {
            method,
            headers,
            body: body === null ? undefined : (body as any),
            signal: ctrl?.signal,
            cache: "no-store",
            redirect: "manual",
        });
        if ((resp as any).type === "opaqueredirect" || isLanSyncRedirectStatus(resp.status)) {
            try { await (resp as any).body?.cancel?.(); } catch { /* 忽略 */ }
            throw lanSyncRedirectError(Number(resp.status) || 0);
        }
        const bytes = await resp.arrayBuffer();
        const outHeaders: Record<string, string> = {};
        resp.headers.forEach((value, key) => { outHeaders[String(key).toLowerCase()] = String(value); });
        return {status: resp.status, bytes, headers: outHeaders, direct: true};
    } catch (e) {
        // 浏览器 AbortController.abort() 抛出的原生消息是 "signal is aborted without reason"，
        // 直接冒泡到同步失败提示会让用户无法判断是超时还是文件/网络错误。
        if (timedOut) {
            const err: any = new Error(`请求超时(${Math.round(Math.max(1000, timeoutMs) / 1000)}s)：${method} ${url}`);
            err.name = "TimeoutError";
            throw err;
        }
        if ((e as any)?.name === "AbortError" || /signal is aborted/i.test(String((e as any)?.message || ""))) {
            const err: any = new Error(`请求被中止：${method} ${url}`);
            err.name = "AbortError";
            throw err;
        }
        throw e;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export async function lanFetchDirectForTest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LanHttpBody,
    timeoutMs: number,
): Promise<{ok: boolean; status?: number; name?: string; message?: string; final?: boolean}> {
    try {
        const r = await lanFetchDirect(url, method, headers, body, timeoutMs);
        return {ok: true, status: r.status};
    } catch (e) {
        return {
            ok: false,
            ...(Number((e as any)?.status) > 0 ? {status: Number((e as any).status)} : {}),
            name: (e as any)?.name || "",
            message: (e as Error)?.message || String(e),
            final: isLanSyncFinalDirectError(e),
        };
    }
}

export async function lanHttpRequestForTest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LanHttpBody,
    timeoutMs = 5000,
): Promise<{ok: boolean; status?: number; direct?: boolean; name?: string; message?: string; final?: boolean}> {
    try {
        const r = await lanHttpRequest(url, method, headers, body, timeoutMs);
        return {ok: true, status: r.status, direct: r.direct};
    } catch (e) {
        return {
            ok: false,
            ...(Number((e as any)?.status) > 0 ? {status: Number((e as any).status)} : {}),
            name: (e as any)?.name || "",
            message: (e as Error)?.message || String(e),
            final: isLanSyncFinalDirectError(e),
        };
    }
}

function lanBodyByteLength(body: LanHttpBody): number {
    if (body === null || body === undefined) return 0;
    try {
        if (typeof body === "string") return new TextEncoder().encode(body).length;
        if (typeof Blob !== "undefined" && body instanceof Blob) return Number(body.size) || 0;
        return Number((body as any).byteLength) || 0;
    } catch {
        return 0;
    }
}

function lanResponseByteLength(resp: any): number {
    const bytes: any = resp?.bytes;
    if (!bytes) return 0;
    return Number(bytes.byteLength ?? bytes.length) || 0;
}

function lanBase64ByteLength(raw: unknown): number {
    const text = String(raw || "");
    if (!text) return 0;
    let padding = 0;
    if (text.endsWith("==")) padding = 2;
    else if (text.endsWith("=")) padding = 1;
    return Math.max(0, Math.floor(text.length * 3 / 4) - padding);
}

async function lanHttpRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: LanHttpBody,
    timeoutMs = 300000,
): Promise<LanHttpResponse> {
    const startedAt = Date.now();
    const requestBytes = lanBodyByteLength(body);
    // 所有局域网出站请求统一带产品 User-Agent（参考 Syncthing 出站请求统一标识）；
    // Node 端显式关闭 keep-alive，切换热点/Wi-Fi 后不复用已失效的连接。
    const outHeaders = withLanOutgoingHeaders(headers, {close: isNodeModulesAvailable()});
    recordLanVerbose("http", `${method} ${url}`);
    if (lanCanUseDirect(url)) {
        try {
            const resp = await lanFetchDirect(url, method, outHeaders, body, timeoutMs);
            lanRememberDirect(url, true);
            recordLanTransfer("up", requestBytes);
            recordLanTransfer("down", lanResponseByteLength(resp));
            noteLanTransferRequest(true);
            noteLanDialAttempt({
                url, ok: resp.status < 500, status: resp.status,
                error: resp.status >= 500 ? `HTTP ${resp.status}` : "",
                via: "direct", at: Date.now(), ms: Date.now() - startedAt,
            });
            recordLanVerbose("http", `直连响应 ${resp.status}`, {ms: Date.now() - startedAt, bytes: (resp as any).bytes?.byteLength ?? (resp as any).bytes?.length ?? 0});
            return resp;
        } catch (e) {
            if (isLanSyncFinalDirectError(e)) {
                // 对端重定向已明确拒绝：不能再回退内核代理（代理可能跟随重定向，绕过限制）
                noteLanTransferRequest(false);
                noteLanDialAttempt({
                    url, ok: false, error: String((e as Error)?.message || e),
                    via: "direct", at: Date.now(), ms: Date.now() - startedAt,
                });
                recordLanVerbose("http", "直连重定向已拒绝", {ms: Date.now() - startedAt, error: (e as Error)?.message || String(e)});
                throw e;
            }
            const timeout = (e as any)?.name === "AbortError" || (e as any)?.name === "TimeoutError" || /timeout|timed out|请求超时|超时/i.test(String((e as any)?.message || e || ""));
            lanRememberDirect(url, false, timeout);
            recordLanVerbose("http", "直连失败", {ms: Date.now() - startedAt, error: (e as Error)?.message || String(e), timeout});
            // 二进制请求体无法经旧版内核代理(只收字符串),只能交回调用方回退 JSON。
            if (typeof body !== "string" && body !== null) {
                noteLanTransferRequest(false);
                noteLanDialAttempt({
                    url, ok: false, error: String((e as Error)?.message || e) || "直连失败",
                    via: "direct", at: Date.now(), ms: Date.now() - startedAt,
                });
                throw e;
            }
        }
    }
    if (typeof body !== "string" && body !== null) {
        noteLanTransferRequest(false);
        noteLanDialAttempt({
            url, ok: false, error: "当前环境无法直连局域网服务",
            via: "direct", at: Date.now(), ms: Date.now() - startedAt,
        });
        throw new Error("当前环境无法直连局域网服务");
    }
    const resp = await (async () => {
        try {
            return await localHttp(url, method, outHeaders, body ?? null, timeoutMs);
        } catch (e) {
            noteLanTransferRequest(false);
            const msg = String((e as any)?.message || e || "");
            // 内核代理端点本身不可用(404)保持原样,避免误报成对端不可达
            if (/思源内核代理不可用/.test(msg)) {
                noteLanDialAttempt({
                    url, ok: false, error: msg,
                    via: "proxy", at: Date.now(), ms: Date.now() - startedAt,
                });
                throw e;
            }
            const name = String((e as any)?.name || "");
            const timeout = name === "TimeoutError" || name === "AbortError"
                || /signal timed out|signal is aborted|timed out|timeout|请求超时|超时/i.test(msg);
            const err = new Error(timeout
                ? `连接对端局域网服务超时(${url})`
                : `无法连接对端局域网服务(${url}): ${msg || "网络错误"}`);
            (err as any).lanConnectFailure = true;
            (err as any).lanTimeout = timeout;
            noteLanDialAttempt({
                url, ok: false, error: timeout ? "连接超时" : (msg || "网络错误"),
                via: "proxy", at: Date.now(), ms: Date.now() - startedAt,
            });
            throw err;
        }
    })();
    recordLanTransfer("up", requestBytes);
    recordLanTransfer("down", lanResponseByteLength(resp));
    if (isLanSyncRedirectStatus(resp.status)) {
        const err = lanSyncRedirectError(resp.status);
        noteLanTransferRequest(false);
        noteLanDialAttempt({
            url, ok: false, error: err.message,
            via: "proxy", at: Date.now(), ms: Date.now() - startedAt,
        });
        throw err;
    }
    noteLanTransferRequest(true);
    noteLanDialAttempt({
        url, ok: resp.status < 500, status: resp.status,
        error: resp.status >= 500 ? `HTTP ${resp.status}` : "",
        via: "proxy", at: Date.now(), ms: Date.now() - startedAt,
    });
    recordLanVerbose("http", `内核代理响应 ${resp.status}`, {ms: Date.now() - startedAt, bytes: (resp as any).bytes?.byteLength ?? (resp as any).bytes?.length ?? 0});
    // 思源内核代理会把上游响应头加 Siyuan-Proxy- 前缀,这里还原成原始头,
    // 否则移动端回退内核代理时读不到 x-lansync-package-version / total / eof 等元数据。
    const normalizedHeaders: Record<string, string> = {};
    for (const [rawKey, value] of Object.entries(resp.headers || {})) {
        const low = String(rawKey || "").toLowerCase();
        const key = low.startsWith("siyuan-proxy-") ? low.slice("siyuan-proxy-".length) : low;
        if (key && !(key in normalizedHeaders)) normalizedHeaders[key] = String(value);
    }
    return {status: resp.status, bytes: resp.bytes, headers: normalizedHeaders, direct: false};
}

function lanErrorDetail(data: any): string {
    return String(data?.error || data?.msg || data?.message || data?.data?.error || "").trim();
}

function lanHttpErrorMessage(status: number, data: any): string {
    const detail = lanErrorDetail(data);
    if (detail) {
        // 移动端内核代理连不上对端时返回 502 + connect target failed,把真正原因透出来
        if (status === 502 && /connect target failed|dial target failed|connection refused|ECONNREFUSED|i\/o timeout|context deadline exceeded/i.test(detail)) {
            return `无法连接对端局域网服务(HTTP 502): ${detail}`;
        }
        if (status === 502) return `局域网同步服务暂时不可用(HTTP 502): ${detail}`;
        return detail;
    }
    if (status === 502) {
        return "无法连接对端局域网服务(HTTP 502)，请确认电脑端思源已启动、局域网同步服务正在运行，且两端在同一网络";
    }
    return `请求失败: HTTP ${status}`;
}

function lanBinaryError(bytes: ArrayBuffer, status: number): Error {
    let data: any = null;
    try {
        data = JSON.parse(new TextDecoder("utf-8").decode(new Uint8Array(bytes)));
    } catch { /* 非 JSON 错误体 */ }
    const err = new Error(lanHttpErrorMessage(status, data));
    (err as any).status = status;
    if (data?.code) (err as any).code = String(data.code);
    return err;
}

let ownHostCache: {at: number; hosts: Set<string>} = {at: 0, hosts: new Set()};
function ownLanHosts(): Set<string> {
    const now = Date.now();
    if (ownHostCache.at && now - ownHostCache.at < 10000) return ownHostCache.hosts;
    const hosts = new Set<string>(["localhost", "127.0.0.1", "::1"]);
    try {
        const os = reqNode()("os");
        for (const list of Object.values(os.networkInterfaces() || {})) {
            for (const ni of (list as any[]) || []) {
                const addr = String(ni?.address || "").replace(/^::ffff:/, "").toLowerCase();
                if (addr && !addr.includes(":")) hosts.add(addr);
            }
        }
    } catch { /* 非桌面端没有 os 模块,只保留回环地址 */ }
    ownHostCache = {at: now, hosts};
    return hosts;
}

/** 任务目标是否指向本机正在运行的局域网服务端。 */
function taskTargetsOwnLanServer(task: LanSyncTask): boolean {
    if (!(serverPort > 0)) return false;
    let u: URL;
    try {
        u = new URL(remoteUrl(task, "/"));
    } catch {
        return false;
    }
    const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    if (port !== serverPort) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return ownLanHosts().has(host);
}

/** 任务指向本机正在运行的局域网服务端且对端是本机 server 上注册的 agent → 直接走内存转发。 */
function ownAgentForTask(task: LanSyncTask): ReturnType<typeof findAgentForRoot> {
    if (!taskTargetsOwnLanServer(task)) return null;
    const rootId = String(task.remoteRootId || "");
    if (!rootId.startsWith("agent:")) return null;
    return findAgentForRoot(rootId);
}

/**
 * 指向本机服务端的 agent 隧道任务当前是否已有设备接入:
 * - true:agent 在线;
 * - false:本机服务端在跑但对应设备隧道离线(例如手机思源退后台/重连中);
 * - null:不是本机服务端的 agent 任务(或本机服务端未运行),无法本地判断,交给请求阶段。
 */
export function isLanAgentTaskOnline(task: LanSyncTask): boolean | null {
    const rootId = String(task.remoteRootId || "");
    if (!rootId.startsWith("agent:")) return true;
    if (!taskTargetsOwnLanServer(task)) return null;
    return !!findAgentForRoot(rootId);
}

/** 对端 revision WebSocket 地址;令牌走 query,浏览器 WebSocket 不能带自定义头。 */
export function lanRevisionWsUrl(task: LanSyncTask): string {
    const raw = (task.remoteUrl || "").trim().replace(/\/+$/, "");
    if (!raw) return "";
    let base: string;
    if (/^https:\/\//i.test(raw)) base = "wss://" + raw.slice(8);
    else if (/^http:\/\//i.test(raw)) base = "ws://" + raw.slice(7);
    else if (/^wss?:\/\//i.test(raw)) base = raw;
    else base = "ws://" + raw;
    const token = task.remoteToken || (window as any).syfePlugin?.config?.lanSyncToken || "";
    const rootId = task.remoteRootId || "";
    return `${base}/api/lan-sync/ws?rootId=${encodeURIComponent(rootId)}&token=${encodeURIComponent(token)}&clientId=${encodeURIComponent(localClientInstanceId)}`;
}

/**
 * 客户端成功访问对端后记录对端设备统计（参考 Syncthing /rest/stats/device）：
 * 优先使用链路配置里的设备 ID/名称；缺少设备 ID 时按远端地址归并，指向本机服务的回环任务不记录。
 */
export interface LanTaskPeerIdentity {
    deviceId: string;
    deviceName: string;
    address: string;
}

/**
 * 解析任务对应的对端设备身份（对端访问统计与对端完成度共用）：
 * 优先使用链路配置里的设备 ID/名称；其次识别 agent:<deviceId>:<rootId> 共享根；缺少设备 ID 时按远端地址归并。
 * 指向本机服务的回环任务或无法确定身份时返回 null（不记录统计）。
 */
export function resolveLanTaskPeerIdentity(task: LanSyncTask): LanTaskPeerIdentity | null {
    try {
        const pluginConfig = typeof window !== "undefined" ? (window as any)?.syfePlugin?.config : null;
        const links = pluginConfig ? matchingLanLinksForTask(pluginConfig, task, true) : [];
        const link = links.find(l => String(l.deviceId || "").trim())
            || links.find(l => String(l.deviceName || l.name || "").trim());
        const rawUrl = String(task.remoteUrl || "").trim();
        let host = "";
        let port = "";
        if (rawUrl) {
            try {
                const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `http://${rawUrl}`);
                host = parsed.hostname.replace(/^\[|\]$/g, "");
                port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
            } catch { /* 地址解析失败时只按链路身份记录 */ }
        }
        const localId = lanLocalDeviceId();
        let deviceId = String(link?.deviceId || "").trim();
        const deviceName = String(link?.deviceName || link?.name || "").trim();
        const address = host ? (port ? `${host}:${port}` : host) : "";
        if (!deviceId) {
            const rootId = String(task.remoteRootId || "");
            if (rootId.startsWith("agent:")) {
                const parts = rootId.split(":");
                if (parts.length >= 2 && parts[1]) deviceId = parts[1].trim();
            }
        }
        if (deviceId && deviceId === localId) return null;
        if (!deviceId) {
            if (!host) return null;
            if (taskTargetsOwnLanServer(task)) return null;
            deviceId = `addr:${host}:${port || "80"}`;
        }
        if (!deviceName && !address && !deviceId) return null;
        return {deviceId, deviceName: deviceName || address || deviceId, address};
    } catch {
        return null;
    }
}

function noteRemoteTaskPeerSeen(task: LanSyncTask): void {
    try {
        const identity = resolveLanTaskPeerIdentity(task);
        if (!identity) return;
        recordLanDeviceSeen(identity);
    } catch { /* 设备统计失败不影响同步请求 */ }
}

/**
 * 解析本任务发送端（含响应）压缩模式（参考 Syncthing DeviceConfiguration.Compression）：
 * 任务级显式设置优先；未设置跟随匹配的连接方式（设备级）；都没有则 never（保持旧协议兼容）。
 */
export function resolveLanTaskCompression(task: LanSyncTask): LanCompressionMode {
    const own = normalizeLanCompression(task?.compression);
    if (own) return own;
    try {
        const cfg = typeof window !== "undefined" ? (window as any)?.syfePlugin?.config : null;
        if (cfg) {
            for (const link of matchingLanLinksForTask(cfg, task, true)) {
                const c = normalizeLanCompression(link.compression);
                if (c) return c;
            }
        }
    } catch { /* 配置读取失败按默认关闭 */ }
    return "never";
}

/** 诊断用：描述任务最终生效的压缩模式（含来源）。 */
export function describeLanTaskCompression(task: LanSyncTask): string {
    const own = normalizeLanCompression(task?.compression);
    if (own) return `${lanCompressionLabel(own)}（任务设置）`;
    try {
        const cfg = typeof window !== "undefined" ? (window as any)?.syfePlugin?.config : null;
        if (cfg) {
            for (const link of matchingLanLinksForTask(cfg, task, true)) {
                const c = normalizeLanCompression(link.compression);
                if (c) return `${lanCompressionLabel(c)}（连接方式）`;
            }
        }
    } catch { /* ignore */ }
    return "关闭（never，默认）";
}

// 客户端请求:桌面端 Node http 直连;移动端/浏览器端优先 WebView 直连,
// 服务端 CORS 不可用时回退思源内核代理(/api/network/proxy 或旧版 /api/fetch/proxy)。
// 大文件同步耗时,超时放宽到 300s;移动端 agent 扫描大目录也走这条链路
async function remoteJson(task: LanSyncTask, pathQuery: string, method: "GET" | "POST", body?: string, timeoutMs = 300000, opts?: {data?: boolean}): Promise<any> {
    const headers = remoteHeaders(task);
    const secret = task.remoteToken || (window as any).syfePlugin?.config?.lanSyncToken || "";
    const secure = task.encrypt === true && lanEncryptionSupported();
    const compression = resolveLanTaskCompression(task);
    const compressAllowed = compression === "always" || (compression === "metadata" && opts?.data !== true);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (secure) headers[LAN_SYNC_ENC_HEADER] = "1";
    if (compressAllowed) headers[LAN_SYNC_ACCEPT_GZIP_HEADER] = "1";
    let sendBody = secure && body ? await encryptLanJsonText(body, secret) : body;
    if (compressAllowed && typeof sendBody === "string" && sendBody) {
        const gz = await lanGzipTextToBase64(sendBody);
        if (gz) {
            headers[LAN_SYNC_GZIP_HEADER] = "1";
            sendBody = gz.b64;
            lanCompressionStats.requestCompressed++;
            lanCompressionStats.requestRawBytes += gz.rawBytes;
            lanCompressionStats.requestWireBytes += gz.wireBytes;
        }
    }
    const resp = await lanHttpRequest(remoteUrl(task, pathQuery), method, headers, sendBody ?? null, timeoutMs);
    let text = new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes));
    if (String(resp.headers?.[LAN_SYNC_GZIP_HEADER] || "").trim() === "1" && text) {
        try {
            text = await lanGunzipBase64ToText(text);
        } catch (e) {
            lanCompressionStats.decodeErrors++;
            throw new Error(`解压对端压缩响应失败: ${(e as Error)?.message || e}`);
        }
    }
    if (secure && text) {
        try {
            text = await decryptLanJsonText(text, secret);
        } catch (e) {
            throw new Error(`解密对端响应失败(请确认两端令牌一致): ${(e as Error)?.message || e}`);
        }
    }
    let data: any = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        // 非 JSON 响应按空处理,下面的 status 检查给出错误
    }
    if (resp.status < 200 || resp.status >= 300) {
        const err = new Error(lanHttpErrorMessage(resp.status, data));
        // 把状态码挂到错误上,withRetry 才能识别 5xx 做退避重试
        (err as any).status = resp.status;
        if (data?.code) (err as any).code = String(data.code);
        throw err;
    }
    noteRemoteTaskPeerSeen(task);
    return data;
}

export interface LanPingResult {
    device: string;
    roots: Array<{id: string; name: string; chunked?: boolean; rename?: boolean; windows?: boolean}>;
}

// 网络抖动重试:只对瞬时错误(5xx/超时/连接重置)退避重试,
// 4xx、参数错误、哈希不一致等仍然立刻失败,避免掩盖真问题。
const RETRY_DELAYS = [400, 1200, 3000];
// 本机插件服务(127.0.0.1)在插件重载/面板刷新时会短暂停止监听,
// 此时后台守护进程发起的请求会立刻 ECONNREFUSED;给本机回环更长的重试窗口,
// 避免一次正常的插件刷新就把正在跑的长同步任务记成失败。
const LOOPBACK_RETRY_DELAYS = [400, 1200, 2500, 4000, 6000, 8000, 10000];
function sleepMs(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
function retryDelaysFor(e: unknown): number[] {
    const msg = String((e as any)?.message || e || "");
    if (/econnrefused/i.test(msg) && /(127\.0\.0\.1|localhost|\[::1\])/i.test(msg)) {
        return LOOPBACK_RETRY_DELAYS;
    }
    return RETRY_DELAYS;
}
async function withRetry<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        if (signal?.aborted) {
            const err = new Error("已取消");
            err.name = "AbortError";
            throw err;
        }
        try {
            return await fn();
        } catch (e) {
            if ((e as any)?.name === "AbortError") throw e;
            if (!isTransientSyncError(e)) throw e;
            const delays = retryDelaysFor(e);
            if (attempt >= delays.length) throw e;
            console.warn(`[siyuan-file-editor] 局域网请求失败,${delays[attempt]}ms 后重试:`, (e as Error)?.message || e);
            await sleepMs(delays[attempt]);
        }
    }
}

export async function lanPing(task: LanSyncTask, timeoutMs = 8000): Promise<LanPingResult> {
    return await remoteJson(taskWithResolvedAddress(task), "/api/lan-sync/ping", "GET", undefined, timeoutMs) as LanPingResult;
}

export interface LanRemoteRevision {
    serverId: string;
    revision: number;
    updatedAt: number;
}

/** 局域网实时协作：增量拉取某根下某文件的 CRDT 操作（since 之后）。 */
export async function lanCollabPull(
    task: LanSyncTask,
    rootId: string,
    rel: string,
    since: number,
): Promise<{exists: boolean; latest: number; ops: Array<{seq: number; op: LanCrdtOp}>}> {
    const data = await remoteJson(
        task,
        `/api/lan-sync/collab/pull?rootId=${encodeURIComponent(rootId)}&path=${encodeURIComponent(rel)}&since=${Math.max(0, Math.floor(Number(since) || 0))}`,
        "GET",
        undefined,
        12000,
    );
    return {
        exists: data?.exists === true,
        latest: Number(data?.latest) || 0,
        ops: Array.isArray(data?.ops) ? data.ops : [],
    };
}

/** 局域网实时协作：把本地 CRDT 操作推给对端房间，对端按 opId 幂等合并并落盘。 */
export async function lanCollabPush(
    task: LanSyncTask,
    rootId: string,
    rel: string,
    ops: LanCrdtOp[],
): Promise<{accepted: number; latest: number; text?: string}> {
    const data = await remoteJson(
        task,
        "/api/lan-sync/collab/push",
        "POST",
        JSON.stringify({rootId, path: rel, ops}),
        20000,
    );
    return {
        accepted: Number(data?.accepted) || 0,
        latest: Number(data?.latest) || 0,
        text: typeof data?.text === "string" ? data.text : undefined,
    };
}

/**
 * 对端共享根版本号。实时同步用它判断「对方有没有新改动」,轮询很短(6 秒超时),
 * 离线时不会像同步请求那样挂 300 秒。旧版对端没有该端点,调用方按不支持处理。
 */
export async function lanRemoteRevision(task: LanSyncTask): Promise<LanRemoteRevision> {
    const data = await remoteJson(
        task,
        `/api/lan-sync/revision?rootId=${encodeURIComponent(task.remoteRootId || "")}`,
        "GET",
        undefined,
        6000,
    );
    return {
        serverId: String(data?.serverId || ""),
        revision: Number(data?.revision) || 0,
        updatedAt: Number(data?.updatedAt) || 0,
    };
}

function localAgentFor(task: LanSyncTask) {
    return ownAgentForTask(task);
}

// 让服务端 /list 在遍历阶段就剪掉黑名单目录/白名单外文件;规则太长(会超 URL 上限)时不带,退回全量清单。
function lanListRulesQuery(task: LanSyncTask, stignoreRules = ""): string {
    try {
        const ignoreSyntax = task.ignoreSyntax === "glob" ? "glob" : "regex";
        const rules = encodeURIComponent(JSON.stringify({
            include: String((task as any).includeRules || ""),
            exclude: ignoreSyntax === "glob"
                ? [String(task.excludeRules || ""), String(stignoreRules || "").trim()].filter(Boolean).join("\n")
                : effectiveSyncExcludeRules((task as any).excludeRules),
            ignoreSyntax,
        }));
        return rules.length <= 7000 ? `&rules=${rules}` : "";
    } catch {
        return "";
    }
}

// Android 共享目录单次 list 最多返回 2000 项:只把基线里「直接子项 >= 1000」的大目录
// 连同其子树路径带给对端。对端扫描遇到 truncated 时按这些路径逐个 stat 补齐,
// 避免大目录(Logseq/assets 9000+ 图)后半段被漏掉后误判成「对端已删除」。
// 只带大目录子树,常规任务不增加请求体积;阈值 1000 能覆盖所有可能超过 2000 项的基线目录。
const LAN_LIST_HINT_DIR_MIN = 1000;
function buildLanListHintDirs(hints?: Record<string, ScanHint>): Record<string, string[]> | undefined {
    if (!hints) return undefined;
    const keys = Object.keys(hints);
    if (!keys.length) return undefined;
    const parentOf = (rel: string): string => {
        const i = rel.lastIndexOf("/");
        return i < 0 ? "" : rel.slice(0, i);
    };
    const direct = new Map<string, number>();
    for (const rel of keys) {
        const p = parentOf(rel);
        direct.set(p, (direct.get(p) || 0) + 1);
    }
    const big = new Set<string>();
    for (const [dir, n] of direct) if (n >= LAN_LIST_HINT_DIR_MIN) big.add(dir);
    if (!big.size) return undefined;
    const out: Record<string, string[]> = {};
    for (const rel of keys) {
        let cur = parentOf(rel);
        for (;;) {
            if (big.has(cur)) {
                const prefix = cur ? cur + "/" : "";
                (out[cur] || (out[cur] = [])).push(rel.slice(prefix.length));
            }
            if (!cur) break;
            cur = parentOf(cur);
        }
    }
    return Object.keys(out).length ? out : undefined;
}

async function lanList(task: LanSyncTask, hints?: Record<string, ScanHint>, stignoreRules = ""): Promise<LanRemoteListResult> {
    try {
        const hintDirs = buildLanListHintDirs(hints);
        const agent = localAgentFor(task);
        if (agent) {
            const data = await forwardToAgent(agent, {
                op: "list",
                rootId: task.remoteRootId,
                ...(hintDirs ? {hintDirs} : {}),
            });
            return parseLanRemoteListPayload(data);
        }
        // daemon 跑同步时本进程没有 agent 连接,请求会先打到本机 LAN 服务的 POST /list,
        // 由 renderer 再把 hintDirs 转发给手机 agent;旧对端不支持 POST 时退回 GET。
        if (hintDirs && Object.keys(hintDirs).length) {
            try {
                const data = await remoteJson(task, "/api/lan-sync/list", "POST", JSON.stringify({rootId: task.remoteRootId, hintDirs}), 960000);
                return parseLanRemoteListPayload(data);
            } catch (e) {
                const status = Number((e as any)?.status || 0);
                if (status !== 404 && status !== 405) throw e;
            }
        }
        // 手机端 shared:// 共享存储逐个目录走 JSAndroid 桥,几万文件可能要 5~10 分钟;
        // agent 侧 list 等 15 分钟,这里客户端要比它再多留一点余量,避免扫描还在跑就被超时打断。
        const data = await remoteJson(task, `/api/lan-sync/list?rootId=${encodeURIComponent(task.remoteRootId)}${lanListRulesQuery(task, stignoreRules)}`, "GET", undefined, 960000);
        return parseLanRemoteListPayload(data);
    } catch (e) {
        throw new Error(`列举对端目录失败: ${(e as Error)?.message || e}`);
    }
}

function lanFileTransferError(e: unknown, prefix: string): Error {
    const src = e as any;
    const err = new Error(`${prefix}: ${src?.message || e}`);
    if (src?.status !== undefined) (err as any).status = src.status;
    if (src?.code !== undefined) (err as any).code = src.code;
    if (src?.lanConnectFailure) (err as any).lanConnectFailure = true;
    return err;
}

async function lanRead(task: LanSyncTask, rel: string): Promise<{data: string; mtimeMs: number; size: number}> {
    try {
        const agent = localAgentFor(task);
        if (agent) {
            return await forwardToAgent(agent, {op: "read", rootId: task.remoteRootId, rel});
        }
        return await remoteJson(task, `/api/lan-sync/read?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}`, "GET", undefined, 300000, {data: true});
    } catch (e) {
        throw lanFileTransferError(e, `读取对端「${rel}」失败`);
    }
}

// 分片读取:offset/length 以字节计,服务端返回 total/eof 供客户端校验进度。
// 移动端 WebView 直连时优先裸二进制(/read-bin),避免 base64 + JSON 往返;
// 加密链路、旧版服务端或直连不可用时自动回退 JSON 分片。
// 本机 agent 根(设备隧道)的拉取分片直接走 forwardToAgent,少绕一次本地 HTTP。
async function lanReadRangeRaw(task: LanSyncTask, rel: string, offset: number, length: number): Promise<{dataBase64?: string; bytes?: Uint8Array; size: number; total: number; mtimeMs: number; eof: boolean}> {
    const agent = localAgentFor(task);
    if (agent) {
        const r = await forwardToAgent(agent, {op: "readRange", rootId: task.remoteRootId, rel, offset, length});
        noteRemoteTaskPeerSeen(task);
        const size = Number(r?.size) || 0;
        const total = Number(r?.total) || 0;
        return {
            dataBase64: String(r?.data || ""),
            size,
            total,
            mtimeMs: Number(r?.mtimeMs) || 0,
            eof: r?.eof === true || offset + size >= total,
        };
    }
    if (lanBinaryUsable(task)) {
        const url = remoteUrl(task, `/api/lan-sync/read-bin?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}&offset=${offset}&length=${length}`);
        const origin = lanOriginOf(url);
        let resp: LanHttpResponse | null = null;
        try {
            resp = await lanFetchDirect(url, "GET", remoteHeaders(task), null, 300000);
            lanRememberDirect(url, true);
        } catch (e) {
            if (isLanSyncFinalDirectError(e)) throw e;
            lanRememberDirect(url, false);
        }
        if (resp) {
            if (resp.status === 404 || resp.status === 405) {
                if (origin) lanBinaryState.set(origin, false);
            } else if (resp.status >= 200 && resp.status < 300) {
                noteRemoteTaskPeerSeen(task);
                const bytes = new Uint8Array(resp.bytes);
                const h = resp.headers;
                return {
                    bytes,
                    size: Number(h["x-lansync-size"]) || bytes.length,
                    total: Number(h["x-lansync-total"]) || 0,
                    mtimeMs: Number(h["x-lansync-mtime"]) || 0,
                    eof: h["x-lansync-eof"] === "1",
                };
            } else {
                throw lanBinaryError(resp.bytes, resp.status);
            }
        }
    }
    const data = await remoteJson(task, `/api/lan-sync/read?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}&offset=${offset}&length=${length}`, "GET", undefined, 300000, {data: true});
    return {
        dataBase64: String(data?.data || ""),
        size: Number(data?.size) || 0,
        total: Number(data?.total) || 0,
        mtimeMs: Number(data?.mtimeMs) || 0,
        eof: !!data?.eof,
    };
}

async function lanReadRange(task: LanSyncTask, rel: string, offset: number, length: number): Promise<{dataBase64?: string; bytes?: Uint8Array; size: number; total: number; mtimeMs: number; eof: boolean}> {
    try {
        return await lanReadRangeRaw(task, rel, offset, length);
    } catch (e) {
        throw lanFileTransferError(e, `读取对端分片「${rel}」失败`);
    }
}

// 分片上传进度:重试前问服务端已经收到多少字节,从断点继续
async function lanUploadOffset(task: LanSyncTask, rel: string, total: number, mtimeMs: number): Promise<number> {
    const data = await remoteJson(task, `/api/lan-sync/upload-status?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}&total=${total}&mtimeMs=${Math.round(mtimeMs || 0)}`, "GET");
    return Number(data?.offset) || 0;
}

async function lanWriteRangeBytes(task: LanSyncTask, rel: string, bytes: Uint8Array, offset: number, total: number, mtimeMs: number, permissions?: number): Promise<{offset: number; size: number; mtimeMs: number; done: boolean; resync?: boolean; permissions?: number} | null> {
    if (!lanBinaryUsable(task)) return null;
    const permQuery = permissions !== undefined ? `&permissions=${encodeURIComponent(String(permissions))}` : "";
    const url = remoteUrl(task, `/api/lan-sync/write-bin?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}&offset=${offset}&total=${total}&mtimeMs=${Math.round(mtimeMs || 0)}${permQuery}`);
    const origin = lanOriginOf(url);
    let resp: LanHttpResponse;
    try {
        resp = await lanFetchDirect(url, "POST", {
            ...remoteHeaders(task),
            "Content-Type": "application/octet-stream",
        }, bytes, 300000);
        lanRememberDirect(url, true);
    } catch (e) {
        if (isLanSyncFinalDirectError(e)) throw e;
        lanRememberDirect(url, false);
        return null;
    }
    if (resp.status === 404 || resp.status === 405) {
        if (origin) lanBinaryState.set(origin, false);
        return null;
    }
    if (resp.status < 200 || resp.status >= 300) throw lanBinaryError(resp.bytes, resp.status);
    noteRemoteTaskPeerSeen(task);
    let body: any = {};
    try {
        body = JSON.parse(new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes)) || "{}");
    } catch { /* 非 JSON 响应按空处理 */ }
    return {
        offset: Number(body?.offset) || 0,
        size: Number(body?.size) || 0,
        mtimeMs: Number(body?.mtimeMs) || 0,
        done: !!body?.done,
        resync: !!body?.resync,
        ...(normalizeLanSyncPermissions(body?.permissions) !== undefined ? {permissions: normalizeLanSyncPermissions(body?.permissions)} : {}),
    };
}

async function lanWriteRange(task: LanSyncTask, rel: string, dataBase64: string, offset: number, total: number, mtimeMs: number, permissions?: number): Promise<{offset: number; size: number; mtimeMs: number; done: boolean; resync?: boolean; permissions?: number}> {
    const body = await remoteJson(task, "/api/lan-sync/write", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel, data: dataBase64, mtimeMs, offset, total, ...(permissions !== undefined ? {permissions} : {})}), 300000, {data: true});
    return {
        offset: Number(body?.offset) || 0,
        size: Number(body?.size) || 0,
        mtimeMs: Number(body?.mtimeMs) || 0,
        done: !!body?.done,
        resync: !!body?.resync,
        ...(normalizeLanSyncPermissions(body?.permissions) !== undefined ? {permissions: normalizeLanSyncPermissions(body?.permissions)} : {}),
    };
}

async function lanWrite(task: LanSyncTask, rel: string, dataBase64: string, mtimeMs: number, permissions?: number): Promise<{size: number; mtimeMs: number; permissions?: number}> {
    let body: any;
    try {
        const agent = localAgentFor(task);
        const permField = permissions !== undefined ? {permissions} : {};
        if (agent) {
            body = await forwardToAgent(agent, {op: "write", rootId: task.remoteRootId, rel, dataBase64, mtimeMs, ...permField});
            touchRootRevision(task.remoteRootId, true, localClientInstanceId);
        } else {
            body = await remoteJson(task, "/api/lan-sync/write", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel, data: dataBase64, mtimeMs, ...permField}), 300000, {data: true});
        }
    } catch (e) {
        throw new Error(`写入对端「${rel}」失败: ${(e as Error)?.message || e}`);
    }
    // 服务端 utimes 后回读的真实值;agent 隧道同形状
    const outPermissions = normalizeLanSyncPermissions(body?.permissions);
    return {size: Number(body?.size) || 0, mtimeMs: Number(body?.mtimeMs) || 0, ...(outPermissions !== undefined ? {permissions: outPermissions} : {})};
}

async function lanDelete(task: LanSyncTask, rel: string): Promise<void> {
    const agent = localAgentFor(task);
    if (agent) {
        await forwardToAgent(agent, {op: "delete", rootId: task.remoteRootId, rel});
        touchRootRevision(task.remoteRootId, true, localClientInstanceId);
        return;
    }
    await remoteJson(task, "/api/lan-sync/delete", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel}));
}

async function lanRename(task: LanSyncTask, fromRel: string, toRel: string): Promise<{size?: number; mtimeMs?: number}> {
    const agent = localAgentFor(task);
    if (agent) {
        const res = await forwardToAgent(agent, {op: "rename", rootId: task.remoteRootId, from: fromRel, to: toRel});
        touchRootRevision(task.remoteRootId, true, localClientInstanceId);
        return {size: res?.size !== undefined ? Number(res.size) : undefined, mtimeMs: Number(res?.mtimeMs) || undefined};
    }
    const res = await remoteJson(
        task,
        "/api/lan-sync/rename",
        "POST",
        JSON.stringify({rootId: task.remoteRootId, from: fromRel, to: toRel}),
        30000,
    );
    return {size: res?.size !== undefined ? Number(res.size) : undefined, mtimeMs: Number(res?.mtimeMs) || undefined};
}

// ===== 隧道分块写入的客户端 =====
// 每一块都是一次独立请求:天然串行、天然背压(下一块必须等上一块的 ack)。
// 任务指向本机服务端时直接内存转发给 agent,省掉 JSON→本机 HTTP→JSON 的两次大包拷贝。
async function lanWriteBegin(task: LanSyncTask, rel: string, size: number, mtimeMs: number): Promise<{have: number}> {
    try {
        const agent = localAgentFor(task);
        const body = agent
            ? await forwardToAgent(agent, {op: "writeBegin", rootId: task.remoteRootId, rel, size, mtimeMs})
            : await remoteJson(task, "/api/lan-sync/write-begin", "POST",
                JSON.stringify({rootId: task.remoteRootId, path: rel, size, mtimeMs}), 60000);
        return {have: Number(body?.have) || 0};
    } catch (e) {
        throw new Error(`开始写入「${rel}」失败: ${(e as Error)?.message || e}`);
    }
}

async function lanWriteBlock(task: LanSyncTask, rel: string, offset: number, dataBase64: string, hash: string): Promise<{size: number; resync?: boolean}> {
    const normalizedHash = normalizeLanBlockHash(hash);
    if (!normalizedHash) {
        throw new Error(`写入分块「${rel}」@${offset} 失败: ${lanBlockHashErrorMessage(String(hash || "").trim() ? "format" : "missing", offset)}`);
    }
    try {
        const agent = localAgentFor(task);
        const body = agent
            ? await forwardToAgent(agent, {op: "writeBlock", rootId: task.remoteRootId, rel, offset, dataBase64, hash: normalizedHash})
            : await remoteJson(task, "/api/lan-sync/write-block", "POST",
                JSON.stringify({rootId: task.remoteRootId, path: rel, offset, data: dataBase64, hash: normalizedHash}), 120000, {data: true});
        return {size: Number(body?.size) || 0, resync: body?.resync === true};
    } catch (e) {
        throw new Error(`写入分块「${rel}」@${offset} 失败: ${(e as Error)?.message || e}`);
    }
}

async function lanWriteFinish(task: LanSyncTask, rel: string, size: number, mtimeMs: number, permissions?: number): Promise<{size: number; mtimeMs: number; hash?: string; permissions?: number}> {
    try {
        const agent = localAgentFor(task);
        const permField = permissions !== undefined ? {permissions} : {};
        const body = agent
            ? await forwardToAgent(agent, {op: "writeFinish", rootId: task.remoteRootId, rel, size, mtimeMs, ...permField})
            : await remoteJson(task, "/api/lan-sync/write-finish", "POST",
                JSON.stringify({rootId: task.remoteRootId, path: rel, size, mtimeMs, ...permField}), 120000);
        if (agent) touchRootRevision(task.remoteRootId, true, localClientInstanceId);
        const outPermissions = normalizeLanSyncPermissions(body?.permissions);
        return {size: Number(body?.size) || 0, mtimeMs: Number(body?.mtimeMs) || 0, hash: body?.hash || undefined, ...(outPermissions !== undefined ? {permissions: outPermissions} : {})};
    } catch (e) {
        throw new Error(`完成写入「${rel}」失败: ${(e as Error)?.message || e}`);
    }
}

async function lanWriteAbort(task: LanSyncTask, rel: string): Promise<void> {
    try {
        const agent = localAgentFor(task);
        if (agent) {
            await forwardToAgent(agent, {op: "writeAbort", rootId: task.remoteRootId, rel});
            return;
        }
        await remoteJson(task, "/api/lan-sync/write-abort", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel}), 15000);
    } catch {
        // 中止失败不影响后续(会话 10 分钟自动过期)
    }
}

// ===== 主动发送文件/文件夹到局域网设备 =====
//
// 与「同步」不同:发送是一次性单向复制,不写基线、不改双方任务配置。
// 走对端已有的 /api/lan-sync/write(自动创建父目录、分片续传、AES 链路),
// 因此接收端不需要额外接口;同名文件默认改成「发送副本」而不是静默覆盖。

export interface LanSendTarget {
    remoteUrl: string;
    remoteToken: string;
    remoteRootId: string;
    /** 与对端任务一致时走 AES-256-GCM */
    encrypt?: boolean;
}

export interface LanSendProgress {
    /** 当前阶段文字 */
    message: string;
    /** 已处理文件数 / 总文件数 */
    current: number;
    total: number;
    /** 已发送字节 / 总字节 */
    bytesDone: number;
    bytesTotal: number;
}

export interface LanSendResult {
    sent: string[];
    skipped: string[];
    totalBytes: number;
}

const SEND_CHUNK_BYTES = 4 * 1024 * 1024;
const SEND_MAX_FILE_BYTES = 200 * 1024 * 1024;

function sendTaskOf(target: LanSendTarget): LanSyncTask {
    return {
        id: "__lan_send__",
        name: "主动发送",
        localRoot: "",
        remoteUrl: String(target.remoteUrl || "").replace(/\/+$/, ""),
        remoteRootId: String(target.remoteRootId || ""),
        remoteToken: String(target.remoteToken || ""),
        direction: "push",
        includeRules: "",
        excludeRules: "",
        ...(target.encrypt === true ? {encrypt: true} : {}),
    };
}

function cleanSendRel(rel: string): string {
    return String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function uniqueRemotePath(rel: string, existing: Set<string>, label: string): string {
    if (!existing.has(rel)) return rel;
    const dir = dirname(rel);
    const name = basename(rel);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    const stamp = new Date().toLocaleString("zh-CN", {hour12: false}).replace(/[/:]/g, "-");
    for (let n = 1; n < 10000; n++) {
        const suffix = ` (${label || "发送副本"} ${stamp}${n > 1 ? `-${n}` : ""})`;
        const candidate = cleanSendRel(`${dir ? dir + "/" : ""}${stem}${suffix}${ext}`);
        if (!existing.has(candidate)) return candidate;
    }
    throw new Error("同名文件过多,无法生成副本名");
}

async function localPathKind(localPath: string): Promise<"file" | "dir"> {
    const clean = String(localPath || "").replace(/[\\/]+$/, "");
    if (!clean) throw new Error("请填写要发送的本地文件或文件夹路径");
    const parent = dirname(clean);
    const name = basename(clean);
    if (!parent) throw new Error("无法识别本地路径的父目录");
    let entries: DirEntry[];
    try {
        entries = await readDir(parent);
    } catch (e) {
        throw new Error(`读取本地目录失败: ${(e as Error)?.message || e}`);
    }
    const hit = entries.find(e => e.name === name);
    if (!hit) throw new Error(`本地路径不存在: ${clean}`);
    return hit.isDir ? "dir" : "file";
}

async function walkSendFiles(
    dir: string,
    relPrefix: string,
    out: Array<{rel: string; path: string; size: number}>,
    onScan?: (count: number) => void,
): Promise<void> {
    const entries = await readDir(dir);
    for (const e of entries) {
        if (e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
        const childPath = joinPath(dir, e.name);
        const childRel = cleanSendRel(relPrefix ? `${relPrefix}/${e.name}` : e.name);
        if (e.isDir) {
            await walkSendFiles(childPath, childRel, out, onScan);
        } else {
            out.push({rel: childRel, path: childPath, size: Number(e.size) || 0});
            onScan?.(out.length);
        }
    }
}

/** 主动把一个本地文件/文件夹发送到对端共享根;同名默认保留副本。 */
export async function lanSendLocalPath(
    target: LanSendTarget,
    localPath: string,
    remoteDir = "",
    onProgress?: (p: LanSendProgress) => void,
): Promise<LanSendResult> {
    const task = sendTaskOf(target);
    const src = String(localPath || "").replace(/[\\/]+$/, "");
    const kind = await localPathKind(src);
    const base = basename(src);
    let prefix = cleanSendRel(remoteDir);
    if (prefix.includes("..")) throw new Error("远端目录不能包含 ..");
    if (kind === "dir") prefix = cleanSendRel(prefix ? `${prefix}/${base}` : base);

    onProgress?.({message: "正在扫描本地文件…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
    const files: Array<{rel: string; path: string; size: number}> = [];
    if (kind === "file") {
        const parent = dirname(src);
        const size = (await readDir(parent)).find(e => e.name === base)?.size || 0;
        files.push({rel: base, path: src, size: Number(size) || 0});
    } else {
        await walkSendFiles(src, "", files, n => {
            onProgress?.({message: `正在扫描本地文件… ${n} 个`, current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
        });
    }
    if (!files.length) throw new Error("没有可发送的文件(空文件夹暂不支持)");

    let existing = new Set<string>();
    try {
        existing = new Set(Object.keys((await lanList(task)).files));
    } catch { /* 列目录失败不阻断发送,退化为直接覆盖 */ }

    // 文件夹名与对端已有目录冲突时,整体换成「发送副本」目录,避免混在一起
    if (kind === "dir" && [...existing].some(rel => rel.startsWith(`${prefix}/`))) {
        let candidate = prefix;
        for (let i = 0; i < 1000; i++) {
            candidate = uniqueRemotePath(candidate, new Set([candidate]), "发送副本");
            if (![...existing].some(rel => rel.startsWith(`${candidate}/`))) break;
        }
        prefix = candidate;
    }

    const totalBytes = files.reduce((n, f) => n + Math.max(0, f.size), 0);
    let bytesDone = 0;
    const sent: string[] = [];
    const skipped: string[] = [];

    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        let targetRel = cleanSendRel(prefix ? `${prefix}/${f.rel}` : f.rel);
        if (targetRel.includes("..")) {
            skipped.push(`${f.rel}: 路径非法`);
            continue;
        }
        if (f.size > SEND_MAX_FILE_BYTES) {
            skipped.push(`${f.rel}: 超过 ${Math.round(SEND_MAX_FILE_BYTES / 1024 / 1024)}MB 单文件上限`);
            continue;
        }
        targetRel = uniqueRemotePath(targetRel, existing, "发送副本");
        onProgress?.({
            message: `发送 ${i + 1}/${files.length}: ${f.rel}`,
            current: i + 1,
            total: files.length,
            bytesDone,
            bytesTotal: totalBytes,
        });
        try {
            const buf = new Uint8Array(await readBinaryFile(f.path));
            if (buf.length > SEND_MAX_FILE_BYTES) {
                skipped.push(`${f.rel}: 超过 ${Math.round(SEND_MAX_FILE_BYTES / 1024 / 1024)}MB 单文件上限`);
                continue;
            }
            const total = buf.length;
            const mtimeMs = Date.now();
            if (target.remoteRootId.startsWith("agent:") || total <= SEND_CHUNK_BYTES) {
                await lanWrite(task, targetRel, bytesToBase64(buf), mtimeMs);
            } else {
                let offset = 0;
                let guard = 0;
                while (offset < total && guard++ < 100000) {
                    const end = Math.min(total, offset + SEND_CHUNK_BYTES);
                    const chunk = bytesToBase64(buf.subarray(offset, end));
                    let res: Awaited<ReturnType<typeof lanWriteRange>> | null = null;
                    let lastErr: unknown = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        try {
                            res = await lanWriteRange(task, targetRel, chunk, offset, total, mtimeMs);
                            break;
                        } catch (e) {
                            lastErr = e;
                            await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
                        }
                    }
                    if (!res) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "分片发送失败"));
                    if (res.done) break;
                    if (res.resync && res.offset !== offset) {
                        offset = Math.max(0, Math.min(total, res.offset));
                        continue;
                    }
                    if (res.offset <= offset) throw new Error("分片上传进度未前进");
                    offset = Math.min(total, res.offset);
                }
            }
            existing.add(targetRel);
            sent.push(targetRel);
            bytesDone += total;
            onProgress?.({
                message: `已发送 ${i + 1}/${files.length}: ${f.rel}`,
                current: i + 1,
                total: files.length,
                bytesDone,
                bytesTotal: totalBytes,
            });
        } catch (e) {
            skipped.push(`${f.rel}: ${(e as Error)?.message || e}`);
        }
    }
    if (!sent.length) throw new Error(`发送失败: ${skipped[0] || "没有文件发送成功"}`);
    return {sent, skipped, totalBytes: bytesDone};
}

// ===== 本地文件访问(双后端) =====
//
// 桌面端 → 原生 fs(任意路径,/data/... 先转系统绝对路径);
// 移动端/无 Node 环境 → 思源内核 API(**必须** /data/... 内核路径):
//   扫描 = /api/file/readDir 递归(updated 是秒级时间戳 → ×1000)
//   读   = /api/file/getFile
//   写   = /api/file/putFile(multipart,modTime 参数实测会把文件 mtime 设成传入值,
//          与桌面端 utimesSync 行为对齐 —— pull 后的基线两侧语义一致)

export interface FileMeta {
    size: number;
    mtimeMs: number;
    /** 内容哈希(本地 sha256:…;OneDrive qx:/sha1:…)。两侧各与自己基线比较,不要求同算法 */
    hash?: string;
    /** POSIX 权限位 0o777（参考 Syncthing FileInfo.Permissions；Windows/移动端不产生该字段） */
    permissions?: number;
}

/** 上一轮基线里可用于“跳过重复哈希”的本端状态 */
interface ScanHint {
    size: number;
    mtimeMs: number;
    hash?: string;
}

// 扫描进度(供对端轮询):设备隧道对端的扫描发生在手机/另一台机器上,
// 引擎只能通过这个状态问「现在扫到哪个目录、已经多少个文件」。
const agentScanState = {running: false, dir: "", files: 0, startedAt: 0, updatedAt: 0};

function markAgentScan(patch: Partial<typeof agentScanState>): void {
    Object.assign(agentScanState, patch, {updatedAt: Date.now()});
}

export function readAgentScanState(): typeof agentScanState {
    return {...agentScanState};
}

/** 对端(手机/平板)现在用的是哪个 IP:共享根 id → IP。面板用来显示「对端地址」。 */
export function lanPeerAddresses(): Record<string, string> {
    const out: Record<string, string> = {};
    try {
        for (const r of agentRootsAll()) {
            if (r.ip) out[r.id] = r.ip;
        }
    } catch {
        // 拿不到就当不知道
    }
    return out;
}

export interface SyncWriteOptions {
    /** 跳过 fsync（参考 Syncthing DisableFsync；仅原生桌面文件系统写盘生效） */
    disableFsync?: boolean;
    /** 落盘后应用的 POSIX 权限位 0o777（参考 Syncthing FileInfo.Permissions；Windows/移动端忽略） */
    permissions?: number;
    /** 新建目录与落盘文件沿用父目录属主（参考 Syncthing CopyOwnershipFromParent；仅桌面 Linux/macOS 生效） */
    copyOwnershipFromParent?: boolean;
}
export interface SyncScanOptions {
    /** 将 Windows junction（目录联接）当目录遍历，并用真实路径防循环（参考 Syncthing JunctionsAsDirs） */
    junctionsAsDirs?: boolean;
    /** 自动把非规范文件名（非 NFC；macOS 为 NFD）改名为规范形式（参考 Syncthing AutoNormalize） */
    autoNormalize?: boolean;
    /** 清理超过该毫秒数的 .lansync-part-* / .lansync-upload-* 临时文件（参考 Syncthing KeepTemporariesH） */
    keepTemporariesMs?: number;
    /** 扫描阶段目录/文件读取失败时上报（参考 Syncthing scanner scanErrors；不传则保持原有静默忽略） */
    onScanError?: (rel: string, reason: string) => void;
    /** 跳过 Windows 云盘未下载的占位文件（百度同步盘、OneDrive 等按需文件：OFFLINE/RECALL_ON_OPEN/RECALL_ON_DATA_ACCESS） */
    skipCloudPlaceholders?: boolean;
    /** 扫描时因未下载而跳过的相对路径回报（用于保留基线并避免误判为本地删除/拉取覆盖） */
    onCloudPlaceholderSkip?: (rel: string) => void;
    /** 取消信号：扫描过程中命中后尽快抛 AbortError，避免取消后仍遍历完整目录树（参考 Syncthing f7f2e7c70） */
    signal?: AbortSignal;
}

/** 解析任务保留临时文件的小时数：默认 24 小时（Syncthing KeepTemporariesH）；0 = 扫描时立即清理。 */
export function resolveLanKeepTemporariesMs(task?: Pick<LanSyncTask, "keepTemporariesHours"> | null): number {
    const raw: any = task?.keepTemporariesHours;
    if (raw === undefined || raw === null || String(raw).trim() === "") return 24 * 3600_000;
    const h = Number(raw);
    if (!Number.isFinite(h)) return 24 * 3600_000;
    return Math.max(0, Math.min(24 * 365, h)) * 3600_000;
}

/** 解析对端变更聚合延迟（参考 Syncthing PullerDelayS）：默认 1 秒；0 = 立即；上限 60 秒。 */
export function resolveLanPullDelaySec(task?: Pick<LanSyncTask, "pullDelaySec"> | null): number {
    const raw: any = task?.pullDelaySec;
    if (raw === undefined || raw === null || String(raw).trim() === "") return 1;
    const n = Number(raw);
    if (!Number.isFinite(n)) return 1;
    return Math.max(0, Math.min(60, n));
}

/** 解析全局进度广播间隔（参考 Syncthing ProgressUpdateIntervalS / ScanProgressIntervalS 的 UI 节流用法）：
 *  默认 1 秒；空/非法回退 1 秒；0 或负数 = 不节流（每个进度都刷新）。 */
export function resolveLanProgressIntervalMs(raw: unknown): number {
    if (raw === undefined || raw === null || String(raw).trim() === "") return 1000;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.round(Math.min(3600, n) * 1000);
}

function defaultLanFolderConcurrency(): number {
    try {
        const os = getNativeRequire()?.("os");
        const n = Number(os?.availableParallelism?.() || os?.cpus?.()?.length || 0);
        if (Number.isFinite(n) && n > 0) return Math.floor(n);
    } catch { /* 非 Node 环境回退 */ }
    try {
        const hc = Number((globalThis as any).navigator?.hardwareConcurrency || 0);
        if (Number.isFinite(hc) && hc > 0) return Math.floor(hc);
    } catch { /* 忽略 */ }
    return 4;
}

/** 解析全局同步并发上限（参考 Syncthing MaxFolderConcurrency）：
 *  空/0 = CPU 核心数；负数 = 不限（返回 0）；正数 = 上限（限制在 1~64）。 */
export function resolveLanMaxFolderConcurrency(raw: unknown): number {
    if (raw === undefined || raw === null || String(raw).trim() === "") return defaultLanFolderConcurrency();
    const n = Number(raw);
    if (!Number.isFinite(n)) return defaultLanFolderConcurrency();
    const i = Math.trunc(n);
    if (i < 0) return 0;
    if (i === 0) return defaultLanFolderConcurrency();
    return Math.min(64, i);
}

interface LanFolderSlotWaiter {
    limit: number;
    resolve: (release: () => void) => void;
    reject: (e: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
}
let lanFolderActive = 0;
let lanFolderLastLimit = 0;
const lanFolderWaiters: LanFolderSlotWaiter[] = [];

/** 调试/诊断：当前进程内局域网同步引擎的并发槽位占用（跨任务信号量）。 */
export function getLanSyncConcurrencyDebug(): {active: number; waiting: number; limit: number} {
    return {active: lanFolderActive, waiting: lanFolderWaiters.length, limit: lanFolderLastLimit};
}

function drainLanFolderWaiters(): void {
    for (let i = 0; i < lanFolderWaiters.length;) {
        const w = lanFolderWaiters[i];
        if (w.limit > 0 && lanFolderActive >= w.limit) {
            i++;
            continue;
        }
        lanFolderWaiters.splice(i, 1);
        if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
        lanFolderActive++;
        let released = false;
        w.resolve(() => {
            if (released) return;
            released = true;
            lanFolderActive = Math.max(0, lanFolderActive - 1);
            drainLanFolderWaiters();
        });
    }
}

async function acquireLanFolderSlot(
    limit: number,
    signal: AbortSignal | undefined,
    onWait?: (msg: string) => void,
): Promise<() => void> {
    lanFolderLastLimit = limit;
    if (signal?.aborted) throw new Error("同步已取消");
    const makeRelease = (): (() => void) => {
        lanFolderActive++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            lanFolderActive = Math.max(0, lanFolderActive - 1);
            drainLanFolderWaiters();
        };
    };
    if (limit <= 0 || lanFolderActive < limit) return makeRelease();
    onWait?.(`等待并发同步槽位（进行中 ${lanFolderActive}/${limit}）…`);
    return new Promise<() => void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("同步已取消"));
            return;
        }
        const waiter: LanFolderSlotWaiter = {limit, resolve, reject, signal};
        if (signal) {
            waiter.onAbort = () => {
                const idx = lanFolderWaiters.indexOf(waiter);
                if (idx >= 0) lanFolderWaiters.splice(idx, 1);
                reject(new Error("同步已取消"));
            };
            signal.addEventListener("abort", waiter.onAbort, {once: true});
        }
        lanFolderWaiters.push(waiter);
    });
}

interface SyncFs {
    /** 递归清单;allow 用于遍历期整棵跳过被规则排除的目录(目录传 "rel/");
     *  onScan 逐目录汇报进度(界面显示「扫到哪个目录、已多少个文件」) */
    scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>, onScan?: (dir: string, files: number) => void, opts?: SyncScanOptions): Promise<Record<string, FileMeta>>;
    read(root: string, rel: string, opts?: {allowSymlinkFinal?: boolean}): Promise<{dataBase64: string; size: number}>;
    write(root: string, rel: string, dataBase64: string, mtimeMs: number, opts?: SyncWriteOptions): Promise<void>;
    /** 单文件状态(pull 后取真实 mtime 记基线;拿不到返回 null) */
    stat(root: string, rel: string): Promise<FileMeta | null>;
    /** 删除单个本机文件(仅在用户确认“云端已删 → 删除本机”时调用) */
    remove?(root: string, rel: string): Promise<void>;
    /** 重命名本机文件(参考 Syncthing rename shortcut；不覆盖已有目标) */
    rename?(root: string, fromRel: string, toRel: string): Promise<void>;
    /**
     * 直接用字节写文件(内核后端:直接建 Blob,省掉 base64 那一份额外内存)。
     * 手机接收大文件时全靠它:100MB 的文件走 base64 会多出 ~133MB 字符串,
     * 正好把安卓 WebView 顶到 OOM。
     */
    writeBytes?(root: string, rel: string, data: Uint8Array, mtimeMs: number): Promise<void>;
    /** 大文件分段落盘收尾:以磁盘 Blob 作为 multipart body 交给内核,避免整文件进 JS 内存 */
    writeBlob?(root: string, rel: string, blob: Blob, mtimeMs: number): Promise<void>;
    // ===== 分片/断点续传(原生/共享/内核流式缓存后端都提供) =====
    /** 读取本地文件的 [offset, offset+length) 片段 */
    readRange?(root: string, rel: string, offset: number, length: number): Promise<{dataBase64: string; size: number; total: number; mtimeMs?: number}>;
    /** 读取本地分片(裸字节,二进制直连用,省掉 base64 编解码) */
    readRangeBytes?(root: string, rel: string, offset: number, length: number): Promise<{bytes: Uint8Array; size: number; total: number}>;
    /** 已下载的断点字节数(没有断点或断点与本次 total/mtime 不匹配返回 0) */
    partSize?(root: string, rel: string, total: number, mtimeMs: number): Promise<number>;
    /** 追加分片到断点文件;返回追加后的字节数 */
    appendPart?(root: string, rel: string, dataBase64: string, offset: number, total: number, mtimeMs: number, opts?: SyncWriteOptions): Promise<number>;
    /** 追加原始字节分片(二进制直连用,省掉 base64 解码) */
    appendPartBytes?(root: string, rel: string, bytes: Uint8Array, offset: number, total: number, mtimeMs: number, opts?: SyncWriteOptions): Promise<number>;
    /** 断点文件落成正式文件(rename + 对齐 mtime),返回真实 stat */
    commitPart?(root: string, rel: string, total: number, mtimeMs: number, opts?: SyncWriteOptions): Promise<FileMeta>;
    /** 丢弃断点文件 */
    dropPart?(root: string, rel: string, total: number, mtimeMs: number): Promise<void>;
}

function metaOf(rel: string, e: {size: number; mtimeMs: number}): FileMeta | null {
    if (isLanSyncInternalRel(rel)) return null; // 内核内部目录不同步
    return e;
}

// 临时排障开关:localStorage["syfe-lan-debug"]="1" 时把每个推送步骤追加到库外日志,
// 便于渲染进程直接崩溃时定位是哪个文件(崩溃后控制台日志会一起丢)。
// **必须异步**:渲染进程里 Node 事件循环和 UI 主线程是同一条线程,
// 对 E: 这类云盘过滤驱动做 appendFileSync 会把整页(连同局域网 HTTP 服务)一起冻住。
const debugQueue: string[] = [];
let debugFlushing = false;
function debugLanPush(line: string): void {
    try {
        if (typeof localStorage === "undefined" || localStorage.getItem("syfe-lan-debug") !== "1") return;
        if (debugQueue.length > 5000) debugQueue.length = 0; // 磁盘长期不可写时别无限涨
        debugQueue.push(`${new Date().toISOString()} ${line}\n`);
        if (debugFlushing) return;
        debugFlushing = true;
        void flushDebugQueue();
    } catch { /* 排障日志失败不影响同步 */ }
}

async function flushDebugQueue(): Promise<void> {
    try {
        const nreq = reqNode();
        const f = nreq("fs").promises;
        const pathMod = nreq("path");
        const dir = (window as any)?.siyuan?.config?.system?.workspaceDir || "";
        if (!dir) return;
        const base = lanSyncDataFolderPath(undefined, undefined, dir);
        const file = pathMod.join(base, "lan-debug.log");
        await f.mkdir(base, {recursive: true});
        while (debugQueue.length > 0) {
            const batch = debugQueue.splice(0, 200).join("");
            await f.appendFile(file, batch);
        }
    } catch { /* 忽略 */ } finally {
        debugFlushing = false;
        if (debugQueue.length > 0) {
            debugFlushing = true;
            void flushDebugQueue();
        }
    }
}

// 包一层超时:异步 fs 被云盘过滤驱动挂住时,至少能超时跳过,不拖死整轮同步
async function withFsTimeout<T>(promise: Promise<T>, ms: number, rel: string): Promise<T> {
    let timer: any;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`文件读写超时(可能被占用): ${rel}`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

// Windows 云盘占位文件(百度网盘/OneDrive 等)读取时会返回 "UNKNOWN: unknown error, read":
// 若云文件提供程序没运行/文件未下载到本地,这个错误是稳定失败,重试 3.2 秒也只是白白拖慢整轮同步
// (实测上万个云盘占位文件每条等 3.2 秒,同步直接退化成每秒 1 个文件)。因此 UNKNOWN 快速失败,
// 让本轮跳到下一个文件并给出明确提示;EBUSY/EAGAIN/EIO 这类可能瞬时恢复的才做短退避重试。
const FS_READ_RETRY_DELAYS = [150, 400, 900];
function isCloudPlaceholderReadError(e: unknown): boolean {
    const err = e as any;
    const code = String(err?.code || "").toUpperCase();
    const msg = String(err?.message || e || "");
    return (code === "UNKNOWN" || /\bunknown:\s*unknown error/i.test(msg))
        && (/unknown error,?\s*(read|open)\b/i.test(msg) || /云文件提供程序/i.test(msg));
}
function isRetryableFsReadError(e: unknown): boolean {
    if (isCloudPlaceholderReadError(e)) return false;
    const err = e as any;
    const code = String(err?.code || "").toUpperCase();
    if (code === "EBUSY" || code === "EAGAIN" || code === "EIO" || code === "EPERM" || code === "EACCES") return true;
    const msg = String(err?.message || e || "");
    return /\b(EBUSY|EAGAIN|EIO)\b/i.test(msg);
}
function fsReadError(rel: string, e: unknown): Error {
    const msg = String((e as any)?.message || e || "");
    if (isCloudPlaceholderReadError(e) || (isRetryableFsReadError(e) && /unknown error/i.test(msg))) {
        const cloud = isCloudPlaceholderReadError(e);
        const wrapped = new Error(cloud
            ? `读取本地文件失败(文件可能尚未从云盘下载到本地，或云文件提供程序未运行；已跳过，可下载到本地后重试): ${msg}`
            : `读取本地文件失败(文件可能正被占用，已重试仍失败): ${msg}`);
        (wrapped as any).cause = e;
        (wrapped as any).code = cloud ? "LAN_CLOUD_FILE_UNAVAILABLE" : "LAN_FS_READ_FAILED";
        return wrapped;
    }
    return e instanceof Error ? e : new Error(msg);
}
async function retryFsRead<T>(rel: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
        try {
            return await fn();
        } catch (e) {
            if (attempt >= FS_READ_RETRY_DELAYS.length || !isRetryableFsReadError(e)) throw fsReadError(rel, e);
            await sleepMs(FS_READ_RETRY_DELAYS[attempt]);
        }
    }
}

// ===== 只读文件/目录写入兼容（参考 Syncthing model.inWritableDir / BasicFilesystem.Remove） =====
// Syncthing 覆盖/删除/重命名前会临时放宽只读父目录权限并在结束时恢复；Windows 删只读文件时先清只读属性再重试。
// 这里集中给同步写盘、分片提交、回收站删除、服务端 /write、/write-bin、/delete、/rename 与本机冲突副本搬移使用。
function lanSyncIsPermError(e: any): boolean {
    const code = String(e?.code || "");
    return code === "EPERM" || code === "EACCES";
}

function lanSyncClearReadonlyBitSync(f: any, abs: string): void {
    try {
        const st: any = f.statSync(abs);
        const mode = Number(st?.mode) || 0;
        if ((mode & 0o200) === 0) f.chmodSync(abs, (mode & 0o7777) | 0o600);
    } catch { /* 目标不存在或无法读取属性：交给原操作报错 */ }
}

function lanSyncUnlinkForceSync(f: any, abs: string): void {
    try {
        f.unlinkSync(abs);
        return;
    } catch (e) {
        if (!lanSyncIsPermError(e)) throw e;
    }
    lanSyncClearReadonlyBitSync(f, abs);
    f.unlinkSync(abs);
}

async function lanSyncUnlinkForce(f: any, abs: string): Promise<void> {
    try {
        await f.promises.unlink(abs);
        return;
    } catch (e) {
        if (!lanSyncIsPermError(e)) throw e;
    }
    lanSyncClearReadonlyBitSync(f, abs);
    await f.promises.unlink(abs);
}

/** 找到 targetAbs 最近的已存在父目录；POSIX 下缺 owner 写位时临时 chmod +0o700，返回幂等恢复函数。 */
function lanSyncBeginWritableParent(f: any, pathMod: any, targetAbs: string): () => void {
    let restore: {dir: string; mode: number} | null = null;
    // Windows 目录没有 POSIX 写位语义（只读属性主要针对文件本身），不 chmod 目录，避免误改目录属性。
    if (!syncHostIsWindows()) {
        try {
            let dir = pathMod.dirname(targetAbs);
            while (dir && dir !== pathMod.dirname(dir) && !f.existsSync(dir)) dir = pathMod.dirname(dir);
            if (dir && f.existsSync(dir)) {
                const st: any = f.statSync(dir);
                if (st.isDirectory()) {
                    const mode = (Number(st.mode) || 0) & 0o7777;
                    if ((mode & 0o200) === 0) {
                        f.chmodSync(dir, mode | 0o700);
                        restore = {dir, mode};
                    }
                }
            }
        } catch { /* 无法获取/修改父目录权限时按原样执行，让业务错误正常抛出 */ }
    }
    let restored = false;
    return () => {
        if (restored || !restore) return;
        restored = true;
        try { f.chmodSync(restore.dir, restore.mode); } catch { /* 恢复失败不影响业务结果 */ }
    };
}

function lanSyncWithWritableParentSync<T>(f: any, pathMod: any, targetAbs: string, fn: () => T): T {
    const restore = lanSyncBeginWritableParent(f, pathMod, targetAbs);
    try {
        const r: any = fn();
        if (r && typeof r.then === "function") {
            return Promise.resolve(r).then(
                (v: any) => { restore(); return v; },
                (e: any) => { restore(); throw e; },
            ) as unknown as T;
        }
        restore();
        return r as T;
    } catch (e) {
        restore();
        throw e;
    }
}

/** 重命名/原子替换到目标：目标只读或被占用时清只读属性、必要时删旧目标后重试；父目录只读时临时放宽并恢复。 */
async function lanSyncRenameReplace(f: any, pathMod: any, fromAbs: string, toAbs: string): Promise<void> {
    await lanSyncWithWritableParentSync(f, pathMod, toAbs, async () => {
        try {
            await withFsTimeout(f.promises.rename(fromAbs, toAbs), 30000, toAbs);
            return;
        } catch (e) {
            if (!lanSyncIsPermError(e)) throw e;
        }
        lanSyncClearReadonlyBitSync(f, toAbs);
        try {
            await withFsTimeout(f.promises.rename(fromAbs, toAbs), 30000, toAbs);
            return;
        } catch (e2) {
            if (!lanSyncIsPermError(e2)) throw e2;
        }
        let srcExists = false;
        try { await f.promises.stat(fromAbs); srcExists = true; } catch { /* 源临时文件已被移走 */ }
        if (!srcExists) throw new Error(`源临时文件不存在：${fromAbs}`);
        if (f.existsSync(toAbs)) {
            try {
                try { await f.promises.unlink(toAbs); } catch (e3) { if (!lanSyncIsPermError(e3)) throw e3; lanSyncClearReadonlyBitSync(f, toAbs); await f.promises.unlink(toAbs); }
            } catch (e3) {
                if (!lanSyncIsPermError(e3)) throw e3;
            }
        }
        await withFsTimeout(f.promises.rename(fromAbs, toAbs), 30000, toAbs);
    });
}

function lanSyncRenameReplaceSync(f: any, pathMod: any, fromAbs: string, toAbs: string): void {
    lanSyncWithWritableParentSync(f, pathMod, toAbs, () => {
        try {
            f.renameSync(fromAbs, toAbs);
            return;
        } catch (e) {
            if (!lanSyncIsPermError(e)) throw e;
        }
        lanSyncClearReadonlyBitSync(f, toAbs);
        try {
            f.renameSync(fromAbs, toAbs);
            return;
        } catch (e2) {
            if (!lanSyncIsPermError(e2)) throw e2;
        }
        if (!f.existsSync(fromAbs)) throw new Error(`源临时文件不存在：${fromAbs}`);
        if (f.existsSync(toAbs)) {
            try { lanSyncUnlinkForceSync(f, toAbs); } catch (e3) { if (!lanSyncIsPermError(e3)) throw e3; }
        }
        f.renameSync(fromAbs, toAbs);
    });
}

/** 原生文件写盘后强制刷盘（参考 Syncthing 默认 fsync；失败向上抛出，由调用方保留旧文件/断点）。 */
function fsyncNativeFileSync(f: any, abs: string, rel = "", opts?: {root?: string; pathMod?: any}): void {
    let fd = -1;
    try {
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, abs, rel, f, opts.pathMod, {allowFinalSymlink: false});
        const c = f?.constants || {};
        const noFollow = Number(c.O_NOFOLLOW) || 0;
        if (!syncHostIsWindows() && noFollow > 0) {
            try {
                fd = f.openSync(abs, (Number(c.O_RDONLY) || 0) | noFollow);
            } catch (e: any) {
                if (e?.code === "ELOOP") throw symlinkTraversalError(rel || pathBaseName(abs), abs);
                throw e;
            }
        } else {
            const st: any = f.lstatSync(abs);
            if (st.isSymbolicLink()) throw symlinkTraversalError(rel || pathBaseName(abs), abs);
            if (!st.isFile()) throw lanSyncNotRegularFileError(rel || pathBaseName(abs));
            fd = f.openSync(abs, "r");
        }
        const fst = f.fstatSync(fd);
        if (!fst.isFile()) throw lanSyncNotRegularFileError(rel || pathBaseName(abs));
        if (opts?.root) lanSyncAssertNativePathWithinRoot(opts.root, abs, rel, f, opts.pathMod);
        f.fsyncSync(fd);
    } finally {
        if (fd >= 0) {
            try { f.closeSync(fd); } catch { /* 忽略 */ }
        }
    }
}

function pathBaseName(abs: string): string {
    const s = String(abs || "");
    const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return i >= 0 ? s.slice(i + 1) : s;
}

const nativeSyncFs: SyncFs = {
    async scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>, onScan?: (dir: string, files: number) => void, opts?: SyncScanOptions): Promise<Record<string, FileMeta>> {
        throwIfLanScanAborted(opts?.signal);
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const crypto = nreq("crypto");
        let rootStat: any;
        try {
            rootStat = await withFsTimeout(f.promises.stat(root), 20000, root);
        } catch {
            throw new Error(`本地同步目录不存在或无法读取：「${root}」`);
        }
        if (!rootStat.isDirectory()) throw new Error(`本地同步目录不是文件夹：「${root}」`);
        const files: Record<string, {size: number; mtimeMs: number; ctimeMs?: number; permissions?: number}> = {};
        await walkFilesAsync(f.promises, pathMod, root, "", files, allow, undefined, onScan, undefined, opts?.junctionsAsDirs === true, opts?.autoNormalize === true, opts?.keepTemporariesMs, opts?.onScanError, opts?.signal);
        throwIfLanScanAborted(opts?.signal);
        if (opts?.skipCloudPlaceholders === true) {
            const skippedCloud = await detectWindowsCloudPlaceholderRels(root, Object.keys(files));
            for (const rel of skippedCloud) {
                delete files[rel];
                opts.onCloudPlaceholderSkip?.(rel);
            }
        }
        const out: Record<string, FileMeta> = {};
        for (const [rel, meta] of Object.entries(files)) {
            throwIfLanScanAborted(opts?.signal);
            const m = metaOf(rel, meta);
            if (!m) continue;
            const hint = hints?.[rel];
            // 基线里同 size+mtime 且已有哈希:内容不可能变,直接复用基线哈希,
            // 不再读盘。基线没有哈希(大文件)或没有基线条目(新文件)时也不需要
            // 在扫描阶段算哈希,真正要传输时再算。
            if (hints && (!hint || !hint.hash || (hint.size === m.size && hint.mtimeMs > 0 && hint.mtimeMs === m.mtimeMs))) {
                out[rel] = m;
                continue;
            }
            // 8MB 以内算内容哈希(size+mtime+ctime 相同则命中缓存,不重复读盘)
            if (m.size <= HASH_MAX_BYTES) {
                const key = hashKey(root, rel, m.size, m.mtimeMs, Number(meta.ctimeMs) || 0);
                let hash = cachedHash(key);
                if (!hash) {
                    try {
                        const full = lanSyncGuardNativeReadPath(root, rel, f, pathMod);
                        const fh: any = await withFsTimeout(lanSyncOpenReadHandleAsync(f, full, rel, {root, pathMod}), 20000, rel);
                        try {
                            const fst: any = await fh.stat();
                            if (!fst.isFile() || Number(fst.size) > HASH_MAX_BYTES) throw lanSyncNotRegularFileError(rel);
                            const buf: any = await withFsTimeout(fh.readFile(), 60000, rel);
                            if (buf.length === m.size) {
                                hash = rememberHash(key, "sha256:" + crypto.createHash("sha256").update(buf).digest("hex"));
                            }
                        } finally {
                            try { await fh.close(); } catch { /* 忽略 */ }
                        }
                    } catch { /* 单文件读失败或边界拒绝:回退 size+mtime */ }
                }
                if (hash) {
                    out[rel] = {...m, hash};
                    continue;
                }
            }
            out[rel] = m;
        }
        return out;
    },
    async read(root: string, rel: string, opts?: {allowSymlinkFinal?: boolean}): Promise<{dataBase64: string; size: number}> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const allowSymlinkFinal = opts?.allowSymlinkFinal === true;
        const full = allowSymlinkFinal
            ? lanSyncGuardNativeFollowFinalPath(root, rel, f, pathMod)
            : lanSyncGuardNativeReadPath(root, rel, f, pathMod);
        // 用异步读 + 超时:云盘客户端(BaiduSyncdisk 等)正在上传的文件会被锁,
        // readFileSync 会永久阻塞渲染进程主线程(界面假死、CDP 也失联)。
        // 这里超时就把这个文件当失败跳过,下一轮再试。
        // 读取全程默认不跟随最终项符号链接（Unix O_NOFOLLOW + 打开后复查 fd 类型）；仅忽略规则文件按 OptFollow 放行最终项链接。
        const readOnce = async (): Promise<{buf: any; size: number}> => {
            const fh: any = await withFsTimeout(lanSyncOpenReadHandleAsync(f, full, rel, {allowSymlinkFinal, root, pathMod}), 20000, rel);
            try {
                const st: any = await withFsTimeout(fh.stat(), 20000, rel);
                // 兜底:任何超过 64MB 的单文件都不整读进内存(设备隧道上限更低),
                // 否则 base64 字符串会把渲染进程撑爆(V8 OOM 直接杀页面)。
                if (Number(st.size) > 64 * 1024 * 1024) {
                    throw new Error(`文件过大,跳过整文件读取: ${rel}`);
                }
                const buf: any = await withFsTimeout(fh.readFile(), 120000, rel);
                return {buf, size: Number(st.size)};
            } finally {
                try { await fh.close(); } catch { /* 忽略 */ }
            }
        };
        const {buf, size} = await retryFsRead(rel, readOnce);
        return {dataBase64: buf.toString("base64"), size: buf.length || size};
    },
    async write(root: string, rel: string, dataBase64: string, mtimeMs: number, opts?: SyncWriteOptions): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = pathMod.join(root, rel);
        // 参考 Syncthing 738262989：只读父目录放宽权限前，先确认路径未经过链接且真实路径仍在同步根内。
        lanSyncGuardNativePathParents(root, rel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod, {allowFinalSymlink: true});
        const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
        try {
            lanSyncPrepareNativeWritePath(root, rel, f, pathMod);
            await ensureParentDirsAsync(f, pathMod, full, {copyOwnershipFromParent: opts?.copyOwnershipFromParent === true});
            lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod, {allowFinalSymlink: true});
            const buf = Buffer.from(dataBase64, "base64");
            const disableFsync = opts?.disableFsync === true;
            // 对齐 Syncthing 原子写：先写同目录临时文件（.lansync-part- 前缀会被扫描跳过），
            // fsync 后改 mtime 再 rename 覆盖正式文件，避免写到一半崩溃/断网留下半截文档。
            const tmp = full + `.lansync-part-atomic-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
            const writeFull = async (target: string, exclusive: boolean): Promise<void> => {
                const handle: any = await withFsTimeout(lanSyncOpenWriteNoFollowAsync(f, target, rel, exclusive, {root, pathMod}), 20000, rel);
                try {
                    const hst: any = await withFsTimeout(handle.stat(), 20000, rel);
                    if (!hst?.isFile?.()) throw lanSyncNotRegularFileError(rel);
                    // 不跟随最终项且在边界复核后再截断，避免竞态中把根外文件截空。
                    if (typeof handle.truncate === "function") await withFsTimeout(handle.truncate(0), 20000, rel);
                    else if (typeof handle.truncateSync === "function") handle.truncateSync(0);
                    else throw new Error(`无法截断目标文件: ${rel}`);
                    await withFsTimeout(handle.writeFile(buf), 120000, rel);
                    if (!disableFsync) await withFsTimeout(handle.sync(), 60000, rel);
                } finally {
                    try { await handle.close(); } catch { /* 忽略 */ }
                }
            };
            try {
                await writeFull(tmp, true);
                lanSyncAssertNativePathWithinRoot(root, tmp, rel, f, pathMod);
                if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                    try {
                        await f.promises.utimes(tmp, new Date(mtimeMs), new Date(mtimeMs));
                    } catch { /* 忽略 */ }
                }
                let renamed = false;
                try {
                    await lanSyncRenameReplace(f, pathMod, tmp, full);
                    renamed = true;
                } catch (renameErr) {
                    // Windows 上目标被其他进程占用时 rename 覆盖可能失败：退化为直接覆盖写，保证同步不中断
                    try { await f.promises.unlink(tmp); } catch { /* 忽略 */ }
                    // 目标若是符号链接，先移除链接本身再直接写，避免写穿到任务根外
                    try { if ((await f.promises.lstat(full)).isSymbolicLink()) await f.promises.unlink(full); } catch { /* 忽略 */ }
                    lanSyncClearReadonlyBitSync(f, full);
                    await writeFull(full, false);
                    lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod);
                    if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                        try {
                            await f.promises.utimes(full, new Date(mtimeMs), new Date(mtimeMs));
                        } catch { /* 忽略 */ }
                    }
                }
                if (renamed) {
                    lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod);
                    const postRename: any = await f.promises.lstat(full);
                    if (postRename.isSymbolicLink() || !postRename.isFile()) throw lanSyncNotRegularFileError(rel);
                }
                // 落盘并改完 mtime 后应用权限位（在根边界与普通文件校验之后，避免给符号链接/目录 chmod）
                lanSyncApplyPermissionsSync(f, full, opts?.permissions);
                // 参考 Syncthing CopyOwnershipFromParent：开启时把落盘文件属主对齐父目录（仅桌面 Linux/macOS，best-effort）
                lanSyncApplyFileOwnershipSync(f, pathMod, full, opts?.copyOwnershipFromParent === true);
            } catch (e) {
                try { await f.promises.unlink(tmp); } catch { /* 忽略 */ }
                throw e;
            }
        } finally {
            restoreWritable();
        }
    },
    async stat(root: string, rel: string): Promise<FileMeta | null> {
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const full = lanSyncGuardNativeReadPath(root, rel, f, pathMod);
            const st: any = await withFsTimeout(f.promises.lstat(full), 20000, rel);
            if (st.isSymbolicLink() || !st.isFile()) return null;
            const permissions = lanSyncPermissionsFromStat(st);
            return {size: st.size, mtimeMs: st.mtimeMs, ...(permissions !== undefined ? {permissions} : {})};
        } catch {
            return null;
        }
    },
    async remove(root: string, rel: string): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = pathMod.join(root, rel);
        // 参考 Syncthing TestDeleteBehindSymlink：父级经过符号链接时不删除任务根外文件
        lanSyncGuardNativePathParents(root, rel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod, {allowFinalSymlink: true});
        // 参考 Syncthing inWritableDir：只读父目录临时放宽，删除结束恢复权限
        const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
        try {
            // 同步删除一律进插件回收站:同步是程序行为,文件必须可找回,
            // 也不能落进系统回收站被用户当垃圾清掉。
            let isDir = false;
            try {
                isDir = f.lstatSync(full).isDirectory();
            } catch { /* 已不存在,交给 deleteToTrash 报错 */ }
            await deleteToTrash(full, isDir, {forcePluginTrash: true});
        } finally {
            restoreWritable();
        }
    },
    async rename(root: string, fromRel: string, toRel: string): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const fromAbs = pathMod.join(root, fromRel);
        const toAbs = pathMod.join(root, toRel);
        lanSyncGuardNativePathParents(root, fromRel, f, pathMod);
        lanSyncGuardNativePathParents(root, toRel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(root, fromAbs, fromRel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(root, toAbs, toRel, f, pathMod, {allowFinalSymlink: true});
        const restoreFrom = lanSyncBeginWritableParent(f, pathMod, fromAbs);
        const restoreTo = lanSyncBeginWritableParent(f, pathMod, toAbs);
        try {
            await renameNativeFile(f, pathMod, fromAbs, toAbs, fromRel);
            try {
                lanSyncAssertNativePathWithinRoot(root, toAbs, toRel, f, pathMod);
            } catch (e) {
                try { await f.promises.rename(toAbs, fromAbs); } catch { /* 尽力回滚 */ }
                throw e;
            }
        } finally {
            restoreTo();
            restoreFrom();
        }
    },
    async readRange(root: string, rel: string, offset: number, length: number): Promise<{dataBase64: string; size: number; total: number}> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = lanSyncGuardNativeReadPath(root, rel, f, pathMod);
        // 全异步:分块读可能上千次,同步 read 一旦被云盘机会锁挡住,
        // 整个渲染进程(含局域网服务)就会假死,而异步读最差只是超时跳过。
        // 分块读取与整文件读取共用无跟随 + 根真实路径复核句柄，避免符号链接/竞态泄露根外内容。
        const {buf, read, total} = await retryFsRead(rel, async () => {
            const handle: any = await withFsTimeout(lanSyncOpenReadHandleAsync(f, full, rel, {root, pathMod}), 20000, rel);
            try {
                const st: any = await withFsTimeout(handle.stat(), 20000, rel);
                if (!st.isFile()) throw lanSyncNotRegularFileError(rel);
                const totalSize = Number(st.size) || 0;
                const {start, length: len} = clampLanSyncRangeWindow(offset, length, totalSize);
                if (len <= 0) return {buf: Buffer.alloc(0), read: 0, total: totalSize};
                const out = Buffer.alloc(len);
                let done = 0;
                while (done < len) {
                    const got: any = await withFsTimeout(handle.read(out, done, len - done, start + done), 60000, rel);
                    if (!got || !got.bytesRead) break;
                    done += got.bytesRead;
                }
                return {buf: out, read: done, total: totalSize};
            } finally {
                try { await handle.close(); } catch { /* 忽略 */ }
            }
        });
        return {dataBase64: buf.subarray(0, read).toString("base64"), size: read, total};
    },
    async partSize(root: string, rel: string, total: number, mtimeMs: number): Promise<number> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        try {
            lanSyncGuardNativePathParents(root, rel, f, pathMod);
            const p = partPathFor(root, rel, total, mtimeMs);
            lanSyncAssertNativePathWithinRoot(root, p, rel, f, pathMod);
            const part = lanSyncInspectChunkPartSync(f, p, rel);
            return part.exists && part.size <= total ? part.size : 0;
        } catch {
            return 0;
        }
    },
    async appendPart(root: string, rel: string, dataBase64: string, offset: number, total: number, mtimeMs: number, opts?: SyncWriteOptions): Promise<number> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        lanSyncGuardNativePathParents(root, rel, f, pathMod);
        const p = partPathFor(root, rel, total, mtimeMs);
        const full = pathMod.join(root, rel);
        lanSyncAssertNativePathWithinRoot(root, p, rel, f, pathMod);
        const restoreWritable = lanSyncBeginWritableParent(f, pathMod, p);
        try {
            // 参考 Syncthing CopyOwnershipFromParent：分片拉取先准备父目录（含类型冲突处理），并按任务开关沿用父目录属主
            lanSyncPrepareNativeWritePath(root, rel, f, pathMod);
            const copyOwner = opts?.copyOwnershipFromParent === true;
            if (copyOwner) await ensureParentDirsAsync(f, pathMod, full, {copyOwnershipFromParent: true});
            else await ensureParentDirsAsync(f, pathMod, full);
            lanSyncAssertNativePathWithinRoot(root, p, rel, f, pathMod);
            const buf = Buffer.from(dataBase64, "base64");
            const part = lanSyncInspectChunkPartSync(f, p, rel);
            const cur = part.exists ? part.size : 0;
            if (offset > cur) return cur;
            // 断点比客户端认为的长:截断到 offset 后继续; 比客户端短(文件被删/回滚):直接返回磁盘进度
            const appended = await lanSyncAppendChunkPartAsync(f, p, rel, buf, {
                root,
                pathMod,
                ...(offset < cur ? {truncateTo: offset} : {}),
            });
            return Number(appended.size) || 0;
        } finally {
            restoreWritable();
        }
    },
    async commitPart(root: string, rel: string, total: number, mtimeMs: number, opts?: SyncWriteOptions): Promise<FileMeta> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = pathMod.join(root, rel);
        const p = partPathFor(root, rel, total, mtimeMs);
        // 只读父目录放宽前与正式替换前后都复核根边界；分片不得是符号链接/目录。
        lanSyncGuardNativePathParents(root, rel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod, {allowFinalSymlink: true});
        lanSyncAssertNativePathWithinRoot(root, p, rel, f, pathMod);
        const restoreWritable = lanSyncBeginWritableParent(f, pathMod, full);
        try {
            lanSyncPrepareNativeWritePath(root, rel, f, pathMod);
            const part = lanSyncInspectChunkPartSync(f, p, rel);
            if (!part.exists) {
                const err: any = new Error(`分片临时文件不存在: ${rel}`);
                err.code = "ENOENT";
                throw err;
            }
            if (opts?.disableFsync !== true) fsyncNativeFileSync(f, p, rel, {root, pathMod});
            // 对齐 Syncthing 原子替换：先直接 rename 覆盖（同盘原子替换，目标始终可见）；
            // 目标只读/被占用时先清只读属性、确认分片仍在再删旧文件重试；POSIX 只读父目录临时放宽并在结束后恢复。
            lanSyncRenameReplaceSync(f, pathMod, p, full);
            lanSyncAssertNativePathWithinRoot(root, full, rel, f, pathMod);
            // 清掉同目标的历史断点(源文件改过导致 total/mtime 变了,旧断点已无意义)
            try {
                const dir = pathMod.dirname(full);
                const base = pathMod.basename(full) + ".lansync-part-";
                for (const name of f.readdirSync(dir)) {
                    if (String(name).startsWith(base) && pathMod.join(dir, String(name)) !== p) {
                        try {
                            lanSyncUnlinkForceSync(f, pathMod.join(dir, String(name)));
                        } catch { /* 忽略 */ }
                    }
                }
            } catch { /* 清理失败不影响同步 */ }
            if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                try {
                    f.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
                } catch { /* 忽略 */ }
            }
            const st = f.lstatSync(full);
            if (st.isSymbolicLink() || !st.isFile()) throw lanSyncNotRegularFileError(rel);
            lanSyncApplyPermissionsSync(f, full, opts?.permissions);
            lanSyncApplyFileOwnershipSync(f, pathMod, full, opts?.copyOwnershipFromParent === true);
            const finalSt = f.lstatSync(full);
            if (finalSt.isSymbolicLink() || !finalSt.isFile()) throw lanSyncNotRegularFileError(rel);
            const permissions = lanSyncPermissionsFromStat(finalSt);
            return {size: finalSt.size, mtimeMs: finalSt.mtimeMs, ...(permissions !== undefined ? {permissions} : {})};
        } finally {
            restoreWritable();
        }
    },
    async dropPart(root: string, rel: string, total: number, mtimeMs: number): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        try {
            lanSyncGuardNativePathParents(root, rel, f, pathMod);
            const p = partPathFor(root, rel, total, mtimeMs);
            lanSyncAssertNativePathWithinRoot(root, p, rel, f, pathMod, {allowFinalSymlink: true});
            f.unlinkSync(p);
        } catch { /* 忽略 */ }
    },
};

/** 断点文件名携带 total/mtime:源文件一变,旧断点自然失效,不会被误续 */
function partPathFor(root: string, rel: string, total: number, mtimeMs: number): string {
    const nreq = reqNode();
    const pathMod = nreq("path");
    return pathMod.join(root, rel) + `.lansync-part-${total}-${Math.round(mtimeMs || 0)}`;
}

// ArrayBuffer/Uint8Array ⇄ base64(浏览器环境,分块防栈溢出)
export function bytesToBase64(bytes: Uint8Array): string {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)) as unknown as number[]);
    }
    return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
    return decodeBase64(b64);
}

// ===== 内容哈希 =====
//
// 目的:size+mtime 判变化会被"只 touch 没改内容""同步工具重写但内容相同"骗到,
// 也会漏掉"内容变了但 size/mtime 恰好没变"的极端情况。本地算 SHA-256,远端用服务端
// 给的哈希(OneDrive quickXorHash 等),两侧分别存在基线的 localHash/remoteHash 里,
// 只做**同侧前后比较**,所以不要求两端算法一致。
//
// 8MB 以上不哈希:每次同步全量读大文件代价太高,回退 size+mtime。
const HASH_MAX_BYTES = 8 * 1024 * 1024;
const HASH_CACHE_MAX = 100_000;
const hashCache = new Map<string, string>();

function hashKey(root: string, rel: string, size: number, mtimeMs: number, ctimeMs = 0): string {
    // ctime 一并进 key:内容变了但 mtime 被刻意保留时,缓存也不会给出旧哈希
    return `${root}\u0000${rel}\u0000${size}\u0000${mtimeMs}\u0000${ctimeMs}`;
}

function cachedHash(key: string): string | undefined {
    return hashCache.get(key);
}

function rememberHash(key: string, hash: string): string {
    if (hashCache.size >= HASH_CACHE_MAX) hashCache.clear();
    hashCache.set(key, hash);
    return hash;
}

// SHA-256(浏览器/Electron 渲染层用 WebCrypto;Node 环境兜底 crypto 模块)
async function sha256Hex(bytes: Uint8Array): Promise<string | undefined> {
    const subtle = (globalThis as any).crypto?.subtle;
    if (subtle) {
        try {
            const digest = await subtle.digest("SHA-256", bytes);
            return "sha256:" + Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
        } catch {
            // WebCrypto 不可用(非安全上下文等):继续尝试 Node
        }
    }
    try {
        const nreq = getNativeRequire();
        if (nreq) {
            const crypto = nreq("crypto");
            return "sha256:" + crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
        }
    } catch {
        // 哈希只是优化,算不出来就回退 size+mtime
    }
    return undefined;
}

// ===== 设备隧道分块写入的块哈希（参考 Syncthing f6428af4c "always expect & validate block hash in requests"）=====
// 块协议必须携带并校验每块的 SHA-256：缺失、格式非法或内容不匹配都拒绝写盘，
// 不能仅依赖传输层与收尾体积校验（损坏/被替换的等长分块会被放过）。
// 格式严格限定为小写 `sha256:<64 位十六进制>`，与 Syncthing 严格接收哈希的语义一致。
const LAN_BLOCK_HASH_RE = /^sha256:[0-9a-f]{64}$/;
export const LAN_BLOCK_HASH_FORMAT_HINT = "sha256:<64位小写十六进制>";

/** 规范化并校验块哈希声明；非法或缺失返回空串（调用方必须拒绝该块）。 */
export function normalizeLanBlockHash(raw: unknown): string {
    const s = String(raw ?? "").trim();
    return LAN_BLOCK_HASH_RE.test(s) ? s : "";
}

/** 计算分块的规范 SHA-256（`sha256:<64 位小写十六进制>`）；环境不支持时抛出。 */
export async function computeLanBlockHash(bytes: Uint8Array): Promise<string> {
    const got = normalizeLanBlockHash(await sha256Hex(bytes));
    if (!got) throw new Error("当前环境无法计算分块 SHA-256 校验值");
    return got;
}

export type LanBlockHashVerifyReason = "missing" | "format" | "hash_unavailable" | "mismatch";

/** 校验请求携带的块哈希：必须存在、格式合法且与收到的分块字节 SHA-256 完全一致。 */
export async function verifyLanBlockHash(
    rawHash: unknown,
    bytes: Uint8Array,
): Promise<{ok: boolean; hash: string; reason?: LanBlockHashVerifyReason}> {
    const raw = String(rawHash ?? "").trim();
    if (!raw) return {ok: false, hash: "", reason: "missing"};
    const want = normalizeLanBlockHash(raw);
    if (!want) return {ok: false, hash: "", reason: "format"};
    const got = normalizeLanBlockHash(await sha256Hex(bytes));
    if (!got) return {ok: false, hash: want, reason: "hash_unavailable"};
    if (got !== want) return {ok: false, hash: want, reason: "mismatch"};
    return {ok: true, hash: got};
}

/** 块哈希失败的统一可读错误；offset 用于同时定位出错分块。 */
export function lanBlockHashErrorMessage(reason: LanBlockHashVerifyReason | undefined, offset: number): string {
    if (reason === "missing") return `缺少分块哈希（需提供 ${LAN_BLOCK_HASH_FORMAT_HINT}；旧版对端或非法请求会被拒绝）`;
    if (reason === "format") return `块哈希格式无效（需为 ${LAN_BLOCK_HASH_FORMAT_HINT}）`;
    if (reason === "hash_unavailable") return "当前环境无法计算分块 SHA-256 校验值";
    return `块校验失败 offset=${offset}`;
}

async function sha1Hex(bytes: Uint8Array): Promise<string | undefined> {
    const subtle = (globalThis as any).crypto?.subtle;
    if (subtle) {
        try {
            const digest = await subtle.digest("SHA-1", bytes);
            return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
        } catch {
            // 继续 Node
        }
    }
    try {
        const nreq = getNativeRequire();
        if (nreq) {
            const crypto = nreq("crypto");
            return crypto.createHash("sha1").update(Buffer.from(bytes)).digest("hex");
        }
    } catch {
        // ignore
    }
    return undefined;
}

// QuickXORHash:OneDrive/SharePoint 的 160 位非加密哈希(20 字节,
// 按 11 位循环移位 XOR,再把文件长度 XOR 到低 8 字节)。
// 移植自微软公开的 C# 实现;用 BigInt 保 64 位无符号语义。
export function quickXorHash(bytes: Uint8Array): Uint8Array {
    const ONE = BigInt(1);
    const ZERO = BigInt(0);
    const EIGHT = BigInt(8);
    const FF = BigInt(255);
    const data = [ZERO, ZERO, ZERO];
    const MASK64 = (ONE << BigInt(64)) - ONE;
    const MASK32 = (ONE << BigInt(32)) - ONE;
    const len = bytes.length;
    let shift = 0;
    const iterations = Math.min(len, 160);
    for (let i = 0; i < iterations; i++) {
        const index = Math.floor(shift / 64);
        const offset = shift % 64;
        const lastCell = index === 2;
        const bits = lastCell ? 32 : 64;
        let index2: number | null = null;
        if (offset <= bits - 8) {
            for (let j = i; j < len; j += 160) {
                data[index] ^= BigInt(bytes[j]) << BigInt(offset);
            }
        } else {
            index2 = lastCell ? 0 : index + 1;
            const low = bits - offset;
            let x = 0;
            for (let j = i; j < len; j += 160) x ^= bytes[j];
            data[index] ^= BigInt(x) << BigInt(offset);
            data[index2] ^= BigInt(x) >> BigInt(low);
        }
        data[index] &= lastCell ? MASK32 : MASK64;
        if (index2 !== null) data[index2] &= index2 === 2 ? MASK32 : MASK64;
        shift += 11;
        if (shift >= 160) shift -= 160;
    }
    const out = new Uint8Array(20);
    const writeCell = (cell: bigint, at: number, count: number): void => {
        let v = cell;
        for (let i = 0; i < count; i++) {
            out[at + i] = Number(v & FF);
            v >>= EIGHT;
        }
    };
    writeCell(data[0], 0, 8);
    writeCell(data[1], 8, 8);
    writeCell(data[2], 16, 4);
    // 文件长度(小端 8 字节)XOR 到低 8 字节(offset 12..19)
    let v = BigInt(len);
    for (let i = 0; i < 8; i++) {
        out[12 + i] ^= Number(v & FF);
        v >>= EIGHT;
    }
    return out;
}

/** 本地实现 quickXorHash,用于下载内容校验。 */
export function quickXorHashBase64(bytes: Uint8Array): string {
    return bytesToBase64(quickXorHash(bytes));
}

/**
 * 下载内容哈希校验。OneDrive personal 常见 quickXorHash;Graph 也提供
 * sha256/sha1 时同样校验。未知算法只做大小校验;返回 false 时调用方必须拒绝写盘。
 */
export async function verifyRemoteContentHash(bytes: Uint8Array, remoteHash?: string): Promise<boolean> {
    const raw = String(remoteHash || "").trim();
    if (!raw) return true;
    const h = raw.toLowerCase();
    if (h.startsWith("sha256:")) {
        // sha256Hex 已经自带 "sha256:" 前缀,这里要整串比较;
        // 旧实现拿带前缀的值去比 slice 掉前缀的远端哈希,恒不相等,
        // 结果是所有整文件拉取都被判成「内容哈希不一致」而拒绝写入。
        const actual = await sha256Hex(bytes);
        return !!actual && actual.toLowerCase() === h;
    }
    if (h.startsWith("sha1:")) {
        const actual = await sha1Hex(bytes);
        return !!actual && `sha1:${actual}` === h;
    }
    if (h.startsWith("qx:")) {
        const strip = (s: string): string => s.replace(/=+$/, "");
        return strip(quickXorHashBase64(bytes)) === strip(raw.slice("qx:".length));
    }
    // 未知算法:服务端哈希算法不同,不能拿 SHA-256 硬比;仍由 size/stat 兜底
    return true;
}

// 已确认存在的目录:同一轮同步里几千个文件往往共享父目录,
// 逐个文件逐级 putFile(isDir) 会产生几万次内核请求,既慢又容易卡住。
// 前缀命中即跳过(建过 a/b/c 就代表 a、a/b 都在),同一目录的并发建目录请求合并成一次。
const ensuredKernelDirs = new Set<string>();
const ensuringKernelDirs = new Map<string, Promise<void>>();

// 内核路径 → 移动端安全写:逐级建父目录(putFile isDir 幂等,已存在报错也忽略)
async function kernelEnsureDirs(root: string, rel: string): Promise<void> {
    const segs = rel.split("/").slice(0, -1).filter(Boolean);
    const base = root.replace(/\/+$/, "");
    if (!segs.length) return;
    const full = base + "/" + segs.join("/");
    if (ensuredKernelDirs.has(full)) return;
    const ensureSeg = (path: string): Promise<void> => {
        if (ensuredKernelDirs.has(path)) return Promise.resolve();
        const running = ensuringKernelDirs.get(path);
        if (running) return running;
        const task = (async () => {
            try {
                const fd = new FormData();
                fd.append("path", path);
                fd.append("isDir", "true");
                const w = window as any;
                const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
                const resp = await fetch("/api/file/putFile", {
                    method: "POST",
                    headers: token ? {Authorization: `Token ${token}`} : {},
                    body: fd,
                });
                // 已存在等非零 code 一律忽略
                void resp;
            } catch {
                // 忽略,真正写入时失败会抛错
            }
            ensuredKernelDirs.add(path);
        })().finally(() => ensuringKernelDirs.delete(path));
        ensuringKernelDirs.set(path, task);
        return task;
    };
    let start = 0;
    for (let i = segs.length - 1; i >= 1; i--) {
        if (ensuredKernelDirs.has(base + "/" + segs.slice(0, i).join("/"))) {
            start = i;
            break;
        }
    }
    let cur = start > 0 ? base + "/" + segs.slice(0, start).join("/") : base;
    for (let i = start; i < segs.length; i++) {
        cur = cur + "/" + segs[i];
        await ensureSeg(cur);
    }
}

// ===== 设备隧道分块写入(块协议) =====
// 桌面端按 1MiB 分块发送,手机端在这里组装成完整文件后再交给内核 putFile。
// 收益:单帧从「整个文件」降到约 1.37MB、每块校验 SHA-256、断线重连可从已有进度续传。
interface AgentPartialMemory {
    kind: "memory";
    size: number;
    mtimeMs: number;
    received: number;
    buf: Uint8Array;
    ts: number;
}

interface AgentPartialOpfs {
    kind: "opfs";
    size: number;
    mtimeMs: number;
    received: number;
    ts: number;
    dir: any;
    name: string;
    fileHandle: any;
    writer: any;
    writerClosed?: boolean;
}

interface AgentPartialShared {
    kind: "shared";
    root: string;
    rel: string;
    size: number;
    mtimeMs: number;
    received: number;
    ts: number;
}

type AgentPartial = AgentPartialMemory | AgentPartialOpfs | AgentPartialShared;
// 共享目录大文件直接按块写入 .lansync-part,收尾 rename 成正式文件:
// 不再先写 OPFS 再读回整份 Blob 重写共享存储(233MB 文件省掉一次 233MB 读写)。
const AGENT_SHARED_DIRECT_MIN_BYTES = 4 * 1024 * 1024;

const agentPartials = new Map<string, AgentPartial>();
const AGENT_PARTIAL_TTL = 10 * 60_000;

async function dropAgentPartial(key: string): Promise<void> {
    const st = agentPartials.get(key);
    if (!st) return;
    agentPartials.delete(key);
    if (st.kind === "shared") {
        try {
            await sharedSyncFs.dropPart?.(st.root, st.rel, st.size, st.mtimeMs);
        } catch { /* 断点文件可能已提交或不存在 */ }
        return;
    }
    if (st.kind !== "opfs") return;
    try {
        if (!st.writerClosed) await st.writer.abort?.();
    } catch { /* 已关闭或已中止 */ }
    try {
        await st.dir?.removeEntry(st.name);
    } catch { /* 临时文件可能已被清理 */ }
}

function pruneAgentPartials(): void {
    const now = Date.now();
    for (const [k, v] of Array.from(agentPartials.entries())) {
        if (now - v.ts > AGENT_PARTIAL_TTL) void dropAgentPartial(k);
    }
}

// agent 设备隧道执行器:把隧道请求落到本机内核 API。rootId 形如 "agent:<deviceId>:<taskId>",
// 去前缀后按本机任务解析(本机任务通过 agent 注册为共享根)。结果形状与 server 各端点一致,
// 对发起同步的客户端透明。
export async function executeAgentOp(op: string, rootId: string, args: any): Promise<any> {
    const plugin = (window as any).syfePlugin;
    // 移动端临时接收:由已配对的电脑端服务端把 /api/lan-sync/temp/* 经隧道转过来,
    // 与同步任务/共享根无关,直接落到本机接收状态机(文件写共享文件夹下载目录)。
    if (op.startsWith("temp") && op !== "temp") {
        return await handleLanAgentTempOp(plugin, op, args);
    }
    const taskId = String(rootId).replace(/^agent:[^:]*:/, "");
    const task = parseLanSyncTasks(plugin?.config?.lanSyncTasks).find(t => t.id === taskId);
    if (!task) throw new Error(`本机没有可共享的任务「${taskId}」(agent 只暴露本机同步任务)`);
    // 按本机平台取根:同一份配置里桌面端/移动端各有一份目录
    const root = deviceLocalRoot(task);
    if (!root) throw new Error(`任务「${taskId}」没有配置本机目录`);
    // 共享文件夹本机任务走共享存储桥接,其余移动端任务走内核 API
    const localFs = isSharedStoragePath(root) ? sharedSyncFs : kernelSyncFs;
    // 对端发起重命名捷径:直接在本机把旧路径改名到新路径,不重新传输整份文件内容
    if (op === "rename") {
        const fromRel = String(args?.from ?? "");
        const toRel = String(args?.to ?? "");
        if (!isValidSyncRelPath(fromRel) || !isValidSyncRelPath(toRel) || fromRel === toRel) {
            throw new Error("参数无效");
        }
        try {
            if (!localFs.rename) throw new Error("当前设备不支持重命名");
            await localFs.rename(root, fromRel, toRel);
            const st = await localFs.stat(root, toRel);
            return {
                ok: true,
                size: st && sizeKnown(st.size) ? st.size : SIZE_UNKNOWN,
                mtimeMs: st?.mtimeMs || 0,
            };
        } catch (e) {
            throw new Error(`rename ${fromRel} → ${toRel} → ${(e as Error)?.message || e}`);
        }
    }
    let rel = "";
    if (op === "list") {
        try {
            // 共享目录单次 list 最多 2000 项:调用方(桌面端)把基线里大目录的子路径放在
            // hintDirs 里传过来,扫描遇到 truncated 时按这些路径逐个 stat 补齐。
            // 旧版调用方没传 hintDirs 时,退回本机该任务的同步基线当补齐线索。
            let hints: Record<string, ScanHint> | undefined;
            if (isSharedStoragePath(root)) {
                const hintDirs = (args as any)?.hintDirs;
                if (hintDirs && typeof hintDirs === "object") {
                    const built: Record<string, ScanHint> = {};
                    for (const [rawDir, rawSubs] of Object.entries(hintDirs)) {
                        if (!Array.isArray(rawSubs)) continue;
                        const dir = String(rawDir || "").replace(/^\/+|\/+$/g, "");
                        for (const rawSub of rawSubs) {
                            const sub = String(rawSub || "").replace(/^\/+/, "");
                            if (!sub) continue;
                            built[dir ? `${dir}/${sub}` : sub] = {size: 0, mtimeMs: 0};
                        }
                    }
                    if (Object.keys(built).length) hints = built;
                }
                if (!hints) {
                    try {
                        const baselineAll = await loadBaseline(plugin);
                        const own = baselineAll[taskId] || {};
                        const built: Record<string, ScanHint> = {};
                        for (const rel of Object.keys(own)) built[rel] = {size: 0, mtimeMs: 0};
                        if (Object.keys(built).length) hints = built;
                    } catch { /* 无本机基线时按不补齐处理 */ }
                }
            }
            // 本机共享根自己的 .stignore 也要在 agent list 生效（对端只能看到本机实际参与同步的文件）
            const stignoreRules = task.ignoreSyntax === "glob" ? await loadLanStignoreRules(localFs, root) : "";
            const scanRules = stignoreRules
                ? {...task, excludeRules: [String(task.excludeRules || ""), stignoreRules].filter(Boolean).join("\n")}
                : task;
            const listScanCollector = createLanListScanErrorCollector();
            const files = await localFs.scan(root, r => relPathAllowed(scanRules, r), hints, undefined, {
                junctionsAsDirs: task.junctionsAsDirs === true,
                autoNormalize: task.autoNormalize !== false,
                keepTemporariesMs: resolveLanKeepTemporariesMs(task),
                skipCloudPlaceholders: task.skipCloudPlaceholders === true,
                onScanError: (rel, reason) => listScanCollector.add(rel, reason),
            });
            const rootListError = listScanCollector.scanErrors.find(item => item.rel === "");
            if (rootListError) throw new Error(rootListError.reason || "读取共享根目录失败");
            return {
                files,
                ...(listScanCollector.scanErrors.length ? {scanErrors: listScanCollector.scanErrors} : {}),
                ...(listScanCollector.truncated ? {scanErrorsTruncated: true} : {}),
            };
        } catch (e) {
            throw new Error(`list ${root}: ${(e as Error)?.message || e}`);
        }
    }
    // 扫描进度:对端同步时轮询这里,显示「正在扫哪个目录、已多少个文件」
    if (op === "scanState") {
        return readAgentScanState();
    }
    rel = String(args?.rel || "");
    if (!rel || rel.includes("..")) throw lanSyncProtocolError("参数无效");
    // stat:拉取前问一次真实体积(内核 readDir 不带 size,只有这里能拿到准确值)
    if (op === "stat") {
        try {
            const st = await localFs.stat(root, rel);
            const stPermissions = normalizeLanSyncPermissions(st?.permissions);
            return {
                size: st && sizeKnown(st.size) ? st.size : SIZE_UNKNOWN,
                mtimeMs: st?.mtimeMs || 0,
                ...(stPermissions !== undefined ? {permissions: stPermissions} : {}),
            };
        } catch {
            return {size: SIZE_UNKNOWN, mtimeMs: 0};
        }
    }
    // 出错时把 op 和相对路径带回去:同步失败信息里只有内核原文("invalid file path")
    // 时无法定位是哪个文件,排障成本极高。
    try {
        if (op === "read") {
            if (await isLanCloudPlaceholderSkipped(task, root, rel)) {
                throw new Error(`文件尚未从云盘下载到本地（占位文件），已按任务开关跳过读取: ${rel}`);
            }
            const buf = await localFs.read(root, rel);
            const st = await localFs.stat(root, rel);
            return {data: buf.dataBase64, size: buf.size, mtimeMs: st?.mtimeMs || 0};
        }
        // 隧道分片读取:让桌面端能把手机上的大文件按 4MB 分片拉走,不再受整文件读取/内存限制。
        if (op === "readRange") {
            if (await isLanCloudPlaceholderSkipped(task, root, rel)) {
                throw new Error(`文件尚未从云盘下载到本地（占位文件），已按任务开关跳过读取: ${rel}`);
            }
            if (!localFs.readRange) throw new Error("当前设备不支持分片读取");
            const offsetRaw = args?.offset === undefined || args?.offset === null ? null : String(args.offset);
            const lengthRaw = args?.length === undefined || args?.length === null ? null : String(args.length);
            const offset = parseLanSyncReadOffset(offsetRaw);
            const length = parseLanSyncReadLength(lengthRaw, CHUNK_BYTES);
            if (offset === null || length === null) throw lanSyncProtocolError("读取范围参数无效");
            const part = await localFs.readRange(root, rel, offset, length);
            // 只有后端完全没给 mtimeMs 时才回退 stat;内核 readDir 偶尔拿不到更新时间(0),
            // 若因此每片都调 stat,kernelSyncFs.stat 会整读大文件一次,分片就退化成 18 次整读。
            let mtimeMs = part.mtimeMs === undefined ? 0 : Number(part.mtimeMs);
            if (part.mtimeMs === undefined) {
                try {
                    const st = await localFs.stat(root, rel);
                    mtimeMs = st?.mtimeMs || 0;
                } catch { /* 时间戳拿不到时由客户端按 total 校验 */ }
            }
            return {
                data: part.dataBase64,
                size: part.size,
                total: part.total,
                mtimeMs,
                eof: offset + part.size >= part.total,
            };
        }
        if (op === "write") {
            const writePerm = parseLanOptionalPermissions(args?.permissions, false);
            if (!writePerm.ok) throw lanSyncProtocolError("权限位参数无效");
            await localFs.write(root, rel, String(args.dataBase64 || ""), Number(args.mtimeMs) || 0, {
                disableFsync: task.disableFsync === true,
                ...(writePerm.value !== undefined ? {permissions: writePerm.value} : {}),
            });
            const st = await localFs.stat(root, rel);
            const permissions = normalizeLanSyncPermissions(st?.permissions);
            return {ok: true, size: st?.size || 0, mtimeMs: st?.mtimeMs || 0, ...(permissions !== undefined ? {permissions} : {})};
        }
        // ----- 分块写入 -----
        if (op === "writeBegin") {
            pruneAgentPartials();
            const size = parseLanSyncWriteSize(args?.size);
            if (size === null) {
                const n = Number(args?.size);
                if (Number.isFinite(n) && n > AGENT_TUNNEL_MAX_FILE_BYTES) {
                    throw lanSyncProtocolError(`文件超过隧道上限 ${Math.round(AGENT_TUNNEL_MAX_FILE_BYTES / 1024 / 1024)}MB`);
                }
                throw lanSyncProtocolError("文件大小无效");
            }
            const mtimeMs = parseLanSyncWriteMtime(args?.mtimeMs);
            if (mtimeMs === null) throw lanSyncProtocolError("修改时间参数无效");
            const key = root + "|" + rel;
            let st = agentPartials.get(key);
            if (!st || st.size !== size || st.mtimeMs !== mtimeMs) {
                await dropAgentPartial(key);
                const canDirectShared = isSharedStoragePath(root) && !!localFs.appendPart && !!localFs.partSize
                    && !!localFs.commitPart && !!localFs.dropPart;
                if (canDirectShared && size >= AGENT_SHARED_DIRECT_MIN_BYTES) {
                    let have = 0;
                    try {
                        have = await localFs.partSize!(root, rel, size, mtimeMs);
                    } catch {
                        have = 0;
                    }
                    st = {
                        kind: "shared",
                        root,
                        rel,
                        size,
                        mtimeMs,
                        received: Math.max(0, Math.min(size, Math.floor(Number(have) || 0))),
                        ts: Date.now(),
                    };
                } else if (size <= AGENT_TUNNEL_MEMORY_MAX_BYTES) {
                    st = {kind: "memory", size, mtimeMs, received: 0, buf: new Uint8Array(size), ts: Date.now()};
                } else {
                    // 大文件不整块进内存:顺序写入 OPFS 临时文件,收尾时把磁盘 Blob 交给内核 putFile。
                    try {
                        const storage = (navigator as any)?.storage;
                        if (!storage?.getDirectory) throw new Error("当前环境不支持 OPFS 临时落盘");
                        const rootDir = await storage.getDirectory();
                        const dir = await rootDir.getDirectoryHandle("syfe-lan-tunnel", {create: true});
                        const name = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                        const fileHandle = await dir.getFileHandle(name, {create: true});
                        const writer = await fileHandle.createWritable({keepExistingData: false});
                        st = {kind: "opfs", size, mtimeMs, received: 0, dir, name, fileHandle, writer, ts: Date.now()};
                    } catch (e) {
                        throw new Error(`文件 ${(size / 1048576).toFixed(1)}MB 超过手机内存直写上限 ${Math.round(AGENT_TUNNEL_MEMORY_MAX_BYTES / 1048576)}MB，且分段落盘失败:${(e as Error)?.message || e}`);
                    }
                }
                agentPartials.set(key, st);
            } else {
                st.ts = Date.now();
            }
            return {have: st.received, size};
        }
        if (op === "writeBlock") {
            const offset = parseLanSyncWriteOffset(args?.offset);
            if (offset === null) throw lanSyncProtocolError("分块偏移无效");
            if (typeof args?.dataBase64 !== "string" || !isLanSyncStrictBase64(args.dataBase64)) {
                throw lanSyncProtocolError("分块数据无效");
            }
            const st = agentPartials.get(root + "|" + rel);
            if (!st) return {resync: true, size: 0};
            if (offset !== st.received) {
                // 客户端与服务端进度不一致:把已收字节数回给客户端,让它从断点继续
                return {resync: true, size: st.received};
            }
            const bytes = base64ToBytes(args.dataBase64);
            if (offset + bytes.length > st.size) throw lanSyncProtocolError("分块超出文件总大小");
            // 参考 Syncthing f6428af4c / 58d7abfae：请求必须携带并校验块哈希，缺失/格式错误/内容不符一律拒绝写盘。
            const verified = await verifyLanBlockHash(args?.hash, bytes);
            if (!verified.ok) {
                throw lanSyncProtocolError(lanBlockHashErrorMessage(verified.reason, offset));
            }
            if (st.kind === "shared") {
                if (localFs.appendPartBytes) {
                    await localFs.appendPartBytes(root, rel, bytes, offset, st.size, st.mtimeMs, {copyOwnershipFromParent: task.copyOwnershipFromParent === true});
                } else {
                    await localFs.appendPart!(root, rel, String(args?.dataBase64 || ""), offset, st.size, st.mtimeMs, {copyOwnershipFromParent: task.copyOwnershipFromParent === true});
                }
            } else if (st.kind === "opfs") {
                await st.writer.seek(offset);
                await st.writer.write(bytes as any);
            } else {
                st.buf.set(bytes, offset);
            }
            st.received = offset + bytes.length;
            st.ts = Date.now();
            return {size: st.received};
        }
        if (op === "writeFinish") {
            const size = parseLanSyncWriteSize(args?.size);
            if (size === null) throw lanSyncProtocolError("文件大小无效");
            const mtimeArg = parseLanSyncWriteMtime(args?.mtimeMs);
            if (mtimeArg === null) throw lanSyncProtocolError("修改时间参数无效");
            const finishPerm = parseLanOptionalPermissions(args?.permissions, false);
            if (!finishPerm.ok) throw lanSyncProtocolError("权限位参数无效");
            const key = root + "|" + rel;
            const st = agentPartials.get(key);
            if (!st) throw lanSyncProtocolError("没有分块会话(可能已超时),请重传");
            if (st.received !== st.size) throw lanSyncProtocolError(`分块不完整 ${st.received}/${st.size}`);
            if (size !== st.size) throw lanSyncProtocolError(`完成大小与开始大小不一致 ${size}/${st.size}`);
            const mtimeFinal = st.mtimeMs || mtimeArg || 0;
            if (st.kind === "shared") {
                if (!localFs.commitPart) throw new Error("当前环境不支持分段落盘");
                const meta = await localFs.commitPart(root, rel, st.size, mtimeFinal, {
                    disableFsync: task.disableFsync === true,
                    ...(task.copyOwnershipFromParent === true ? {copyOwnershipFromParent: true} : {}),
                    ...(finishPerm.value !== undefined ? {permissions: finishPerm.value} : {}),
                });
                await dropAgentPartial(key);
                const permissions = normalizeLanSyncPermissions(meta.permissions);
                return {ok: true, size: meta.size || st.size, mtimeMs: meta.mtimeMs || st.mtimeMs, ...(permissions !== undefined ? {permissions} : {})};
            }
            if (st.kind === "opfs") {
                if (!st.writerClosed) {
                    try {
                        await st.writer.close();
                    } finally {
                        st.writerClosed = true;
                    }
                }
                const blob = await st.fileHandle.getFile();
                if (blob.size !== st.size) throw new Error(`分段落盘体积不符 ${blob.size}/${st.size}`);
                if (!localFs.writeBlob) throw new Error("当前环境不支持大文件写入本地目录");
                await localFs.writeBlob(root, rel, blob, mtimeFinal);
                await dropAgentPartial(key);
                // 不能用 stat 兜底 readBinaryFile 回读体积:大文件会整份读进手机内存。
                // 体积直接用已知的 st.size,mtime 从父目录 readDir 读(拿不到就用写入时传入的 mtime)。
                let mtimeOut = st.mtimeMs || mtimeFinal;
                try {
                    const slash = rel.lastIndexOf("/");
                    const parent = slash >= 0 ? joinPath(root, rel.slice(0, slash)) : root;
                    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
                    const entries = (await readDir(parent)) as DirEntry[];
                    const hit = (entries || []).find(e => e.name === name && !e.isDir);
                    const updated = Number((hit as any)?.updated);
                    if (Number.isFinite(updated) && updated > 0) mtimeOut = updated * 1000;
                } catch { /* 读不到目录就沿用已知 mtime */ }
                return {ok: true, size: st.size, mtimeMs: mtimeOut};
            }
            const hash = await sha256Hex(st.buf);
            const finishWriteOpts: SyncWriteOptions = {
                disableFsync: task.disableFsync === true,
                ...(task.copyOwnershipFromParent === true ? {copyOwnershipFromParent: true} : {}),
                ...(finishPerm.value !== undefined ? {permissions: finishPerm.value} : {}),
            };
            if (localFs.writeBytes) await localFs.writeBytes(root, rel, st.buf, mtimeFinal);
            else await localFs.write(root, rel, bytesToBase64(st.buf), mtimeFinal, finishWriteOpts);
            await dropAgentPartial(key);
            const st2 = await localFs.stat(root, rel);
            const permissions = normalizeLanSyncPermissions(st2?.permissions);
            return {ok: true, size: st2?.size || st.size, mtimeMs: st2?.mtimeMs || st.mtimeMs, hash, ...(permissions !== undefined ? {permissions} : {})};
        }
        if (op === "writeAbort") {
            await dropAgentPartial(root + "|" + rel);
            return {ok: true};
        }
        if (op === "delete") {
            // 对端(桌面)发起的删除:本机只移入插件回收站,不做物理删除
            const full = joinPath(root, rel);
            let isDir = false;
            if (isSharedStoragePath(full)) {
                try { isDir = !!(await sharedStat(full))?.isDir; } catch { /* 按文件处理 */ }
            } else {
                try {
                    await readDir(full);
                    isDir = true;
                } catch { /* 文件 */ }
            }
            await deleteToTrash(full, isDir, {forcePluginTrash: true});
            return {ok: true};
        }
    } catch (e) {
        const err: any = e;
        const wrapped: any = new Error(`${op} ${rel} → ${err?.message || e}`);
        if (typeof err?.status === "number") wrapped.status = err.status;
        if (err?.code) wrapped.code = err.code;
        if (err?.name) wrapped.name = err.name;
        throw wrapped;
    }
    throw new Error(`未知操作: ${op}`);
}

// 本机任务 → agent 共享根(rootId 加 agent 前缀;deviceId 在 agent 启动时生成并持久化)
export function agentOwnRoots(deviceId: string): Array<{id: string; name: string}> {
    const plugin = (window as any).syfePlugin;
    return parseLanSyncTasks(plugin?.config?.lanSyncTasks).map(t => ({
        id: `agent:${deviceId}:${t.id}`,
        name: t.name || t.id,
    }));
}

// 手机内核的 putFile 会对路径做白名单校验(3.9 的 #14658):文件名里带空格、
// &、单引号、方括号、冲突副本括号等都会被判成 invalid file path,但 Android
// 文件系统本身完全允许这些字符。绕法:先写到一个纯 ASCII 的安全临时路径,
// 再用 renameFile 改名到真实路径(rename 不做同款白名单校验,且会自动建父目录)。
// 目标已存在时 rename 不覆盖,所以先把旧文件挪到 .cache 备份,成功后再删。
async function kernelPutFileRaw(path: string, blob: Blob, mtimeMs: number, timeoutMs: number): Promise<{code: number; msg: string}> {
    const w = window as any;
    const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
    const fd = new FormData();
    fd.append("path", path);
    fd.append("modTime", String(Math.round(Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now())));
    fd.append("file", blob, "file");
    const resp = await fetch("/api/file/putFile", {
        method: "POST",
        headers: token ? {Authorization: `Token ${token}`} : {},
        body: fd,
        signal: (AbortSignal as any)?.timeout ? (AbortSignal as any).timeout(timeoutMs) : undefined,
    });
    let json: any = null;
    try {
        json = await resp.json();
    } catch { /* 非 JSON 响应 */ }
    if (json && typeof json.code === "number") return {code: json.code, msg: String(json.msg || "")};
    return {code: resp.ok ? 0 : resp.status, msg: String(json?.msg || (resp.ok ? "" : `HTTP ${resp.status}`))};
}

async function kernelRenamePath(from: string, to: string): Promise<{code: number; msg: string}> {
    const w = window as any;
    const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
    const resp = await fetch("/api/file/renameFile", {
        method: "POST",
        headers: {...(token ? {Authorization: `Token ${token}`} : {}), "Content-Type": "application/json"},
        body: JSON.stringify({path: from, newPath: to}),
        signal: (AbortSignal as any)?.timeout ? (AbortSignal as any).timeout(30000) : undefined,
    });
    let json: any = null;
    try {
        json = await resp.json();
    } catch { /* 非 JSON 响应 */ }
    return {code: Number(json?.code ?? (resp.ok ? 0 : resp.status)), msg: String(json?.msg || "")};
}

async function kernelRemovePath(path: string): Promise<void> {
    const w = window as any;
    const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
    try {
        await fetch("/api/file/removeFile", {
            method: "POST",
            headers: {...(token ? {Authorization: `Token ${token}`} : {}), "Content-Type": "application/json"},
            body: JSON.stringify({path}),
        });
    } catch { /* 清理失败不影响主流程 */ }
}

/** 写文件:正常路径直写;遇到路径校验失败时走「安全临时文件 + rename」兼容。 */
async function kernelPutFileCompat(root: string, rel: string, blob: Blob, mtimeMs: number, timeoutMs: number): Promise<void> {
    const target = joinPath(root, rel);
    const first = await kernelPutFileRaw(target, blob, mtimeMs, timeoutMs);
    if (first.code === 0) return;
    if (!/invalid file path/i.test(first.msg)) throw new Error(first.msg || `写入文件失败: ${rel}`);
    const tag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const tmp = joinPath(root, `.cache/syfe-put-${tag}.tmp`);
    const backup = joinPath(root, `.cache/syfe-bak-${tag}.tmp`);
    const putTmp = await kernelPutFileRaw(tmp, blob, mtimeMs, timeoutMs);
    if (putTmp.code !== 0) throw new Error(`${first.msg}(安全临时路径也写入失败: ${putTmp.msg})`);
    const backupRes = await kernelRenamePath(target, backup);
    const hasBackup = backupRes.code === 0;
    const moveRes = await kernelRenamePath(tmp, target);
    if (moveRes.code !== 0) {
        if (hasBackup) await kernelRenamePath(backup, target);
        await kernelRemovePath(tmp);
        throw new Error(`${first.msg}(兼容写入失败: ${moveRes.msg})`);
    }
    if (hasBackup) await kernelRemovePath(backup);
}

// ===== 内核后端分片读取:OPFS 流式缓存 =====
// 手机/内网格路径没有本地路径可直接 fs.open,思源内核 /api/file/getFile 也没有 Range。
// 为了支持桌面端按 4MB 分片拉取 >64MB 的大文件(断点续传、避免整文件 base64 进内存),
// 首次 readRange 时把内核响应流原样写入 OPFS 临时文件,随后用 File.slice(offset, end)
// 按任意偏移读取;同一文件分片请求复用缓存,换文件/过期后自动清理。
const KERNEL_RANGE_CACHE_TTL = 10 * 60_000;
const KERNEL_RANGE_CACHE_MAX = 2;
interface KernelRangeCacheEntry {
    dir: any;
    name: string;
    fileHandle: any;
    ready: Promise<void>;
    readyDone: boolean;
    failed: boolean;
    size: number;
    mtimeMs: number;
    mtimeSec: number;
    lastUsed: number;
}
const kernelRangeCache = new Map<string, KernelRangeCacheEntry>();
const kernelRangePending = new Map<string, Promise<{entry: KernelRangeCacheEntry; total: number; mtimeMs: number}>>();

async function dropKernelRangeEntry(key: string, entry: KernelRangeCacheEntry): Promise<void> {
    kernelRangeCache.delete(key);
    if (!entry.readyDone || entry.failed) return;
    try {
        await entry.dir?.removeEntry(entry.name);
    } catch { /* 临时文件可能已被清理 */ }
}

async function pruneKernelRangeCache(keepKey: string, root: string, rel: string): Promise<void> {
    const now = Date.now();
    const samePathPrefix = root + "|" + rel + "|";
    for (const [k, e] of Array.from(kernelRangeCache.entries())) {
        if (k === keepKey) continue;
        if (k.startsWith(samePathPrefix) || (e.readyDone && now - e.lastUsed > KERNEL_RANGE_CACHE_TTL)) {
            await dropKernelRangeEntry(k, e);
        }
    }
    if (kernelRangeCache.size >= KERNEL_RANGE_CACHE_MAX) {
        const old = Array.from(kernelRangeCache.entries())
            .filter(([, e]) => e.readyDone)
            .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        while (kernelRangeCache.size >= KERNEL_RANGE_CACHE_MAX && old.length > 0) {
            const [k, e] = old.shift()!;
            await dropKernelRangeEntry(k, e);
        }
    }
}

async function cleanupStaleKernelRangeFiles(dir: any): Promise<void> {
    try {
        if (typeof dir?.keys !== "function") return;
        const active = new Set(Array.from(kernelRangeCache.values()).map(e => e.name));
        const staleNames: string[] = [];
        for await (const rawName of dir.keys()) {
            const name = String(rawName || "");
            if (!name.startsWith("syfe-range-") || active.has(name)) continue;
            staleNames.push(name);
        }
        for (const name of staleNames) {
            try {
                const fh = await dir.getFileHandle(name);
                const f = await fh.getFile();
                if (Date.now() - (Number(f.lastModified) || 0) > KERNEL_RANGE_CACHE_TTL) {
                    await dir.removeEntry(name);
                }
            } catch { /* 忽略单个文件清理失败 */ }
        }
    } catch { /* OPFS keys 不支持时跳过清理 */ }
}

async function kernelReadDirMeta(root: string, rel: string): Promise<{full: string; total: number; mtimeMs: number; mtimeSec: number}> {
    const full = joinPath(root, rel);
    const parent = rel.includes("/") ? joinPath(root, rel.slice(0, rel.lastIndexOf("/"))) : root;
    const name = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
    let total = 0;
    let mtimeSec = 0;
    try {
        const entries = (await readDir(parent)) as DirEntry[];
        const hit = (entries || []).find(e => e.name === name && !e.isDir);
        if (hit) {
            const sz = Number((hit as any).size);
            if (Number.isFinite(sz) && sz > 0) total = sz;
            const upd = Number((hit as any).updated);
            if (Number.isFinite(upd) && upd > 0) mtimeSec = upd;
        }
    } catch { /* 目录缓存不可用时流式读取后再取实际大小 */ }
    return {full, total, mtimeMs: mtimeSec * 1000, mtimeSec};
}

async function streamKernelFileToOpfs(entry: KernelRangeCacheEntry, full: string): Promise<void> {
    const w = window as any;
    const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
    const writer = await entry.fileHandle.createWritable({keepExistingData: false});
    try {
        const resp = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(token ? {Authorization: `Token ${token}`} : {}),
            },
            body: JSON.stringify({path: full}),
            cache: "no-store",
        });
        if (!resp.ok) {
            let detail = "";
            try {
                const txt = await resp.text();
                try {
                    const j = JSON.parse(txt);
                    detail = String(j?.msg || j?.code || txt);
                } catch {
                    detail = txt;
                }
            } catch { /* 忽略 */ }
            throw new Error(detail || `流式读取失败: HTTP ${resp.status}`);
        }
        const body: any = resp.body;
        if (body && typeof body.getReader === "function") {
            const reader = body.getReader();
            for (;;) {
                const part = await reader.read();
                if (part.done) break;
                if (part.value && part.value.byteLength) await writer.write(part.value);
            }
        } else {
            const ab = await resp.arrayBuffer();
            await writer.write(new Uint8Array(ab));
        }
        await writer.close();
    } catch (e) {
        try { await writer.abort?.(); } catch { /* 已关闭 */ }
        throw e;
    }
}

async function ensureKernelRangeEntry(root: string, rel: string): Promise<{entry: KernelRangeCacheEntry; total: number; mtimeMs: number}> {
    const meta = await kernelReadDirMeta(root, rel);
    const key = `${root}|${rel}|${meta.mtimeSec}`;
    const cached = kernelRangeCache.get(key);
    if (cached && cached.readyDone && !cached.failed) {
        cached.lastUsed = Date.now();
        return {entry: cached, total: cached.size, mtimeMs: cached.mtimeMs};
    }
    if (cached && !cached.readyDone) {
        try {
            await cached.ready;
            cached.lastUsed = Date.now();
            return {entry: cached, total: cached.size, mtimeMs: cached.mtimeMs};
        } catch (e) {
            throw e;
        }
    }
    const pending = kernelRangePending.get(key);
    if (pending) {
        try {
            const done = await pending;
            done.entry.lastUsed = Date.now();
            return done;
        } catch (e) {
            throw e;
        }
    }
    const work = (async () => {
        const storage: any = (navigator as any)?.storage;
        if (!storage?.getDirectory) throw new Error("当前环境不支持 OPFS 分片缓存");
        await pruneKernelRangeCache(key, root, rel);
        const dir = await storage.getDirectory();
        await cleanupStaleKernelRangeFiles(dir);
        const tag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const name = `syfe-range-${tag}.tmp`;
        const fileHandle = await dir.getFileHandle(name, {create: true});
        const entry: KernelRangeCacheEntry = {
            dir,
            name,
            fileHandle,
            ready: Promise.resolve(),
            readyDone: false,
            failed: false,
            size: meta.total,
            mtimeMs: meta.mtimeMs,
            mtimeSec: meta.mtimeSec,
            lastUsed: Date.now(),
        };
        kernelRangeCache.set(key, entry);
        entry.ready = (async () => {
            try {
                await streamKernelFileToOpfs(entry, meta.full);
                const f = await fileHandle.getFile();
                entry.size = f.size;
                entry.readyDone = true;
                entry.lastUsed = Date.now();
            } catch (e) {
                entry.failed = true;
                kernelRangeCache.delete(key);
                try { await dir.removeEntry(name); } catch { /* 忽略 */ }
                throw e;
            }
        })();
        try {
            await entry.ready;
            return {entry, total: entry.size, mtimeMs: entry.mtimeMs};
        } catch (e) {
            throw new Error(`分片缓存失败(${rel}): ${(e as Error)?.message || e}`);
        }
    })();
    kernelRangePending.set(key, work);
    try {
        return await work;
    } finally {
        if (kernelRangePending.get(key) === work) kernelRangePending.delete(key);
    }
}

const kernelSyncFs: SyncFs = {
    async scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>, onScan?: (dir: string, files: number) => void, opts?: SyncScanOptions): Promise<Record<string, FileMeta>> {
        throwIfLanScanAborted(opts?.signal);
        try {
            await readDir(root);
        } catch (e) {
            // 首轮同步时镜像目录还不存在是正常情况（桌面端第一次推送到手机），
            // 此时应视为空目录，由写入时逐级建父目录；只有「父目录读不到/路径本身有问题」
            // 才是真的配置错误。父目录能列出但没有这个子目录 = 空目录。
            // 镜像目录往往是多级新建的（/external/sync/E/HOME/...），上层可能整条都还不存在，
            // 所以逐级向上找第一个能列出的祖先：该祖先里没有下一级目录 = 这条路径还没建。
            let anchor = root;
            let parentListed = false;
            for (let i = 0; i < 12; i++) {
                const parent = dirname(anchor);
                if (!parent || parent === anchor) {
                    break;
                }
                try {
                    const siblings = await readDir(parent);
                    parentListed = !siblings.some(it => (it.name || "") === basename(anchor));
                    break;
                } catch {
                    anchor = parent;
                }
            }
            if (!parentListed) {
                throw new Error(`本地同步目录不存在或无法读取：「${root}」（移动端请确认 /data/... 路径）`);
            }
            // 已有基线（hints 非空）但根目录不见了：不能当成「首次同步的空目录」返回空清单，
            // 否则会被对端/本机按“全部已删除”传播删除；上报根扫描失败（参考 Syncthing 文件夹缺失错误）。
            if (hints && Object.keys(hints).length > 0) {
                opts?.onScanError?.("", `同步根目录不存在或无法读取：「${root}」`);
            }
            return {};
        }
        const out: Record<string, FileMeta> = {};
        let count = 0;
        markAgentScan({running: true, dir: "", files: 0, startedAt: Date.now()});
        // 本地目录读取限并发:移动端内核 API 每次都要走一次 HTTP,
        // 串行递归在几千个目录上会非常慢;8 路并发更适合大目录树扫描。
        const DIR_CONCURRENCY = 8;
        let activeDirs = 0;
        const dirWaiters: Array<() => void> = [];
        const withDirSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
            if (activeDirs >= DIR_CONCURRENCY) {
                await new Promise<void>(resolve => dirWaiters.push(resolve));
            }
            activeDirs++;
            try {
                return await fn();
            } finally {
                activeDirs--;
                dirWaiters.shift()?.();
            }
        };
        const walk = async (dir: string, rel: string): Promise<void> => {
            throwIfLanScanAborted(opts?.signal);
            if (count >= MAX_SCAN_FILES) return;
            onScan?.(rel || "/", count);
            // 对端可以轮询到这个状态,从而显示「对端正在扫哪个目录、已经多少个文件」
            markAgentScan({dir: rel || "/", files: count});
            throwIfLanScanAborted(opts?.signal);
            let entries: DirEntry[];
            try {
                entries = (await withDirSlot(() => readDir(dir))) as DirEntry[];
            } catch (e) {
                if (rel) opts?.onScanError?.(rel, `读取目录失败: ${(e as Error)?.message || e}`);
                return;
            }
            throwIfLanScanAborted(opts?.signal);
            const childDirs: Promise<void>[] = [];
            for (const e of entries || []) {
                throwIfLanScanAborted(opts?.signal);
                if ((e as any).isSymlink) continue;
                // 分片传输的中间文件(.lansync-part-*/.lansync-upload-*)永远不同步
                if (e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
                const childRel = rel ? rel + "/" + e.name : e.name;
                if (isLanSyncInternalRel(childRel)) continue;
                if (allow && !allow(e.isDir ? childRel + "/" : childRel)) continue;
                if (e.isDir) {
                    childDirs.push(walk(joinPath(dir, e.name), childRel));
                    continue;
                }
                count++;
                const updated = Number((e as any).updated);
                let meta: FileMeta = {
                    // 内核 readDir 不带 size → 显式记成「未知」,绝不拿 0 冒充真实体积
                    size: sizeKnown(Number(e.size)) ? Number(e.size) : SIZE_UNKNOWN,
                    mtimeMs: Number.isFinite(updated) && updated > 0 ? updated * 1000 : 0,
                };
                // 移动端 putFile 后 readDir 可能短暂返回 0 字节(目录缓存未刷新)。
                // 但内核 readDir 本身不带 size,若对每个文件都回读一次,
                // 上千文件会把扫描拖到几分钟(agent 隧道 4 分钟就超时)。
                // 因此只在「基线里这个文件原本非空」时才回读校正体积,
                // 其余保持 SIZE_UNKNOWN,后续比较按 mtime 走。
                const hint = hints?.[childRel];
                // 只为中小文件回读校正体积(避免手机内核 readDir 缓存返回 0 影响比较);
                // 超过 32MB 的文件绝不 readBinaryFile 整读探测,靠 mtime 比较即可,
                // 否则每次扫描都会把几百 MB/GB 的文件整份读进手机内存。
                // 关键提速:如果 mtime 与基线一致,文件没改过,直接用基线里的体积,绝不再整读探测。
                if (meta.size === SIZE_UNKNOWN && hint && hint.size > 0) {
                    const unchanged = hint.mtimeMs > 0 && meta.mtimeMs > 0 && Math.abs(meta.mtimeMs - hint.mtimeMs) <= 2000;
                    if (unchanged) {
                        meta = {...meta, size: hint.size};
                    } else if (hint.size <= 32 * 1024 * 1024) {
                        try {
                            const probed = new Uint8Array(await readBinaryFile(joinPath(root, childRel)));
                            meta = {...meta, size: probed.length};
                        } catch { /* 读失败,保持未知 */ }
                    }
                }
                out[childRel] = meta;
            }
            if (childDirs.length > 0) await Promise.all(childDirs);
        };
        try {
            await walk(root, "");
        } finally {
            // 取消/异常也必须复位扫描状态，否则对端轮询 /scan-state 会一直显示「正在扫描」。
            markAgentScan({running: false, dir: "", files: Object.keys(out).length});
        }

        // 扫描阶段不再无差别读取每个小文件:只有“基线里有哈希、但当前
        // size/mtime 变了”的文件才需要重算哈希确认内容是否真的变了。
        // 首轮同步(没有基线)一律不算哈希:手机端每算一个都要 readBinaryFile 走一次
        // 内核 HTTP,1350 个文件能把列举拖到 4 分钟以上(agent 隧道直接超时);
        // 只靠 size/mtime 足够判断是否需要推送。
        const hashJobs = Object.entries(out).filter(([rel, m]) => {
            if (m.size > HASH_MAX_BYTES) return false;
            if (!hints) return false;
            const hint = hints[rel];
            if (!hint || !hint.hash) return false;
            return !(hint.size === m.size && hint.mtimeMs > 0 && hint.mtimeMs === m.mtimeMs);
        });
        let hashCursor = 0;
        const hashWorkers = Array.from({length: Math.min(6, hashJobs.length)}, async () => {
            while (true) {
                throwIfLanScanAborted(opts?.signal);
                const i = hashCursor++;
                if (i >= hashJobs.length) return;
                const [rel, meta] = hashJobs[i];
                const key = hashKey(root, rel, meta.size, meta.mtimeMs);
                let hash = cachedHash(key);
                if (!hash) {
                    try {
                        const buf = new Uint8Array(await readBinaryFile(joinPath(root, rel)));
                        if (buf.length === meta.size) {
                            const h = await sha256Hex(buf);
                            if (h) hash = rememberHash(key, h);
                        }
                    } catch { /* 读失败回退 size+mtime */ }
                }
                if (hash) out[rel] = {...meta, hash};
            }
        });
        await Promise.all(hashWorkers);
        return out;
    },
    async read(root: string, rel: string): Promise<{dataBase64: string; size: number}> {
        const buf = new Uint8Array(await readBinaryFile(joinPath(root, rel)));
        return {dataBase64: bytesToBase64(buf), size: buf.length};
    },
    async readRange(root: string, rel: string, offset: number, length: number): Promise<{dataBase64: string; size: number; total: number; mtimeMs?: number}> {
        const {entry} = await ensureKernelRangeEntry(root, rel);
        const f = await entry.fileHandle.getFile();
        const total = f.size;
        const {start, end, length: len} = clampLanSyncRangeWindow(offset, length, total);
        entry.lastUsed = Date.now();
        if (len <= 0) return {dataBase64: "", size: 0, total, mtimeMs: entry.mtimeMs || 0};
        const ab = await f.slice(start, end).arrayBuffer();
        const bytes = new Uint8Array(ab);
        return {dataBase64: bytesToBase64(bytes), size: bytes.length, total, mtimeMs: entry.mtimeMs || 0};
    },
    async write(root: string, rel: string, dataBase64: string, mtimeMs: number): Promise<void> {
        await kernelEnsureDirs(root, rel);
        await kernelPutFileCompat(root, rel, new Blob([base64ToBytes(dataBase64)]), mtimeMs, 60000);
    },
    // 分块接收的收尾:直接把已组装好的字节交给内核,跳过 base64 中转
    async writeBytes(root: string, rel: string, data: Uint8Array, mtimeMs: number): Promise<void> {
        await kernelEnsureDirs(root, rel);
        await kernelPutFileCompat(root, rel, new Blob([data as any]), mtimeMs, data.length > 16 * 1024 * 1024 ? 900000 : 60000);
    },
    async writeBlob(root: string, rel: string, blob: Blob, mtimeMs: number): Promise<void> {
        await kernelEnsureDirs(root, rel);
        const sizeMB = Math.max(1, Math.ceil(blob.size / 1048576));
        // 大文件交给内核 multipart 时可能是磁盘 Blob 流式上传,给足超时(约每分钟 40MB + 基础 5 分钟)
        const timeout = Math.max(900000, 300000 + sizeMB * 1500);
        await kernelPutFileCompat(root, rel, blob, mtimeMs, Math.min(timeout, 2 * 60 * 60_000));
    },
    async stat(root: string, rel: string): Promise<FileMeta | null> {
        try {
            const parent = rel.includes("/") ? joinPath(root, rel.slice(0, rel.lastIndexOf("/"))) : root;
            const name = rel.includes("/") ? rel.slice(rel.lastIndexOf("/") + 1) : rel;
            const entries = (await readDir(parent)) as DirEntry[];
            const hit = (entries || []).find(e => e.name === name && !e.isDir);
            const full = joinPath(root, rel);
            // putFile 刚写完时 readDir 可能是旧目录缓存:命中 0 字节或完全没命中,
            // 用 readBinaryFile 回读一次真实长度,避免把刚落盘的文件判成写入失败。
            if (!hit || (Number(hit.size) || 0) === 0) {
                try {
                    const buf = new Uint8Array(await readBinaryFile(full));
                    if (!hit || buf.length > 0) {
                        const updated = Number((hit as any)?.updated);
                        return {
                            size: buf.length,
                            mtimeMs: Number.isFinite(updated) && updated > 0 ? updated * 1000 : Math.floor(Date.now() / 1000) * 1000,
                        };
                    }
                } catch { /* 真 0 字节或读失败,继续按 readDir 结果 */ }
            }
            if (!hit) return null;
            const updated = Number((hit as any).updated);
            return {
                size: Number(hit.size) || 0,
                mtimeMs: Number.isFinite(updated) && updated > 0 ? updated * 1000 : 0,
            };
        } catch {
            return null;
        }
    },
    async remove(root: string, rel: string): Promise<void> {
        // 与桌面端同口径:同步删除进插件回收站(移动端本来也只有内核 API,天然走插件回收站)
        const full = joinPath(root, rel);
        let isDir = false;
        if (isSharedStoragePath(full)) {
            try { isDir = !!(await sharedStat(full))?.isDir; } catch { /* 按文件处理 */ }
        } else {
            try {
                await readDir(full);
                isDir = true;
            } catch { /* 不是目录,按文件处理 */ }
        }
        await deleteToTrash(full, isDir, {forcePluginTrash: true});
    },
    async rename(root: string, fromRel: string, toRel: string): Promise<void> {
        if (fromRel === toRel) return;
        await kernelEnsureDirs(root, toRel);
        const fromFull = joinPath(root, fromRel);
        const toFull = joinPath(root, toRel);
        const first = await kernelRenamePath(fromFull, toFull);
        if (first.code === 0) return;
        // 内核 renameFile 在部分场景（仅大小写重命名等）会失败:经同目录临时名两步重命名
        const tmpFull = `${toFull}.lansync-part-rename-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        const step1 = await kernelRenamePath(fromFull, tmpFull);
        if (step1.code !== 0) throw new Error(`重命名失败: ${first.msg || step1.msg}`);
        const step2 = await kernelRenamePath(tmpFull, toFull);
        if (step2.code !== 0) {
            try { await kernelRenamePath(tmpFull, fromFull); } catch { /* 回滚失败保留原错误 */ }
            throw new Error(`重命名失败: ${step2.msg}`);
        }
    },
};

// ===== 共享文件夹后端(Android 共享存储:shared://...) =====
// 移动端把同步数据落到公共目录(如 shared://Download/SiYuan):文件经 JSAndroid 桥接读写,
// 分块传输 + 断点续传与原生后端一致,其它 App / 电脑(模拟器共享目录)也能直接看到。
async function sharedEnsureParentDirs(vRoot: string, rel: string): Promise<void> {
    const segs = rel.split("/").slice(0, -1).filter(Boolean);
    let cur = "";
    for (const seg of segs) {
        cur = cur ? `${cur}/${seg}` : seg;
        try { await sharedMkdir(joinPath(vRoot, cur)); } catch { /* 已存在或并发创建 */ }
    }
}
function sharedPartRelPath(rel: string, total: number, mtimeMs: number): string {
    return rel + `.lansync-part-${total}-${Math.round(mtimeMs || 0)}`;
}

const sharedSyncFs: SyncFs = {
    async scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>, onScan?: (dir: string, files: number) => void, opts?: SyncScanOptions): Promise<Record<string, FileMeta>> {
        throwIfLanScanAborted(opts?.signal);
        try {
            await sharedListDir(root);
        } catch (e) {
            // 首次同步前目录可能还不存在:向上找第一个能列出的祖先,祖先里没有下一级 = 尚未创建,视为空目录
            let anchor = root;
            let parentListed = false;
            for (let i = 0; i < 12; i++) {
                const parent = sharedStorageParent(anchor);
                if (!parent || parent === anchor) break;
                try {
                    const siblings = await sharedListDir(parent);
                    parentListed = !siblings.some(it => (it.name || "") === basename(anchor));
                    break;
                } catch {
                    anchor = parent;
                }
            }
            if (!parentListed) {
                throw new Error(`本地同步目录不存在或无法读取：「${root}」${(e as Error)?.message ? `（${(e as Error).message}）` : ""}`);
            }
            if (hints && Object.keys(hints).length > 0) {
                opts?.onScanError?.("", `同步根目录不存在或无法读取：「${root}」`);
            }
            return {};
        }
        const out: Record<string, FileMeta> = {};
        let count = 0;
        markAgentScan({running: true, dir: "", files: 0, startedAt: Date.now()});
        // 共享目录读取走 Android 桥接,单次较慢;目录遍历同样改为多路并发。
        const SHARED_DIR_CONCURRENCY = 6;
        let activeSharedDirs = 0;
        const sharedDirWaiters: Array<() => void> = [];
        const withSharedDirSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
            if (activeSharedDirs >= SHARED_DIR_CONCURRENCY) {
                await new Promise<void>(resolve => sharedDirWaiters.push(resolve));
            }
            activeSharedDirs++;
            try {
                return await fn();
            } finally {
                activeSharedDirs--;
                sharedDirWaiters.shift()?.();
            }
        };
        const walk = async (dir: string, rel: string): Promise<void> => {
            throwIfLanScanAborted(opts?.signal);
            if (count >= MAX_SCAN_FILES) return;
            onScan?.(rel || "/", count);
            markAgentScan({dir: rel || "/", files: count});
            throwIfLanScanAborted(opts?.signal);
            let entries: DirEntry[] = [];
            let truncated = false;
            try {
                const listed = await withSharedDirSlot(() => sharedListDirDetailed(dir));
                entries = listed.entries;
                truncated = listed.truncated;
            } catch (e) {
                if (rel) opts?.onScanError?.(rel, `读取目录失败: ${(e as Error)?.message || e}`);
                return;
            }
            throwIfLanScanAborted(opts?.signal);
            // Android 共享目录桥接单次最多返回 2000 项并标 truncated:若忽略该标记,
            // 大目录(如 Logseq/assets 9000+ 图)后半段会被静默漏掉,同步端把它们误判成
            // 「对端已删除」写入忽略标记;这里用基线里已知的路径逐个 stat 补齐,确保不漏文件。
            if (truncated && hints) {
                const known = new Set(entries.map(e => e.name));
                const prefix = rel ? rel + "/" : "";
                const extraDirs = new Map<string, DirEntry>();
                const leafNames: string[] = [];
                for (const hrel of Object.keys(hints)) {
                    if (!hrel.startsWith(prefix)) continue;
                    const rest = hrel.slice(prefix.length);
                    if (!rest) continue;
                    const slash = rest.indexOf("/");
                    const name = slash < 0 ? rest : rest.slice(0, slash);
                    if (!name || known.has(name)) continue;
                    if (slash >= 0) {
                        if (!extraDirs.has(name)) extraDirs.set(name, {name, isDir: true, size: 0, updated: "0"});
                    } else {
                        leafNames.push(name);
                    }
                }
                for (const d of extraDirs.values()) entries.push(d);
                let leafCursor = 0;
                const statWorkers = Array.from({length: Math.min(8, leafNames.length)}, async () => {
                    while (leafCursor < leafNames.length) {
                        throwIfLanScanAborted(opts?.signal);
                        const name = leafNames[leafCursor++];
                        try {
                            const st = await sharedStat(joinPath(dir, name));
                            if (!st?.exists || st.isDir) continue;
                            const updated = Math.floor((st.mtimeMs || 0) / 1000);
                            entries.push({name, isDir: false, size: st.size, updated: String(updated > 0 ? updated : 0)});
                        } catch { /* 单文件 stat 失败按不存在处理 */ }
                    }
                });
                await Promise.all(statWorkers);
            }
            const childDirs: Promise<void>[] = [];
            for (const e of entries || []) {
                throwIfLanScanAborted(opts?.signal);
                if (e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
                const childRel = rel ? rel + "/" + e.name : e.name;
                if (isLanSyncInternalRel(childRel)) continue;
                if (allow && !allow(e.isDir ? childRel + "/" : childRel)) continue;
                if (e.isDir) {
                    childDirs.push(walk(joinPath(dir, e.name), childRel));
                    continue;
                }
                count++;
                const updated = Number((e as any).updated);
                out[childRel] = {
                    size: sizeKnown(Number(e.size)) ? Number(e.size) : SIZE_UNKNOWN,
                    mtimeMs: Number.isFinite(updated) && updated > 0 ? updated * 1000 : 0,
                };
            }
            if (childDirs.length > 0) await Promise.all(childDirs);
        };
        try {
            await walk(root, "");
        } finally {
            // 取消/异常同样复位扫描状态，避免对端一直看到「正在扫描」。
            markAgentScan({running: false, dir: "", files: Object.keys(out).length});
        }
        // 与内核后端同口径:只对「基线里有哈希、当前 size/mtime 变了」的小文件重算哈希
        const hashJobs = Object.entries(out).filter(([rel, m]) => {
            if (m.size > HASH_MAX_BYTES || !hints) return false;
            const hint = hints[rel];
            if (!hint || !hint.hash) return false;
            return !(hint.size === m.size && hint.mtimeMs > 0 && hint.mtimeMs === m.mtimeMs);
        });
        let sharedHashCursor = 0;
        const sharedHashWorkers = Array.from({length: Math.min(4, hashJobs.length)}, async () => {
            while (true) {
                throwIfLanScanAborted(opts?.signal);
                const i = sharedHashCursor++;
                if (i >= hashJobs.length) return;
                const [rel, meta] = hashJobs[i];
                try {
                    const buf = new Uint8Array(await sharedReadBinaryFile(joinPath(root, rel)));
                    if (buf.length === meta.size) {
                        const hash = await sha256Hex(buf);
                        if (hash) out[rel] = {...meta, hash};
                    }
                } catch { /* 单文件读失败:回退 size+mtime */ }
            }
        });
        await Promise.all(sharedHashWorkers);
        return out;
    },
    async read(root: string, rel: string): Promise<{dataBase64: string; size: number}> {
        const buf = new Uint8Array(await sharedReadBinaryFile(joinPath(root, rel)));
        return {dataBase64: bytesToBase64(buf), size: buf.length};
    },
    async write(root: string, rel: string, dataBase64: string, mtimeMs: number): Promise<void> {
        await sharedWriteBinaryFile(joinPath(root, rel), decodeBase64(dataBase64), mtimeMs);
    },
    async writeBytes(root: string, rel: string, data: Uint8Array, mtimeMs: number): Promise<void> {
        await sharedWriteBinaryFile(joinPath(root, rel), data, mtimeMs);
    },
    async writeBlob(root: string, rel: string, blob: Blob, mtimeMs: number): Promise<void> {
        const buf = new Uint8Array(await blob.arrayBuffer());
        await sharedWriteBinaryFile(joinPath(root, rel), buf, mtimeMs);
    },
    async stat(root: string, rel: string): Promise<FileMeta | null> {
        try {
            const st = await sharedStat(joinPath(root, rel));
            if (!st || !st.exists || st.isDir) return null;
            return {
                size: st.size,
                mtimeMs: st.mtimeMs > 0 ? st.mtimeMs : Math.floor(Date.now() / 1000) * 1000,
            };
        } catch {
            return null;
        }
    },
    async remove(root: string, rel: string): Promise<void> {
        const full = joinPath(root, rel);
        let isDir = false;
        try {
            const st = await sharedStat(full);
            isDir = !!st?.isDir;
        } catch { /* 按文件处理 */ }
        await deleteToTrash(full, isDir, {forcePluginTrash: true});
    },
    async rename(root: string, fromRel: string, toRel: string): Promise<void> {
        if (fromRel === toRel) return;
        await sharedEnsureParentDirs(root, toRel);
        const fromFull = joinPath(root, fromRel);
        const toFull = joinPath(root, toRel);
        try {
            const cur = await sharedStat(toFull);
            if (cur?.exists) throw new Error(`目标已存在，跳过重命名: ${toRel}`);
        } catch (e: any) {
            if (!/目标已存在/.test(String(e?.message || e))) { /* 目标不存在时 stat 可能抛错,继续重命名 */ }
            else throw e;
        }
        await sharedRename(fromFull, toFull);
    },
    async readRangeBytes(root: string, rel: string, offset: number, length: number): Promise<{bytes: Uint8Array; size: number; total: number}> {
        const {bytes, total} = await sharedReadRange(joinPath(root, rel), offset, length);
        return {bytes, size: bytes.length, total};
    },
    async readRange(root: string, rel: string, offset: number, length: number): Promise<{dataBase64: string; size: number; total: number}> {
        // 零长度请求不发起分片读取，仅用 stat 返回真实总大小（避免 sharedReadRange 在 0 字节循环时把 total 误报为 0）。
        if (!(Number(length) > 0)) {
            let total = 0;
            try {
                const st = await sharedStat(joinPath(root, rel));
                if (st && st.exists && !st.isDir) total = Math.max(0, Number(st.size) || 0);
            } catch { /* stat 失败按 0 返回 */ }
            return {dataBase64: "", size: 0, total};
        }
        const {bytes, total} = await sharedReadRange(joinPath(root, rel), offset, length);
        return {dataBase64: bytesToBase64(bytes), size: bytes.length, total};
    },
    async partSize(root: string, rel: string, total: number, mtimeMs: number): Promise<number> {
        try {
            const st = await sharedStat(joinPath(root, sharedPartRelPath(rel, total, mtimeMs)));
            if (!st || !st.exists || st.isDir) return 0;
            return st.size;
        } catch {
            return 0;
        }
    },
    async appendPartBytes(root: string, rel: string, bytes: Uint8Array, offset: number, total: number, mtimeMs: number): Promise<number> {
        const partVPath = joinPath(root, sharedPartRelPath(rel, total, mtimeMs));
        return await sharedWriteRange(partVPath, offset, bytes, 0);
    },
    async appendPart(root: string, rel: string, dataBase64: string, offset: number, total: number, mtimeMs: number): Promise<number> {
        const partVPath = joinPath(root, sharedPartRelPath(rel, total, mtimeMs));
        return await sharedWriteRange(partVPath, offset, decodeBase64(dataBase64), 0);
    },
    async commitPart(root: string, rel: string, total: number, mtimeMs: number): Promise<FileMeta> {
        const full = joinPath(root, rel);
        const partRel = sharedPartRelPath(rel, total, mtimeMs);
        const partVPath = joinPath(root, partRel);
        // 目标已存在先删掉(桥接 rename 不覆盖已有目标)
        try {
            const cur = await sharedStat(full);
            if (cur?.exists) await sharedRemove(full);
        } catch { /* 目标不存在 */ }
        try {
            await sharedRename(partVPath, full);
        } catch (e) {
            // 断点文件不存在等:给出更明确的错误
            throw new Error(`完成分片写入失败 ${rel}: ${(e as Error)?.message || e}`);
        }
        // 清理同目标的历史断点(源文件改过导致 total/mtime 变了,旧断点已无意义)
        try {
            const parent = sharedStorageParent(full);
            const baseName = basename(full) + ".lansync-part-";
            const entries = await sharedListDir(parent);
            for (const e of entries) {
                if (e.name.startsWith(baseName) && e.name !== basename(partVPath)) {
                    try {
                        await sharedRemove(joinPath(parent, e.name));
                    } catch { /* 忽略单个清理失败 */ }
                }
            }
        } catch { /* 清理失败不影响同步 */ }
        const st = await sharedStat(full);
        if (!st || !st.exists) throw new Error(`写入后读取状态失败: ${rel}`);
        return {size: st.size, mtimeMs: st.mtimeMs > 0 ? st.mtimeMs : (mtimeMs || Date.now())};
    },
    async dropPart(root: string, rel: string, total: number, mtimeMs: number): Promise<void> {
        try {
            const partVPath = joinPath(root, sharedPartRelPath(rel, total, mtimeMs));
            const st = await sharedStat(partVPath);
            if (st?.exists) await sharedRemove(partVPath);
        } catch { /* 忽略 */ }
    },
};

// 选后端:共享文件夹路径走 Android 共享存储桥接;桌面端优先原生(任意路径);
// 移动端其余情况强制内核后端且要求工作空间内核路径(OneDrive 同步等外部引擎复用)。
// task 上可能按平台存了两份目录,这里统一按本机平台取。
export function pickSyncFs(task: PlatformScopedRoot): {fs: SyncFs; root: string} {
    const root = deviceLocalRoot(task);
    if (isSharedStoragePath(root)) {
        return {fs: sharedSyncFs, root: normalizeSharedStorageVPath(root)};
    }
    if (isNativeFsAvailable() && !isMobileFrontend()) {
        return {fs: nativeSyncFs, root: resolveRootAbs(root)};
    }
    if (isKernelPath(root)) {
        return {fs: kernelSyncFs, root};
    }
    throw new Error("移动端同步目录必须是工作空间内的内核路径(以 / 开头,如 /data/xxx 或 /external)或共享文件夹路径(如 shared://Download/SiYuan)");
}

// ===== 基线快照(跨窗口共享,存插件存储) =====
//
// 逐文件 checkpoint:每处理完一个条目就更新内存基线并节流落盘(800ms),
// 而不是整轮结束才写。中途崩溃/关窗时,已推送成功的文件不会在下一轮被
// 误判成"两侧都改"而反复冲突。

export interface LanSyncBaselineEntry {
    size: number;
    localMtime: number;
    remoteSize: number;
    remoteMtime: number;
    /** 上次同步时两侧各自的内容哈希(缺失=该侧回退 size+mtime 判定) */
    localHash?: string;
    remoteHash?: string;
    /** 上次同步时两侧各自的 POSIX 权限位 0o777（缺失=旧基线/Windows/移动端，不参与变更判定） */
    localPermissions?: number;
    remotePermissions?: number;
}

type BaselineEntry = LanSyncBaselineEntry;
type BaselineStore = Record<string, Record<string, BaselineEntry>>; // taskId → rel → entry
const BASELINE_KEY = "lan-sync-baseline.json";
const BASELINE_SCOPE_KEY = "lan-sync-baseline-scope.json";

let baselineCache: BaselineStore | null = null;
let baselineScopeCache: Record<string, {localRoot: string; remoteIdentity: string}> | null = null;

function normBaselineScope(value: string): string {
    return String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

/** 局域网任务的远端身份:同一共享根换网络/换地址后仍应视为同一个远端。 */
export function lanRemoteIdentity(task: {remoteRootId?: string}): string {
    return normBaselineScope(String(task?.remoteRootId || ""));
}

/**
 * 旧版基线把 remoteUrl 拼进了 identity(形如 `http://192.168.1.5:39199|lan-xxx`),
 * 换 IP 就会触发基线重置、自动同步被“首轮需先生成计划”拦住。
 * 这里兼容旧格式:只要 `|` 后面的共享根相同,就仍视为同一个远端,并在下次同步时迁移为新格式。
 */
function sameBaselineRemoteIdentity(a: string, b: string): boolean {
    const x = normBaselineScope(a);
    const y = normBaselineScope(b);
    if (x === y) return true;
    const legacyRoot = (v: string): string => {
        if (v.includes("://") === false && !/^[^|/\s]+:\d+\|/.test(v)) return "";
        const m = /^(?:https?:\/\/)?[^|\s]+\|(.+)$/.exec(v);
        return m ? normBaselineScope(m[1]) : "";
    };
    if (!x.includes("|") && legacyRoot(y) === x) return true;
    if (!y.includes("|") && legacyRoot(x) === y) return true;
    return false;
}

async function loadBaselineScopes(plugin: Plugin): Promise<Record<string, {localRoot: string; remoteIdentity: string}>> {
    const cache = baselineScopeCache;
    if (cache) return cache;
    try {
        const data = await loadLocalStateJsonMigrated<Record<string, {localRoot: string; remoteIdentity: string}>>(plugin, BASELINE_SCOPE_KEY);
        const loaded = data && typeof data === "object" ? data : {};
        baselineScopeCache = loaded;
        return loaded;
    } catch {
        const empty = {};
        baselineScopeCache = empty;
        return empty;
    }
}

async function saveBaselineScopes(plugin: Plugin): Promise<void> {
    if (!baselineScopeCache) return;
    try {
        await saveLocalStateJson(BASELINE_SCOPE_KEY, JSON.parse(JSON.stringify(baselineScopeCache)));
    } catch (e) {
        console.error("[siyuan-file-editor] 保存同步基线范围失败:", e);
    }
}

/** 清空某任务的基线；用于用户手动重建基线，或本端/远端根变化后自动重置。 */
export async function clearSyncBaseline(plugin: Plugin, taskId: string): Promise<void> {
    const all = await loadBaseline(plugin);
    if (all[taskId]) {
        delete all[taskId];
        await flushBaseline(plugin);
    }
    const scopes = await loadBaselineScopes(plugin);
    if (scopes[taskId]) {
        delete scopes[taskId];
        await saveBaselineScopes(plugin);
    }
}

/** 重置全部同步基线（参考 Syncthing Android“重置数据库”）：只清基线/范围记录，不删除任何用户文件，下次同步重新比对建基线。 */
export async function resetAllLanSyncBaselines(plugin: Plugin): Promise<{tasks: number; entries: number}> {
    const all = await loadBaseline(plugin);
    const scopes = await loadBaselineScopes(plugin);
    const ids = new Set([...Object.keys(all), ...Object.keys(scopes)]);
    let tasks = 0;
    let entries = 0;
    for (const id of ids) {
        const n = Object.keys(all[id] || {}).length;
        if (n > 0 || !!scopes[id]) {
            tasks++;
            entries += n;
        }
        if (all[id]) delete all[id];
        if (scopes[id]) delete scopes[id];
    }
    await flushBaseline(plugin);
    await saveBaselineScopes(plugin);
    return {tasks, entries};
}

export interface LanSyncImportBaselineResetResult {
    checked: number;
    resetTaskIds: string[];
}

/**
 * 0.6.617：导入配置备份后检查任务本端同步目录与文件夹标记，缺失/无效时重置该任务同步基线
 * （参考 Syncthing Android b9618ac6 导入配置后清理无效路径/缺失标记的数据库）。
 * 只清该任务的基线与范围记录，不删除任何用户文件，也不创建标记或修改标记保护记录。
 * 仅检查本机原生文件系统目录；共享存储路径不参与标记保护，直接跳过。
 */
export async function resetLanSyncBaselinesForImportedTasks(plugin: Plugin, tasks: LanSyncTask[]): Promise<LanSyncImportBaselineResetResult> {
    const out: LanSyncImportBaselineResetResult = {checked: 0, resetTaskIds: []};
    let nreq: any;
    try {
        nreq = reqNode();
    } catch {
        return out;
    }
    if (!nreq) return out;
    const fs = nreq("fs");
    const pathMod = nreq("path");
    const seen = new Set<string>();
    for (const task of Array.isArray(tasks) ? tasks : []) {
        if (!task || typeof task !== "object") continue;
        const taskId = String((task as any).id || "").trim();
        if (!taskId || seen.has(taskId)) continue;
        seen.add(taskId);
        out.checked++;
        let invalidReason = "";
        let rootAbs = "";
        let markerName = "";
        try {
            const rootRaw = String(deviceLocalRoot(task as any) || "").trim();
            if (!rootRaw || isSharedStoragePath(rootRaw)) {
                if (!rootRaw) invalidReason = "未配置本端同步目录";
            } else {
                rootAbs = resolveRootAbs(rootRaw);
                let st: any = null;
                try {
                    st = fs.statSync(rootAbs);
                } catch {
                    st = null;
                }
                if (!st) {
                    invalidReason = "本端同步目录不存在";
                } else if (!st.isDirectory()) {
                    invalidReason = "本端同步目录不是文件夹";
                } else {
                    try {
                        markerName = resolveFolderMarkerName(task as any);
                    } catch {
                        invalidReason = "文件夹标记名无效";
                    }
                    if (!invalidReason) {
                        const markerAbs = pathMod.join(rootAbs, markerName);
                        let hasMarker = false;
                        try {
                            hasMarker = fs.statSync(markerAbs).isDirectory();
                        } catch { /* 标记不存在 */ }
                        if (!hasMarker) invalidReason = `文件夹标记缺失（${markerName}）`;
                    }
                }
            }
        } catch (e) {
            invalidReason = String((e as Error)?.message || e);
        }
        if (!invalidReason) continue;
        try {
            await clearSyncBaseline(plugin, taskId);
            out.resetTaskIds.push(taskId);
            recordLanVerbose("fs", "导入配置后任务本端目录或文件夹标记异常，已重置同步基线", {taskId, root: rootAbs, markerName, reason: invalidReason});
        } catch (e) {
            recordLanVerbose("fs", "导入配置后重置同步基线失败", {taskId, reason: String((e as Error)?.message || e)});
        }
    }
    return out;
}

/** 0.6.617 自检：导入配置后仅对本端目录缺失、标记缺失/无效或未配置本端目录的任务重置基线，有效任务保持不变。 */
export async function lanSyncImportReset0617ForTest(plugin: Plugin): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    let nreq: any;
    try {
        nreq = reqNode();
    } catch (e) {
        return {ok: true, skipped: true, platform: "mobile", checks: [], reason: String((e as Error)?.message || e)};
    }
    if (!nreq) return {ok: true, skipped: true, platform: "mobile", checks: []};
    const f = nreq("fs");
    const pathMod = nreq("path");
    const os = nreq("os");
    const tag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const ids = {
        valid: `probe-0617-valid-${tag}`,
        customValid: `probe-0617-custom-${tag}`,
        missingRoot: `probe-0617-missing-root-${tag}`,
        missingMarker: `probe-0617-missing-marker-${tag}`,
        invalidMarker: `probe-0617-invalid-marker-${tag}`,
        emptyRoot: `probe-0617-empty-root-${tag}`,
    };
    const tmp = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-import-reset-0617-"));
    let result: LanSyncImportBaselineResetResult = {checked: 0, resetTaskIds: []};
    try {
        const validRoot = pathMod.join(tmp, "valid");
        const customRoot = pathMod.join(tmp, "custom");
        const markerRoot = pathMod.join(tmp, "marker");
        const missingRoot = pathMod.join(tmp, "missing");
        f.mkdirSync(pathMod.join(validRoot, ".stfolder"), {recursive: true});
        f.mkdirSync(pathMod.join(customRoot, ".marker0617"), {recursive: true});
        f.mkdirSync(markerRoot, {recursive: true});
        const tasks: any[] = [
            {id: ids.valid, name: "valid", localRootDesktop: validRoot, remoteUrl: "http://127.0.0.1:1"},
            {id: ids.customValid, name: "custom", localRootDesktop: customRoot, markerName: ".marker0617", remoteUrl: "http://127.0.0.1:1"},
            {id: ids.missingRoot, name: "missing-root", localRootDesktop: missingRoot, remoteUrl: "http://127.0.0.1:1"},
            {id: ids.missingMarker, name: "missing-marker", localRootDesktop: markerRoot, remoteUrl: "http://127.0.0.1:1"},
            {id: ids.invalidMarker, name: "invalid-marker", localRootDesktop: validRoot, markerName: "../escape", remoteUrl: "http://127.0.0.1:1"},
            {id: ids.emptyRoot, name: "empty-root", localRootDesktop: "", localRootMobile: "", localRoot: "", remoteUrl: "http://127.0.0.1:1"},
        ];
        const roots: Record<string, string> = {
            [ids.valid]: validRoot,
            [ids.customValid]: customRoot,
            [ids.missingRoot]: missingRoot,
            [ids.missingMarker]: markerRoot,
            [ids.invalidMarker]: validRoot,
            [ids.emptyRoot]: "",
        };
        const scopes = await loadBaselineScopes(plugin);
        for (const id of Object.values(ids)) {
            await seedLanSyncBaselineForTest(plugin, id, {"a.md": {size: 1, localMtime: 1, remoteSize: 1, remoteMtime: 1}});
            scopes[id] = {localRoot: normBaselineScope(roots[id]), remoteIdentity: "peer|root"};
        }
        await saveBaselineScopes(plugin);
        result = await resetLanSyncBaselinesForImportedTasks(plugin, tasks as any);
        const resetSet = new Set(result.resetTaskIds);
        add("checked_all_tasks", result.checked === tasks.length && result.resetTaskIds.length === 4, {checked: result.checked, reset: result.resetTaskIds});
        add("reset_missing_root", resetSet.has(ids.missingRoot));
        add("reset_missing_marker", resetSet.has(ids.missingMarker));
        add("reset_invalid_marker", resetSet.has(ids.invalidMarker));
        add("reset_empty_root", resetSet.has(ids.emptyRoot));
        add("keep_valid_folders", !resetSet.has(ids.valid) && !resetSet.has(ids.customValid));
        const all = await loadBaseline(plugin);
        const sc = await loadBaselineScopes(plugin);
        add("baseline_cleared_only_invalid",
            !all[ids.missingRoot] && !all[ids.missingMarker] && !all[ids.invalidMarker] && !all[ids.emptyRoot]
            && !!all[ids.valid] && !!all[ids.customValid]);
        add("scope_cleared_only_invalid",
            !sc[ids.missingRoot] && !sc[ids.missingMarker] && !sc[ids.invalidMarker] && !sc[ids.emptyRoot]
            && !!sc[ids.valid] && !!sc[ids.customValid]);
        add("marker_not_created", !f.existsSync(pathMod.join(markerRoot, ".stfolder")));
    } catch (e) {
        add("unexpected_error", false, String((e as Error)?.stack || e));
    } finally {
        try {
            const all = await loadBaseline(plugin);
            let allChanged = false;
            for (const id of Object.values(ids)) {
                if (all[id]) {
                    delete all[id];
                    allChanged = true;
                }
            }
            if (allChanged) await flushBaseline(plugin);
            const sc = await loadBaselineScopes(plugin);
            let scChanged = false;
            for (const id of Object.values(ids)) {
                if (sc[id]) {
                    delete sc[id];
                    scChanged = true;
                }
            }
            if (scChanged) await saveBaselineScopes(plugin);
        } catch { /* 清理失败不影响断言结果 */ }
        try {
            f.rmSync(tmp, {recursive: true, force: true});
        } catch { /* 忽略 */ }
    }
    return {ok: checks.every(c => c.pass), skipped: false, platform: "desktop", resetTaskIds: result.resetTaskIds, checks};
}
let baselineWriteChain: Promise<void> = Promise.resolve();
let baselineFlushTimer: ReturnType<typeof setTimeout> | null = null;

async function loadBaseline(plugin: Plugin): Promise<BaselineStore> {
    if (baselineCache) return baselineCache;
    try {
        const data = await loadLocalStateJsonMigrated<BaselineStore>(plugin, BASELINE_KEY);
        baselineCache = data && typeof data === "object" ? data as BaselineStore : {};
    } catch {
        baselineCache = {};
    }
    return baselineCache;
}

/** 读取某任务的上次同步基线副本（供文件索引/单文件详情参考 Syncthing /rest/db/browse、/rest/db/file 使用，不触发写入）。 */
export async function getLanSyncBaselineEntries(plugin: Plugin, taskId: string): Promise<Record<string, LanSyncBaselineEntry>> {
    if (!taskId) return {};
    const all = await loadBaseline(plugin);
    const src = all[taskId] || {};
    const out: Record<string, LanSyncBaselineEntry> = {};
    for (const [rel, entry] of Object.entries(src)) {
        if (!entry || typeof entry !== "object") continue;
        out[rel] = {...entry};
    }
    return out;
}

/** 调试/测试：仅替换指定临时任务的内存基线条目并落盘（不触碰其它任务；用 clearSyncBaseline 清理）。 */
export async function seedLanSyncBaselineForTest(
    plugin: Plugin,
    taskId: string,
    entries: Record<string, LanSyncBaselineEntry>,
): Promise<void> {
    if (!taskId) return;
    const all = await loadBaseline(plugin);
    all[taskId] = JSON.parse(JSON.stringify(entries || {}));
    await flushBaseline(plugin);
}

/** 基线存储里是否已有该任务的任一条目(不看目录/对端 scope)。 */
export async function hasAnySyncBaseline(plugin: Plugin, taskId: string): Promise<boolean> {
    const all = await loadBaseline(plugin);
    return Object.keys(all[taskId] || {}).length > 0;
}

/** 某个任务是否已有非空基线:首轮强制计划的判断依据。 */
export async function hasSyncBaseline(
    plugin: Plugin,
    taskId: string,
    localRoot?: string,
    remoteIdentity?: string,
): Promise<boolean> {
    const all = await loadBaseline(plugin);
    if (Object.keys(all[taskId] || {}).length === 0) return false;
    if (localRoot) {
        const scopes = await loadBaselineScopes(plugin);
        const scope = scopes[taskId];
        if (scope) {
            if (scope.localRoot !== normBaselineScope(localRoot)) return false;
            if (remoteIdentity && !sameBaselineRemoteIdentity(scope.remoteIdentity, remoteIdentity)) return false;
        }
    }
    return true;
}

function scheduleBaselineSave(plugin: Plugin, delayMs = 800): void {
    if (baselineFlushTimer) return;
    baselineFlushTimer = setTimeout(() => {
        baselineFlushTimer = null;
        void flushBaseline(plugin);
    }, Math.max(200, delayMs));
}

async function flushBaseline(plugin: Plugin): Promise<void> {
    if (baselineFlushTimer) {
        clearTimeout(baselineFlushTimer);
        baselineFlushTimer = null;
    }
    if (!baselineCache) return;
    // 直接序列化成文本快照:原实现先 JSON.parse(JSON.stringify()) 再交给
    // saveLocalStateJson 二次 stringify,4MB 基线每次多花一倍 CPU。
    const text = JSON.stringify(baselineCache);
    baselineWriteChain = baselineWriteChain.then(async () => {
        try {
            await saveLocalStateText(BASELINE_KEY, text);
        } catch (e) {
            console.error("[siyuan-file-editor] 保存同步基线失败:", e);
        }
    });
    await baselineWriteChain;
}

// ===== 同步执行 =====

export interface LanSyncProgress {
    (msg: string): void;
}

// 预览差异:不做任何写入,只算报告
export async function previewLanSyncTask(plugin: PluginWithConfig, task: LanSyncTask, onProgress?: LanSyncProgress, signal?: AbortSignal): Promise<LanSyncReport> {
    return runLanSyncTask(plugin, task, true, onProgress, {signal});
}

// ===== 通用三方同步引擎(LAN 与 OneDrive 同步共用) =====
//
// 远端访问抽象:LAN(HTTP 对端/agent 隧道)与 OneDrive(Graph API)各提供一个实现,
// 三方比对/删除语义/冲突策略完全共用。
export interface RemoteFs {
    /** 递归文件清单 {rel: {size, mtimeMs}};hints 仅作共享目录截断补齐线索;onListInfo 回传扫描失败路径等清单元信息 */
    list(hints?: Record<string, ScanHint>, onListInfo?: (info: LanRemoteListInfo) => void): Promise<Record<string, FileMeta>>;
    read(rel: string): Promise<{dataBase64: string; size: number; mtimeMs: number}>;
    /** 写入;返回远端**真实** size/mtime(OneDrive 是服务端时间,LAN 是 utimes 后的值)与内容哈希；permissions 为 POSIX 权限位 */
    write(rel: string, dataBase64: string, mtimeMs: number, permissions?: number): Promise<{size: number; mtimeMs: number; hash?: string; permissions?: number}>;
    /** 删除远端文件;返回远端对象 id(若后端提供),供回收站记录恢复线索 */
    remove(rel: string): Promise<string | void>;
    /** 重命名远端文件(重命名捷径;旧对端无此能力时不设置,引擎回退删旧+重传) */
    rename?(fromRel: string, toRel: string): Promise<{size?: number; mtimeMs?: number}>;
    // ===== 分片/断点续传(后端不支持时引擎回退整文件) =====
    readRange?(rel: string, offset: number, length: number): Promise<{dataBase64?: string; bytes?: Uint8Array; size: number; total: number; mtimeMs: number; eof: boolean}>;
    /** 单文件体积(可选)。设备隧道用它补上内核 readDir 缺失的 size */
    stat?(rel: string): Promise<{size: number; mtimeMs: number; permissions?: number} | null>;
    uploadOffset?(rel: string, total: number, mtimeMs: number): Promise<number>;
    writeRange?(rel: string, dataBase64: string, offset: number, total: number, mtimeMs: number, permissions?: number): Promise<{offset: number; size: number; mtimeMs: number; done: boolean; resync?: boolean; permissions?: number}>;
    /** 裸二进制分片写入(明文直连用);返回 null 表示当前环境/对端不支持,调用方可回退 writeRange */
    writeRangeBytes?(rel: string, bytes: Uint8Array, offset: number, total: number, mtimeMs: number, permissions?: number): Promise<{offset: number; size: number; mtimeMs: number; done: boolean; resync?: boolean; permissions?: number} | null>;
    /**
     * 流式写入:按块从本机读、逐块发送,避免整文件进内存。
     * 仅设备隧道实现(块协议);其余后端用 write/readRange。
     */
    writeStream?(
        rel: string,
        readChunk: (offset: number, length: number) => Promise<{dataBase64: string; size: number}>,
        size: number,
        mtimeMs: number,
        onSent?: (sent: number) => void,
        permissions?: number,
    ): Promise<{size: number; mtimeMs: number; hash?: string; permissions?: number}>;
    /** 对端扫描进度(可选)。设备隧道对端在另一台机器上遍历目录,靠它报「正在扫哪个目录」 */
    scanState?(): Promise<{running: boolean; dir: string; files: number} | null>;
    /** 绑定本轮取消信号:后端应把它传给长请求,暂停/取消/超时时尽快退出 */
    setSignal?(signal?: AbortSignal): void;
}

/**
 * 同步执行期间的内容钩子。放在通用引擎里,OneDrive 用来记本机版本/自动合并;
 * 其他后端不传则不产生任何额外 IO。
 */
export interface SyncContentHooks {
    /** 自动非重叠文本合并:loadBase 返回上次同步内容(纯文本);失败走人工冲突 */
    autoMergeText?: {
        maxBytes?: number;
        loadBase: (rel: string) => Promise<string | undefined>;
        /** 可选自定义合并实现（如 smart-merge 冲突标记合并）；未提供时走默认严格三方合并 */
        merge?: (base: string, local: string, remote: string) => {ok: boolean; text?: string};
        onMerged?: (rel: string, text: string) => void | Promise<void>;
    };
    /** 成功推送/拉取后,记录这一版的同步内容 */
    onSyncedVersion?: (rel: string, dataBase64: string, size: number) => void | Promise<void>;
    /** 冲突保留云端/只拉取时,被舍弃的本机内容 */
    onDiscardedLocal?: (rel: string, dataBase64: string, size: number, note?: string) => void | Promise<void>;
    /** 用户确认删除本机前,留一份可恢复内容 */
    onLocalDelete?: (rel: string, dataBase64: string, size: number) => void | Promise<void>;
    /** 记录本次同步中文本文件修改前/后内容(仅小文本,用于同步历史差异) */
    onFileHistory?: (entry: LanHistoryFileEntry) => void | Promise<void>;
    /** 是否还需要为该文件记录内容快照(已满/超出大小时返回 false,避免多余读取) */
    canCaptureHistory?: (rel: string, size?: number) => boolean;
}

/** 任务自定义并发写入上限（参考 Syncthing maxConcurrentWritesLimit = 256）。 */
export const LAN_MAX_CONCURRENT_WRITES_LIMIT = 256;

/** 规范化任务自定义并发写入：0/空/非法 = 使用默认并发；正数限制在 1~256（参考 Syncthing FolderConfiguration.MaxConcurrentWrites）。 */
export function normalizeLanMaxConcurrentWrites(value: unknown): number {
    const n = Math.floor(Number(value) || 0);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(LAN_MAX_CONCURRENT_WRITES_LIMIT, n);
}

/** 拉取待写入内存预算默认值（KiB，参考 Syncthing defaultPullerPendingKiB = 2 × 16MiB BlockSize）。 */
export const LAN_PULL_PENDING_DEFAULT_KIB = 32768;
export const LAN_PULL_PENDING_MIN_KIB = 16384;
export const LAN_PULL_PENDING_MAX_KIB = 1048576;

/** 规范化拉取待写入字节预算（参考 Syncthing FolderConfiguration.PullerMaxPendingKiB）：空/0 回默认值。 */
export function normalizeLanPullMaxPendingKiB(value: unknown): number {
    const n = Math.floor(Number(value) || 0);
    if (n <= 0) return LAN_PULL_PENDING_DEFAULT_KIB;
    return Math.min(LAN_PULL_PENDING_MAX_KIB, Math.max(LAN_PULL_PENDING_MIN_KIB, n));
}

/**
 * 拉取并发字节预算：每个正在写入/传输的文件按声明大小占用额度，
 * 超出预算的新文件排队等待已有拉取释放，避免大目录同步时同时落盘大量数据把内存打满。
 * 单个文件大于总预算时独占运行，保证不会永久饿死。
 */
export interface LanPullPendingBudget {
    readonly maxBytes: number;
    run<T>(bytes: number, fn: () => Promise<T>): Promise<T>;
    snapshot(): {usedBytes: number; waiting: number; maxBytes: number};
}

export function createLanPullPendingBudget(maxKiB: number): LanPullPendingBudget {
    const maxBytes = normalizeLanPullMaxPendingKiB(maxKiB) * 1024;
    let usedBytes = 0;
    let waiting = 0;
    const waiters: Array<() => void> = [];
    const wake = (): void => {
        while (waiters.length) {
            const next = waiters.shift();
            if (next) next();
        }
    };
    return {
        maxBytes,
        async run<T>(rawBytes: number, fn: () => Promise<T>): Promise<T> {
            const bytes = Math.max(0, Math.min(maxBytes, Math.floor(Number(rawBytes) || 0)));
            // 预算为 0 字节的文件直接放行；超过总预算的单文件也独占（used=0 时直接开始）
            if (bytes > 0 && usedBytes > 0 && usedBytes + bytes > maxBytes) {
                waiting++;
                try {
                    await new Promise<void>(resolve => {
                        waiters.push(resolve);
                        // 当前占用释放时会唤醒全部等待者重新检查
                    });
                } finally {
                    waiting--;
                }
            } else if (bytes > 0 && usedBytes === 0 && bytes > maxBytes) {
                // 超大单文件：占用满额，独占运行
                usedBytes = maxBytes;
                try {
                    return await fn();
                } finally {
                    usedBytes = 0;
                    wake();
                }
            }
            // 被唤醒后重新检查：如果额度仍不够就继续等下一轮
            if (bytes > 0 && usedBytes > 0 && usedBytes + bytes > maxBytes) {
                return this.run(bytes, fn);
            }
            usedBytes += bytes;
            try {
                return await fn();
            } finally {
                usedBytes = Math.max(0, usedBytes - bytes);
                wake();
            }
        },
        snapshot() {
            return {usedBytes, waiting, maxBytes};
        },
    };
}

export interface ThreeWaySyncOptions {
    taskId: string;             // 基线 store 的 key(LAN 任务与 OneDrive 任务共存,各自全局唯一 id)
    localRoot: string;
    localFs: SyncFs;
    remote: RemoteFs;
    /** 远端根标识(OneDrive 传 remotePath);用于在任务换了远端目录时重置基线 */
    remoteIdentity?: string;
    direction: "both" | "push" | "pull";
    /**
     * 双向同步的执行顺序。默认 push-first（保持其它后端原行为）；
     * OneDrive 使用 pull-first：先把远端新增/远端修改落到本端，再推送本端变化。
     */
    order?: "push-first" | "pull-first";
    rules: {includeRules: string; excludeRules: string; localRoot?: string; ignoreSyntax?: "regex" | "glob"; markerName?: string};
    /** 关闭原生写盘 fsync（参考 Syncthing DisableFsync；默认开启 fsync） */
    disableFsync?: boolean;
    /** 假定文件系统大小写敏感；默认在 Windows/macOS 检测仅大小写不同的同名路径并阻断覆盖（参考 Syncthing CaseSensitiveFS） */
    caseSensitiveFS?: boolean;
    /** 本机落盘环境是否为 Windows（非法文件名防护；缺省按当前进程平台判断） */
    localIsWindows?: boolean;
    /** 对端落盘环境是否为 Windows（由 ping 根能力声明；旧对端未知按 false） */
    remoteIsWindows?: boolean;
    /** 对端是否声明支持 /api/lan-sync/rename 或 agent rename（旧对端回退删除+重传） */
    remoteSupportsRename?: boolean;
    /** 将 Windows junction 当目录扫描（参考 Syncthing JunctionsAsDirs） */
    junctionsAsDirs?: boolean;
    /** 自动规范化非规范文件名（参考 Syncthing AutoNormalize；默认关闭，LAN 任务默认开启） */
    autoNormalize?: boolean;
    /** 扫描时清理超过该毫秒数的断点/临时文件（参考 Syncthing KeepTemporariesH；不传 = 不清理） */
    keepTemporariesMs?: number;
    /** 扫描进度界面刷新间隔秒（参考 Syncthing ScanProgressIntervalS；空/0 = 默认 300ms） */
    scanProgressIntervalSec?: number;
    /** 文件传输顺序（默认 default 保持旧顺序） */
    transferOrder?: "default" | "alphabetic" | "smallest" | "largest" | "oldest" | "newest" | "random";
    /** 覆盖写盘/删除前保留旧版本（Syncthing simple/staggered/trashcan 语义） */
    versioning?: {
        type: "simple" | "staggered" | "trashcan" | "external";
        keep?: number;
        cleanoutDays?: number;
        maxAgeDays?: number;
        maxSizeMb?: number;
        /** 版本归档目录（相对任务根；默认 .lansync-versions） */
        dir?: string;
        /** 版本清理检查间隔分钟（0/空 = 每次同步后清理；参考 Syncthing CleanupIntervalS） */
        cleanupIntervalMin?: number;
        /** external：归档命令模板（%FILE_PATH% / %FOLDER_PATH% / %RELATIVE_PATH%） */
        command?: string;
        /** external：附加环境变量（每行 KEY=VALUE） */
        env?: string;
    };
    /** 文件复制方式（参考 Syncthing CopyRangeMethod）：standard / all（写时复制优先，失败回退标准复制） */
    copyRangeMethod?: "standard" | "all";
    /** 拉取待写入内存预算 KiB（参考 Syncthing PullerMaxPendingKiB；空/0 = 默认 32768，最小 16384） */
    maxPendingKiB?: number;
    /** 单轮最大并发传输/写入数（空/0 = 默认：推送 6 / 拉取 4；1~32） */
    maxConcurrentWrites?: number;
    /** 同一路径冲突副本保留上限（默认 10；0 = 不限） */
    maxConflicts?: number;
    /** 发送/接收限速 KB/s（0/空 = 不限） */
    maxSendKbps?: number;
    maxRecvKbps?: number;
    /** 拉取写盘前最小磁盘余量字节（空 = 256MB） */
    minDiskFreeBytes?: number;
    /** 修改时间容差毫秒（缺哈希时 |mtime 差| ≤ 容差视为未变化） */
    modTimeWindowMs?: number;
    preview?: boolean;
    onProgress?: LanSyncProgress;
    /** 覆盖单文件上限(OneDrive 分片上传后可放宽;LAN 桌面端默认不限、移动端按设置) */
    maxFileBytes?: number;
    /** 计划预览后用户对冲突/云端已删除文件的逐项选择(path → choice) */
    choices?: Record<string, SyncPlanChoice>;
    /**
     * 任务级冲突策略（Google Drive 同步等使用；逐项 choices 优先）：
     * keep-both = 保留两者（双侧旧版留副本，默认）；local-wins = 本机胜；
     * remote-wins = 云端胜；newer-wins = mtime 较新一侧胜。无论胜负，输的一侧仍会留冲突副本。
     * 两侧改到不同行时仍先尝试自动三方合并，失败后才按策略裁决。
     */
    conflictStrategy?: "keep-both" | "smart-merge" | "local-wins" | "remote-wins" | "newer-wins" | "skip";
    /** 逐路径同步策略（sync-engine Glob 规则）：双向 / 镜像远端 / 镜像本机 / 不同步 */
    pathStrategy?: (rel: string) => "both" | "mirror-remote" | "mirror-local" | "none";
    /** 取消信号:每个条目开始前检查,已开始的单个文件传输会跑完 */
    signal?: AbortSignal;
    /** 云端删除成功后回调(rel, 远端对象 id):OneDrive 用来记录回收站恢复线索 */
    onRemoteDeleted?: (rel: string, remoteId?: string) => void | Promise<void>;
    /** 任务级额外的路径过滤(同步范围开关);在任务白/黑名单之后再叠加 */
    pathFilter?: (rel: string) => boolean;
    /**
     * 只同步选定路径时，保留被规则过滤掉的基线条目。
     * 默认 false（规则变动后未被扫描到的基线照旧清理）；OneDrive 选择性拉取传 true。
     */
    preserveFilteredBaseline?: boolean;
    /**
     * 选择性恢复：这些路径即使基线里存在，只要本地缺失、远端仍在也强制拉取。
     * 用于「云端有、本地没有」面板恢复用户曾经删掉的本端文件。
     */
    forcePullPaths?: Set<string>;
    /** 用户明确「强制同步」的单个/批量路径:绕过规则、上限与墓碑,只同步这些路径 */
    forcePaths?: Set<string>;
    /** 强制同步时允许的上限(桌面端不限,设备隧道封顶为隧道上限) */
    forceMaxFileBytes?: number;
    contentHooks?: SyncContentHooks;
    /**
     * 跟随删除:对端删了、本端还在且本端没改过时,自动把本端也移入插件回收站(可恢复),
     * 而不是只报告等人确认。任务上 mirrorDeletes=true 时由 LAN 同步开启。
     */
    mirrorDeletes?: boolean;
    /** 忽略其他端删除：标记为对端已删除并保留本端，不自动回传；对端重建后解除标记 */
    ignoreRemoteDeletes?: boolean;
    /** 忽略对端删除（参考 Syncthing IgnoreDelete）：不跟随远端删除、不写标记、保留基线；本端修改/删除仍正常同步 */
    ignoreDeletes?: boolean;
    /**
     * 仅拉取(Receive Only)「还原本地更改」(Revert)：把本机修改/新增/删除恢复为远端版本，
     * 覆盖前按版本策略归档，不生成冲突副本（参考 Syncthing folder_recvonly.go Revert）。
     */
    receiveOnlyRevert?: boolean;
    /** 写入忽略删除标记时记录的对端展示名（可选） */
    ignoredDeletePeer?: string;
    /**
     * 批量删除保护：本轮推断删除（本机已删→删远端 / 云端已删→删本机）超过阈值时
     * 挂起全部删除并写入 report.heldDeletions；用户确认后传 true 再同步。
     */
    allowBulkDeletes?: boolean;
    /** 跳过本端云盘未下载的占位文件（保持原状与基线，不上传也不拉取覆盖） */
    skipCloudPlaceholders?: boolean;
    /** 新建目录与拉取文件沿用父目录属主（参考 Syncthing CopyOwnershipFromParent；仅桌面 Linux/macOS 生效） */
    copyOwnershipFromParent?: boolean;
    /**
     * 本轮时间上限(ms)。到点后不再开始新文件,提前返回 partial=true。
     * 设备隧道批量首同步靠它切成时间片,避免单轮跑太久把渲染进程拖死。
     */
    budgetMs?: number;
    /**
     * 基线落盘防抖(ms)。默认 800;OneDrive 大目录传 5000,避免每 0.8s
     * 重写几 MB 基线把渲染进程 IO 队列压满。
     */
    baselineFlushMs?: number;
}

// 单文件传输上限:桌面端不设固定上限;移动端受内核整文件 base64 通道限制,按设置取 20/50/100MB
export function syncMaxFileBytes(): number {
    if (!isMobileFrontend()) return MAX_FILE_BYTES;
    const raw = Number((window as any).syfePlugin?.config?.lanSyncMobileMaxMb);
    const mb = MOBILE_MAX_FILE_MB_CHOICES.includes(raw) ? raw : MOBILE_MAX_FILE_MB_DEFAULT;
    return mb * 1024 * 1024;
}

// ===== 文件版本归档（参考 Syncthing simple / staggered / trashcan） =====
const LAN_VERSIONS_KEY = "lan-sync-versions.json";
const LAN_VERSION_CLEANUP_KEY = "lan-sync-version-cleanup.json";
const LAN_VERSIONS_DIR = ".lansync-versions";

type LanVersionStore = Record<string, LanSyncVersionEntry[]>;

/** 解析任务的自定义版本归档目录（参考 Syncthing FSPath；相对任务根，默认 .lansync-versions）。 */
export function resolveLanVersionDir(task: {versionDir?: string; markerName?: string} | null | undefined): string {
    const raw = String(task?.versionDir ?? "").trim().replace(/\\/g, "/");
    if (!raw) return LAN_VERSIONS_DIR;
    if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
        throw new Error(`版本目录只能填任务根内的相对路径（如 .lansync-versions 或 history/versions）：${raw}`);
    }
    const cleaned = raw.replace(/\/+$/g, "");
    if (!cleaned || cleaned === "." || cleaned === "..") {
        throw new Error(`版本目录无效：${raw}`);
    }
    const segs = cleaned.split("/");
    if (segs.some(seg => !seg || seg === "." || seg === "..")) {
        throw new Error(`版本目录不能包含空段或 . / ..：${raw}`);
    }
    if (/[<>:"|?*\x00-\x1f]/.test(cleaned)) {
        throw new Error(`版本目录包含非法字符：${raw}`);
    }
    const top = segs[0].toLowerCase();
    const marker = safeFolderMarkerName(task).toLowerCase();
    if (top === ".siyuan" || top === ".stfolder" || top === ".stignore" || top === ".stversions" || top === marker) {
        throw new Error(`版本目录不能使用系统目录或文件夹标记目录：${raw}`);
    }
    return segs.join("/");
}

/** 不抛异常的版本目录（扫描/监听/规则过滤时使用；非法配置回退默认 .lansync-versions）。 */
function safeLanVersionDir(task: {versionDir?: string; markerName?: string} | null | undefined): string {
    try {
        return resolveLanVersionDir(task);
    } catch {
        return LAN_VERSIONS_DIR;
    }
}

/** 相对路径是否位于默认或任务自定义版本归档目录内（目录本身及其子项都算）。 */
export function isLanVersionDirPath(rel: string, task?: {versionDir?: string; markerName?: string} | null): boolean {
    return isUnderDirRel(rel, LAN_VERSIONS_DIR) || isUnderDirRel(rel, safeLanVersionDir(task));
}

/** 发送/接收限速：任务留空/undefined 跟随设置页全局限速；任务显式填 0 表示本任务不限；正数覆盖全局。 */
export function resolveLanSyncRateLimit(taskValue: unknown, globalValue: unknown): number {
    if (taskValue === undefined || taskValue === null || String(taskValue).trim() === "") {
        const g = Math.floor(Number(globalValue));
        return Number.isFinite(g) && g > 0 ? g : 0;
    }
    const n = Math.floor(Number(taskValue));
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 当前任务是否应用发送/接收限速（参考 Syncthing LimitBandwidthInLan）：
 * 设置项默认开启 = 局域网连接同样限速（保持原有行为）；关闭后，对端为局域网/本机地址
 * （或走局域网设备隧道）的任务跳过限速，非局域网地址仍限速。
 */
export function shouldLimitLanSyncPeer(plugin: {config?: any} | null | undefined, task: {remoteRootId?: string; remoteUrl?: string} | null | undefined): boolean {
    if (plugin?.config?.lanSyncLimitBandwidthInLan !== false) return true;
    if (String(task?.remoteRootId || "").startsWith("agent:")) return false;
    return !isLanOrLocalHost(String(task?.remoteUrl || ""), plugin?.config?.lanSyncAlwaysLocalNets);
}

/** 扫描进度界面刷新间隔毫秒（参考 Syncthing ScanProgressIntervalS；空/0 = 默认 300ms；上限 3600 秒）。 */
export function resolveLanScanProgressIntervalMs(task: {scanProgressIntervalSec?: number} | null | undefined): number {
    const n = Number(task?.scanProgressIntervalSec);
    return Number.isFinite(n) && n > 0 ? Math.min(3600, n) * 1000 : 300;
}

function isLanVersionPath(rel: string): boolean {
    return String(rel || "").replace(/\\/g, "/").startsWith(`${LAN_VERSIONS_DIR}/`);
}

async function readLanVersionStore(plugin: PluginWithConfig): Promise<LanVersionStore> {
    try {
        const raw = await loadLocalStateJsonMigrated<LanVersionStore>(plugin, LAN_VERSIONS_KEY);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
        return raw;
    } catch {
        return {};
    }
}

/** 读取某任务的版本归档清单（按归档时间从新到旧）。 */
export async function loadLanSyncVersions(plugin: PluginWithConfig, taskId: string): Promise<LanSyncVersionEntry[]> {
    const store = await readLanVersionStore(plugin);
    const list = Array.isArray(store[taskId]) ? store[taskId] : [];
    return list.slice().sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
}

/** 历史版本按原始文件路径分组（参考 Syncthing restoreVersions 树）：组内按归档时间从新到旧，组按路径不区分大小写排序。 */
export interface LanSyncVersionGroup {
    rel: string;
    versions: LanSyncVersionEntry[];
}

export interface LanSyncVersionFilterOptions {
    /** 按路径筛选（不区分大小写，反斜杠按 / 处理；对应 Syncthing Filter by name） */
    text?: string;
    /** 归档时间下界（毫秒，含）；对应 Syncthing Filter by date 开始 */
    startMs?: number;
    /** 归档时间上界（毫秒，含）；对应 Syncthing Filter by date 结束 */
    endMs?: number;
}

/** 路径 -> 归档时间（毫秒）的选择映射（参考 Syncthing /rest/folder/versions POST 请求体）。 */
export type LanSyncVersionSelections = Record<string, number>;
export type LanSyncVersionMassAction = "unset" | "latest" | "oldest";

export function groupLanSyncVersions(entries: LanSyncVersionEntry[]): LanSyncVersionGroup[] {
    const buckets = new Map<string, LanSyncVersionEntry[]>();
    for (const entry of Array.isArray(entries) ? entries : []) {
        const rel = String(entry?.rel || "").trim();
        if (!rel) continue;
        const list = buckets.get(rel);
        if (list) list.push(entry);
        else buckets.set(rel, [entry]);
    }
    const groups: LanSyncVersionGroup[] = [];
    for (const [rel, versions] of buckets) {
        groups.push({
            rel,
            versions: versions.slice().sort((a, b) => (Number(b.archivedAt) || 0) - (Number(a.archivedAt) || 0)),
        });
    }
    groups.sort((a, b) => {
        const cmp = a.rel.toLowerCase().localeCompare(b.rel.toLowerCase());
        return cmp !== 0 ? cmp : a.rel.localeCompare(b.rel);
    });
    return groups;
}

/** 按文件名与归档时间范围筛选分组（日期范围包含端点；开始晚于结束自然无结果）。 */
export function filterLanSyncVersionGroups(groups: LanSyncVersionGroup[], opts: LanSyncVersionFilterOptions = {}): LanSyncVersionGroup[] {
    const text = String(opts?.text || "").trim().toLowerCase().replace(/\\/g, "/");
    const hasStart = Number.isFinite(Number(opts?.startMs));
    const hasEnd = Number.isFinite(Number(opts?.endMs));
    const start = hasStart ? Number(opts.startMs) : -Infinity;
    const end = hasEnd ? Number(opts.endMs) : Infinity;
    const out: LanSyncVersionGroup[] = [];
    for (const group of Array.isArray(groups) ? groups : []) {
        if (text && !group.rel.toLowerCase().replace(/\\/g, "/").includes(text)) continue;
        const versions = group.versions.filter(v => {
            const t = Number(v.archivedAt) || 0;
            return t >= start && t <= end;
        });
        if (versions.length) out.push({rel: group.rel, versions});
    }
    return out;
}

/** 筛选条件变化后移除不可见分组或不在日期范围内的选择，确保「恢复所选」只恢复当前所见内容。 */
export function pruneLanSyncVersionSelections(groups: LanSyncVersionGroup[], selections: LanSyncVersionSelections): LanSyncVersionSelections {
    const visible = new Map<string, Set<number>>();
    for (const group of groups) visible.set(group.rel, new Set(group.versions.map(v => Number(v.archivedAt) || 0)));
    const out: LanSyncVersionSelections = {};
    for (const [rel, at] of Object.entries(selections || {})) {
        const stamp = Number(at);
        if (visible.get(rel)?.has(stamp)) out[rel] = stamp;
    }
    return out;
}

/** 批量选择（参考 Syncthing restoreVersions.massAction）：对当前分组分别选择最新/最早/不恢复。 */
export function applyLanSyncVersionMassAction(
    groups: LanSyncVersionGroup[],
    selections: LanSyncVersionSelections,
    action: LanSyncVersionMassAction,
): LanSyncVersionSelections {
    const out: LanSyncVersionSelections = {...(selections || {})};
    for (const group of Array.isArray(groups) ? groups : []) {
        if (!group.versions.length) continue;
        if (action === "unset") {
            delete out[group.rel];
        } else if (action === "latest") {
            out[group.rel] = Number(group.versions[0].archivedAt) || 0;
        } else if (action === "oldest") {
            out[group.rel] = Number(group.versions[group.versions.length - 1].archivedAt) || 0;
        }
    }
    return out;
}

export interface LanSyncVersionRestoreResult {
    restored: Array<{rel: string; archivedAt: number}>;
    errors: Array<{rel: string; error: string}>;
}

/** 批量恢复历史版本（参考 Syncthing POST /rest/folder/versions）：按路径逐个恢复，单个失败不中断，返回失败清单。 */
export async function restoreLanSyncVersionsBatch(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    selections: LanSyncVersionSelections,
): Promise<LanSyncVersionRestoreResult> {
    const entries = await loadLanSyncVersions(plugin, task.id);
    const byKey = new Map<string, LanSyncVersionEntry>();
    for (const entry of entries) {
        byKey.set(`${entry.rel}\u0000${Number(entry.archivedAt) || 0}`, entry);
    }
    const restored: Array<{rel: string; archivedAt: number}> = [];
    const errors: Array<{rel: string; error: string}> = [];
    for (const rel of Object.keys(selections || {}).sort()) {
        const at = Number(selections[rel]);
        const entry = byKey.get(`${rel}\u0000${at}`);
        if (!entry) {
            errors.push({rel, error: "版本不存在或已被清理"});
            continue;
        }
        try {
            await restoreLanSyncVersion(plugin, task, entry);
            restored.push({rel, archivedAt: at});
        } catch (e) {
            errors.push({rel, error: String((e as Error)?.message || e)});
        }
    }
    return {restored, errors};
}

function lanVersionStamp(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function buildVersionArchiveRel(rel: string, kind: LanSyncVersionEntry["kind"], stamp: string, seq: number, dir = LAN_VERSIONS_DIR): string {
    const base = String(dir || LAN_VERSIONS_DIR).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || LAN_VERSIONS_DIR;
    if (kind === "trashcan") return `${base}/trashcan/${rel}`;
    const slash = rel.lastIndexOf("/");
    const dirName = slash >= 0 ? rel.slice(0, slash) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    const tagged = `${stem}~${stamp}${seq > 1 ? `-${seq}` : ""}${ext}`;
    return `${base}/versions/${dirName ? `${dirName}/` : ""}${tagged}`;
}

/** 本机文件复制（参考 Syncthing CopyRangeMethod）：all = 优先 COPYFILE_FICLONE 写时复制克隆，失败自动回退标准复制。 */
export async function copyLanNativeFile(fsMod: any, fullSrc: string, fullDst: string, method: "standard" | "all" = "standard"): Promise<void> {
    const cloneFlag = Number(fsMod?.constants?.COPYFILE_FICLONE || 0);
    if (method === "all" && cloneFlag) {
        try {
            await fsMod.promises.copyFile(fullSrc, fullDst, cloneFlag);
            recordLanVerbose("copy", "写时复制克隆复制完成", {dst: fullDst, flag: cloneFlag});
            return;
        } catch (e) {
            recordLanVerbose("copy", "写时复制不可用，回退标准复制", {dst: fullDst, error: (e as Error)?.message || String(e)});
        }
    }
    await fsMod.promises.copyFile(fullSrc, fullDst);
    if (method === "all") recordLanVerbose("copy", "标准复制完成", {dst: fullDst});
}

const LAN_ARCHIVE_DIR_ALL_PERMS = 0o777;
const LAN_ARCHIVE_DIR_USER_PERMS = 0o700;
const LAN_ARCHIVE_DIR_STRUCTURAL_MODE = 0o755;

export interface LanSyncArchiveDirStep {
    rel: string;
    structural: boolean;
    sourceRel?: string;
}

/** 版本归档目录权限（参考 Syncthing 5464970c5 dupDirTree）：保留源目录 group/other 位，并确保当前用户 rwx。 */
export function lanSyncArchivedDirPerm(sourceMode: number | null | undefined, fallback = 0o700): number {
    const raw = sourceMode === null || sourceMode === undefined ? "" : String(sourceMode).trim();
    const n = raw === "" ? NaN : Number(raw);
    if (!Number.isFinite(n)) return ((Number(fallback) || 0) & LAN_ARCHIVE_DIR_ALL_PERMS) | LAN_ARCHIVE_DIR_USER_PERMS;
    return (Math.trunc(n) & LAN_ARCHIVE_DIR_ALL_PERMS) | LAN_ARCHIVE_DIR_USER_PERMS;
}

function normalizeLanArchiveRel(raw: unknown): string {
    return String(raw ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/** 版本归档父目录创建计划：版本根/versions/trashcan 为结构目录，其后的子目录按源目录逐级映射。 */
export function lanSyncArchiveDirPlan(archiveDirRelRaw: string, archiveBaseRelRaw: string, sourceDirRelRaw = ""): LanSyncArchiveDirStep[] {
    const segs = normalizeLanArchiveRel(archiveDirRelRaw).split("/").filter(Boolean);
    const baseSegs = normalizeLanArchiveRel(archiveBaseRelRaw || LAN_VERSIONS_DIR).split("/").filter(Boolean);
    const sourceSegs = normalizeLanArchiveRel(sourceDirRelRaw).split("/").filter(Boolean);
    const underBase = baseSegs.length > 0 && segs.length >= baseSegs.length && baseSegs.every((seg, i) => segs[i] === seg);
    const kind = underBase ? segs[baseSegs.length] : "";
    const mappedStart = kind === "versions" || kind === "trashcan" ? baseSegs.length + 1 : segs.length;
    const steps: LanSyncArchiveDirStep[] = [];
    for (let i = 0; i < segs.length; i++) {
        const mappedIndex = i - mappedStart;
        const sourceRel = mappedIndex >= 0 && mappedIndex < sourceSegs.length
            ? sourceSegs.slice(0, mappedIndex + 1).join("/")
            : undefined;
        steps.push({
            rel: segs.slice(0, i + 1).join("/"),
            structural: i < mappedStart,
            ...(sourceRel ? {sourceRel} : {}),
        });
    }
    return steps;
}

async function ensureLanArchiveParentDirsNative(
    f: any,
    pathMod: any,
    rootAbs: string,
    archiveDirRel: string,
    sourceDirRel: string,
    archiveBaseRel: string,
): Promise<void> {
    const plan = lanSyncArchiveDirPlan(archiveDirRel, archiveBaseRel, sourceDirRel);
    for (const step of plan) {
        const full = pathMod.join(rootAbs, step.rel);
        let st: any = null;
        try {
            st = await f.promises.lstat(full);
        } catch (e: any) {
            if (e?.code !== "ENOENT") throw e;
        }
        if (st) {
            if (st.isSymbolicLink?.()) throw new Error(`版本归档目录路径经过符号链接：${step.rel}`);
            if (!st.isDirectory?.()) throw new Error(`版本归档目录路径被文件占用：${step.rel}`);
            const existingMode = Number(st.mode) || 0;
            if ((existingMode & LAN_ARCHIVE_DIR_USER_PERMS) !== LAN_ARCHIVE_DIR_USER_PERMS) {
                try { await f.promises.chmod(full, lanSyncArchivedDirPerm(existingMode)); } catch { /* 修复失败时保留后续写盘的真实错误 */ }
            }
            continue;
        }
        let mode = LAN_ARCHIVE_DIR_STRUCTURAL_MODE;
        if (!step.structural) {
            mode = LAN_ARCHIVE_DIR_USER_PERMS;
            if (step.sourceRel) {
                try {
                    const srcSt = await f.promises.stat(pathMod.join(rootAbs, step.sourceRel));
                    if (srcSt?.isDirectory?.()) mode = lanSyncArchivedDirPerm(srcSt.mode);
                } catch { /* 源目录不可 stat 时按当前用户 rwx 最小权限创建 */ }
            }
        }
        try {
            await f.promises.mkdir(full, {mode});
        } catch (e: any) {
            if (e?.code !== "EEXIST") throw e;
            let existing: any = null;
            try { existing = await f.promises.lstat(full); } catch { /* 交给下面统一报错 */ }
            if (!existing?.isDirectory?.()) throw e;
            if ((Number(existing.mode) & LAN_ARCHIVE_DIR_USER_PERMS) !== LAN_ARCHIVE_DIR_USER_PERMS) {
                try { await f.promises.chmod(full, lanSyncArchivedDirPerm(existing.mode)); } catch { /* 忽略 */ }
            }
            continue;
        }
        if (!step.structural) {
            // 额外 chmod 覆盖 umask，完整保留源目录的 group/other 位（对齐 Syncthing dupDirTree）
            try { await f.promises.chmod(full, mode); } catch { /* 忽略 */ }
        }
    }
}

async function copyLocalFileToArchive(fs: SyncFs, localRoot: string, rel: string, archiveRel: string, meta: FileMeta, copyRangeMethod: "standard" | "all" = "standard", archiveBaseRel = LAN_VERSIONS_DIR): Promise<void> {
    if (isSharedStoragePath(localRoot)) {
        const vRoot = normalizeSharedStorageVPath(localRoot);
        let cur = "";
        for (const seg of archiveRel.split("/").slice(0, -1)) {
            cur = cur ? `${cur}/${seg}` : seg;
            try {
                await sharedMkdir(joinPath(vRoot, cur));
            } catch { /* 已存在或并发创建 */ }
        }
        const src = joinPath(vRoot, rel);
        const dst = joinPath(vRoot, archiveRel);
        const CHUNK = 4 * 1024 * 1024;
        let total = Math.max(0, Number(meta.size) || 0);
        if (total === 0) {
            await sharedWriteBinaryFile(dst, new Uint8Array(0), meta.mtimeMs || Date.now());
            return;
        }
        let offset = 0;
        while (offset < total) {
            const want = Math.min(CHUNK, total - offset);
            const {bytes, total: probedTotal} = await sharedReadRange(src, offset, want);
            if (!bytes.length) break;
            if (probedTotal > 0 && probedTotal !== total) total = probedTotal;
            await sharedWriteRange(dst, offset, bytes, meta.mtimeMs || 0);
            offset += bytes.length;
            if (bytes.length < want) break;
        }
        return;
    }
    if (fs === nativeSyncFs) {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const rootAbs = resolveRootAbs(localRoot);
        const fullSrc = pathMod.join(rootAbs, rel);
        const fullDst = pathMod.join(rootAbs, archiveRel);
        const archiveDirRel = archiveRel.includes("/") ? archiveRel.slice(0, archiveRel.lastIndexOf("/")) : "";
        const sourceDirRel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
        lanSyncGuardNativePathParents(rootAbs, archiveRel, f, pathMod);
        await ensureLanArchiveParentDirsNative(f, pathMod, rootAbs, archiveDirRel, sourceDirRel, archiveBaseRel);
        await copyLanNativeFile(f, fullSrc, fullDst, copyRangeMethod);
        if (meta.mtimeMs > 0) {
            try {
                await f.promises.utimes(fullDst, new Date(meta.mtimeMs), new Date(meta.mtimeMs));
            } catch { /* 忽略 */ }
        }
        return;
    }
    // 移动端内核后端：整文件读回再写入归档路径（受单文件上限约束）
    const read = await fs.read(localRoot, rel);
    await fs.write(localRoot, archiveRel, read.dataBase64, meta.mtimeMs || Date.now());
}

async function removeVersionArchive(fs: SyncFs, localRoot: string, archiveRel: string): Promise<void> {
    if (isSharedStoragePath(localRoot)) {
        await sharedRemove(joinPath(normalizeSharedStorageVPath(localRoot), archiveRel));
        return;
    }
    if (fs === nativeSyncFs) {
        const nreq = reqNode();
        const pathMod = nreq("path");
        const full = pathMod.join(resolveRootAbs(localRoot), archiveRel);
        try {
            await nreq("fs").promises.unlink(full);
        } catch { /* 已不存在 */ }
        return;
    }
    if (fs.remove) await fs.remove(localRoot, archiveRel);
}

/**
 * 参考 Syncthing versioner.cleanByAgeAndSize 的 dirTracker.deleteEmptyDirs：
 * 版本清理移除归档文件后，递归清理版本目录内已经变空的子目录，避免长期留下大量空路径目录。
 * 只处理指定版本目录内部，不删除版本目录本身，也不跟随符号链接；任何读取/删除失败都停止该分支。
 */
export async function pruneLanSyncVersionEmptyDirs(fs: SyncFs, localRoot: string, versionDir?: string): Promise<number> {
    let rootRel: string;
    try {
        rootRel = resolveLanVersionDir({versionDir: versionDir || LAN_VERSIONS_DIR}).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    } catch {
        return 0;
    }
    if (!rootRel || rootRel === "." || rootRel.split("/").some(seg => !seg || seg === "." || seg === "..")) return 0;
    let count = 0;
    if (isSharedStoragePath(localRoot)) {
        const rootVpath = joinPath(normalizeSharedStorageVPath(localRoot), rootRel);
        const walk = async (vpath: string, depth: number, isRoot: boolean): Promise<void> => {
            if (depth > 64) return;
            let entries: DirEntry[];
            try {
                entries = await sharedListDir(vpath);
            } catch {
                return;
            }
            for (const entry of entries) {
                if (!entry?.isDir || !entry.name || entry.name === "." || entry.name === "..") continue;
                await walk(joinPath(vpath, entry.name), depth + 1, false);
            }
            if (isRoot) return;
            try {
                const rest = await sharedListDir(vpath);
                if (!rest.length) {
                    await sharedRemove(vpath);
                    count++;
                }
            } catch { /* 非空或已被移除时保留 */ }
        };
        await walk(rootVpath, 0, true);
        return count;
    }
    if (fs === nativeSyncFs) {
        const nreq = reqNode();
        const f = nreq("fs").promises;
        const pathMod = nreq("path");
        const rootAbs = pathMod.join(resolveRootAbs(localRoot), rootRel);
        const walk = async (abs: string, depth: number, isRoot: boolean): Promise<void> => {
            if (depth > 64) return;
            let entries: any[];
            try {
                entries = await f.readdir(abs, {withFileTypes: true});
            } catch {
                return;
            }
            for (const entry of entries) {
                if (!entry?.isDirectory?.()) continue;
                await walk(pathMod.join(abs, entry.name), depth + 1, false);
            }
            if (isRoot) return;
            try {
                await f.rmdir(abs);
                count++;
            } catch { /* 非空或已被移除时保留 */ }
        };
        await walk(rootAbs, 0, true);
        return count;
    }
    if (fs === kernelSyncFs) {
        const rootFull = joinPath(localRoot, rootRel);
        const walk = async (full: string, depth: number, isRoot: boolean): Promise<void> => {
            if (depth > 64) return;
            let entries: DirEntry[];
            try {
                entries = await readDir(full);
            } catch {
                return;
            }
            for (const entry of entries) {
                if (!entry?.isDir || !entry.name) continue;
                await walk(joinPath(full, entry.name), depth + 1, false);
            }
            if (isRoot) return;
            try {
                const rest = await readDir(full);
                if (!rest.length) {
                    await removeFile(full);
                    count++;
                }
            } catch { /* 非空或已被移除时保留 */ }
        };
        await walk(rootFull, 0, true);
        return count;
    }
    return 0;
}

interface LanVersioningRuntime {
    plugin: PluginWithConfig;
    taskId: string;
    localRoot: string;
    localFs: SyncFs;
    preview: boolean;
    cfg: NonNullable<ThreeWaySyncOptions["versioning"]>;
    store: LanVersionStore;
    list: LanSyncVersionEntry[];
    byRel: Map<string, LanSyncVersionEntry[]>;
    dirty: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    copyRangeMethod?: "standard" | "all";
}

function buildVersioningRuntime(plugin: PluginWithConfig, opts: ThreeWaySyncOptions, store: LanVersionStore): LanVersioningRuntime | null {
    const cfg = opts.versioning;
    if (!cfg || isLanVersionPath(opts.localRoot)) return null;
    const list = Array.isArray(store[opts.taskId]) ? store[opts.taskId].slice() : [];
    const byRel = new Map<string, LanSyncVersionEntry[]>();
    for (const e of list) {
        if (!byRel.has(e.rel)) byRel.set(e.rel, []);
        byRel.get(e.rel)!.push(e);
    }
    return {plugin, taskId: opts.taskId, localRoot: opts.localRoot, localFs: opts.localFs, preview: !!opts.preview, cfg, store, list, byRel, dirty: false, timer: null, copyRangeMethod: normalizeLanCopyRangeMethod(opts.copyRangeMethod)};
}

function scheduleVersionStoreSave(rt: LanVersioningRuntime): void {
    rt.dirty = true;
    if (rt.timer) return;
    rt.timer = setTimeout(() => {
        rt.timer = null;
        void flushVersionStoreSave(rt).catch(e => detailLog(rt.taskId, "warn", "versions-save", `保存版本清单失败: ${(e as Error)?.message || e}`));
    }, 800);
}

async function flushVersionStoreSave(rt: LanVersioningRuntime): Promise<void> {
    if (rt.timer) {
        clearTimeout(rt.timer);
        rt.timer = null;
    }
    if (!rt.dirty) return;
    rt.dirty = false;
    rt.store[rt.taskId] = rt.list.slice();
    await saveLocalStateJson(LAN_VERSIONS_KEY, rt.store);
}

/** 0.6.616：版本总大小上限最大可保存到 JS 安全整数可表示字节数对应的 MiB（参考 Syncthing Android Long.MAX_VALUE 边界）。 */
export const LAN_SYNC_VERSION_MAX_SIZE_MB_MAX = Math.floor(Number.MAX_SAFE_INTEGER / (1024 * 1024));

/**
 * 解析版本总大小上限（MiB）：0.6.616 参考 Syncthing Android 394749ea VersioningMaxSize。
 * 空串视为 0（不限）；支持最多 6 位小数（按 0.###### 四舍五入）；负数/非数字/超上限返回 undefined，调用方保留原值。
 */
export function parseLanSyncVersionMaxSizeMb(raw: unknown): number | undefined {
    const text = String(raw ?? "").trim();
    if (!text) return 0;
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0) return undefined;
    const rounded = Math.round(n * 1_000_000) / 1_000_000;
    if (!Number.isFinite(rounded) || rounded > LAN_SYNC_VERSION_MAX_SIZE_MB_MAX) return undefined;
    return rounded > 0 ? rounded : 0;
}

/** 版本总大小上限 MiB 折算为字节（参考 394749ea：Math.round(mebibytes * 1 MiB)，避免小数 MiB 截断误差）。 */
export function lanSyncVersionMaxSizeBytes(mb: unknown): number {
    const n = Number(mb);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(Math.min(n, LAN_SYNC_VERSION_MAX_SIZE_MB_MAX) * 1024 * 1024));
}

export function pruneVersionList(rt: LanVersioningRuntime, now = Date.now()): LanSyncVersionEntry[] {
    const {cfg} = rt;
    const removed: LanSyncVersionEntry[] = [];
    // external 版本器由外部命令自行管理归档，插件不保存清单也不做清理
    if (cfg.type === "external") return removed;
    const groups = new Map<string, LanSyncVersionEntry[]>();
    for (const e of rt.list) {
        if (!groups.has(e.rel)) groups.set(e.rel, []);
        groups.get(e.rel)!.push(e);
    }
    const cleanoutMs = Math.max(0, Number(cfg.cleanoutDays) || 0) * 86400 * 1000;
    const maxAgeMs = Math.max(1, Number(cfg.maxAgeDays) || 365) * 86400 * 1000;
    const keepCount = Math.max(1, Number(cfg.keep) || 5);
    const maxTotalBytes = lanSyncVersionMaxSizeBytes(cfg.maxSizeMb);
    const forEachRel = (fn: (rel: string, items: LanSyncVersionEntry[]) => LanSyncVersionEntry[]): void => {
        for (const [rel, items] of groups) {
            groups.set(rel, fn(rel, items));
        }
    };
    forEachRel((rel, items) => {
        // 旧 → 新排序；同归档时间按相对路径稳定排序（对齐 Syncthing cleanByAgeAndSize）
        const sorted = items.slice().sort((a, b) =>
            (a.archivedAt || 0) - (b.archivedAt || 0)
            || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)
            || ((a.archiveRel || "") < (b.archiveRel || "") ? -1 : (a.archiveRel || "") > (b.archiveRel || "") ? 1 : 0));
        const kept: LanSyncVersionEntry[] = [];
        if (cfg.type === "trashcan") {
            const latest = sorted[sorted.length - 1];
            // 参考 Syncthing trashcan.Clean（cleanByAgeAndSize）：回收站只留每个路径的最新一份，
            // 但超过 cleanoutDays 的这份也要按时间清理，不能只靠总大小上限。
            for (const e of sorted) {
                const expired = cleanoutMs > 0 && now - (e.archivedAt || 0) > cleanoutMs;
                if (e !== latest || expired) removed.push(e);
                else kept.push(e);
            }
        } else if (cfg.type === "simple") {
            for (const e of sorted) {
                if (cleanoutMs > 0 && now - (e.archivedAt || 0) > cleanoutMs) {
                    removed.push(e);
                } else {
                    kept.push(e);
                }
            }
            while (kept.length > keepCount) removed.push(kept.shift()!);
        } else {
            // staggered：最老版本保留；之后按年龄区间限制同区间内保留间隔
            const steps: Array<{end: number; step: number}> = [
                {end: 3600, step: 30},
                {end: 86400, step: 3600},
                {end: 30 * 86400, step: 86400},
                {end: maxAgeMs / 1000, step: 7 * 86400},
            ];
            let prevAge = Infinity;
            for (const e of sorted) {
                const age = (now - (e.archivedAt || 0)) / 1000;
                if (age > maxAgeMs / 1000) {
                    removed.push(e);
                    continue;
                }
                if (prevAge === Infinity) {
                    kept.push(e);
                    prevAge = age;
                    continue;
                }
                const step = steps.find(s => age < s.end)?.step || steps[steps.length - 1].step;
                if (prevAge - age < step) {
                    removed.push(e);
                } else {
                    kept.push(e);
                    prevAge = age;
                }
            }
        }
        return kept;
    });
    rt.byRel = groups;
    // 总大小上限：按归档时间从旧到新删除，直到不超限
    let totalBytes = 0;
    const survivors: LanSyncVersionEntry[] = [];
    for (const items of groups.values()) {
        for (const e of items) {
            totalBytes += Math.max(0, Number(e.size) || 0);
            survivors.push(e);
        }
    }
    if (maxTotalBytes > 0 && totalBytes > maxTotalBytes) {
        survivors.sort((a, b) =>
            (a.archivedAt || 0) - (b.archivedAt || 0)
            || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)
            || ((a.archiveRel || "") < (b.archiveRel || "") ? -1 : (a.archiveRel || "") > (b.archiveRel || "") ? 1 : 0));
        const dropped = new Set<LanSyncVersionEntry>();
        for (const e of survivors) {
            if (totalBytes <= maxTotalBytes) break;
            dropped.add(e);
            totalBytes -= Math.max(0, Number(e.size) || 0);
        }
        if (dropped.size) {
            for (const [rel, items] of groups) {
                groups.set(rel, items.filter(e => !dropped.has(e)));
            }
            for (const e of dropped) removed.push(e);
        }
    }
    rt.list = [];
    for (const items of groups.values()) rt.list.push(...items);
    return removed;
}

/** 0.6.612 自检：版本总大小上限同时间稳定排序（对齐 Syncthing cleanByAgeAndSize）与版本目录空目录清理。 */
export async function lanSyncVersionDirCleanup0612ForTest(): Promise<any> {
    const now = Date.now();
    const rt: any = {
        cfg: {type: "simple", keep: 5, cleanoutDays: 0, maxAgeDays: 365, maxSizeMb: 5, dir: ".lansync-versions"},
        list: [
            {rel: "b.md", name: "b.md", archiveRel: ".lansync-versions/b-2.md", archivedAt: now - 1000, size: 5 * 1024 * 1024, taskId: "probe-0612", kind: "simple"},
            {rel: "a.md", name: "a.md", archiveRel: ".lansync-versions/a-1.md", archivedAt: now - 1000, size: 5 * 1024 * 1024, taskId: "probe-0612", kind: "simple"},
        ],
        byRel: new Map(), dirty: false, store: {}, taskId: "probe-0612",
    };
    const removed = pruneVersionList(rt, now);
    const maxSizeTie = {
        removed: removed.map((e: any) => e.rel),
        kept: rt.list.map((e: any) => e.rel),
        archiveRel: rt.list.map((e: any) => e.archiveRel),
    };
    let emptyDirs: any = {skipped: true};
    try {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const os = nreq("os");
        const tmp = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-vdir-0612-"));
        try {
            f.mkdirSync(pathMod.join(tmp, ".lansync-versions/empty/orphan/deep"), {recursive: true});
            f.mkdirSync(pathMod.join(tmp, ".lansync-versions/keep/nested"), {recursive: true});
            f.writeFileSync(pathMod.join(tmp, ".lansync-versions/keep/nested/a.md"), "x");
            const count = await pruneLanSyncVersionEmptyDirs(nativeSyncFs, tmp, ".lansync-versions");
            const exists = (rel: string): boolean => f.existsSync(pathMod.join(tmp, rel));
            emptyDirs = {
                skipped: false,
                count,
                rootKept: exists(".lansync-versions"),
                orphanRemoved: !exists(".lansync-versions/empty"),
                nestedRemoved: !exists(".lansync-versions/empty/orphan/deep"),
                keepDir: exists(".lansync-versions/keep/nested"),
                keepFile: exists(".lansync-versions/keep/nested/a.md"),
                badDirGuard: await pruneLanSyncVersionEmptyDirs(nativeSyncFs, tmp, "../outside"),
                nestedDirGuard: await pruneLanSyncVersionEmptyDirs(nativeSyncFs, tmp, "history/../outside"),
            };
        } finally {
            f.rmSync(tmp, {recursive: true, force: true});
        }
    } catch (e) {
        emptyDirs = {skipped: true, reason: String((e as any)?.message || e)};
    }
    return {maxSizeTie, emptyDirs};
}

/** 0.6.616 自检：版本总大小上限支持小数 MiB、最多 6 位小数、按字节四舍五入与非法输入保护（参考 Syncthing Android 394749ea）。 */
export function lanSyncVersionMaxSize0616ForTest(): any {
    const now = Date.now();
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => { checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})}); };
    add("parse_blank_zero", parseLanSyncVersionMaxSizeMb("") === 0 && parseLanSyncVersionMaxSizeMb("   ") === 0 && parseLanSyncVersionMaxSizeMb(undefined) === 0);
    add("parse_decimal", parseLanSyncVersionMaxSizeMb("0.5") === 0.5 && parseLanSyncVersionMaxSizeMb("1.25") === 1.25
        && parseLanSyncVersionMaxSizeMb("5") === 5 && parseLanSyncVersionMaxSizeMb("1e3") === 1000 && parseLanSyncVersionMaxSizeMb(2.5) === 2.5);
    const rounded = parseLanSyncVersionMaxSizeMb("1.2345678");
    const tiny = parseLanSyncVersionMaxSizeMb("0.0000004");
    add("parse_round_six_decimals", rounded === 1.234568 && tiny === 0, {rounded, tiny});
    add("parse_negative_reject", parseLanSyncVersionMaxSizeMb("-0.5") === undefined && parseLanSyncVersionMaxSizeMb(-1) === undefined);
    add("parse_invalid_reject", parseLanSyncVersionMaxSizeMb("abc") === undefined && parseLanSyncVersionMaxSizeMb("Infinity") === undefined
        && parseLanSyncVersionMaxSizeMb("NaN") === undefined);
    const maxValid = parseLanSyncVersionMaxSizeMb(LAN_SYNC_VERSION_MAX_SIZE_MB_MAX);
    const overMax = parseLanSyncVersionMaxSizeMb(LAN_SYNC_VERSION_MAX_SIZE_MB_MAX + 1);
    add("parse_max_bounds", maxValid === LAN_SYNC_VERSION_MAX_SIZE_MB_MAX && overMax === undefined, {maxValid, overMax});
    const bytes05 = lanSyncVersionMaxSizeBytes(0.5);
    const bytes01 = lanSyncVersionMaxSizeBytes(0.1);
    const bytes15 = lanSyncVersionMaxSizeBytes(1.5);
    add("bytes_rounding", bytes05 === 524288 && bytes01 === 104858 && bytes15 === 1572864
        && lanSyncVersionMaxSizeBytes(0) === 0 && lanSyncVersionMaxSizeBytes(-1) === 0, {bytes05, bytes01, bytes15});
    const pruneWith = (maxSizeMb: number): {removed: string[]; kept: string[]} => {
        const rt: any = {
            cfg: {type: "simple", keep: 5, cleanoutDays: 0, maxAgeDays: 365, maxSizeMb, dir: ".lansync-versions"},
            list: [
                {rel: "b.md", name: "b.md", archiveRel: ".lansync-versions/b-2.md", archivedAt: now - 1000, size: 300 * 1024, taskId: "probe-0616", kind: "simple"},
                {rel: "a.md", name: "a.md", archiveRel: ".lansync-versions/a-1.md", archivedAt: now - 2000, size: 300 * 1024, taskId: "probe-0616", kind: "simple"},
            ],
            byRel: new Map(), dirty: false, store: {}, taskId: "probe-0616",
        };
        const removed = pruneVersionList(rt, now);
        return {removed: removed.map((e: any) => e.rel), kept: rt.list.map((e: any) => e.rel)};
    };
    const halfMiB = pruneWith(0.5);
    add("prune_decimal_limit", halfMiB.removed.length === 1 && halfMiB.removed[0] === "a.md"
        && halfMiB.kept.length === 1 && halfMiB.kept[0] === "b.md", halfMiB);
    const wholeMiB = pruneWith(1);
    add("prune_whole_mib_keeps_both", wholeMiB.removed.length === 0 && wholeMiB.kept.length === 2, wholeMiB);
    return {ok: checks.every(c => c.pass), skipped: false, checks};
}

/** 拆分外部命令:支持单/双引号与空白分隔;反斜杠仅转义引号或空白,保留 Windows 路径分隔符。 */
function splitLanCommandLine(command: string): string[] {
    const args: string[] = [];
    let cur = "";
    let quote: '"' | "'" | null = null;
    let hasToken = false;
    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else if (ch === "\\" && quote === '"' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === "\\")) {
                cur += command[++i];
            } else {
                cur += ch;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            hasToken = true;
        } else if (/\s/.test(ch)) {
            if (cur || hasToken) {
                args.push(cur);
                cur = "";
                hasToken = false;
            }
        } else if (ch === "\\" && i + 1 < command.length && /[\s"']/.test(command[i + 1])) {
            cur += command[++i];
            hasToken = true;
        } else {
            cur += ch;
            hasToken = true;
        }
    }
    if (quote) throw new Error("命令引号未闭合");
    if (cur || hasToken) args.push(cur);
    return args;
}

// 参考 Syncthing 97cb72a60：外部版本命令不应默认拿到宿主的鉴权令牌/密码/会话等凭证环境变量。
const SENSITIVE_LAN_VERSION_ENV_RE = /(?:^|_)(?:AUTH|AUTHORIZATION|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|COOKIE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SESSION)(?:_|$)|STGUIAUTH|STGUIAPIKEY/i;

/** 构造外部版本命令环境：过滤继承环境里的凭证类变量，再合入任务自定义变量与文件夹/文件上下文变量。 */
export function buildExternalLanVersionEnv(
    baseEnv: Record<string, string | undefined>,
    extraEnv: Record<string, string>,
    folderAbs: string,
    fileAbs: string,
    rel: string,
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv || {})) {
        if (typeof v !== "string") continue;
        if (SENSITIVE_LAN_VERSION_ENV_RE.test(k)) continue;
        env[k] = v;
    }
    for (const [k, v] of Object.entries(extraEnv || {})) {
        if (typeof v === "string") env[k] = v;
    }
    env.FOLDER_PATH = folderAbs;
    env.FILE_PATH = fileAbs;
    env.RELATIVE_PATH = rel;
    env.FOLDER_FILESYSTEM = "basic";
    return env;
}

// 参考 Syncthing 97cb72a60：外部版本命令模板里，占位符一旦与 shell 特殊字符出现在同一参数，
// 恶意/异常文件名可能借 shell 展开执行额外命令，因此在占位符替换前直接拒绝这类参数。
const LAN_EXTERNAL_VERSION_UNSAFE_CHARS = "\u0060\"'<>;|!#$&*? \n\r\t";
const LAN_EXTERNAL_VERSION_PLACEHOLDERS = ["%FOLDER_PATH%", "%FILE_PATH%", "%RELATIVE_PATH%", "%FOLDER_FILESYSTEM%"] as const;

export interface LanExternalVersionCommandCheck {
    ok: boolean;
    args: string[];
    error: string;
}

function describeLanExternalVersionUnsafeChar(ch: string): string {
    if (ch === " ") return "空格";
    if (ch === "\n") return "换行";
    if (ch === "\r") return "回车";
    if (ch === "\t") return "制表符";
    return `「${ch}」`;
}

/** 校验外部版本命令模板：拆分参数后，任何包含占位符的参数都不得含 shell 特殊字符（引号在拆分时已去掉外层）。 */
export function validateLanExternalVersionCommand(command: string): LanExternalVersionCommandCheck {
    let args: string[];
    try {
        args = splitLanCommandLine(String(command ?? ""));
    } catch (e) {
        return {ok: false, args: [], error: `外部版本命令无效：${(e as Error)?.message || e}`};
    }
    if (!args.length || !String(args[0] ?? "").trim()) {
        return {ok: false, args: [], error: "外部版本命令为空"};
    }
    for (const word of args) {
        const placeholder = LAN_EXTERNAL_VERSION_PLACEHOLDERS.find(key => word.includes(key));
        if (!placeholder) continue;
        for (const ch of word) {
            if (!LAN_EXTERNAL_VERSION_UNSAFE_CHARS.includes(ch)) continue;
            return {
                ok: false,
                args: [],
                error: `外部版本命令不安全：占位符 ${placeholder} 所在参数包含 shell 特殊字符（${describeLanExternalVersionUnsafeChar(ch)}），请直接传占位符（可给整个参数加外层引号），不要嵌套引号或拼接 ; | & $ 等字符`,
            };
        }
    }
    return {ok: true, args, error: ""};
}

/** 执行 Syncthing external 版本器风格的命令:成功返回后原文件必须已被移走/删除（由命令负责归档）。 */
export async function runExternalLanVersionCommand(command: string, folderPath: string, rel: string, envText?: string): Promise<void> {
    const checked = validateLanExternalVersionCommand(command);
    if (!checked.ok) throw new Error(checked.error);
    const rawArgs = checked.args;
    const nreq = reqNode();
    const pathMod = nreq("path");
    const cp = nreq("child_process");
    const folderAbs = resolveRootAbs(folderPath);
    const fileAbs = pathMod.join(folderAbs, rel);
    const vars: Record<string, string> = {
        "%FOLDER_PATH%": folderAbs,
        "%FILE_PATH%": fileAbs,
        "%RELATIVE_PATH%": rel,
        "%FOLDER_FILESYSTEM%": "basic",
    };
    const subst = (text: string): string => {
        let out = text;
        for (const [k, v] of Object.entries(vars)) out = out.split(k).join(v);
        return out;
    };
    const exe = subst(rawArgs[0]);
    const args = rawArgs.slice(1).map(subst);
    const extraEnv = parseLanVersionEnv(envText);
    const env = buildExternalLanVersionEnv((globalThis as any).process?.env || {}, extraEnv, folderAbs, fileAbs, rel);
    recordLanVerbose("version", `执行外部版本命令 ${rel}`, {envKeys: Object.keys(extraEnv)});
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        let output = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (err?: Error): void => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (err) reject(err); else resolve();
        };
        let child: any;
        try {
            child = cp.spawn(exe, args, {cwd: folderAbs, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]});
        } catch (e) {
            reject(new Error(`无法启动外部版本命令: ${(e as Error)?.message || e}`));
            return;
        }
        const appendOut = (chunk: any): void => {
            if (output.length < 2000) output += String(chunk);
        };
        child.stdout?.on("data", appendOut);
        child.stderr?.on("data", appendOut);
        child.on("error", (e: any) => finish(new Error(`无法启动外部版本命令: ${(e as Error)?.message || e}`)));
        child.on("close", (code: number | null) => {
            if (code === 0) finish();
            else finish(new Error(`外部版本命令退出码 ${code}${output.trim() ? `：${output.trim().slice(0, 300)}` : ""}`));
        });
        timer = setTimeout(() => {
            try { child.kill(); } catch { /* 忽略 */ }
            finish(new Error("外部版本命令执行超时（60 秒）"));
        }, 60000);
    });
}

/** 在覆盖/删除本机文件前归档一份旧版本；失败只记日志、不阻断同步（external 命令失败则中止当前文件变更）。 */
async function archiveLanVersion(rt: LanVersioningRuntime | null, rel: string, note = ""): Promise<boolean> {
    if (!rt || rt.preview || isLanVersionPath(rel) || isUnderDirRel(rel, rt.cfg.dir || "") || isLanSyncInternalRel(rel)) return false;
    if (rt.cfg.type === "external") {
        const command = String(rt.cfg.command || "").trim();
        if (!command) {
            const msg = "已启用外部版本命令，但任务里没有填写版本命令";
            detailLog(rt.taskId, "warn", "version", `${rel}: ${msg}`, {rel});
            throw new Error(msg);
        }
        if (rt.localFs !== nativeSyncFs) {
            detailLog(rt.taskId, "warn", "version", `外部版本命令仅支持桌面端本机目录，跳过归档 ${rel}`, {rel});
            return false;
        }
        let meta: FileMeta | null;
        try {
            meta = await rt.localFs.stat(rt.localRoot, rel);
        } catch {
            meta = null;
        }
        if (!meta || meta.size < 0) return false;
        try {
            await runExternalLanVersionCommand(command, rt.localRoot, rel, rt.cfg.env);
            // 与 Syncthing external versioner 一致：命令成功退出后原文件必须已不存在
            const left = await rt.localFs.stat(rt.localRoot, rel);
            if (left && left.size >= 0) throw new Error("外部版本命令执行成功但原文件仍存在（命令需要把原文件移走或删除）");
        } catch (e) {
            const msg = `外部版本命令失败 ${rel}: ${(e as Error)?.message || e}`;
            detailLog(rt.taskId, "warn", "version", msg, {rel});
            throw new Error(msg);
        }
        if (note) detailLog(rt.taskId, "info", "version", `外部版本命令已归档 ${rel}（${note}）`, {rel});
        return true;
    }
    try {
        const meta = await rt.localFs.stat(rt.localRoot, rel);
        if (!meta || meta.size < 0) return false;
        const now = Date.now();
        const existing = rt.byRel.get(rel) || [];
        let archiveRel: string;
        const prevTrash = rt.cfg.type === "trashcan" ? existing.find(e => e.kind === "trashcan") : undefined;
        if (rt.cfg.type === "trashcan") {
            archiveRel = prevTrash?.archiveRel || buildVersionArchiveRel(rel, "trashcan", lanVersionStamp(now), 1, rt.cfg.dir);
        } else {
            const stamp = lanVersionStamp(now);
            let seq = 1;
            do {
                archiveRel = buildVersionArchiveRel(rel, rt.cfg.type, stamp, seq++, rt.cfg.dir);
            } while (existing.some(e => e.archiveRel === archiveRel));
        }
        await copyLocalFileToArchive(rt.localFs, rt.localRoot, rel, archiveRel, meta, rt.copyRangeMethod, rt.cfg.dir || LAN_VERSIONS_DIR);
        const entry: LanSyncVersionEntry = {
            archiveRel,
            rel,
            size: Math.max(0, Number(meta.size) || 0),
            archivedAt: now,
            mtimeMs: meta.mtimeMs || 0,
            kind: rt.cfg.type,
        };
        const next = existing.filter(e => !(rt.cfg.type === "trashcan" && e.kind === "trashcan"));
        next.push(entry);
        rt.byRel.set(rel, next);
        rt.list = rt.list.filter(e => !(rt.cfg.type === "trashcan" && e.rel === rel));
        rt.list.push(entry);
        scheduleVersionStoreSave(rt);
        if (note) detailLog(rt.taskId, "info", "version", `保留旧版本 ${rel}（${note}）`, {rel});
        // 内置版本策略(simple/staggered/trashcan)只是复制一份到版本目录，原文件仍在，
        // 返回 false 让调用方继续执行本地删除/覆盖；只有 external 命令会把原文件移走并返回 true。
        return false;
    } catch (e) {
        detailLog(rt.taskId, "warn", "version", `归档旧版本失败 ${rel}: ${(e as Error)?.message || e}`, {rel});
        return false;
    }
}

async function readVersionCleanupStore(plugin: PluginWithConfig): Promise<Record<string, number>> {
    try {
        const raw = await loadLocalStateJsonMigrated<Record<string, number>>(plugin, LAN_VERSION_CLEANUP_KEY);
        return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
        return {};
    }
}

async function finalizeVersioning(rt: LanVersioningRuntime | null, forceCleanup = false): Promise<void> {
    if (!rt) return;
    try {
        // 参考 Syncthing Versioning.CleanupIntervalS：配置了清理间隔时，距上次清理不足间隔就跳过修剪；
        // 0/空保持旧行为，每次同步收尾清理。
        const intervalMin = Math.max(0, Number(rt.cfg.cleanupIntervalMin) || 0);
        let shouldPrune = forceCleanup || intervalMin <= 0;
        if (!shouldPrune) {
            const cleanupStore = await readVersionCleanupStore(rt.plugin);
            const last = Number(cleanupStore[rt.taskId]) || 0;
            if (Date.now() - last >= intervalMin * 60_000) {
                cleanupStore[rt.taskId] = Date.now();
                await saveLocalStateJson(LAN_VERSION_CLEANUP_KEY, cleanupStore);
                shouldPrune = true;
            }
        }
        if (shouldPrune) {
            const removed = pruneVersionList(rt);
            for (const e of removed) {
                try {
                    await removeVersionArchive(rt.localFs, rt.localRoot, e.archiveRel);
                } catch { /* 单个清理失败忽略 */ }
            }
            if (removed.length) {
                const removedDirs = await pruneLanSyncVersionEmptyDirs(rt.localFs, rt.localRoot, rt.cfg.dir);
                detailLog(rt.taskId, "info", "version-cleanup", `清理 ${removed.length} 个过期版本${removedDirs ? `，移除 ${removedDirs} 个空目录` : ""}`);
            }
        }
        rt.store[rt.taskId] = rt.list.slice();
        if (!rt.list.length) delete rt.store[rt.taskId];
        rt.dirty = true;
        await flushVersionStoreSave(rt);
    } catch (e) {
        detailLog(rt.taskId, "warn", "versions-save", `保存版本清单失败: ${(e as Error)?.message || e}`);
    }
}

/**
 * 空闲版本清理（参考 Syncthing folder.go 的 versionCleanupTimer）：
 * 配置了 versionCleanupIntervalMin 时，即使长时间没有同步，也按间隔清理过期历史版本；
 * 0/空保持旧行为（仅在每次同步收尾时清理）。返回本次移除的条目数。
 */
export async function runLanVersionCleanupIfDue(plugin: PluginWithConfig, task: LanSyncTask): Promise<number> {
    const type = task?.versioningType;
    if (!type || type === "none" || type === "external") return 0;
    const intervalMin = Math.max(0, Number(task.versionCleanupIntervalMin) || 0);
    if (intervalMin <= 0) return 0;
    const now = Date.now();
    try {
        const cleanupStore = await readVersionCleanupStore(plugin);
        const last = Number(cleanupStore[task.id]) || 0;
        if (last > 0 && now - last < intervalMin * 60_000) return 0;
        const store = await readLanVersionStore(plugin);
        const list = Array.isArray(store[task.id]) ? store[task.id] : [];
        if (!list.length) return 0;
        const {fs, root} = pickSyncFs(task);
        const rt = buildVersioningRuntime(plugin, {
            taskId: task.id,
            localRoot: root,
            localFs: fs,
            preview: false,
            versioning: {
                type,
                keep: task.versionKeep,
                cleanoutDays: task.versionCleanoutDays,
                maxAgeDays: task.versionMaxAgeDays,
                maxSizeMb: task.versionMaxSizeMb,
                cleanupIntervalMin: intervalMin,
                dir: safeLanVersionDir(task),
                command: task.versionCommand,
            },
        } as any, store);
        if (!rt) return 0;
        const before = rt.list.length;
        await finalizeVersioning(rt, false);
        const removed = Math.max(0, before - rt.list.length);
        if (removed > 0) detailLog(task.id, "info", "version-cleanup", `空闲版本清理移除 ${removed} 个过期版本`);
        return removed;
    } catch (e) {
        detailLog(task.id, "warn", "version-cleanup", `空闲版本清理失败: ${(e as Error)?.message || e}`);
        return 0;
    }
}

/** 手动清理某任务的全部历史版本。 */
export async function clearLanSyncVersions(plugin: PluginWithConfig, task: LanSyncTask): Promise<number> {
    const store = await readLanVersionStore(plugin);
    const list = Array.isArray(store[task.id]) ? store[task.id] : [];
    const {fs, root} = pickSyncFs(task);
    let n = 0;
    for (const e of list) {
        try {
            await removeVersionArchive(fs, root, e.archiveRel);
            n++;
        } catch { /* 忽略 */ }
    }
    if (n > 0) {
        try {
            await pruneLanSyncVersionEmptyDirs(fs, root, safeLanVersionDir(task));
        } catch { /* 清理空目录失败不影响历史版本清空 */ }
    }
    delete store[task.id];
    await saveLocalStateJson(LAN_VERSIONS_KEY, store);
    return n;
}

/** 清空全部局域网任务的历史版本（参考 Syncthing Android ClearStVersionPreference）。 */
export async function clearAllLanSyncVersions(plugin: PluginWithConfig): Promise<{tasks: number; versions: number; failed: number}> {
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let tasksCleared = 0;
    let versions = 0;
    let failed = 0;
    for (const task of tasks) {
        const list = await loadLanSyncVersions(plugin, task.id);
        if (!list.length) continue;
        try {
            versions += await clearLanSyncVersions(plugin, task);
            tasksCleared++;
        } catch {
            failed++;
        }
    }
    return {tasks: tasksCleared, versions, failed};
}

/** 删除单个历史版本。 */
export async function deleteLanSyncVersion(plugin: PluginWithConfig, task: LanSyncTask, entry: LanSyncVersionEntry): Promise<void> {
    const store = await readLanVersionStore(plugin);
    const list = Array.isArray(store[task.id]) ? store[task.id] : [];
    const {fs, root} = pickSyncFs(task);
    await removeVersionArchive(fs, root, entry.archiveRel);
    store[task.id] = list.filter(e => e.archiveRel !== entry.archiveRel);
    if (!store[task.id]!.length) delete store[task.id];
    await saveLocalStateJson(LAN_VERSIONS_KEY, store);
}

/** 恢复某个历史版本到原路径（若原路径存在，先按当前版本策略归档现有文件）。 */
export async function restoreLanSyncVersion(plugin: PluginWithConfig, task: LanSyncTask, entry: LanSyncVersionEntry): Promise<void> {
    const {fs, root} = pickSyncFs(task);
    const store = await readLanVersionStore(plugin);
    const taskType = task.versioningType && task.versioningType !== "none" ? task.versioningType : "simple";
    if (taskType === "external") throw new Error("外部版本命令由外部工具管理归档，插件内不支持恢复历史版本");
    const rt = buildVersioningRuntime(plugin, {
        taskId: task.id,
        localRoot: root,
        localFs: fs,
        copyRangeMethod: normalizeLanCopyRangeMethod(task.copyRangeMethod),
        remote: {} as any,
        direction: "both",
        rules: {includeRules: "", excludeRules: ""},
        versioning: {
            type: taskType,
            keep: task.versionKeep,
            cleanoutDays: task.versionCleanoutDays,
            maxAgeDays: task.versionMaxAgeDays,
            maxSizeMb: task.versionMaxSizeMb,
            dir: safeLanVersionDir(task),
            command: task.versionCommand,
        },
    }, store);
    const cur = await fs.stat(root, entry.rel);
    if (cur && cur.size >= 0) await archiveLanVersion(rt, entry.rel, "恢复旧版本前保留当前文件");
    if (isSharedStoragePath(root)) {
        const vRoot = normalizeSharedStorageVPath(root);
        const src = joinPath(vRoot, entry.archiveRel);
        const dst = joinPath(vRoot, entry.rel);
        const parentRel = entry.rel.includes("/") ? entry.rel.slice(0, entry.rel.lastIndexOf("/")) : "";
        if (parentRel) {
            let curDir = "";
            for (const seg of parentRel.split("/")) {
                curDir = curDir ? `${curDir}/${seg}` : seg;
                try { await sharedMkdir(joinPath(vRoot, curDir)); } catch { /* 已存在 */ }
            }
        }
        const total = Math.max(0, Number(entry.size) || 0);
        const CHUNK = 4 * 1024 * 1024;
        if (total === 0) {
            await sharedWriteBinaryFile(dst, new Uint8Array(0), entry.mtimeMs || Date.now());
        } else {
            let offset = 0;
            while (offset < total) {
                const {bytes} = await sharedReadRange(src, offset, Math.min(CHUNK, total - offset));
                if (!bytes.length) break;
                await sharedWriteRange(dst, offset, bytes, entry.mtimeMs || 0);
                offset += bytes.length;
                if (bytes.length < CHUNK) break;
            }
        }
    } else if (fs === nativeSyncFs) {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const rootAbs = resolveRootAbs(root);
        const fullSrc = pathMod.join(rootAbs, entry.archiveRel);
        const fullDst = pathMod.join(rootAbs, entry.rel);
        lanSyncGuardNativePathParents(rootAbs, entry.archiveRel, f, pathMod);
        lanSyncAssertNativePathWithinRoot(rootAbs, fullSrc, entry.archiveRel, f, pathMod);
        const srcSt: any = await f.promises.lstat(fullSrc);
        if (srcSt.isSymbolicLink() || !srcSt.isFile()) throw lanSyncNotRegularFileError(entry.archiveRel);
        lanSyncPrepareNativeWritePath(rootAbs, entry.rel, f, pathMod);
        await ensureParentDirsAsync(f, pathMod, fullDst);
        lanSyncAssertNativePathWithinRoot(rootAbs, fullDst, entry.rel, f, pathMod);
        await copyLanNativeFile(f, fullSrc, fullDst, rt?.copyRangeMethod || "standard");
        if (entry.mtimeMs && entry.mtimeMs > 0) {
            try { await f.promises.utimes(fullDst, new Date(entry.mtimeMs), new Date(entry.mtimeMs)); } catch { /* 忽略 */ }
        }
    } else {
        const data = await fs.read(root, entry.archiveRel);
        await fs.write(root, entry.rel, data.dataBase64, entry.mtimeMs || Date.now());
    }
    if (rt) {
        // 恢复成功后原版本已被复制回目标路径，清理该版本条目与归档文件，避免列表里留下已恢复的旧版本。
        await finalizeVersioning(rt, true);
    }
    const latestStore = await readLanVersionStore(plugin);
    const latestList = Array.isArray(latestStore[task.id]) ? latestStore[task.id] : [];
    if (latestList.some(e => e.archiveRel === entry.archiveRel)) {
        try { await removeVersionArchive(fs, root, entry.archiveRel); } catch { /* 已不存在 */ }
        latestStore[task.id] = latestList.filter(e => e.archiveRel !== entry.archiveRel);
        if (!latestStore[task.id]!.length) delete latestStore[task.id];
        await saveLocalStateJson(LAN_VERSIONS_KEY, latestStore);
    }
    window.dispatchEvent(new CustomEvent(SYNC_TASKS_CHANGED_EVENT));
}

// ===== 带宽限速（发送 / 接收各自独立时间槽，参考 Syncthing MaxSendKbps/MaxRecvKbps） =====
interface LanRateLimiter {
    readonly bytesPerSec: number;
    /** 预约传输 bytes 字节的发送时间槽；超速时在真正传输前等待 */
    consume(bytes: number): Promise<void>;
}
function makeLanRateLimiter(kbps: number): LanRateLimiter {
    const n = Number(kbps);
    const bytesPerSec = Number.isFinite(n) && n > 0 ? n * 1024 : 0;
    let nextAt = 0;
    return {
        bytesPerSec,
        async consume(bytes: number): Promise<void> {
            if (!bytesPerSec || bytes <= 0) return;
            const now = Date.now();
            const start = Math.max(now, nextAt);
            const duration = (bytes / bytesPerSec) * 1000;
            nextAt = start + duration;
            const wait = start - now;
            if (wait > 0) await sleepMs(Math.min(wait, 30000));
        },
    };
}

/** 服务端收到的对端请求:rootId 里如果是 agent:设备:任务 就还原成任务 id,便于按任务筛日志 */
function netTaskId(rootId: string): string {
    const raw = String(rootId || "");
    const m = /^agent:[^:]*:(.+)$/.exec(raw);
    return m ? m[1] : raw;
}

// 删除语义(EasySync automatic-handling-policy 对齐,刻意不对称的安全边界):
//   本地已删、远端还在(基线证明上次两侧都有) → 提交远端删除(用户亲手删的,可传播)
//   远端已删、本地还在 → **绝不自动删本地**;只报告保留观察;若本地相对基线已改
//     (用户在远端删除后继续编辑了本地)→ 推送本地新版本重建远端,否则本地编辑永远出不去
//   无基线一侧独有 → 当作该侧新文件(首次同步语义)
/**
 * 检测大小写冲突（参考 Syncthing CaseSensitiveFS / casefs.go）：
 * Windows/macOS 默认把仅大小写不同的路径视为同一文件，若对端存在 `Foo.md` / `foo.md`
 * 或本端已有 `Foo.md` 而远端要写入 `foo.md`，直接覆盖会丢数据。命中时返回冲突组，
 * 由调用方把相关路径从两侧清单移除并记为冲突，避免误删/误覆盖。
 */
export function findLanCaseConflicts(
    local: Record<string, FileMeta>,
    remote: Record<string, FileMeta>,
    caseSensitiveFS = false,
): Array<{rels: string[]; reason: string}> {
    const platform = String((globalThis as any).process?.platform || "");
    if (caseSensitiveFS || (platform !== "win32" && platform !== "darwin")) return [];
    const groups = new Map<string, {locals: string[]; remotes: string[]}>();
    const add = (side: "locals" | "remotes", rel: string): void => {
        const key = lanSyncFoldPath(rel);
        let g = groups.get(key);
        if (!g) {
            g = {locals: [], remotes: []};
            groups.set(key, g);
        }
        if (!g[side].includes(rel)) g[side].push(rel);
    };
    for (const rel of Object.keys(local)) add("locals", rel);
    for (const rel of Object.keys(remote)) add("remotes", rel);
    const out: Array<{rels: string[]; reason: string}> = [];
    for (const g of groups.values()) {
        const remoteNames = g.remotes;
        const localNames = g.locals;
        let conflict = false;
        let reason = "";
        if (remoteNames.length > 1) {
            conflict = true;
            reason = `大小写冲突：对端存在仅大小写不同的同名文件（${remoteNames.join(" / ")}），无法在大小写不敏感的文件系统同时落盘`;
        } else if (remoteNames.length === 1) {
            const rn = remoteNames[0];
            const others = localNames.filter(n => n !== rn);
            if (others.length) {
                conflict = true;
                reason = `大小写冲突：本端「${others[0]}」与远端「${rn}」仅大小写不同，为避免互相覆盖已跳过`;
            }
        }
        if (!conflict) continue;
        const rels = Array.from(new Set([...localNames, ...remoteNames])).sort();
        out.push({rels, reason});
    }
    return out;
}

export async function runThreeWaySync(plugin: PluginWithConfig, opts: ThreeWaySyncOptions): Promise<LanSyncReport> {
    const report = emptyLanSyncReport();
    // 本轮真正传过的文件及期望体积:收尾时逐个回查,确认不是「日志说完成、实际没落地」
    const pushedSizes = new Map<string, number>();
    const pulledSizes = new Map<string, number>();
    // 跳过统一走这里:字符串列表保持旧格式(历史记录/日志兼容),同时留一份
    // 结构化明细,面板就能准确显示「哪个文件、为什么跳过」。
    // 同一路径只记一条:计划阶段和真正执行阶段可能各跳过一次,重复堆在
    // 「跳过 25」里会让人以为有 25 个不同的文件,其实只是同一批文件被数了两遍。
    const skipIndex = new Map<string, number>();
    const skipRel = (rel: string, reason: string): void => {
        const existing = skipIndex.get(rel);
        if (existing !== undefined) {
            report.skipped[existing] = `${rel}(${reason})`;
            const detail = report.skippedDetail?.[existing];
            if (detail) detail.reason = reason;
            return;
        }
        skipIndex.set(rel, report.skipped.length);
        report.skipped.push(`${rel}(${reason})`);
        (report.skippedDetail ||= []).push({rel, reason});
    };
    const {taskId, localRoot, localFs, remote, direction, rules, preview = false, onProgress, choices, signal, onRemoteDeleted, order = "push-first", pathFilter, contentHooks, remoteIdentity, preserveFilteredBaseline = false, forcePullPaths, forcePaths, forceMaxFileBytes, mirrorDeletes = false, ignoreRemoteDeletes = false, ignoreDeletes = false, ignoredDeletePeer, allowBulkDeletes = false, skipCloudPlaceholders = false, copyOwnershipFromParent = false, baselineFlushMs = 800, pathStrategy, transferOrder = "default", versioning, maxConflicts, maxSendKbps = 0, maxRecvKbps = 0, minDiskFreeBytes, modTimeWindowMs = 0, maxConcurrentWrites = 0, maxPendingKiB = 0, disableFsync = false, caseSensitiveFS = false, junctionsAsDirs = false, autoNormalize = false, keepTemporariesMs, scanProgressIntervalSec, receiveOnlyRevert = false} = opts;
    const localIsWindows = opts.localIsWindows === true || (opts.localIsWindows === undefined && syncHostIsWindows());
    const remoteIsWindows = opts.remoteIsWindows === true;
    const remoteRenameAvailable = opts.remoteSupportsRename === true && typeof remote.rename === "function";
    // 仅拉取还原本地更改：真正成功拉取/覆盖本机的路径在收尾时并入 report.revertedLocal
    const revertPullCandidates: string[] = [];
    const finalizeRevertReport = (): void => {
        if (!revertPullCandidates.length) return;
        report.revertedLocal ||= [];
        for (const rel of revertPullCandidates) {
            if (report.pulled.includes(rel) && !report.revertedLocal.includes(rel)) report.revertedLocal.push(rel);
        }
    };
    const writeOpts: SyncWriteOptions = {disableFsync, ...(copyOwnershipFromParent ? {copyOwnershipFromParent: true} : {})};
    // 版本归档运行时：仅真正同步且开启版本保留时启用；收尾统一清理并落盘清单
    let versionRuntime: LanVersioningRuntime | null = null;
    if (versioning && !preview) {
        try {
            versionRuntime = buildVersioningRuntime(plugin, opts, await readLanVersionStore(plugin));
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 初始化版本归档失败，本轮不同步版本:", e);
        }
    }
    const archiveLocalBeforeChange = async (rel: string, note: string): Promise<boolean> => {
        return versionRuntime ? await archiveLanVersion(versionRuntime, rel, note) : false;
    };
    // 限速：发送/接收各自独立的令牌时间槽，0 = 不限
    const sendLimiter = makeLanRateLimiter(maxSendKbps);
    const recvLimiter = makeLanRateLimiter(maxRecvKbps);
    // 拉取待写入预算（参考 Syncthing PullerMaxPendingKiB）：所有拉取共用一份字节额度
    const pullPendingBudget = createLanPullPendingBudget(maxPendingKiB);
    // 时间片:到点只停「开始新文件」,正在传的文件照常收尾,基线逐文件已落盘
    const budgetDeadline = !preview && opts.budgetMs && opts.budgetMs > 0 ? Date.now() + opts.budgetMs : 0;
    const cap = opts.maxFileBytes && opts.maxFileBytes > 0 ? opts.maxFileBytes : syncMaxFileBytes();
    /** 用户从「跳过」条目里明确点了强制同步:绕过任务规则、单文件上限和删除墓碑 */
    const forcedPath = (rel: string): boolean => !!forcePaths?.has(rel);
    const capFor = (rel: string): number => {
        if (!forcedPath(rel)) return cap;
        const override = forceMaxFileBytes && forceMaxFileBytes > 0 ? forceMaxFileBytes : cap;
        return Math.max(cap, override);
    };
    const pushable = direction !== "pull";
    const pullable = direction !== "push";
    // 让远端后端把取消信号带到正在等待的 HTTP 请求上,而不是等当前文件跑完。
    remote.setSignal?.(signal);
    /** 记录每个路径最终的计划类型（参考 Syncthing FolderSummary：用于统计需处理/已同步文件数） */
    const plannedKinds = new Map<string, SyncPlanKind>();
    const plan = (rel: string, kind: SyncPlanKind, l?: FileMeta, r?: FileMeta, reason?: string): void => {
        plannedKinds.set(rel, kind);
        report.plan.push({path: rel, kind, size: l?.size, remoteSize: r?.size, ...(reason ? {reason} : {}), ...(choices?.[rel] ? {choice: choices[rel]} : {})});
        const extra = {
            ...(l?.size !== undefined ? {本地: l.size} : {}),
            ...(r?.size !== undefined ? {远端: r.size} : {}),
            ...(choices?.[rel] ? {选择: choices[rel]} : {}),
        };
        // 详细日志:每一条计划都留痕,页签里能直接看到「这个文件为什么不动」。
        // skip 会连续多轮重复出现,走 30 分钟去重;其他计划类型每次都记。
        if (kind === "skip") {
            logSkipOnce(taskId, rel, reason || "跳过", "plan:skip", extra);
        } else {
            detailLog(taskId, "info", `plan:${kind}`, reason || kind, {rel, data: extra});
        }
    };
    const aborted = (): boolean => !!signal?.aborted;
    const checkAbort = (): boolean => {
        if (!aborted()) return false;
        report.cancelled = true;
        return true;
    };
    // 桌面端 cap = Number.MAX_SAFE_INTEGER(不设上限),直接算 MB 会印出 8589934592MB,
    // 这种天文数字只会让人误以为配置错了,统一显示成「不限」。
    const capLabel = cap >= Number.MAX_SAFE_INTEGER / 2 ? "不限" : `${(cap / 1048576).toFixed(0)}MB`;
    detailLog(taskId, "info", "run-start", `${preview ? "预演" : "同步"}开始:方向 ${direction},单文件上限 ${capLabel}${budgetDeadline ? ",限时轮" : ""}`, {
        data: {localRoot, direction, preview, capMB: capLabel, mirrorDeletes, order},
    });

    // 取消可能发生在扫描/远端 list 的 await 中:网络请求被 Abort 打断后
    // 会抛 ECONNRESET 等错误,不能把它当同步失败——只要 signal 已 abort,
    // 就把已完成的报告标记为 cancelled 返回,由调用方展示「已取消/暂停」。
    let persistIgnoredDeletes: () => Promise<void> = async () => {};
    let finalizeSummaryStats: () => void = () => {};
    // 扫描阶段目录/文件读取失败收集（参考 Syncthing scanErrors → Failed Items）
    const scanErrors: Array<{rel: string; reason: string}> = [];
    try {
    onProgress?.("扫描本地与远端...");
    const effectiveRules = await withFolderStignore(rules, localFs, localRoot);
    if (effectiveRules !== rules) {
        const extraRules = effectiveRules.excludeRules.slice(String(rules.excludeRules || "").length).split(/\r?\n/).filter(l => l.trim() && !l.startsWith("//"));
        detailLog(taskId, "info", "stignore", `已读取本端目录 .stignore 规则 ${extraRules.length} 条`, {data: {附加规则: extraRules.slice(0, 20)}});
    }
    const allowPath = (rel: string): boolean => {
        if (pathStrategy?.(rel) === "none") return false;
        return forcedPath(rel) || (relPathAllowed(effectiveRules, rel) && (!pathFilter || pathFilter(rel)));
    };
    // 基线提前读:扫描时拿它跳过“size/mtime 未变”的重复哈希,
    // 而不是每个小文件都读一遍再算 SHA-256。
    const baselineAll = await loadBaseline(plugin);
    const scanHints: Record<string, ScanHint> = {};
    for (const [rel, b] of Object.entries(baselineAll[taskId] || {})) {
        scanHints[rel] = {
            size: b.size,
            mtimeMs: b.localMtime,
            ...(b.localHash ? {hash: b.localHash} : {}),
        };
    }
    // 扫描进度的节流上报:目录遍历很快,逐目录直发会把界面刷成走马灯,
    // 默认 300ms 一条(任务可用 scanProgressIntervalSec 调整,参考 Syncthing ScanProgressIntervalS);
    // 详细日志另外按 2s 采样,避免上万条把环形缓冲挤爆。
    const scanUiIntervalMs = resolveLanScanProgressIntervalMs({scanProgressIntervalSec});
    const scanReporter = (side: string) => {
        let lastUi = 0;
        let lastLog = 0;
        let lastText = "";
        return (dir: string, files: number): void => {
            const now = Date.now();
            const shown = dir.length > 48 ? "…" + dir.slice(-48) : dir;
            if (now - lastUi >= scanUiIntervalMs) {
                lastUi = now;
                const text = `扫描${side} ${files} 个文件 · ${shown}`;
                if (text !== lastText) {
                    lastText = text;
                    onProgress?.(text);
                }
            }
            if (now - lastLog >= 2000) {
                lastLog = now;
                detailLog(taskId, "info", "scan", `扫描${side} ${files} 个文件`, {rel: dir, data: {文件数: files}});
            }
        };
    };
    const scanLocal = scanReporter("本端");
    const scanRemote = scanReporter("对端");
    // 本端因云盘未下载而跳过的路径（不参与本端扫描/远端比对，保留原基线，避免误判删除或拉取覆盖）
    const cloudSkipped = new Set<string>();
    onProgress?.(`扫描本端 ${localRoot} …`);
    //
    // 设备隧道对端(手机)的扫描发生在手机侧,这里只能在拿到清单后报总数;
    // 对端支持回传进度时会走 scanRemote 逐目录刷新。
    const localScanOptions: SyncScanOptions = {
        junctionsAsDirs,
        autoNormalize,
        keepTemporariesMs,
        skipCloudPlaceholders,
        ...(signal ? {signal} : {}),
        onCloudPlaceholderSkip: (rel: string) => cloudSkipped.add(rel),
        onScanError: (rel, reason) => {
            const norm = String(rel ?? "").trim() ? normalizeLanFailedItemPath(rel) : "";
            const itemRel = norm || ".";
            if (scanErrors.length >= MAX_FAILED_ITEMS_PER_TASK) return;
            if (scanErrors.some(item => item.rel === itemRel)) return;
            scanErrors.push({rel: itemRel, reason: String(reason || "扫描失败").slice(0, 500)});
        },
    };
    let remoteListScanErrors: LanRemoteListScanError[] = [];
    let remoteListScanErrorsTruncated = false;
    const [allLocal, allRemote] = await Promise.all([
        localFs.scan(localRoot, allowPath, scanHints, scanLocal, localScanOptions),
        (async () => {
            const t0 = Date.now();
            // 设备隧道(手机)的扫描在手机侧跑:轮询对端的 /scan-state,
            // 把「正在扫哪个目录、已经多少个文件」照实报出来,别停在「扫描…」不动。
            let poll: ReturnType<typeof setInterval> | undefined;
            if (remote.scanState) {
                poll = setInterval(() => {
                    void (async () => {
                        const st = await remote.scanState?.();
                        if (!st) return;
                        if (!st.running) return;
                        scanRemote(st.dir || "/", st.files);
                    })();
                }, 1500);
            } else {
                poll = setInterval(() => {
                    const sec = Math.round((Date.now() - t0) / 1000);
                    onProgress?.(sec < 3 ? "扫描对端：请求目录清单…"
                        : `扫描对端… 已等待 ${sec}s（手机端正在遍历目录）`);
                }, 2000);
            }
            try {
                const list = await remote.list(scanHints, info => {
                    if (!info) return;
                    remoteListScanErrors = Array.isArray(info.scanErrors)
                        ? info.scanErrors.map(item => ({rel: String(item?.rel ?? ""), reason: String(item?.reason || "")}))
                        : [];
                    remoteListScanErrorsTruncated = info.scanErrorsTruncated === true;
                });
                scanRemote("/", Object.keys(list).length);
                onProgress?.(`对端清单 ${Object.keys(list).length} 个文件，开始比对…`);
                return list;
            } finally {
                if (poll) clearInterval(poll);
            }
        })(),
    ]);
    if (checkAbort()) return report;
    // 本机扫描失败路径（参考 Syncthing scanErrors）：目录读取失败时错误路径覆盖整棵子树，
    // 单文件 stat 失败只覆盖自身。这些路径的本地状态未知，不能按「本机已删除/本地缺少」处理，
    // 否则权限抖动、云盘挂载瞬时失败会把基线里的文件误判成本机删除并传播到对端。
    const localScanErrorPrefixes = new Set<string>();
    for (const item of scanErrors) {
        if (item?.rel === "." || !String(item?.rel || "").trim()) {
            localScanErrorPrefixes.add("");
            continue;
        }
        const norm = normalizeLanFailedItemPath(item?.rel);
        if (norm) localScanErrorPrefixes.add(norm);
    }
    const isLocalScanErrorPath = (rel: string): boolean => {
        if (localScanErrorPrefixes.has("")) return true;
        let norm = normalizeLanFailedItemPath(rel);
        if (!norm) return false;
        for (;;) {
            if (localScanErrorPrefixes.has(norm)) return true;
            const slash = norm.lastIndexOf("/");
            if (slash <= 0) return false;
            norm = norm.slice(0, slash);
        }
    };
    // 对端 /list 扫描失败路径（参考 Syncthing scanErrors）：远端清单里这些路径缺失不代表文件被删，
    // 本地状态与基线必须原样保留，也不能把本端文件推进/覆盖到对端状态未知的区域。
    const remoteScanErrorPrefixes = new Set<string>();
    const addRemoteScanError = (rawRel: unknown, rawReason: unknown): void => {
        const prefix = normalizeLanRemoteListScanErrorRel(rawRel);
        if (remoteScanErrorPrefixes.has(prefix)) return;
        remoteScanErrorPrefixes.add(prefix);
        const itemRel = prefix || ".";
        if (scanErrors.length >= MAX_FAILED_ITEMS_PER_TASK) return;
        if (scanErrors.some(item => item.rel === itemRel)) return;
        scanErrors.push({rel: itemRel, reason: `对端扫描失败: ${String(rawReason || "扫描失败").slice(0, 480)}`});
    };
    for (const item of remoteListScanErrors) addRemoteScanError(item?.rel, item?.reason);
    if (remoteListScanErrorsTruncated) addRemoteScanError("", "对端扫描错误列表不完整，远端目录状态未知");
    const isRemoteScanErrorPath = (rel: string): boolean => {
        if (remoteScanErrorPrefixes.has("")) return true;
        let norm = normalizeLanFailedItemPath(rel);
        if (!norm) return false;
        for (;;) {
            if (remoteScanErrorPrefixes.has(norm)) return true;
            const slash = norm.lastIndexOf("/");
            if (slash <= 0) return false;
            norm = norm.slice(0, slash);
        }
    };
    if (remoteScanErrorPrefixes.size) {
        const count = remoteScanErrorPrefixes.size;
        onProgress?.(`对端有 ${count} 个路径扫描失败，本次不会按对端缺失删除/覆盖本端文件`);
        detailLog(taskId, "warn", "remote-scan-errors",
            `对端清单存在 ${count} 个扫描失败路径（远端状态未知，相关路径已跳过并保留基线）`,
            {data: {失败路径: Array.from(remoteScanErrorPrefixes).slice(0, 20), 截断: remoteListScanErrorsTruncated}});
    }
    // 任务规则只作用于**同步范围**(双方都按同一套规则过滤,范围不一致的一侧条目按"另一侧不存在"处理)
    const local: Record<string, FileMeta> = {};
    for (const [rel, st] of Object.entries(allLocal)) {
        if (allowPath(rel) && !cloudSkipped.has(rel)) local[rel] = st;
    }
    const remoteMap: Record<string, FileMeta> = {};
    for (const [rel, st] of Object.entries(allRemote)) {
        // 本端是未下载的云盘占位文件时，即使对端有同名文件也先跳过：不拉取覆盖、不触发下载
        if (allowPath(rel) && !cloudSkipped.has(rel) && !isRemoteScanErrorPath(rel)) remoteMap[rel] = st;
    }
    if (cloudSkipped.size) {
        onProgress?.(`已跳过 ${cloudSkipped.size} 个未下载的云盘占位文件`);
        detailLog(taskId, "info", "cloud-placeholder-skip",
            `已跳过 ${cloudSkipped.size} 个未下载的云盘占位文件（不上传、不拉取、保留基线）`,
            {data: {数量: cloudSkipped.size, 示例: Array.from(cloudSkipped).slice(0, 10)}});
    }
    // 文件夹摘要统计（参考 Syncthing FolderSummary）：按扫描范围内的两侧文件与最终计划区分
    // 「需处理」（有 plan 条目：推送/拉取/删除/冲突/跳过）与「已同步」（无动作）。
    const ignoreRuleCount = String(effectiveRules.excludeRules || "").split(/\r?\n/).filter(line => {
        const text = line.trim();
        return !!text && !text.startsWith("//") && !text.startsWith("#");
    }).length;
    finalizeSummaryStats = (): void => {
        if (report.stats) return;
        const receiveOnly = [...(report.localChanges || []), ...(report.localAdditions || []), ...(report.localDeletions || [])];
        const doneRemote = new Set<string>();
        if (!preview) {
            for (const rel of report.pushed || []) doneRemote.add(rel);
            for (const rel of report.deletedRemote || []) doneRemote.add(rel);
            for (const rel of report.autoMerged || []) doneRemote.add(rel);
            for (const pair of report.renamedRemote || []) {
                const parts = String(pair || "").split("→");
                for (const part of parts) {
                    const rel = part.trim();
                    if (rel) doneRemote.add(rel);
                }
            }
        }
        const choicesByPath = new Map<string, SyncPlanChoice>();
        for (const item of report.plan || []) {
            if (item && item.path && item.choice) choicesByPath.set(item.path, item.choice);
        }
        const remotePlanned = collectLanRemotePlannedPaths({
            plannedKinds,
            planChoices: choicesByPath,
            local,
            remote: remoteMap,
            invalidPaths: windowsBlocked.keys(),
            ignoredPaths: [...(report.ignoredRemoteDeletes || []), ...(report.remoteDeleted || [])],
            donePaths: doneRemote,
            preview,
        });
        report.stats = computeLanSyncSummaryStats(
            local,
            remoteMap,
            plannedKinds.keys(),
            ignoreRuleCount,
            windowsBlocked.keys(),
            receiveOnly,
            report.localDeletions || [],
            remotePlanned,
        );
        // 供 /rest/db/need 风格待处理清单使用（与摘要统计 remoteNeedFiles 完全同源）
        report.remoteNeedPaths = remotePlanned.slice();
    };

    onProgress?.("比对差异...");
    let baseline: Record<string, BaselineEntry> = baselineAll[taskId] || {};
    // 基线只对“同一个本端根 + 同一个远端根”成立。换目录后继续沿用旧基线，
    // 会把新目录里不存在的旧文件全部判成“本机已删除”并提交远端删除。
    const scope = {
        localRoot: normBaselineScope(localRoot),
        remoteIdentity: normBaselineScope(remoteIdentity || ""),
    };
    const scopes = await loadBaselineScopes(plugin);
    const prevScope = scopes[taskId];
    const remoteChanged = !!remoteIdentity && !!prevScope
        && !sameBaselineRemoteIdentity(prevScope.remoteIdentity, scope.remoteIdentity);
    if (prevScope && (prevScope.localRoot !== scope.localRoot || remoteChanged)) {
        baselineAll[taskId] = {};
        baseline = {};
        scopes[taskId] = scope;
        await flushBaseline(plugin);
        await saveBaselineScopes(plugin);
        onProgress?.("本端/远端目录已变更，已重置同步基线");
    } else if (!prevScope) {
        scopes[taskId] = scope;
        await saveBaselineScopes(plugin);
    } else if (remoteIdentity && prevScope.remoteIdentity !== scope.remoteIdentity) {
        // 旧格式(地址|共享根)仅升级成规范身份,不重置基线
        prevScope.remoteIdentity = scope.remoteIdentity;
        await saveBaselineScopes(plugin);
    }
    // 同侧前后比较:有哈希用哈希,任何一侧缺哈希就回退 size+mtime。
    // size 任意一侧未知(SIZE_UNKNOWN,内核 readDir 不给体积)时,只比 mtime —— 未知不等于 0。
    const sizeDiffers = (a: number, b: number): boolean => sizeKnown(a) && sizeKnown(b) && a !== b;
    const mtWindow = Math.max(0, Number(modTimeWindowMs) || 0);
    const mtimeDiffers = (a: number, b: number): boolean => {
        if (mtWindow <= 0) return a !== b;
        if (!Number.isFinite(a) || !Number.isFinite(b)) return a !== b;
        return Math.abs(a - b) > mtWindow;
    };
    const localChangedOf = (l: FileMeta, b: BaselineEntry): boolean =>
        (l.hash && b.localHash ? l.hash !== b.localHash : sizeDiffers(l.size, b.size) || mtimeDiffers(l.mtimeMs, b.localMtime))
        || lanSyncPermissionsChanged(l.permissions, b.localPermissions);
    const remoteChangedOf = (r: FileMeta, b: BaselineEntry): boolean =>
        (r.hash && b.remoteHash ? r.hash !== b.remoteHash : sizeDiffers(r.size, b.remoteSize) || mtimeDiffers(r.mtimeMs, b.remoteMtime))
        || lanSyncPermissionsChanged(r.permissions, b.remotePermissions);
    const baselineSidesAgree = (b: BaselineEntry): boolean => {
        if (b.localHash && b.remoteHash) return b.localHash === b.remoteHash;
        return !(sizeKnown(b.size) && sizeKnown(b.remoteSize) && b.size !== b.remoteSize);
    };
    const baselineLocalMatches = (l: FileMeta, b: BaselineEntry): boolean => {
        if (lanSyncPermissionsChanged(l.permissions, b.localPermissions)) return false;
        if (l.hash && b.localHash) return l.hash === b.localHash;
        return !sizeDiffers(l.size, b.size) && l.mtimeMs > 0 && b.localMtime > 0 && !mtimeDiffers(l.mtimeMs, b.localMtime);
    };
    const baselineRemoteMatches = (r: FileMeta, b: BaselineEntry): boolean => {
        if (lanSyncPermissionsChanged(r.permissions, b.remotePermissions)) return false;
        if (r.hash && b.remoteHash) return r.hash === b.remoteHash;
        return !sizeDiffers(r.size, b.remoteSize) && r.mtimeMs > 0 && b.remoteMtime > 0 && !mtimeDiffers(r.mtimeMs, b.remoteMtime);
    };

    // 大小写冲突先于比对处理：命中路径从两侧清单同时移除并记入 conflicts，
    // 既不覆盖本端已有文件，也不把本端路径当成「对端已删除」跟随删除。
    // 例外：基线证明两侧是同一个文件、仅一侧改了大小写时，放行给后面的重命名捷径处理，
    // 否则 Windows/macOS 的仅大小写改名会被误判成大小写冲突而卡死。
    const caseConflicts = findLanCaseConflicts(local, remoteMap, caseSensitiveFS);
    for (const group of caseConflicts) {
        const localNames = group.rels.filter(rel => !!local[rel]);
        const remoteNames = group.rels.filter(rel => !!remoteMap[rel]);
        if (localNames.length === 1 && remoteNames.length === 1
            && localNames[0] !== remoteNames[0]
            && localNames[0].toLowerCase() === remoteNames[0].toLowerCase()) {
            const lName = localNames[0];
            const rName = remoteNames[0];
            const bL = baseline[lName];
            const bR = baseline[rName];
            const canCaseRename = !forcedPath(lName) && !forcedPath(rName)
                && !choices?.[lName] && !choices?.[rName];
            let caseOnlyRename = false;
            if (canCaseRename && bR && !bL && baselineSidesAgree(bR)) {
                // 本机只改了大小写：远端仍是基线旧名且未改，本机新名内容等于基线旧内容
                caseOnlyRename = baselineLocalMatches(local[lName], bR)
                    && !remoteChangedOf(remoteMap[rName], bR);
            } else if (canCaseRename && bL && !bR && baselineSidesAgree(bL)) {
                // 远端只改了大小写：本机仍是基线旧名且未改，远端新名内容等于基线旧内容
                caseOnlyRename = !localChangedOf(local[lName], bL)
                    && baselineRemoteMatches(remoteMap[rName], bL);
            }
            if (caseOnlyRename) {
                detailLog(taskId, "info", "case-only-rename",
                    `检测到仅大小写改名：${rName} → ${lName}（交由重命名捷径处理）`,
                    {rel: lName, data: {本端: lName, 远端: rName}});
                continue;
            }
        }
        for (const rel of group.rels) {
            const l = local[rel];
            const r = remoteMap[rel];
            delete local[rel];
            delete remoteMap[rel];
            report.conflicts.push(rel);
            plan(rel, "conflict", l, r, group.reason);
            detailLog(taskId, "warn", "case-conflict", group.reason, {rel, data: {本端: l?.size, 远端: r?.size}});
        }
        onProgress?.(group.reason);
    }
    // 安全阀：本地扫描为空/只剩极少数文件但基线仍有一大批条目，最可能是
    // 移动端路径错、目录未就绪，或任务换过本端根。若继续按三方比对，会把
    // 每一个远端文件判成「本机已删除」并清空云端。
    const localCount = Object.keys(local).length;
    const scopedBaselineCount = Object.keys(baseline).filter(rel => allowPath(rel) && !cloudSkipped.has(rel)).length;
    // 扫描失败路径的本地状态未知：既不算“本机已消失”，也不计入防误删安全阀的分母/分子，
    // 避免一个不可读子目录让整个任务误报“本地目录只扫描到 N 项”而拒绝同步其他正常路径。
    const deletionCandidateBaseline = Object.keys(baseline)
        .filter(rel => allowPath(rel) && !cloudSkipped.has(rel) && !isLocalScanErrorPath(rel));
    const deletionScopedBaselineCount = deletionCandidateBaseline.length;
    const remoteMissingLocal = deletionCandidateBaseline.filter(rel => !local[rel] && remoteMap[rel]).length;
    const massRemoteDeletion = remoteMissingLocal >= 20
        && deletionScopedBaselineCount > 0
        && localCount <= deletionScopedBaselineCount * 0.25
        && remoteMissingLocal >= deletionScopedBaselineCount * 0.5;
    // 只同步选定路径时(preserveFilteredBaseline)不走全量防误删保护:本地扫描本来就只剩选定路径。
    if (pushable && !opts.preserveFilteredBaseline && deletionScopedBaselineCount > 0 && (localCount === 0 || massRemoteDeletion)) {
        throw new Error(
            `本地同步目录「${localRoot}」只扫描到 ${localCount} 个文件，但同步基线里有 ${deletionScopedBaselineCount} 项，` +
            `其中 ${remoteMissingLocal} 项远端仍存在。若继续，会把它们当成“本机已删除”并清空远端。` +
            "本次同步已停止；请检查本端目录是否正确，或在任务里点「重置基线…」后重新预览/同步。"
        );
    }
    const remoteCount = Object.keys(remoteMap).length;
    if (localCount === 0 && pullable && remoteCount > 0) {
        onProgress?.(`本地目录为空，准备从云端拉取 ${remoteCount} 个文件…`);
    }
    // 旧基线的副本:未访问到的条目保留原值(中途崩溃不丢基线)
    const next: Record<string, BaselineEntry> = {...baseline};
    const commit = (rel: string, entry: BaselineEntry | null): void => {
        if (entry) next[rel] = entry; else delete next[rel];
        if (!preview) {
            baselineAll[taskId] = next;
            scheduleBaselineSave(plugin, baselineFlushMs);
        }
    };
    // 未改动/跳过时顺手把补算出来的哈希写进基线(旧基线升级后下一轮即可走哈希)
    const refresh = (b: BaselineEntry, l?: FileMeta, r?: FileMeta): BaselineEntry => {
        const lp = normalizeLanSyncPermissions(l?.permissions);
        const rp = normalizeLanSyncPermissions(r?.permissions);
        return {
            ...b,
            ...(l?.hash ? {localHash: l.hash} : {}),
            ...(r?.hash ? {remoteHash: r.hash} : {}),
            ...(lp !== undefined ? {localPermissions: lp} : {}),
            ...(rp !== undefined ? {remotePermissions: rp} : {}),
        };
    };
    const rels = Array.from(new Set([...Object.keys(local), ...Object.keys(remoteMap), ...Object.keys(baseline)]));
    // 文件传输顺序（Syncthing Pull Order 对齐）：random/alphabetic/smallest/largest/oldest/newest
    if (transferOrder && transferOrder !== "default") {
        const metaOfRel = (rel: string): FileMeta | undefined => local[rel] || remoteMap[rel];
        const sizeOfRel = (rel: string): number => {
            const m = metaOfRel(rel);
            return m && sizeKnown(m.size) ? m.size : 0;
        };
        const mtimeOfRel = (rel: string): number => {
            const m = metaOfRel(rel);
            return m && Number.isFinite(m.mtimeMs) ? m.mtimeMs : 0;
        };
        if (transferOrder === "alphabetic") rels.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        else if (transferOrder === "smallest") rels.sort((a, b) => sizeOfRel(a) - sizeOfRel(b) || (a < b ? -1 : 1));
        else if (transferOrder === "largest") rels.sort((a, b) => sizeOfRel(b) - sizeOfRel(a) || (a < b ? -1 : 1));
        else if (transferOrder === "oldest") rels.sort((a, b) => mtimeOfRel(a) - mtimeOfRel(b) || (a < b ? -1 : 1));
        else if (transferOrder === "newest") rels.sort((a, b) => mtimeOfRel(b) - mtimeOfRel(a) || (a < b ? -1 : 1));
        else if (transferOrder === "random") {
            for (let i = rels.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [rels[i], rels[j]] = [rels[j], rels[i]];
            }
        }
        detailLog(taskId, "info", "transfer-order", `文件传输顺序: ${transferOrder}`, {data: {顺序: transferOrder, 数量: rels.length}});
    }
    // 已忽略的对端删除标记：每次运行直接读盘（daemon/渲染层不共享内存缓存）；
    // 预览只做内存推演不落盘，真正同步时在收尾/异常路径统一持久化。
    const ignoredStore = await loadLanIgnoredDeleteStore(plugin);
    const ignoredTaskMap: Record<string, LanIgnoredRemoteDelete> =
        ignoredStore.tasks[taskId] || (ignoredStore.tasks[taskId] = {});
    let ignoredDirty = false;
    persistIgnoredDeletes = async (): Promise<void> => {
        if (preview || !ignoredDirty) return;
        const snapshot = ignoredStore;
        ignoredDirty = false;
        try {
            await saveLanIgnoredDeleteStore(plugin, snapshot);
        } catch (e) {
            ignoredDirty = true;
            console.warn("[siyuan-virtual-tree] 保存已忽略的对端删除标记失败:", e);
        }
    };
    const clearIgnoredForPath = (rel: string): boolean => {
        if (!ignoredTaskMap[rel]) return false;
        delete ignoredTaskMap[rel];
        if (Object.keys(ignoredTaskMap).length) ignoredStore.tasks[taskId] = ignoredTaskMap;
        else delete ignoredStore.tasks[taskId];
        ignoredDirty = true;
        return true;
    };
    const markIgnoredPath = (rel: string, l: FileMeta, dir?: string): void => {
        if (preview) return;
        ignoredTaskMap[rel] = {
            taskId,
            path: rel,
            ...(dir ? {dir} : {}),
            markedAt: Date.now(),
            ...(remoteIdentity ? {remoteIdentity} : {}),
            ...(ignoredDeletePeer ? {peerLabel: ignoredDeletePeer} : {}),
            ...(localRoot ? {localRoot} : {}),
            ...(Number.isFinite(l.size) && l.size >= 0 ? {size: l.size} : {}),
            ...(l.mtimeMs > 0 ? {localMtime: l.mtimeMs} : {}),
        };
        ignoredStore.tasks[taskId] = ignoredTaskMap;
        ignoredDirty = true;
    };
    // ===== 重命名捷径 + Windows 非法文件名防护（对齐 Syncthing folder_sendrecv.go processNeeded）=====
    // 文件在某一侧改名后，旧路径看起来像删除、新路径看起来像完整新增。若两侧内容与基线一致，
    // 直接在本机/对端 rename 即可，避免「删旧 + 整份重传/重下」；同时把这类成对路径排除在
    // 批量删除保护之外，避免一次批量改名被误判成大量删除。
    const windowsBlocked = new Map<string, string>();
    const renameDone = new Set<string>();
    // 成对改名路径（即使对端不支持 rename、回退成删旧+传新，也应该算改名而不是批量删除）
    const renamePairPaths = new Set<string>();
    interface RenameShortcut {
        oldRel: string;
        newRel: string;
        kind: "local" | "remote";
        oldBase: BaselineEntry;
        localMeta?: FileMeta;
        remoteMeta?: FileMeta;
    }
    const renameShortcuts: RenameShortcut[] = [];
    const renameContentKey = (size: number, mtimeMs: number): string => {
        if (!(mtimeMs > 0)) return "";
        return `${sizeKnown(size) ? Math.trunc(size) : "?"}|${Math.trunc(mtimeMs)}`;
    };
    const renameBaselineKeys = (size: number, mtimeMs: number): string[] => {
        const exact = renameContentKey(size, mtimeMs);
        if (!exact) return [];
        // 内核扫描可能拿不到新文件的体积(未知),用 mtime 键兜底仍能识别改名
        const unknownSize = `?|${Math.trunc(mtimeMs)}`;
        return exact === unknownSize ? [exact] : [exact, unknownSize];
    };
    if (!preserveFilteredBaseline) {
        const canRenamePair = (rel: string): boolean =>
            !!rel && allowPath(rel) && !cloudSkipped.has(rel) && !forcedPath(rel) && !choices?.[rel] && !ignoredTaskMap[rel]
            && !isLocalScanErrorPath(rel) && !isRemoteScanErrorPath(rel);
        const claimed = new Set<string>();
        const addKey = (map: Map<string, string[]>, key: string, rel: string): void => {
            const list = map.get(key);
            if (list) list.push(rel);
            else map.set(key, [rel]);
        };
        const pullOldByKey = new Map<string, string[]>();
        const pushOldByKey = new Map<string, string[]>();
        for (const [rel, b] of Object.entries(baseline)) {
            if (!canRenamePair(rel) || !baselineSidesAgree(b)) continue;
            if (!(b.localMtime > 0) || !(b.remoteMtime > 0)) continue;
            const l = local[rel];
            const r = remoteMap[rel];
            if (pullable && l && !r && !localChangedOf(l, b)) {
                for (const key of renameBaselineKeys(b.remoteSize, b.remoteMtime)) addKey(pullOldByKey, key, rel);
            }
            if (pushable && !l && r && !remoteChangedOf(r, b)) {
                for (const key of renameBaselineKeys(b.size, b.localMtime)) addKey(pushOldByKey, key, rel);
            }
        }
        // 远端改名 → 本机直接 rename(不重新下载)
        if (pullable) {
            for (const rel of Object.keys(remoteMap).sort()) {
                if (claimed.has(rel) || local[rel] || baseline[rel] || !canRenamePair(rel)) continue;
                const rNew = remoteMap[rel];
                const key = renameContentKey(rNew.size, rNew.mtimeMs);
                const candidates = key ? pullOldByKey.get(key) : undefined;
                if (!candidates?.length) continue;
                for (const oldRel of candidates) {
                    if (claimed.has(oldRel)) continue;
                    const lOld = local[oldRel];
                    const rOld = remoteMap[oldRel];
                    const bOld = baseline[oldRel];
                    if (!lOld || rOld || !bOld || !baselineSidesAgree(bOld) || !canRenamePair(oldRel)) continue;
                    if (localChangedOf(lOld, bOld) || !baselineRemoteMatches(rNew, bOld)) continue;
                    claimed.add(oldRel);
                    claimed.add(rel);
                    const winReason = windowsInvalidFilenameReason(rel);
                    if (localIsWindows && winReason) {
                        const why = `远端重命名为 Windows 不兼容文件名「${rel}」：${winReason}；本机保留旧文件「${oldRel}」`;
                        windowsBlocked.set(oldRel, why);
                        windowsBlocked.set(rel, why);
                        break;
                    }
                    renamePairPaths.add(oldRel);
                    renamePairPaths.add(rel);
                    renameShortcuts.push({oldRel, newRel: rel, kind: "local", oldBase: bOld, localMeta: lOld, remoteMeta: rNew});
                    break;
                }
            }
        }
        // 本机改名 → 对端直接 rename(不重新上传;仅对声明支持 rename 的新版对端开启)
        if (pushable) {
            for (const rel of Object.keys(local).sort()) {
                if (claimed.has(rel) || remoteMap[rel] || baseline[rel] || !canRenamePair(rel)) continue;
                const lNew = local[rel];
                const key = renameContentKey(lNew.size, lNew.mtimeMs);
                const candidates = key ? pushOldByKey.get(key) : undefined;
                if (!candidates?.length) continue;
                for (const oldRel of candidates) {
                    if (claimed.has(oldRel)) continue;
                    const lOld = local[oldRel];
                    const rOld = remoteMap[oldRel];
                    const bOld = baseline[oldRel];
                    if (lOld || !rOld || !bOld || !baselineSidesAgree(bOld) || !canRenamePair(oldRel)) continue;
                    if (remoteChangedOf(rOld, bOld) || !baselineLocalMatches(lNew, bOld)) continue;
                    claimed.add(oldRel);
                    claimed.add(rel);
                    const winReason = windowsInvalidFilenameReason(rel);
                    if (remoteIsWindows && winReason) {
                        const why = `重命名目标「${rel}」${winReason}；对端为 Windows，未删除对端旧文件「${oldRel}」`;
                        windowsBlocked.set(oldRel, why);
                        windowsBlocked.set(rel, why);
                        break;
                    }
                    renamePairPaths.add(oldRel);
                    renamePairPaths.add(rel);
                    if (remoteRenameAvailable) {
                        renameShortcuts.push({oldRel, newRel: rel, kind: "remote", oldBase: bOld, localMeta: lNew, remoteMeta: rOld});
                    }
                    // 旧对端不支持 rename：不生成捷径，由主循环按「删旧 + 传新」处理，
                    // 但成对路径已记入 renamePairPaths，不会被批量删除保护误判。
                    break;
                }
            }
        }
    }
    // 非重命名场景的 Windows 非法文件名防护：对端/本机任一侧是 Windows 时明确跳过并说明原因，
    // 而不是写入失败后每轮重试（对齐 Syncthing WindowsInvalidFilename 的跳过语义）。
    if (localIsWindows || remoteIsWindows) {
        for (const rel of rels) {
            if (windowsBlocked.has(rel) || !allowPath(rel)) continue;
            const reason = windowsInvalidFilenameReason(rel);
            if (!reason) continue;
            const side = remoteIsWindows && local[rel] ? "对端为 Windows，已跳过上传" : localIsWindows && remoteMap[rel] ? "本机为 Windows，已跳过拉取" : "已跳过";
            windowsBlocked.set(rel, `${reason}；${side}`);
        }
    }
    // 执行重命名捷径（预演只更新内存计划，不触碰文件）；失败的 pair 不加入 renameDone，
    // 回退到主循环按普通「删旧 + 同步新」处理，同时仍会被批量删除保护正确统计。
    const runRenameShortcut = async (sc: RenameShortcut): Promise<boolean> => {
        const oldBase = sc.oldBase;
        const localMeta = sc.localMeta || local[sc.newRel] || local[sc.oldRel];
        const remoteMeta = sc.remoteMeta || remoteMap[sc.newRel] || remoteMap[sc.oldRel];
        if (!localMeta || !remoteMeta) return false;
        const oldLocal = local[sc.oldRel];
        const oldRemote = remoteMap[sc.oldRel];
        const isLocal = sc.kind === "local";
        const reasonText = isLocal
            ? `重命名捷径：${sc.oldRel} → ${sc.newRel}（本机直接重命名，不重新下载）`
            : `重命名捷径：${sc.oldRel} → ${sc.newRel}（远端直接重命名，不重新上传）`;
        const makeBaseline = (lMeta: FileMeta, rMeta: FileMeta): BaselineEntry => {
            const size = sizeKnown(lMeta.size) ? lMeta.size : oldBase.size;
            const remoteSize = sizeKnown(rMeta.size) ? rMeta.size : oldBase.remoteSize;
            const localMtime = lMeta.mtimeMs > 0 ? lMeta.mtimeMs : oldBase.localMtime;
            const remoteMtime = rMeta.mtimeMs > 0 ? rMeta.mtimeMs : oldBase.remoteMtime;
            return {
                size,
                localMtime,
                remoteSize,
                remoteMtime,
                ...(lMeta.hash || oldBase.localHash ? {localHash: lMeta.hash || oldBase.localHash} : {}),
                ...(rMeta.hash || oldBase.remoteHash ? {remoteHash: rMeta.hash || oldBase.remoteHash} : {}),
            };
        };
        const finish = (lMeta: FileMeta, rMeta: FileMeta): void => {
            const appliedLocal: FileMeta = {size: sizeKnown(lMeta.size) ? lMeta.size : oldBase.size, mtimeMs: lMeta.mtimeMs > 0 ? lMeta.mtimeMs : oldBase.localMtime, ...(lMeta.hash || oldBase.localHash ? {hash: lMeta.hash || oldBase.localHash} : {})};
            const appliedRemote: FileMeta = {size: sizeKnown(rMeta.size) ? rMeta.size : oldBase.remoteSize, mtimeMs: rMeta.mtimeMs > 0 ? rMeta.mtimeMs : oldBase.remoteMtime, ...(rMeta.hash ? {hash: rMeta.hash} : {})};
            plan(sc.newRel, isLocal ? "pull" : "push", appliedLocal, appliedRemote, reasonText);
            if (isLocal) {
                report.renamedLocal ||= [];
                report.renamedLocal.push(`${sc.oldRel} → ${sc.newRel}`);
                detailLog(taskId, "info", "rename-local-shortcut", `重命名捷径：本机 ${sc.oldRel} → ${sc.newRel}（未重新下载内容）`, {rel: sc.newRel, data: {原路径: sc.oldRel, 新路径: sc.newRel}});
            } else {
                report.renamedRemote ||= [];
                report.renamedRemote.push(`${sc.oldRel} → ${sc.newRel}`);
                detailLog(taskId, "info", "rename-remote-shortcut", `重命名捷径：对端 ${sc.oldRel} → ${sc.newRel}（未重新上传内容）`, {rel: sc.newRel, data: {原路径: sc.oldRel, 新路径: sc.newRel}});
            }
            commit(sc.oldRel, null);
            commit(sc.newRel, makeBaseline(lMeta, rMeta));
            clearIgnoredForPath(sc.oldRel);
            clearIgnoredForPath(sc.newRel);
            renameDone.add(sc.oldRel);
            renameDone.add(sc.newRel);
            onProgress?.(`${isLocal ? "本机" : "对端"}重命名 ${sc.oldRel} → ${sc.newRel}`);
        };
        if (preview) {
            finish(localMeta, remoteMeta);
            return true;
        }
        if (isLocal) {
            if (!localFs.rename) return false;
            try {
                await localFs.rename(localRoot, sc.oldRel, sc.newRel);
                const st = await localFs.stat(localRoot, sc.newRel);
                if (!st) throw new Error("重命名后查不到目标文件");
                finish({...localMeta, ...(sizeKnown(st.size) ? {size: st.size} : {}), ...(st.mtimeMs > 0 ? {mtimeMs: st.mtimeMs} : {})}, remoteMeta);
                return true;
            } catch (e) {
                if (isTransientSyncError(e)) throw e;
                detailLog(taskId, "warn", "rename-local-fallback", `重命名捷径失败，回退普通同步: ${(e as Error)?.message || e}`, {rel: sc.oldRel, data: {新路径: sc.newRel}});
                return false;
            }
        }
        if (!remote.rename) return false;
        try {
            const res = await remote.rename(sc.oldRel, sc.newRel);
            const rNewSize = res?.size !== undefined && sizeKnown(Number(res.size)) ? Number(res.size) : remoteMeta.size;
            const rNewMtime = Number(res?.mtimeMs) > 0 ? Number(res.mtimeMs) : remoteMeta.mtimeMs;
            if (sizeKnown(rNewSize) && sizeKnown(localMeta.size) && rNewSize !== localMeta.size) {
                throw new Error(`重命名后体积不一致(${rNewSize} ≠ ${localMeta.size})`);
            }
            finish(localMeta, {...remoteMeta, ...(sizeKnown(rNewSize) ? {size: rNewSize} : {}), ...(rNewMtime > 0 ? {mtimeMs: rNewMtime} : {})});
            return true;
        } catch (e) {
            if (isTransientSyncError(e)) throw e;
            detailLog(taskId, "warn", "rename-remote-fallback", `远端重命名捷径失败，回退普通同步: ${(e as Error)?.message || e}`, {rel: sc.oldRel, data: {新路径: sc.newRel}});
            return false;
        }
    };
    for (let i = 0; i < renameShortcuts.length; i++) {
        if (aborted()) break;
        if (i > 0 && i % 20 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
        await runRenameShortcut(renameShortcuts[i]);
    }
    const ancestorsOf = (rel: string): string[] => {
        const parts = rel.split("/");
        const out: string[] = [];
        for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
        return out;
    };
    // 对端整个文件夹被删时，给这些文件打上同一个目录分组信息，面板里按文件夹聚合；
    // 仅当该目录下所有「原先在远端、且仍在同步范围内」的文件都同时缺在远端、
    // 且远端目录下确实一个文件都不剩时才归组，避免把单个文件删除误显示成整目录删除。
    const deletedFolderOf = new Map<string, string>();
    if (ignoreRemoteDeletes) {
        const candidates = new Set<string>();
        for (const rel of Object.keys(baseline)) {
            if (!allowPath(rel) || forcedPath(rel) || ignoredTaskMap[rel]) continue;
            if (renameDone.has(rel) || renamePairPaths.has(rel) || windowsBlocked.has(rel)) continue;
            if (isLocalScanErrorPath(rel) || isRemoteScanErrorPath(rel)) continue;
            const l = local[rel];
            const r = remoteMap[rel];
            const b = baseline[rel];
            if (!l || r || !b) continue;
            if (!(b.remoteSize > 0 || b.remoteMtime > 0)) continue;
            const choice = choices?.[rel];
            if (choice === "deleteLocal" || choice === "keepLocal" || choice === "keepBoth") continue;
            candidates.add(rel);
        }
        if (candidates.size) {
            const remoteDirs = new Set<string>();
            for (const rel of Object.keys(allRemote)) {
                for (const d of ancestorsOf(rel)) remoteDirs.add(d);
            }
            const blockedDirs = new Set<string>();
            for (const [rel, b] of Object.entries(baseline)) {
                if (!allowPath(rel) || renameDone.has(rel) || renamePairPaths.has(rel) || windowsBlocked.has(rel)) continue;
                const everRemote = b.remoteSize > 0 || b.remoteMtime > 0;
                if (everRemote && !candidates.has(rel)) {
                    for (const d of ancestorsOf(rel)) blockedDirs.add(d);
                }
            }
            const candidateDirs = new Set<string>();
            for (const rel of candidates) for (const d of ancestorsOf(rel)) candidateDirs.add(d);
            const dirs = Array.from(candidateDirs)
                .filter(d => !remoteDirs.has(d) && !blockedDirs.has(d))
                .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b, "zh-CN"));
            const assigned = new Set<string>();
            for (const dir of dirs) {
                for (const rel of candidates) {
                    if (assigned.has(rel) || !rel.startsWith(dir + "/")) continue;
                    deletedFolderOf.set(rel, dir);
                    assigned.add(rel);
                }
            }
        }
    }
    // 批量删除保护（对齐参考仓库 DeleteBreaker）：目录选错、同步范围误配置、基线错配时，
    // 三方比对会把大量文件判成「本机已删除」或「云端已删除」。在真正开始循环前先统计
    // 本轮将自动提交的推断删除；超过阈值就整批挂起（不删任何文件、保留基线），
    // 报告 heldDeletions 等用户确认后再带 allowBulkDeletes 重跑。
    const inferredRemoteDeletes: string[] = [];
    const inferredLocalDeletes: string[] = [];
    if (!preserveFilteredBaseline) {
        for (const rel of rels) {
            if (!allowPath(rel) || forcedPath(rel)) continue;
            if (isLocalScanErrorPath(rel) || isRemoteScanErrorPath(rel)) continue;
            if (renameDone.has(rel) || renamePairPaths.has(rel) || windowsBlocked.has(rel)) continue;
            const l = local[rel];
            const r = remoteMap[rel];
            const b = baseline[rel];
            if (!b) continue;
            if (!l && r && pushable && !forcePullPaths?.has(rel)) {
                const choice = choices?.[rel];
                if (choice !== "keepRemote" && choice !== "keepBoth") inferredRemoteDeletes.push(rel);
            } else if (l && !r) {
                const everRemote = b.remoteSize > 0 || b.remoteMtime > 0;
                const ignorableDelete = !!ignoredTaskMap[rel] || (ignoreRemoteDeletes && everRemote);
                if (everRemote && !localChangedOf(l, b)) {
                    const choice = choices?.[rel];
                    const autoMirror = mirrorDeletes && choice !== "keepLocal" && choice !== "keepBoth" && choice !== "skip";
                    if (choice === "deleteLocal" || (autoMirror && !ignorableDelete)) inferredLocalDeletes.push(rel);
                }
            }
        }
    }
    const inferredTotal = inferredRemoteDeletes.length + inferredLocalDeletes.length;
    const knownFiles = Math.max(scopedBaselineCount, localCount, remoteCount);
    const inferredShare = knownFiles > 0 ? inferredTotal / knownFiles : 0;
    // 阈值：单轮推断删除 >20 项，或 ≥10 项且超过当前文件数的 5%
    const bulkDeleteTripped = inferredTotal > 20 || (inferredTotal >= 10 && inferredShare > 0.05);
    const holdDeletes = new Map<string, LanHeldDeletion>();
    if (bulkDeleteTripped && !allowBulkDeletes) {
        const thresholdText = `本轮识别到 ${inferredTotal} 个推断删除（${inferredRemoteDeletes.length} 个本机已删除、${inferredLocalDeletes.length} 个云端已删除），超过安全阈值`;
        for (const rel of inferredRemoteDeletes) {
            holdDeletes.set(rel, {path: rel, direction: "deleteRemote", reason: `${thresholdText}；已暂停提交远端删除，确认后才会删除`});
        }
        for (const rel of inferredLocalDeletes) {
            holdDeletes.set(rel, {path: rel, direction: "deleteLocal", reason: `${thresholdText}；已暂停移入本机回收站，确认后才会删除`});
        }
        report.heldDeletions = Array.from(holdDeletes.values());
        onProgress?.(`批量删除保护：已暂停 ${inferredTotal} 个推断删除，等待确认`);
        detailLog(taskId, "warn", "bulk-delete-breaker",
            `批量删除保护触发：${thresholdText}，已暂停 ${inferredTotal} 项`,
            {data: {推断删除: inferredTotal, 本机已删除: inferredRemoteDeletes.length, 云端已删除: inferredLocalDeletes.length, 当前文件数: knownFiles}});
    }
    if (!preview) {
        try {
            if (report.heldDeletions?.length) await saveLanHeldDeletions(plugin, taskId, report.heldDeletions, localRoot);
            else if (bulkDeleteTripped || allowBulkDeletes || !preserveFilteredBaseline) await clearLanHeldDeletions(plugin, taskId);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 保存待确认删除项失败:", e);
        }
    }
    // OneDrive 默认「拉取推送」：远端新增/远端修改先落地，再处理本端新增/修改与删除。
    // 冲突条目仍然走原有的本端优先 + 远端留副本策略，顺序只影响互不冲突的条目。
    if (order === "pull-first") {
        const rank = (rel: string): number => {
            const l = local[rel];
            const r = remoteMap[rel];
            const b = baseline[rel];
            if (l && r) {
                const localChanged = !b || localChangedOf(l, b);
                const remoteChanged = !b || remoteChangedOf(r, b);
                if (!localChanged && remoteChanged) return 0; // 远端修改 → 先拉取
                if (localChanged && !remoteChanged) return 2; // 本端修改 → 后推送
                if (!localChanged && !remoteChanged) return 4;
                return 3; // 两侧都改：保持原有冲突处理
            }
            if (!l && r) {
                if (!b && pullable) return 0; // 远端新增 → 先拉取
                return pushable ? 3 : 4; // 本端已删，提交远端删除
            }
            if (l && !r) {
                if (!b && pushable) return 2; // 本端新增 → 后推送
                if (b && pushable && localChangedOf(l, b)) return 2; // 远端已删，本地改过 → 重建远端
                return 4; // 远端已删，本地未改：只报告
            }
            return 4;
        };
        rels.sort((a, b) => rank(a) - rank(b));
    }
    if (!rels.length) onProgress?.("没有需要同步的差异");

    // 删除墓碑:同一路径被删除后 30 天内,旧 mtime 的内容不允许被推回/拉回。
    // 用户删除后重新创建同名文件时 mtime 更新,墓碑自动失效。
    const tombstoneBlocks = async (rel: string, mtimeMs?: number): Promise<boolean> => {
        if (preview || forcedPath(rel)) return false;
        const deletedAt = await getLanTombstone(plugin, taskId, rel);
        return deletedAt !== undefined && (!mtimeMs || mtimeMs <= deletedAt);
    };

    const historyWanted = (rel: string, size?: number): boolean => {
        if (preview || !contentHooks?.onFileHistory) return false;
        if (typeof size === "number" && Number.isFinite(size) && size > LAN_HISTORY_MAX_SIDE_BYTES) return false;
        try {
            return contentHooks.canCaptureHistory ? contentHooks.canCaptureHistory(rel, size) : true;
        } catch {
            return false;
        }
    };
    const pushFileHistory = async (entry: LanHistoryFileEntry): Promise<void> => {
        if (preview || !contentHooks?.onFileHistory) return;
        try {
            await contentHooks.onFileHistory(entry);
        } catch (e) {
            console.warn("[siyuan-file-editor] 记录同步历史内容失败:", entry.rel, e);
        }
    };
    const decodeHistoryText = (bytes: Uint8Array): string | undefined => {
        try {
            const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
            return text.includes("\u0000") ? undefined : text;
        } catch {
            return undefined;
        }
    };

    // 推送(本地读→远端写→按远端真实 mtime/size/hash 记基线)
    const doPush = async (rel: string, meta: FileMeta): Promise<void> => {
        // 本端是内核后端(手机)时扫描拿不到体积,推之前补一次 stat,否则分片/块协议都不会启用
        if (!sizeKnown(meta.size)) {
            try {
                const st = await localFs.stat(localRoot, rel);
                if (st && sizeKnown(st.size)) meta = {...meta, size: st.size};
            } catch { /* 拿不到就按整文件推 */ }
        }
        if (sizeKnown(meta.size) && meta.size > capFor(rel)) {
            throw new Error(`超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
        }
        debugLanPush(`start\t${meta.size}\t${rel}`);
        const pushT0 = Date.now();
        detailLog(taskId, "info", "push:start", sizeLabel(meta.size), {rel, data: {字节: meta.size}});
        if (choices?.[rel] === "skip") {
            skipRel(rel, `用户跳过`);
            return;
        }
        if (await tombstoneBlocks(rel, meta.mtimeMs)) {
            throw new Error("路径有删除墓碑,拒绝把旧内容推送复活");
        }
        let wr: {size: number; mtimeMs: number; hash?: string; permissions?: number} | undefined;
        let localHash = meta.hash;
        // 块协议:边读边发(每块 1MiB),桌面端不再把整个文件读进内存。
        // 仅在设备隧道实现;小块文件仍走整文件,省掉 begin/finish 两个往返。
        const streaming = !!(remote.writeStream && localFs.readRange) && meta.size > TUNNEL_BLOCK_BYTES;
        // 大文件走分片上传:服务端先写临时文件,断开后凭 upload-status 从断点继续
        const streamable = !!(remote.writeRange && remote.uploadOffset && localFs.readRange) && meta.size > HASH_MAX_BYTES;
        // 同步历史:只对小于快照上限的文本文件额外读一次远端旧内容,
        // 内容仅暂存内存,整轮结束后由调用方写独立的 per-run 快照文件。
        const historyCapture = !streaming && !streamable && historyWanted(rel, meta.size);
        let historyRemoteExisted = false;
        let historyBefore: string | undefined;
        let fullBuf: {dataBase64: string; size: number; mtimeMs?: number} | undefined;
        if (historyCapture) {
            const oldRemote = remoteMap[rel];
            historyRemoteExisted = !!oldRemote;
            if (oldRemote && oldRemote.size <= LAN_HISTORY_MAX_SIDE_BYTES) {
                try {
                    const rb = await remote.read(rel);
                    historyBefore = decodeHistoryText(base64ToBytes(rb.dataBase64));
                } catch { /* 读不到旧远端内容就不带修改前快照 */ }
            }
        }
        if (streaming) {
            let lastPct = -1;
            try {
                wr = await withRetry(() => remote.writeStream!(
                    rel,
                    async (offset, length) => {
                        const part = await localFs.readRange!(localRoot, rel, offset, length);
                        await sendLimiter.consume(part.size);
                        debugLanPush(`blk-read\t${offset}\t${part.size}\t${rel}`);
                        return part;
                    },
                    meta.size,
                    meta.mtimeMs,
                    sent => {
                        debugLanPush(`blk-sent\t${sent}/${meta.size}\t${rel}`);
                        // 逐块留痕:页签里点开一个文件能看到它一块块往前推进
                        detailLog(taskId, "block", "push:block", `${sent}/${meta.size}`, {
                            rel,
                            data: {已发: sent, 总: meta.size, 百分比: Math.round(sent / meta.size * 100)},
                        });
                        const pct = Math.min(100, Math.round(sent / meta.size * 100));
                        if (pct >= lastPct + 25 || pct === 100) {
                            lastPct = pct;
                            onProgress?.(`推送 ${rel} ${pct}%`);
                        }
                    },
                    meta.permissions,
                ), signal);
            } catch (e) {
                debugLanPush(`stream-err\t${(e as Error)?.message || e}\t${rel}`);
                throw e;
            }
            // 块协议由接收端算整文件 SHA-256,直接当本端哈希用(内容相同)
            if (!localHash && wr?.hash) localHash = wr.hash;
            debugLanPush(`stream-ok\t${wr?.size || 0}\t${rel}`);
        } else if (streamable) {
            let offset = await withRetry(() => remote.uploadOffset!(rel, meta.size, meta.mtimeMs), signal);
            if (!Number.isFinite(offset) || offset < 0 || offset >= meta.size) offset = 0;
            let last: {size: number; mtimeMs: number; permissions?: number} | undefined;
            let guard = 0;
            const maxSteps = Math.ceil(meta.size / CHUNK_BYTES) + 16;
            while (offset < meta.size) {
                if (signal?.aborted) {
                    const err = new Error("已取消");
                    err.name = "AbortError";
                    throw err;
                }
                if (++guard > maxSteps) throw new Error("分片上传重试次数过多,已中止");
                const want = Math.min(CHUNK_BYTES, meta.size - offset);
                let res: {offset: number; size: number; mtimeMs: number; done: boolean; resync?: boolean; permissions?: number};
                if (remote.writeRangeBytes && localFs.readRangeBytes) {
                    // 明文直连快路径:本地读裸字节 → 裸二进制 POST,省掉 33% base64 与 JSON 编解码
                    const chunk = await localFs.readRangeBytes(localRoot, rel, offset, want);
                    if (!chunk.size) throw new Error(`读取本地分片失败:${rel}`);
                    await sendLimiter.consume(chunk.size);
                    res = await withRetry(async () => {
                        const fast = await remote.writeRangeBytes!(rel, chunk.bytes, offset, meta.size, meta.mtimeMs, meta.permissions);
                        if (fast) return fast;
                        return await remote.writeRange!(rel, bytesToBase64(chunk.bytes), offset, meta.size, meta.mtimeMs, meta.permissions);
                    }, signal);
                    if (!res.resync) offset = res.size > 0 ? res.size : offset + chunk.size;
                } else {
                    const chunk = await localFs.readRange!(localRoot, rel, offset, want);
                    if (!chunk.size) throw new Error(`读取本地分片失败:${rel}`);
                    await sendLimiter.consume(chunk.size);
                    res = await withRetry(() => remote.writeRange!(rel, chunk.dataBase64 || "", offset, meta.size, meta.mtimeMs, meta.permissions), signal);
                    if (!res.resync) offset = res.size > 0 ? res.size : offset + chunk.size;
                }
                if (res.resync) {
                    // 服务端进度与客户端不一致:回到服务端真实偏移继续
                    offset = res.offset >= 0 && res.offset <= meta.size ? res.offset : 0;
                    continue;
                }
                last = {size: res.size || offset, mtimeMs: res.mtimeMs || 0, ...(res.permissions !== undefined ? {permissions: res.permissions} : {})};
                if (res.done) break;
                onProgress?.(`推送 ${rel} ${Math.min(100, Math.round(offset / meta.size * 100))}%`);
            }
            wr = {size: last?.size || meta.size, mtimeMs: last?.mtimeMs || meta.mtimeMs, ...(last?.permissions !== undefined ? {permissions: last.permissions} : {})};
        } else {
            // 对端不支持分片(旧版/设备隧道/移动端内核):整文件 base64 读入内存,
            // 桌面端超过 64MB 直接拒绝,避免把渲染进程内存打爆
            if (!isMobileFrontend() && meta.size > LEGACY_READ_LIMIT) {
                throw new Error(`对端不支持分片传输,「${rel}」超过 ${Math.round(LEGACY_READ_LIMIT / 1024 / 1024)}MB,无法整文件推送(请升级对端)`);
            }
            const fb = await withRetry(() => localFs.read(localRoot, rel), signal);
            fullBuf = fb;
            debugLanPush(`read-ok\t${fb.size}\t${rel}`);
            await sendLimiter.consume(fb.size || meta.size);
            wr = await withRetry(() => remote.write(rel, fb.dataBase64, meta.mtimeMs, meta.permissions), signal);
            debugLanPush(`write-ok\t${wr?.size || 0}\t${rel}`);
            if (!localHash && meta.size <= HASH_MAX_BYTES) {
                localHash = await sha256Hex(base64ToBytes(fb.dataBase64));
            }
        }
        report.pushed.push(rel);
        if (!preview) {
            await clearLanTombstone(plugin, taskId, rel);
            // 推送成功（含强制同步/用户选择重新上传）即解除「对端已删除」忽略标记
            clearIgnoredForPath(rel);
        }
        // 每个文件之间让出一次事件循环:给 GC 与渲染进程画帧留时间,
        // 连续几千次大字符串分配会把主线程顶死(实测跑到 ~1300 个文件后整页无响应)。
        await new Promise(r => setTimeout(r, 0));
        // 每 50 个文件记一次内存:下次再出「跑到一半整页死」,能直接判断是内存还是别的
        if (report.pushed.length % 50 === 0) {
            const mu = (globalThis as any).process?.memoryUsage?.();
            if (mu) {
                debugLanPush(`mem\trss=${Math.round(mu.rss / 1048576)}MB\theap=${Math.round(mu.heapUsed / 1048576)}MB\tpushed=${report.pushed.length}`);
            }
        }
        commit(rel, {
            size: meta.size,
            localMtime: meta.mtimeMs,
            remoteSize: wr?.size && wr.size > 0 ? wr.size : meta.size,
            remoteMtime: wr?.mtimeMs && wr.mtimeMs > 0 ? wr.mtimeMs : meta.mtimeMs,
            ...(localHash ? {localHash} : {}),
            ...(wr?.hash ? {remoteHash: wr.hash} : {}),
            ...(meta.permissions !== undefined ? {localPermissions: meta.permissions} : {}),
            ...(wr?.permissions !== undefined ? {remotePermissions: wr.permissions} : {}),
        });
        if (historyCapture && fullBuf) {
            const afterText = decodeHistoryText(base64ToBytes(fullBuf.dataBase64));
            if (afterText !== undefined) {
                await pushFileHistory({
                    rel,
                    op: historyRemoteExisted ? "modified" : "added",
                    ...(historyBefore !== undefined ? {before: historyBefore} : {}),
                    after: afterText,
                    ...(historyRemoteExisted && remoteMap[rel] ? {sizeBefore: remoteMap[rel].size} : {}),
                    sizeAfter: meta.size,
                });
            }
        }
        // 基线由 commit() 里的 800ms 防抖落盘。这里不再每个文件 await 一次:
        // 4MB 基线 × 6600 个文件会把渲染进程的 IO 队列彻底压满(260817 白屏的主因之一)。
        if (!preview && contentHooks?.onSyncedVersion && !streamable) {
            try {
                const buf = await localFs.read(localRoot, rel);
                await contentHooks.onSyncedVersion(rel, buf.dataBase64, meta.size);
            } catch (e) {
                console.warn("[siyuan-file-editor] 记录同步版本失败:", rel, e);
            }
        }
        pushedSizes.set(rel, meta.size);
        detailLog(taskId, "info", "push:done", `完成 ${sizeLabel(meta.size)} 用时 ${Date.now() - pushT0}ms${wr?.hash ? " 已校验" : ""}`, {
            rel,
            data: {字节: meta.size, 毫秒: Date.now() - pushT0, 方式: streaming ? "分块流" : (streamable ? "分片续传" : "整文件")},
        });
    };
    // 拉取(远端读→本地写 modTime 对齐→**stat 回读校验落地**,size 不符视为失败不记基线)
    const doPull = async (rel: string, rmeta: FileMeta): Promise<void> => {
        const pullT0 = Date.now();
        detailLog(taskId, "info", "pull:start", sizeLabel(rmeta.size), {rel, data: {字节: rmeta.size}});
        // 对端是内核后端(手机)时扫描拿不到体积 → 先探一个字节问 total,
        // 拿到真实体积再决定走分片续传还是整文件,避免后续记基线时写成「未知」。
        if (!sizeKnown(rmeta.size)) {
            // ① 直接问对端 stat(设备隧道/新对端支持)
            if (remote.stat) {
                try {
                    const st = await withRetry(() => remote.stat!(rel), signal);
                    if (st && sizeKnown(st.size)) {
                        rmeta = {...rmeta, size: st.size, mtimeMs: st.mtimeMs || rmeta.mtimeMs, ...(st.permissions !== undefined ? {permissions: st.permissions} : {})};
                        detailLog(taskId, "info", "pull:size", `对端 stat 体积 ${sizeLabel(rmeta.size)}`, {
                            rel, data: {字节: rmeta.size},
                        });
                    }
                } catch { /* 旧对端没有 stat 接口 */ }
            }
            // ② 仍未知:用分片读取探一字节拿 total
            if (!sizeKnown(rmeta.size) && remote.readRange) {
                try {
                    const head = await withRetry(() => remote.readRange!(rel, 0, 1), signal);
                    if (sizeKnown(Number(head.total))) {
                        rmeta = {...rmeta, size: Number(head.total)};
                        detailLog(taskId, "info", "pull:size", `对端探针得到体积 ${sizeLabel(rmeta.size)}`, {
                            rel, data: {字节: rmeta.size},
                        });
                    }
                } catch { /* 探不到就继续按整文件拉取,写完用实际字节数补基线 */ }
            }
        }
        // 探到体积后再补一次上限判定:未知体积会绕过前面按 size 的预检
        if (sizeKnown(rmeta.size) && rmeta.size > capFor(rel)) {
            throw new Error(`超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
        }
        const minDiskMargin = minDiskFreeBytes !== undefined && Number.isFinite(Number(minDiskFreeBytes))
            ? Math.max(0, Number(minDiskFreeBytes))
            : 256 * 1024 * 1024;
        // 参考 Syncthing 42db6280e：在创建临时分片/发起下载之前就校验磁盘余量，
        // 避免空间不足时先下载整文件或写出 .lansync-part 之后才失败浪费流量（拿不到磁盘信息时跳过）。
        if (sizeKnown(rmeta.size)) {
            ensureDiskSpace(localRoot, Math.max(0, rmeta.size), "本地磁盘", minDiskMargin);
        }
        if (choices?.[rel] === "skip") {
            skipRel(rel, `用户跳过`);
            return;
        }
        if (await tombstoneBlocks(rel, rmeta.mtimeMs)) {
            throw new Error("路径有删除墓碑,拒绝把旧内容拉回");
        }
        // 大文件走分片下载:先落 .lansync-part 断点文件,到齐后 rename 成正式文件。
        // 中途断网/退出时断点保留,下一次从 partSize 继续,不重下整个文件。
        const streamable = !!(remote.readRange && localFs.partSize && localFs.appendPart && localFs.commitPart && localFs.dropPart) && rmeta.size > HASH_MAX_BYTES;
        const pullWriteOpts: SyncWriteOptions = {...writeOpts, ...(rmeta.permissions !== undefined ? {permissions: rmeta.permissions} : {})};
        const historyLocalMeta = local[rel];
        const historyCapture = !streamable && historyWanted(rel, sizeKnown(rmeta.size) ? rmeta.size : undefined);
        let historyBefore: string | undefined;
        if (historyCapture && historyLocalMeta && historyLocalMeta.size <= LAN_HISTORY_MAX_SIDE_BYTES) {
            try {
                const lb = await localFs.read(localRoot, rel);
                historyBefore = decodeHistoryText(base64ToBytes(lb.dataBase64));
            } catch { /* 读不到本机旧内容就不带修改前快照 */ }
        }
        if (streamable) {
            let offset = await localFs.partSize!(localRoot, rel, rmeta.size, rmeta.mtimeMs);
            if (!Number.isFinite(offset) || offset < 0 || offset > rmeta.size) {
                await localFs.dropPart!(localRoot, rel, rmeta.size, rmeta.mtimeMs);
                offset = 0;
            }
            // 落盘前先确认空间,避免传到一半写爆磁盘(拿不到磁盘信息时跳过)
            ensureDiskSpace(localRoot, Math.max(0, rmeta.size - offset), "本地磁盘", minDiskMargin);
            let guard = 0;
            const maxSteps = Math.ceil(rmeta.size / CHUNK_BYTES) + 16;
            while (offset < rmeta.size) {
                if (signal?.aborted) {
                    const err = new Error("已取消");
                    err.name = "AbortError";
                    throw err;
                }
                if (++guard > maxSteps) throw new Error("分片下载重试次数过多,已中止");
                const want = Math.min(CHUNK_BYTES, rmeta.size - offset);
                await recvLimiter.consume(want);
                const chunk = await withRetry(() => remote.readRange!(rel, offset, want), signal);
                if (!chunk.size) throw new Error(`对端返回空分片:${rel}`);
                if (chunk.total && chunk.total !== rmeta.size) {
                    throw new Error("对端文件在传输过程中发生变化,本轮跳过(下一轮重新同步)");
                }
                if (chunk.mtimeMs && rmeta.mtimeMs && Math.abs(chunk.mtimeMs - rmeta.mtimeMs) > 2000) {
                    throw new Error("对端文件在传输过程中被修改,本轮跳过(下一轮重新同步)");
                }
                const append = localFs.appendPartBytes;
                const next = chunk.bytes && append
                    ? await append(localRoot, rel, chunk.bytes, offset, rmeta.size, rmeta.mtimeMs, pullWriteOpts)
                    : await localFs.appendPart!(localRoot, rel, chunk.dataBase64 || "", offset, rmeta.size, rmeta.mtimeMs, pullWriteOpts);
                if (next <= offset) throw new Error("断点写入失败");
                offset = next;
                onProgress?.(`拉取 ${rel} ${Math.min(100, Math.round(offset / rmeta.size * 100))}%`);
            }
            await archiveLocalBeforeChange(rel, "分片拉取覆盖");
            const st = await localFs.commitPart!(localRoot, rel, rmeta.size, rmeta.mtimeMs, pullWriteOpts);
            if (!st || (rmeta.size > 0 && st.size !== rmeta.size)) {
                // commitPart 已替换目标文件但校验失败：尽量不留半成品基线；旧版本在提交前已归档
                throw new Error(`写入后校验失败(期望 ${rmeta.size} 字节,实际 ${st ? st.size : "无"})`);
            }
            report.pulled.push(rel);
            commit(rel, {
                size: rmeta.size,
                localMtime: st.mtimeMs,
                remoteSize: rmeta.size,
                remoteMtime: rmeta.mtimeMs,
                ...(rmeta.hash ? {remoteHash: rmeta.hash} : {}),
                ...(st.permissions !== undefined ? {localPermissions: st.permissions} : {}),
                ...(rmeta.permissions !== undefined ? {remotePermissions: rmeta.permissions} : {}),
            });
            if (!preview) scheduleBaselineSave(plugin, baselineFlushMs);
            pulledSizes.set(rel, rmeta.size);
            detailLog(taskId, "info", "pull:done", `完成 ${sizeLabel(rmeta.size)} 用时 ${Date.now() - pullT0}ms(分片续传)`, {
                rel,
                data: {字节: rmeta.size, 毫秒: Date.now() - pullT0},
            });
            return;
        }
        if (!isMobileFrontend() && rmeta.size > LEGACY_READ_LIMIT) {
            throw new Error(`对端不支持分片传输,「${rel}」超过 ${Math.round(LEGACY_READ_LIMIT / 1024 / 1024)}MB,无法整文件拉取(请升级对端)`);
        }
        await recvLimiter.consume(sizeKnown(rmeta.size) ? rmeta.size : HASH_MAX_BYTES);
        const buf = await withRetry(() => remote.read(rel), signal);
        const downloaded = base64ToBytes(buf.dataBase64);
        // 体积未知的远端(手机内核)以真实下载字节数为准,而不是 0 —— 基线写 0 会导致下一轮来回推拉
        const realSize = sizeKnown(rmeta.size) ? rmeta.size : downloaded.length;
        if (rmeta.hash && !(await verifyRemoteContentHash(downloaded, rmeta.hash))) {
            throw new Error("下载内容哈希与云端记录不一致,已拒绝写入");
        }
        ensureDiskSpace(localRoot, realSize, "本地磁盘", minDiskMargin);
        await archiveLocalBeforeChange(rel, "拉取覆盖");
        await localFs.write(localRoot, rel, buf.dataBase64, buf.mtimeMs || rmeta.mtimeMs, pullWriteOpts);
        const st = await localFs.stat(localRoot, rel);
        if (!st || (realSize > 0 && st.size !== realSize)) {
            throw new Error(`写入后校验失败(期望 ${realSize} 字节,实际 ${st ? st.size : "无"})`);
        }
        report.pulled.push(rel);
        if (!preview) await clearLanTombstone(plugin, taskId, rel);
        // 数据已在手,顺手算本地哈希(>8MB 不算,与 scan 口径一致)
        let localHash: string | undefined;
        if (realSize <= HASH_MAX_BYTES) {
            localHash = await sha256Hex(downloaded);
        }
        commit(rel, {
            size: realSize,
            localMtime: st.mtimeMs,
            // 记对端「自己声称的」体积:旧手机扫描恒为 0 时,基线也记 0 才能保持稳定,
            // 否则每轮都会把同一个文件判成「远端改过」重复拉取
            remoteSize: sizeKnown(rmeta.size) ? rmeta.size : realSize,
            remoteMtime: rmeta.mtimeMs,
            ...(localHash ? {localHash} : {}),
            ...(rmeta.hash ? {remoteHash: rmeta.hash} : {}),
            ...(st.permissions !== undefined ? {localPermissions: st.permissions} : {}),
            ...(rmeta.permissions !== undefined ? {remotePermissions: rmeta.permissions} : {}),
        });
        if (historyCapture && downloaded.length <= LAN_HISTORY_MAX_SIDE_BYTES) {
            const afterText = decodeHistoryText(downloaded);
            if (afterText !== undefined) {
                await pushFileHistory({
                    rel,
                    op: historyLocalMeta ? "modified" : "added",
                    ...(historyBefore !== undefined ? {before: historyBefore} : {}),
                    after: afterText,
                    ...(historyLocalMeta ? {sizeBefore: historyLocalMeta.size} : {}),
                    sizeAfter: downloaded.length,
                });
            }
        }
        // 基线由 commit() 防抖落盘;不再每个文件同步整份基线(见 doPush 注释)。
        if (!preview && contentHooks?.onSyncedVersion) {
            try {
                await contentHooks.onSyncedVersion(rel, buf.dataBase64, realSize);
            } catch (e) {
                console.warn("[siyuan-file-editor] 记录同步版本失败:", rel, e);
            }
        }
        pulledSizes.set(rel, realSize);
        detailLog(taskId, "info", "pull:done", `完成 ${sizeLabel(realSize)} 用时 ${Date.now() - pullT0}ms`, {
            rel,
            data: {字节: realSize, 毫秒: Date.now() - pullT0},
        });
    };

    // ===== 冲突副本 =====
    // 两侧都改过时不再只是"跳过":把要输的一侧另存为副本,另一侧接管原路径,
    // 两侧内容都保住,基线随之前进(否则同一个文件会永远卡在冲突里)。
    // 命名沿用 EasySync 模板:原名（冲突副本 yyyy-MM-dd HHmm）.扩展名,撞名加序号。
    const reserved = new Set<string>();
    const copyStamp = (ms: number): string => {
        const d = new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now());
        const p2 = (n: number): string => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}${p2(d.getMinutes())}`;
    };
    const conflictCopyRel = (rel: string, ms: number, sameCopy?: (meta: FileMeta | undefined) => boolean): string => {
        const slash = rel.lastIndexOf("/");
        const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
        const base = slash >= 0 ? rel.slice(slash + 1) : rel;
        const dot = base.lastIndexOf(".");
        const stem = dot > 0 ? base.slice(0, dot) : base;
        const ext = dot > 0 ? base.slice(dot) : "";
        const stamp = copyStamp(ms);
        for (let i = 0; i < 50; i++) {
            const suffix = i === 0 ? "" : " " + (i + 1);
            const candidate = `${dir}${stem}（冲突副本 ${stamp}${suffix}）${ext}`;
            const lm = local[candidate];
            const rm = remoteMap[candidate];
            if (!lm && !rm && !reserved.has(candidate) && !next[candidate]) return candidate;
            // 上一轮副本已落盘但后续推送/拉取失败:内容相同就复用,别每轮再造一份
            if (sameCopy && (lm || rm) && sameCopy(lm || rm)) return candidate;
        }
        return `${dir}${stem}（冲突副本 ${stamp} ${Date.now().toString(36)}）${ext}`;
    };
    const sameCopy = (meta: FileMeta | undefined, src: FileMeta): boolean =>
        !!meta && meta.size === src.size && Math.abs((meta.mtimeMs || 0) - (src.mtimeMs || 0)) <= 2000;
    // 远端副本的 mtime 是上传时间(不是源文件时间),只按大小判同,避免失败重试每轮再造一份
    const sameCopySize = (meta: FileMeta | undefined, src: FileMeta): boolean =>
        !!meta && meta.size === src.size;
    // 对齐 Syncthing moveForConflict 的 isConflict：原路径本身已经是冲突副本时不再“副本套副本”，
    // 再次冲突直接由胜者覆盖/删除败者；兼容本插件中文副本名与 Syncthing .sync-conflict- 命名。
    const isConflictCopyRel = (rel: string): boolean => {
        const base = rel.slice(rel.lastIndexOf("/") + 1);
        return base.includes("（冲突副本 ") || base.includes(".sync-conflict-");
    };
    // Syncthing MaxConflicts：同一原路径的冲突副本超过上限时清理最旧的副本（两侧同步清理）。
    const pruneConflictCopies = async (origRel: string, keepCopyRel: string): Promise<void> => {
        const rawMax = maxConflicts === undefined || maxConflicts === null ? 10 : Number(maxConflicts);
        const limit = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 10;
        if (limit <= 0 || preview) return;
        // 兼容本插件中文副本名与 Syncthing .sync-conflict- 命名，统一纳入 MaxConflicts 统计/清理
        const isCopyOf = (p: string): boolean =>
            p !== origRel && p !== keepCopyRel && lanSyncIsConflictCopyForOrigin(origRel, p);
        const names = new Set<string>();
        for (const p of Object.keys(local)) if (isCopyOf(p)) names.add(p);
        for (const p of Object.keys(remoteMap)) if (isCopyOf(p)) names.add(p);
        for (const p of reserved) if (isCopyOf(p)) names.add(p);
        let copies = names.size + 1; // +1 = 新建/保留的 keepCopyRel
        if (copies <= limit) return;
        const sorted = Array.from(names).map(p => ({
            rel: p,
            mtime: (local[p]?.mtimeMs || remoteMap[p]?.mtimeMs || 0),
        })).sort((a, b) => a.mtime - b.mtime);
        for (const item of sorted) {
            if (copies <= limit) break;
            const oldRel = item.rel;
            if (remoteMap[oldRel] && !remote.remove) continue;
            try {
                if (local[oldRel] && localFs.remove) {
                    if (versionRuntime) await archiveLanVersion(versionRuntime, oldRel, "清理旧冲突副本前保留");
                    await localFs.remove(localRoot, oldRel);
                    delete local[oldRel];
                }
                if (remoteMap[oldRel] && remote.remove) {
                    await remote.remove(oldRel);
                    delete remoteMap[oldRel];
                }
                reserved.add(oldRel);
                commit(oldRel, null);
                copies--;
                detailLog(taskId, "info", "conflict-prune", `清理旧冲突副本（上限 ${limit}）: ${oldRel}`, {rel: oldRel, data: {原路径: origRel}});
            } catch (e) {
                detailLog(taskId, "warn", "conflict-prune", `清理旧冲突副本失败 ${oldRel}: ${(e as Error)?.message || e}`, {rel: oldRel});
            }
        }
    };
    const rememberDiscarded = async (rel: string, dataBase64: string, size: number, note: string): Promise<void> => {
        if (preview || !contentHooks?.onDiscardedLocal) return;
        try {
            await contentHooks.onDiscardedLocal(rel, dataBase64, size, note);
        } catch (e) {
            console.warn("[siyuan-file-editor] 记录本机舍弃版本失败:", rel, e);
        }
    };
    const decodeText = (bytes: Uint8Array): string | undefined => {
        try {
            const text = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
            return text.includes("\u0000") ? undefined : text;
        } catch {
            return undefined;
        }
    };
    // 两侧都改且改的是不同行:以「上次同步内容」为基线自动合并并推送;
    // 重叠、二进制、超大、无基线都返回 false,继续原有人工冲突流程。
    const tryAutoMerge = async (rel: string, l: FileMeta, r: FileMeta): Promise<boolean> => {
        const hook = contentHooks?.autoMergeText;
        if (preview || !hook) return false;
        const max = Math.max(64 * 1024, Math.min(hook.maxBytes || 2 * 1024 * 1024, capFor(rel), 8 * 1024 * 1024));
        if (l.size > max || r.size > max) return false;
        const baseText = await hook.loadBase(rel).catch(() => undefined);
        if (baseText === undefined) return false;
        const localBuf = await localFs.read(localRoot, rel);
        const remoteBuf = await remote.read(rel);
        const localBytes = base64ToBytes(localBuf.dataBase64);
        const remoteBytes = base64ToBytes(remoteBuf.dataBase64);
        if (localBytes.length > max || remoteBytes.length > max) return false;
        const localText = decodeText(localBytes);
        const remoteText = decodeText(remoteBytes);
        if (localText === undefined || remoteText === undefined) return false;
        const merged = hook.merge ? hook.merge(baseText, localText, remoteText) : mergeTextThreeWay(baseText, localText, remoteText);
        if (!merged.ok || merged.text === undefined) return false;
        const bytes = new TextEncoder().encode(merged.text);
        await archiveLocalBeforeChange(rel, "自动合并前保留");
        await localFs.write(localRoot, rel, bytesToBase64(bytes), Date.now(), writeOpts);
        const st = await localFs.stat(localRoot, rel);
        if (!st || st.size !== bytes.length) return false;
        plan(rel, "conflict", l, r, "两侧改到不同行,已自动合并");
        await doPush(rel, st);
        report.autoMerged!.push(rel);
        if (hook.onMerged) {
            try {
                await hook.onMerged(rel, merged.text);
            } catch (e) {
                console.warn("[siyuan-file-editor] 自动合并回调失败:", rel, e);
            }
        }
        return true;
    };
    // 首轮(无基线)判断两侧是否已经是同一份内容:
    // ① 两侧哈希算法一致 → 直接按哈希拍板；
    // ② 体积已知且不同 → 必定不是同内容（即使 mtime 一致，如复制保留时间戳）；
    // ③ mtime 一致(≤2s) 且无相反证据 → 肯定是我们自己写过去的,内容相同(写盘时对齐过 mtime)；
    // ④ 体积一致且不太大 → 拉下来算 SHA-256 比对,一致就只补基线。
    // 比对有预算(每轮最多 120 个 / 每个 ≤8MB),避免首轮把手机整库读一遍。
    const sameBudget = {n: 0};
    const firstSyncSameContent = async (rel: string, l: FileMeta, r: FileMeta): Promise<"same" | "different" | "stale"> => {
        const fast = lanSyncFirstSyncFastSameContent(l, r);
        if (fast === false) return "different";
        if (fast === true) {
            if (!(await lanSyncVerifyScannedLocalItem(localFs, localRoot, rel, l))) return "stale";
            return "same";
        }
        if (sameBudget.n >= 120) return "different";
        let rs = r.size;
        if (!sizeKnown(rs) && remote.stat) {
            try {
                const st = await remote.stat(rel);
                if (st && sizeKnown(st.size)) rs = st.size;
            } catch { /* 拿不到就放弃比对,按冲突处理 */ }
        }
        if (!sizeKnown(rs) || !sizeKnown(l.size) || rs !== l.size) return "different";
        if (rs > 8 * 1024 * 1024) return "different";
        sameBudget.n++;
        try {
            const rb = await remote.read(rel);
            const bytes = base64ToBytes(rb.dataBase64);
            const rh = await sha256Hex(bytes);
            // 远端哈希可能是 OneDrive qx:/sha1: 等别的算法，不能直接和本地 sha256 比
            if (r.hash && r.hash.startsWith("sha256:") && r.hash !== rh) return "different";
            let lh = l.hash;
            if (!lh) {
                const lb = await localFs.read(localRoot, rel);
                lh = await sha256Hex(base64ToBytes(lb.dataBase64));
            }
            if (!lh || lh !== rh) return "different";
            if (!(await lanSyncVerifyScannedLocalItem(localFs, localRoot, rel, l))) return "stale";
            return "same";
        } catch {
            return "different";
        }
    };
    // 已有基线且两侧都改过时，再确认一次两份最终内容是否其实相同:
    // 冲突判定看的是「各自相对基线有没有变化」，两侧同时落盘相同内容（例如别的
    // 同步器/多端同时写入同一份文件）也会同时被判为已修改，不能因此多造冲突副本。
    // 参考 Syncthing d6d0181f7：不能只凭元数据忽略内容差异；参考 f07853b51：
    // 提交同内容基线前核对本地扫描快照仍与磁盘一致，过期则返回 stale 等下一轮重扫。
    const sameContentAcrossSides = async (rel: string, l: FileMeta, r: FileMeta): Promise<"same" | "different" | "stale"> => {
        if (l.hash && r.hash) {
            const li = l.hash.indexOf(":");
            const ri = r.hash.indexOf(":");
            if (li > 0 && ri > 0 && l.hash.slice(0, li) === r.hash.slice(0, ri)) {
                if (l.hash !== r.hash) return "different";
                if (!(await lanSyncVerifyScannedLocalItem(localFs, localRoot, rel, l))) return "stale";
                return "same";
            }
        }
        let rs = r.size;
        if (!sizeKnown(rs) && remote.stat) {
            try {
                const st = await remote.stat(rel);
                if (st && sizeKnown(st.size)) rs = st.size;
            } catch { /* 拿不到大小就按冲突处理 */ }
        }
        if (!sizeKnown(rs) || !sizeKnown(l.size) || rs !== l.size) return "different";
        if (rs > 8 * 1024 * 1024) return "different";
        if (sameBudget.n >= 120) return "different";
        sameBudget.n++;
        try {
            const [lb, rb] = await Promise.all([localFs.read(localRoot, rel), remote.read(rel)]);
            const lh = await sha256Hex(base64ToBytes(lb.dataBase64));
            const rh = await sha256Hex(base64ToBytes(rb.dataBase64));
            if (!lh || lh !== rh) return "different";
            if (!(await lanSyncVerifyScannedLocalItem(localFs, localRoot, rel, l))) return "stale";
            return "same";
        } catch {
            return "different";
        }
    };
    const resolveConflict = async (rel: string, l: FileMeta, r: FileMeta): Promise<void> => {
        if (l.size > capFor(rel) || r.size > capFor(rel)) {
            throw new Error(`超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
        }
        // 冲突副本需要整读两侧内容做比较/另存;超大文件交给用户手动处理,
        // 否则 1GB 文件的 base64 会把渲染进程内存打爆。
        if (l.size > CONFLICT_MAX_INLINE || r.size > CONFLICT_MAX_INLINE) {
            throw new Error(`文件超过 ${Math.round(CONFLICT_MAX_INLINE / 1024 / 1024)}MB,冲突副本需手动处理(两侧内容均未改动)`);
        }
        if (pullable && !pushable) {
            // 仅拉取:远端胜。本地旧版留本地副本,再拉远端覆盖原路径。
            if (!isConflictCopyRel(rel)) {
                const localBuf = await localFs.read(localRoot, rel);
                const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs, writeOpts);
                reserved.add(copyRel);
                report.conflictCopies.push(`${rel} → ${copyRel}`);
                await pruneConflictCopies(rel, copyRel);
                await rememberDiscarded(rel, localBuf.dataBase64, l.size, `仅拉取冲突,本机版本另存为 ${copyRel}`);
            }
            await doPull(rel, r);
            return;
        }
        // 双向/仅推送:本地胜。远端旧版留远端副本,再推本地覆盖原路径；已是冲突副本则不再套娃。
        if (!isConflictCopyRel(rel)) {
            const remoteBuf = await remote.read(rel);
            const copyRel = conflictCopyRel(rel, r.mtimeMs, meta => sameCopySize(meta, r));
            await remote.write(copyRel, remoteBuf.dataBase64, remoteBuf.mtimeMs || r.mtimeMs);
            reserved.add(copyRel);
            report.conflictCopies.push(`${rel} → ${copyRel}`);
            await pruneConflictCopies(rel, copyRel);
        }
        await doPush(rel, l);
    };

    // 并行传输:小文件多路并发掩盖单次往返+落地延迟;大文件(手机端 writeBegin 需要整文件
    // 缓冲)单独限成 1 路,避免 6 路大文件同时进内存把手机端顶爆。
    const customConcurrency = normalizeLanMaxConcurrentWrites(maxConcurrentWrites);
    const PUSH_CONCURRENCY = customConcurrency > 0 ? customConcurrency : 6;
    // 拉取侧并发与 Syncthing MaxConcurrentWrites 对齐；内存由 PullerMaxPendingKiB 预算保护
    const PULL_CONCURRENCY = customConcurrency > 0 ? customConcurrency : 4;
    const HEAVY_TRANSFER_BYTES = 8 * 1024 * 1024;
    let heavyActive = 0;
    const heavyWaiters: Array<() => void> = [];
    const withHeavySlot = async <T>(fn: () => Promise<T>): Promise<T> => {
        if (heavyActive > 0) await new Promise<void>(resolve => heavyWaiters.push(resolve));
        else heavyActive++;
        try {
            return await fn();
        } finally {
            // 把名额直接交接给下一个等待者(heavyActive 保持 1),没人等才释放
            const next = heavyWaiters.shift();
            if (next) next();
            else heavyActive--;
        }
    };
    const maybeHeavy = <T>(size: number, fn: () => Promise<T>): Promise<T> =>
        sizeKnown(size) && size > HEAVY_TRANSFER_BYTES ? withHeavySlot(fn) : fn();

    const pushQueue: Promise<void>[] = [];
    let pushFailure: unknown;
    const queuePush = (rel: string, meta: FileMeta, onError?: () => void): void => {
        const p = maybeHeavy(meta.size, () => doPush(rel, meta)).catch(e => {
            if (isTransientSyncError(e)) {
                pushFailure ||= e;
                return;
            }
            skipRel(rel, `推送失败: ${(e as Error)?.message || e}`);
            onError?.();
        });
        pushQueue.push(p);
        void p.finally(() => {
            const i = pushQueue.indexOf(p);
            if (i >= 0) pushQueue.splice(i, 1);
        });
    };
    const waitPushSlot = async (): Promise<void> => {
        while (pushQueue.length >= PUSH_CONCURRENCY) await Promise.race(pushQueue);
        if (pushFailure) {
            await Promise.all(pushQueue);
            throw pushFailure;
        }
    };
    const pullQueue: Promise<void>[] = [];
    let pullFailure: unknown;
    const queuePull = (rel: string, meta: FileMeta, onError?: () => void): void => {
        const pendingBytes = Math.max(0, Number(meta.size) || 0);
        const p = maybeHeavy(meta.size, () => pullPendingBudget.run(pendingBytes, () => doPull(rel, meta))).catch(e => {
            if (isIncompleteDownload(e)) {
                skipRel(rel, `拉取未完成,断点已保留`);
                report.incomplete = true;
                return;
            }
            if (isTransientSyncError(e)) {
                pullFailure ||= e;
                return;
            }
            skipRel(rel, `拉取失败: ${(e as Error)?.message || e}`);
            onError?.();
        });
        pullQueue.push(p);
        void p.finally(() => {
            const i = pullQueue.indexOf(p);
            if (i >= 0) pullQueue.splice(i, 1);
        });
    };
    const waitPullSlot = async (): Promise<void> => {
        while (pullQueue.length >= PULL_CONCURRENCY) await Promise.race(pullQueue);
        if (pullFailure) {
            await Promise.all(pullQueue);
            throw pullFailure;
        }
    };

    for (let index = 0; index < rels.length; index++) {
        const rel = rels[index];
        // 选择性拉取只扫描选定路径时，基线里其他条目不参与比对，
        // 更不能因为「本地/远端这次都没扫描到」被 commit(null) 误删。
        if (preserveFilteredBaseline && !allowPath(rel)) continue;
        if (index === 0 || index % 20 === 0 || index === rels.length - 1) {
            onProgress?.(`同步中 ${index + 1}/${rels.length}：${rel}`);
        }
        if (checkAbort()) break;
        if (budgetDeadline && Date.now() > budgetDeadline) {
            report.partial = true;
            onProgress?.("本轮时间片用完,稍后自动续跑");
            break;
        }
        const l = local[rel];
        const r = remoteMap[rel];
        const b = baseline[rel];
        // 云盘未下载的占位文件：跳过且保留原基线（不删远端、不覆盖本地、不更新基线；下载后再参与同步）
        if (cloudSkipped.has(rel)) {
            plan(rel, "skip", l, r, "本地文件尚未从云盘下载，已按任务开关跳过同步");
            skipRel(rel, "云盘文件尚未下载，已跳过");
            continue;
        }
        // Windows 非法文件名 / 重命名目标不兼容:明确跳过，保留两侧原状与基线
        const winSkip = windowsBlocked.get(rel);
        if (winSkip) {
            plan(rel, "skip", l, r, winSkip);
            skipRel(rel, winSkip);
            continue;
        }
        // 本机扫描失败（目录不可读/文件 stat 失败）路径：本地状态未知，跳过删除/拉取/推送并保留基线，
        // 等下次扫描恢复后再按正常三方比对处理。
        if (!l && isLocalScanErrorPath(rel)) {
            plan(rel, "skip", l, r, "本机扫描该路径失败，本地状态未知，已跳过并保留基线");
            skipRel(rel, "本机扫描失败，已跳过并保留基线");
            continue;
        }
        // 对端扫描失败路径：远端状态未知（缺失可能只是权限/瞬时故障），跳过删除/拉取/推送并保留基线，
        // 防止把本端文件误当成「对端已删除」清掉（参考 Syncthing scanErrors 防误删）。
        if (isRemoteScanErrorPath(rel)) {
            plan(rel, "skip", l, r, "对端扫描该路径失败，远端状态未知，已跳过并保留基线");
            skipRel(rel, "对端扫描失败，已跳过并保留基线");
            continue;
        }
        // 已由重命名捷径处理的旧路径与新路径不再进入普通推送/拉取/删除分支
        if (renameDone.has(rel)) continue;
        // 批量删除保护挂起：不删除、不更新基线，等用户确认后重跑
        const held = holdDeletes.get(rel);
        if (held) {
            plan(rel, "skip", l, r, held.reason);
            skipRel(rel, `批量删除保护:等待确认${held.direction === "deleteRemote" ? "(删除远端)" : "(删除本机)"}`);
            continue;
        }
        // 每 50 个文件主动让出一次事件循环:纯计划/跳过分支没有 await,
        // 上万文件时会把渲染线程连续占住,界面看起来就是白屏。
        if (index > 0 && index % 50 === 0) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
        const previousIgnored = ignoredTaskMap[rel];
        // 对端重新创建了之前被忽略删除的文件：先清除「对端已删除」标记，
        // 接着完全走正常的三方比较/冲突流程（基线在忽略期间保持不变）。
        if (previousIgnored && r) {
            clearIgnoredForPath(rel);
            if (!preview) {
                detailLog(taskId, "info", "ignored-delete-cleared",
                    `对端重新创建了之前删除的文件，已解除忽略删除标记${previousIgnored.dir ? `（目录 ${previousIgnored.dir}）` : ""}`,
                    {rel, data: {标记时间: previousIgnored.markedAt, 对端: previousIgnored.peerLabel || previousIgnored.remoteIdentity || ""}});
            }
        }
        if (!l && !r) {
            // 两侧都已删除(或规则把两侧都排除了):基线退役,别让它永远挂着
            if (previousIgnored) clearIgnoredForPath(rel);
            commit(rel, null);
            continue;
        }
        // Glob 逐路径策略：none 不触碰；mirror-local 以本机为准；mirror-remote 以远端为准
        const pathMode = pathStrategy?.(rel) || "both";
        if (pathMode === "none") continue;
        if (pathMode === "mirror-local") {
            if (!l) {
                if (!r) { commit(rel, null); continue; }
                plan(rel, "deleteRemote", undefined, r, "镜像本机：远端多出的文件");
                if (!preview) {
                    try {
                        await remote.remove(rel);
                        await addLanTombstone(plugin, taskId, rel, Date.now(), "remote-delete");
                        report.deletedRemote.push(rel);
                        commit(rel, null);
                    } catch (e) {
                        if (isLegacyRemoteSharedFileDeleteError(e)) {
                            skipRel(rel, `对端旧版插件无法删除共享文件（更新对端插件后会自动重试）: ${(e as Error)?.message || e}`);
                        } else {
                            if (isTransientSyncError(e)) throw e;
                            skipRel(rel, `镜像本机删除远端失败: ${(e as Error)?.message || e}`);
                        }
                        if (b) commit(rel, refresh(b));
                    }
                } else {
                    report.deletedRemote.push(rel);
                    commit(rel, null);
                }
                continue;
            }
            if (b && r && !localChangedOf(l, b) && !remoteChangedOf(r, b)) {
                commit(rel, refresh(b, l, r));
                continue;
            }
            if (l.size > capFor(rel)) {
                skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                continue;
            }
            plan(rel, "push", l, r, "镜像本机：以本机版本覆盖远端");
            if (!preview) {
                queuePush(rel, l, () => commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r?.size || 0, remoteMtime: r?.mtimeMs || 0}, l, r)));
                await waitPushSlot();
            } else {
                report.pushed.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r?.size || 0, remoteMtime: r?.mtimeMs || 0}, l, r));
            }
            continue;
        }
        if (pathMode === "mirror-remote") {
            if (!r) {
                if (l) {
                    plan(rel, "remoteDeleted", l, undefined, "镜像远端：本机多出的文件");
                    if (!preview) {
                        if (!localFs.remove) {
                            skipRel(rel, "当前文件后端不支持删除本机文件");
                        } else {
                            try {
                                const movedByExternal = await archiveLocalBeforeChange(rel, "镜像远端删除");
                                if (!movedByExternal) await localFs.remove(localRoot, rel);
                                report.deletedLocal.push(rel);
                                commit(rel, null);
                            } catch (e) {
                                skipRel(rel, `镜像远端删除本机失败: ${(e as Error)?.message || e}`);
                            }
                        }
                    } else {
                        report.deletedLocal.push(rel);
                        commit(rel, null);
                    }
                } else {
                    commit(rel, null);
                }
                continue;
            }
            if (b && l && !localChangedOf(l, b) && !remoteChangedOf(r, b)) {
                commit(rel, refresh(b, l, r));
                continue;
            }
            if (r.size > capFor(rel)) {
                skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                continue;
            }
            plan(rel, "pull", l, r, "镜像远端：以远端版本覆盖本机");
            if (!preview) {
                try {
                    await doPull(rel, r);
                } catch (e) {
                    if (isTransientSyncError(e)) throw e;
                    skipRel(rel, `镜像远端拉取失败: ${(e as Error)?.message || e}`);
                }
            } else {
                report.pulled.push(rel);
                commit(rel, refresh(b || {size: l?.size || 0, localMtime: l?.mtimeMs || 0, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        if (l && !r) {
            const branchChoice = choices?.[rel];
            const existingIgnoredMarker = ignoredTaskMap[rel];
            const bEverRemote = !!b && (b.remoteSize > 0 || b.remoteMtime > 0);
            const ignoreThisDelete = !!existingIgnoredMarker || (ignoreRemoteDeletes && bEverRemote);
            const forcedHere = forcedPath(rel);
            const overridePush = pushable && (forcedHere || (ignoreThisDelete && (branchChoice === "keepLocal" || branchChoice === "keepBoth")));
            if (overridePush) {
                // 强制同步/用户在计划里明确选择重新上传：覆盖「忽略对端删除」，
                // 推送成功后由 doPush 清除该路径的忽略标记。
                if (l.size > capFor(rel)) {
                    skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                    plan(rel, "skip", l, undefined, "超过单文件上限");
                    commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: 0, remoteMtime: 0}, l));
                    continue;
                }
                plan(rel, "push", l, undefined,
                    ignoreThisDelete
                        ? (forcedHere ? "强制重新同步到对端（解除已忽略删除标记）" : "用户选择重新上传（解除已忽略删除标记）")
                        : "强制同步本机文件到对端");
                if (!preview) {
                    queuePush(rel, l, () => commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: 0, remoteMtime: 0}, l)));
                    await waitPushSlot();
                } else {
                    report.pushed.push(rel);
                    commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: 0, remoteMtime: 0}, l));
                }
                continue;
            }
            if (ignoreThisDelete && branchChoice !== "deleteLocal") {
                if (branchChoice === "skip") {
                    plan(rel, "skip", l, undefined, "用户跳过（暂不记录对端已删除标记）");
                    skipRel(rel, "用户跳过");
                    commit(rel, b || null);
                    continue;
                }
                if (!existingIgnoredMarker && !preview) {
                    const groupDir = deletedFolderOf.get(rel);
                    markIgnoredPath(rel, l, groupDir);
                    detailLog(taskId, "info", "ignored-remote-delete",
                        `对端已删除，本端按设置保留并标记为「对端已删除」${groupDir ? `（文件夹 ${groupDir}，不再自动传回）` : "（不再自动传回）"}`,
                        {rel, data: {目录: groupDir || "", 对端: ignoredDeletePeer || remoteIdentity || ""}});
                }
                report.ignoredRemoteDeletes ||= [];
                report.ignoredRemoteDeletes.push(rel);
                plan(rel, "remoteDeleted", l, undefined,
                    existingIgnoredMarker
                        ? "已忽略对端删除：已标记，本端保留且不自动回传对端"
                        : "已忽略对端删除：已标记，本端保留且不自动回传对端；可在「已忽略删除」面板强制同步");
                // 关键：忽略期间不更新基线（尤其不刷新 localHash），
                // 这样以后对端重建同一文件时仍能按旧基线正确比较本地是否也改过、是否冲突。
                commit(rel, b || null);
                continue;
            }
            if (!ignoreThisDelete && await tombstoneBlocks(rel, l.mtimeMs)) {
                plan(rel, "skip", l, undefined, "删除墓碑:旧内容不复活");
                skipRel(rel, `删除墓碑,旧内容不复活`);
                commit(rel, null);
                continue;
            }
            if (ignoreThisDelete && branchChoice === "deleteLocal") {
                plan(rel, "remoteDeleted", l, undefined, "用户选择删除本机文件（解除忽略删除标记）");
                if (!localFs.remove) {
                    skipRel(rel, `当前文件后端不支持删除本机文件`);
                    commit(rel, b || null);
                    continue;
                }
                if (preview) {
                    report.deletedLocal.push(rel);
                    commit(rel, null);
                    continue;
                }
                try {
                    let localBuf: {dataBase64: string} | undefined;
                    if (contentHooks?.onLocalDelete || contentHooks?.onFileHistory) {
                        try {
                            localBuf = await localFs.read(localRoot, rel);
                            if (contentHooks.onLocalDelete) {
                                await contentHooks.onLocalDelete(rel, localBuf.dataBase64, l.size);
                            }
                        } catch (e) {
                            console.warn("[siyuan-file-editor] 记录待删本机版本失败:", rel, e);
                        }
                    }
                    const movedByExternal = await archiveLocalBeforeChange(rel, "删除本机前保留");
                    if (!movedByExternal) await localFs.remove(localRoot, rel);
                    await addLanTombstone(plugin, taskId, rel, Date.now(), "local-delete");
                    clearIgnoredForPath(rel);
                    report.deletedLocal.push(rel);
                    if (localBuf && historyWanted(rel, l.size)) {
                        const beforeText = decodeHistoryText(base64ToBytes(localBuf.dataBase64));
                        if (beforeText !== undefined) {
                            await pushFileHistory({rel, op: "deleted", before: beforeText, sizeBefore: l.size});
                        }
                    }
                    commit(rel, null);
                } catch (e) {
                    skipRel(rel, `删除本机失败: ${(e as Error)?.message || e}`);
                    commit(rel, b || null);
                }
                continue;
            }
            if (!pushable && pullable && !bEverRemote) {
                // 仅拉取(Receive Only)：本机多出来、从未同步到远端的文件属于「本机新增变动」，
                // 不写入基线（避免以后远端出现同名文件时被误当成远端修改直接覆盖），
                // 可用「还原本地更改」移除（进插件回收站/版本保留）。
                if (receiveOnlyRevert) {
                    plan(rel, "remoteDeleted", l, undefined, "还原本地更改：移除本机新增文件");
                    if (preview) {
                        report.deletedLocal.push(rel);
                        report.revertedLocal ||= [];
                        report.revertedLocal.push(rel);
                        commit(rel, null);
                        continue;
                    }
                    if (!localFs.remove) {
                        skipRel(rel, "当前文件后端不支持删除本机文件");
                        commit(rel, b || null);
                        continue;
                    }
                    try {
                        const movedByExternal = await archiveLocalBeforeChange(rel, "还原本地更改前保留");
                        if (!movedByExternal) await localFs.remove(localRoot, rel);
                        report.deletedLocal.push(rel);
                        report.revertedLocal ||= [];
                        report.revertedLocal.push(rel);
                        commit(rel, null);
                    } catch (e) {
                        skipRel(rel, `还原本地更改移除本机文件失败: ${(e as Error)?.message || e}`);
                        commit(rel, b || null);
                    }
                    continue;
                }
                report.localAdditions ||= [];
                report.localAdditions.push(rel);
                plan(rel, "skip", l, undefined, "仅拉取：本机新增文件，已保护（可用「还原本地更改」移除）");
                skipRel(rel, "仅拉取：本机新增文件，已保护");
                commit(rel, b || null);
                continue;
            }
            if (b) {
                const everRemote = b.remoteSize > 0 || b.remoteMtime > 0;
                // 远端已删、本地还在:本地已改 → 推送重建远端;未改 → 只报告保留基线
                const localChanged = localChangedOf(l, b);
                const choice = choices?.[rel];
                if (localChanged && pushable) {
                    if (l.size > capFor(rel)) {
                        skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                        plan(rel, "skip", l, undefined, "超过单文件上限");
                        commit(rel, refresh(b, l));
                        continue;
                    }
                    plan(rel, "push", l);
                    if (!preview) {
                        queuePush(rel, l, () => commit(rel, refresh(b, l)));
                        await waitPushSlot();
                    } else {
                        report.pushed.push(rel);
                        commit(rel, refresh(b, l));
                    }
                } else if (!everRemote) {
                    // 从未上过云的本端文件(典型:pull-only 多出来的旧副本):静默保留
                    commit(rel, refresh(b, l));
                } else {
                    // 云盘/预演之外：任务开启「忽略对端删除」（Syncthing IgnoreDelete）时直接忽略远端删除，
                    // 本端文件与基线保持原样，不计入需处理项；本端改动/删除仍走上面的正常同步分支。
                    if (ignoreDeletes) {
                        report.ignoredDeletes ||= [];
                        report.ignoredDeletes.push(rel);
                        detailLog(taskId, "info", "ignored-delete-skip",
                            "对端已删除，任务开启忽略删除：本端保留文件并保留基线（参考 Syncthing IgnoreDelete）",
                            {rel, data: {本地: l.size, 参考: "IgnoreDelete"}});
                        commit(rel, refresh(b, l));
                        continue;
                    }
                    // 云端已删、本机还在:本机没改过时,任务开了「跟随删除」就直接移入插件回收站
                    // (可恢复,不物理删除);没开则只报告,等人确认。
                    plan(rel, "remoteDeleted", l, undefined, mirrorDeletes ? "云端已删除,本端移入回收站" : "云端已删除");
                    const autoDelete = mirrorDeletes && choice !== "keepLocal" && choice !== "keepBoth" && choice !== "skip";
                    if ((choice === "deleteLocal" || autoDelete) && !preview) {
                        if (!localFs.remove) {
                            skipRel(rel, `当前文件后端不支持删除本机文件`);
                            commit(rel, refresh(b, l));
                        } else {
                            try {
                                let localBuf: {dataBase64: string} | undefined;
                                if (!preview && (contentHooks?.onLocalDelete || contentHooks?.onFileHistory)) {
                                    try {
                                        localBuf = await localFs.read(localRoot, rel);
                                        if (contentHooks.onLocalDelete) {
                                            await contentHooks.onLocalDelete(rel, localBuf.dataBase64, l.size);
                                        }
                                    } catch (e) {
                                        console.warn("[siyuan-file-editor] 记录待删本机版本失败:", rel, e);
                                    }
                                }
                                const movedByExternal = await archiveLocalBeforeChange(rel, "跟随删除前保留");
                                if (!movedByExternal) await localFs.remove(localRoot, rel);
                                if (!preview) await addLanTombstone(plugin, taskId, rel, Date.now(), "local-delete");
                                report.deletedLocal.push(rel);
                                if (localBuf && historyWanted(rel, l.size)) {
                                    const beforeText = decodeHistoryText(base64ToBytes(localBuf.dataBase64));
                                    if (beforeText !== undefined) {
                                        await pushFileHistory({rel, op: "deleted", before: beforeText, sizeBefore: l.size});
                                    }
                                }
                                commit(rel, null);
                            } catch (e) {
                                skipRel(rel, `删除本机失败: ${(e as Error)?.message || e}`);
                                commit(rel, refresh(b, l));
                            }
                        }
                    } else if ((choice === "keepLocal" || choice === "keepBoth") && pushable) {
                        if (l.size > capFor(rel)) {
                            skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                            commit(rel, refresh(b, l));
                        } else if (!preview) {
                            queuePush(rel, l, () => commit(rel, refresh(b, l)));
                            await waitPushSlot();
                        } else {
                            report.pushed.push(rel);
                            commit(rel, refresh(b, l));
                        }
                    } else {
                        report.remoteDeleted.push(rel);
                        commit(rel, refresh(b, l));
                    }
                }
            } else if (pushable) {
                // 本地新文件 → 推送
                const newChoice = choices?.[rel];
                if (newChoice === "skip" || newChoice === "keepRemote") {
                    plan(rel, "skip", l, undefined, newChoice === "skip" ? "用户跳过" : "用户选择保留对端(本机新文件不推送)");
                    skipRel(rel, newChoice === "skip" ? "用户跳过" : "用户选择保留对端");
                    continue;
                }
                if (l.size > capFor(rel)) {
                    skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                    plan(rel, "skip", l, undefined, "超过单文件上限");
                    continue;
                }
                plan(rel, "push", l);
                if (!preview) {
                    // OneDrive 单文件服务端延迟高(实测 10s 左右),串行传 166 个文件要半小时。
                    // 本端新增文件彼此独立,最多并行 3 个,延迟重叠后整体约快 2-3 倍。
                    queuePush(rel, l);
                    await waitPushSlot();
                } else {
                    report.pushed.push(rel);
                }
            } else {
                // pull-only：本机新增文件属于「仅拉取」的本地变动，默认保护保留、不写基线；
                // 还原本地更改时移除（先归档/回收站）。
                if (receiveOnlyRevert) {
                    plan(rel, "remoteDeleted", l, undefined, "还原本地更改：移除本机新增文件");
                    if (preview) {
                        report.deletedLocal.push(rel);
                        report.revertedLocal ||= [];
                        report.revertedLocal.push(rel);
                        commit(rel, null);
                        continue;
                    }
                    if (!localFs.remove) {
                        skipRel(rel, "当前文件后端不支持删除本机文件");
                        commit(rel, null);
                        continue;
                    }
                    try {
                        const movedByExternal = await archiveLocalBeforeChange(rel, "还原本地更改前保留");
                        if (!movedByExternal) await localFs.remove(localRoot, rel);
                        report.deletedLocal.push(rel);
                        report.revertedLocal ||= [];
                        report.revertedLocal.push(rel);
                        commit(rel, null);
                    } catch (e) {
                        skipRel(rel, `还原本地更改移除本机文件失败: ${(e as Error)?.message || e}`);
                        commit(rel, null);
                    }
                    continue;
                }
                report.localAdditions ||= [];
                report.localAdditions.push(rel);
                plan(rel, "skip", l, undefined, "仅拉取：本机新增文件，已保护（可用「还原本地更改」移除）");
                skipRel(rel, "仅拉取：本机新增文件，已保护");
                commit(rel, null);
            }
            continue;
        }
        if (!l && r) {
            if (await tombstoneBlocks(rel, r.mtimeMs)) {
                plan(rel, "skip", undefined, r, "删除墓碑:旧内容不复活");
                skipRel(rel, `删除墓碑,旧内容不复活`);
                commit(rel, null);
                continue;
            }
            if (b && !forcePullPaths?.has(rel)) {
                // 本地已删、远端还在 → 提交远端删除(基线不再保留该条目,删除定案)
                const choice = choices?.[rel];
                if (!pushable && pullable) {
                    if (receiveOnlyRevert) {
                        // 还原本地更改：从远端恢复本机已删除文件
                        if (r.size > capFor(rel)) {
                            skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                            plan(rel, "skip", undefined, r, "超过单文件上限");
                            commit(rel, refresh(b));
                            continue;
                        }
                        plan(rel, "pull", undefined, r, "还原本地更改：恢复本机已删除文件");
                        revertPullCandidates.push(rel);
                        if (!preview) {
                            try {
                                // doPull 成功后会自己写入精确基线（本地 mtime/哈希 + 远端信息），
                                // 这里不能再 commit(refresh(b,...)) 用旧基线覆盖，否则下一轮会误判本机已修改。
                                await doPull(rel, r);
                            } catch (e) {
                                if (isTransientSyncError(e)) throw e;
                                skipRel(rel, `还原本地更改恢复文件失败: ${(e as Error)?.message || e}`);
                                commit(rel, refresh(b));
                            }
                        } else {
                            report.pulled.push(rel);
                            report.revertedLocal ||= [];
                            report.revertedLocal.push(rel);
                            commit(rel, refresh(b || {size: r.size, localMtime: r.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, undefined, r));
                        }
                        continue;
                    }
                    if (choice !== "keepRemote" && choice !== "keepBoth") {
                        // 仅拉取(Receive Only)：本机删除属于受保护的本地变动，不传播删除、不更新基线
                        report.localDeletions ||= [];
                        report.localDeletions.push(rel);
                        plan(rel, "skip", undefined, r, "仅拉取：本机已删除，已保护（可用「还原本地更改」恢复）");
                        skipRel(rel, "仅拉取：本机已删除，已保护");
                        commit(rel, b);
                        continue;
                    }
                }
                const remoteModified = remoteChangedOf(r, b);
                const deleteConflict = pushable && remoteModified;
                const deleteConflictStrategy = opts.conflictStrategy || "keep-both";
                const deleteConflictChoice: SyncPlanChoice | undefined = deleteConflict
                    ? (choice ?? (deleteConflictStrategy === "remote-wins" ? "keepRemote" : deleteConflictStrategy === "skip" ? "skip" : "keepBoth"))
                    : undefined;
                // 对齐 Syncthing folder_sendrecv.go deleteFileWithCurrent/moveForConflict：
                // 本机已删除但远端已修改属于删除↔修改冲突，不能静默删掉远端改动。
                // 预览统一列为冲突让用户选择；实际执行按逐项选择或任务冲突策略裁决。
                if (deleteConflict && preview) {
                    report.conflicts.push(rel);
                    plan(rel, "conflict", undefined, r, "本机已删除但远端已修改");
                    commit(rel, refresh(b, undefined, r));
                    continue;
                }
                if (deleteConflict && deleteConflictChoice === "skip") {
                    report.conflicts.push(rel);
                    plan(rel, "conflict", undefined, r, "本机已删除但远端已修改(跳过)");
                    skipRel(rel, "本机已删除但远端已修改，已跳过");
                    commit(rel, b);
                    continue;
                }
                if (deleteConflict && deleteConflictChoice === "keepRemote" && pullable) {
                    if (r.size > capFor(rel)) {
                        report.conflicts.push(rel);
                        skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                        plan(rel, "skip", undefined, r, "超过单文件上限");
                        commit(rel, refresh(b));
                        continue;
                    }
                    try {
                        await doPull(rel, r);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        skipRel(rel, `恢复远端修改版本失败: ${(e as Error)?.message || e}`);
                        commit(rel, refresh(b));
                    }
                    continue;
                }
                if ((choice === "keepRemote" || (choice === "keepBoth" && !deleteConflict)) && pullable) {
                    plan(rel, "pull", undefined, r, choice === "keepBoth" ? "用户选择保留两者:恢复本机副本" : "用户选择保留对端:恢复本机副本");
                    if (!preview) {
                        try {
                            await doPull(rel, r);
                            commit(rel, refresh(b, {size: r.size, mtimeMs: r.mtimeMs, ...(r.hash ? {hash: r.hash} : {})}, r));
                        } catch (e) {
                            if (isTransientSyncError(e)) throw e;
                            skipRel(rel, `保留对端失败: ${(e as Error)?.message || e}`);
                            commit(rel, refresh(b));
                        }
                    } else {
                        report.pulled.push(rel);
                        commit(rel, refresh(b, {size: r.size, mtimeMs: r.mtimeMs, ...(r.hash ? {hash: r.hash} : {})}, r));
                    }
                    continue;
                }
                if (choice === "skip" && pushable) {
                    plan(rel, "deleteRemote", undefined, r, "用户跳过");
                    skipRel(rel, `用户跳过`);
                    commit(rel, refresh(b));
                    continue;
                }
                if (pushable) {
                    if (deleteConflict && !isConflictCopyRel(rel)) {
                        if (r.size > capFor(rel) || r.size > CONFLICT_MAX_INLINE) {
                            report.conflicts.push(rel);
                            plan(rel, "conflict", undefined, r, "本机已删除但远端已修改：文件过大，未自动留冲突副本");
                            skipRel(rel, `本机已删除但远端已修改，文件超过 ${Math.round(CONFLICT_MAX_INLINE / 1024 / 1024)}MB 或单文件上限，未自动处理`);
                            commit(rel, refresh(b));
                            continue;
                        }
                        try {
                            const remoteBuf = await remote.read(rel);
                            const copyRel = conflictCopyRel(rel, r.mtimeMs, meta => sameCopySize(meta, r));
                            await remote.write(copyRel, remoteBuf.dataBase64, remoteBuf.mtimeMs || r.mtimeMs);
                            reserved.add(copyRel);
                            report.conflictCopies.push(`${rel} → ${copyRel}`);
                            await pruneConflictCopies(rel, copyRel);
                            detailLog(taskId, "info", "delete-conflict-copy",
                                `本机已删除但远端已修改，远端版本先另存为冲突副本 ${copyRel}，再提交删除`,
                                {rel, data: {冲突副本: copyRel}});
                        } catch (e) {
                            if (isTransientSyncError(e)) throw e;
                            report.conflicts.push(rel);
                            plan(rel, "conflict", undefined, r, "本机已删除但远端已修改：保存冲突副本失败，未删除远端");
                            skipRel(rel, `本机已删除但远端已修改，保存冲突副本失败: ${(e as Error)?.message || e}`);
                            commit(rel, refresh(b));
                            continue;
                        }
                    }
                    plan(rel, "deleteRemote", undefined, r, deleteConflict
                        ? (isConflictCopyRel(rel) ? "本机已删除但远端已修改(已是冲突副本,直接处理)" : "本机已删除但远端已修改：远端版本已另存冲突副本")
                        : "本机已删除");
                    if (!preview) {
                        try {
                            let deleteBefore: string | undefined;
                            const captureDelete = historyWanted(rel, r.size);
                            if (captureDelete && r.size <= LAN_HISTORY_MAX_SIDE_BYTES) {
                                try {
                                    const rb = await remote.read(rel);
                                    deleteBefore = decodeHistoryText(base64ToBytes(rb.dataBase64));
                                } catch { /* 读不到旧远端内容就不带修改前快照 */ }
                            }
                            const remoteId = await remote.remove(rel);
                            if (!preview) await addLanTombstone(plugin, taskId, rel, Date.now(), "remote-delete");
                            report.deletedRemote.push(rel);
                            if (captureDelete && deleteBefore !== undefined) {
                                await pushFileHistory({rel, op: "deleted", before: deleteBefore, sizeBefore: r.size});
                            }
                            commit(rel, null);
                            if (remoteId) await onRemoteDeleted?.(rel, String(remoteId));
                        } catch (e) {
                            if (isLegacyRemoteSharedFileDeleteError(e)) {
                                skipRel(rel, `对端旧版插件无法删除共享文件（更新对端插件后会自动重试）: ${(e as Error)?.message || e}`);
                            } else {
                                if (isTransientSyncError(e)) throw e;
                                skipRel(rel, `删除远端失败: ${(e as Error)?.message || e}`);
                            }
                            commit(rel, refresh(b));
                        }
                    } else {
                        report.deletedRemote.push(rel);
                        commit(rel, null);
                    }
                } else {
                    // pull-only 不允许传播删除:报告方向限制,保留基线
                    skipRel(rel, `本地已删除,但方向为仅拉取,无法提交远端删除`);
                    plan(rel, "skip", undefined, r, "仅拉取模式不传播删除");
                    commit(rel, refresh(b));
                }
            } else if (pullable) {
                // 远端新文件 → 拉取
                const pullChoice = choices?.[rel];
                if (pullChoice === "keepLocal" || pullChoice === "skip") {
                    plan(rel, "skip", undefined, r, pullChoice === "skip" ? "用户跳过" : "用户选择保留本机(本机无此文件,跳过拉取)");
                    skipRel(rel, pullChoice === "skip" ? "用户跳过" : "用户选择保留本机");
                    continue;
                }
                if (r.size > capFor(rel)) {
                    skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                    plan(rel, "skip", undefined, r, "超过单文件上限");
                    continue;
                }
                plan(rel, "pull", undefined, r);
                if (!preview) {
                    queuePull(rel, r);
                    await waitPullSlot();
                } else {
                    report.pulled.push(rel);
                }
            } else {
                plan(rel, "skip", undefined, r, "仅推送模式,云端文件不下载");
                commit(rel, {size: 0, localMtime: 0, remoteSize: r.size, remoteMtime: r.mtimeMs, ...(r.hash ? {remoteHash: r.hash} : {})});
            }
            continue;
        }
        // 两侧都有:与基线三方比对
        const localChanged = !b || localChangedOf(l, b);
        const remoteChanged = !b || remoteChangedOf(r, b);
        if (!localChanged && !remoteChanged) {
            commit(rel, refresh(b!, l, r));
            continue;
        }
        if (receiveOnlyRevert && !pushable && pullable) {
            // 还原本地更改：无论本机/远端谁改了，都强制切成远端版本；不生成冲突副本，
            // 覆盖前由 doPull 按版本策略归档旧版本（参考 Syncthing Receive Only Revert）。
            if (r.size > capFor(rel)) {
                skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                plan(rel, "skip", l, r, "超过单文件上限");
                commit(rel, refresh(b!, l, r));
                continue;
            }
            plan(rel, "pull", l, r, "还原本地更改：以远端版本覆盖本机");
            revertPullCandidates.push(rel);
            if (!preview) {
                queuePull(rel, r, () => commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r)));
                await waitPullSlot();
            } else {
                report.pulled.push(rel);
                report.revertedLocal ||= [];
                report.revertedLocal.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        if (localChanged && !remoteChanged && !pushable && pullable) {
            // 参考 Syncthing d7df27a36(reconcileReceiveOnlyChanged)：仅拉取模式下，
            // 本机改动若经校验与远端（全局）条目内容一致，直接并回基线，不再永久计入「仅拉取未回传」；
            // 内容确实不同仍走保护逻辑，且校验期间本机再次变化则留到下一轮重新扫描。
            const reconcile = await sameContentAcrossSides(rel, l, r);
            if (reconcile === "stale") {
                plan(rel, "skip", l, r, "本机文件在扫描后发生变化,下一轮重新扫描");
                skipRel(rel, "本机文件在扫描后发生变化,本轮跳过(下一轮重新扫描)");
                commit(rel, b || null);
                continue;
            }
            if (reconcile === "same") {
                plan(rel, "skip", l, r, "仅拉取：本机改动与远端内容一致，仅更新基线");
                commit(rel, {
                    ...b,
                    size: l.size,
                    localMtime: l.mtimeMs,
                    remoteSize: r.size,
                    remoteMtime: r.mtimeMs,
                    ...(l.hash ? {localHash: l.hash} : {}),
                    ...(r.hash ? {remoteHash: r.hash} : {}),
                });
                continue;
            }
            // 仅拉取(Receive Only)：本机修改默认受保护，不覆盖、不改基线；
            // 用户点「还原本地更改」时走上面的 revert 分支。
            report.localChanges ||= [];
            report.localChanges.push(rel);
            plan(rel, "skip", l, r, "仅拉取：本机已修改，已保护（可用「还原本地更改」还原）");
            skipRel(rel, "仅拉取：本机已修改，已保护");
            commit(rel, b || null);
            continue;
        }
        if (localChanged && !remoteChanged && pushable) {
            const pushChoice = choices?.[rel];
            if (pushChoice === "skip" || pushChoice === "keepRemote") {
                if (pushChoice === "keepRemote" && pullable) {
                    plan(rel, "pull", l, r, "用户选择保留对端");
                    if (!preview) {
                        try {
                            if (!isConflictCopyRel(rel)) {
                                const localBuf = await localFs.read(localRoot, rel);
                                const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                                await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs, writeOpts);
                                reserved.add(copyRel);
                                report.conflictCopies.push(`${rel} → ${copyRel}`);
                                await rememberDiscarded(rel, localBuf.dataBase64, l.size, `保留对端,本机版本另存为 ${copyRel}`);
                            }
                            await doPull(rel, r);
                        } catch (e) {
                            if (isTransientSyncError(e)) throw e;
                            skipRel(rel, `保留对端失败: ${(e as Error)?.message || e}`);
                            commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
                        }
                    } else {
                        report.pulled.push(rel);
                    }
                } else {
                    plan(rel, "skip", l, r, pushChoice === "skip" ? "用户跳过" : "仅拉取模式无法保留对端");
                    skipRel(rel, pushChoice === "skip" ? "用户跳过" : "仅拉取模式无法保留对端");
                }
                continue;
            }
            if (l.size > capFor(rel)) {
                skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                plan(rel, "skip", l, r, "超过单文件上限");
                continue;
            }
            plan(rel, "push", l, r, "本机已修改");
            if (!preview) {
                queuePush(rel, l, () => commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r)));
                await waitPushSlot();
            } else {
                report.pushed.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        if (!localChanged && remoteChanged && pullable) {
            const pullChoice2 = choices?.[rel];
            if (pullChoice2 === "skip" || pullChoice2 === "keepLocal") {
                if (pullChoice2 === "keepLocal" && pushable) {
                    if (l.size > capFor(rel)) {
                        skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                        plan(rel, "skip", l, r, "超过单文件上限");
                    } else {
                        plan(rel, "push", l, r, "用户选择保留本机");
                        if (!preview) {
                            queuePush(rel, l, () => commit(rel, refresh({size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r)));
                            await waitPushSlot();
                        } else {
                            report.pushed.push(rel);
                        }
                    }
                } else {
                    plan(rel, "skip", l, r, pullChoice2 === "skip" ? "用户跳过" : "仅拉取模式无法保留本机");
                    skipRel(rel, pullChoice2 === "skip" ? "用户跳过" : "仅拉取模式无法保留本机");
                }
                continue;
            }
            if (r.size > capFor(rel)) {
                skipRel(rel, `超过上限 ${(capFor(rel) / 1024 / 1024).toFixed(0)}MB`);
                plan(rel, "skip", l, r, "超过单文件上限");
                continue;
            }
            plan(rel, "pull", l, r, "云端已修改");
            if (!preview) {
                queuePull(rel, r, () => commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r)));
                await waitPullSlot();
            } else {
                report.pulled.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        // 两侧都改(或改的一侧不允许该方向)
        const explicitChoice = choices?.[rel];
        const strategy = opts.conflictStrategy || "keep-both";
        const strategyChoice: SyncPlanChoice | undefined = explicitChoice
            ? undefined
            : strategy === "local-wins" ? "keepLocal"
                : strategy === "remote-wins" ? "keepRemote"
                    : strategy === "newer-wins" ? ((l.mtimeMs || 0) >= (r.mtimeMs || 0) ? "keepLocal" : "keepRemote")
                        : strategy === "skip" ? "skip"
                            : undefined;
        const conflictChoice = explicitChoice ?? strategyChoice;
        // 首次同步(没有基线)且两侧都有这个文件:先证一遍是不是同一份内容。
        // 能证明一致就只补基线、不搬文件也不报冲突——真实场景里绝大多数是
        // 「以前同步过但基线丢了」(换设备、清理过基线),不该被当成冲突。
        if (!b) {
            const same = await firstSyncSameContent(rel, l, r);
            if (same === "stale") {
                plan(rel, "skip", l, r, "本机文件在扫描后发生变化,下一轮重新扫描");
                skipRel(rel, "本机文件在扫描后发生变化,本轮跳过(下一轮重新扫描)");
                continue;
            }
            if (same === "same") {
                plan(rel, "skip", l, r, "首次同步:两侧内容一致,仅补基线");
                commit(rel, {
                    size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs,
                    ...(l.hash ? {localHash: l.hash} : {}), ...(r.hash ? {remoteHash: r.hash} : {}),
                });
                continue;
            }
        }
        if (!b) {
            // 首次同步两侧都有且内容不同:不猜哪侧对。用户明确选择时才动文件,
            // 否则保留原样,基线记当前状态(下次不再反复报同一冲突)。
            if ((conflictChoice === "keepLocal" || conflictChoice === "keepBoth") && pushable) {
                plan(rel, "conflict", l, r, conflictChoice === "keepBoth" ? "首次同步:保留两者(对端留副本)" : "首次同步:保留本机");
                if (!preview) {
                    try {
                        await resolveConflict(rel, l, r);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        skipRel(rel, `保留本机失败: ${(e as Error)?.message || e}`);
                        commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                    }
                } else {
                    report.conflicts.push(rel);
                    commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                }
                continue;
            }
            if ((conflictChoice === "keepRemote" || (conflictChoice === "keepBoth" && !pushable)) && pullable) {
                plan(rel, "conflict", l, r, conflictChoice === "keepBoth" ? "首次同步:保留两者(本机留副本)" : "首次同步:保留云端");
                if (!preview) {
                    try {
                        if (!isConflictCopyRel(rel)) {
                            const localBuf = await localFs.read(localRoot, rel);
                            const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                            await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs, writeOpts);
                            reserved.add(copyRel);
                            report.conflictCopies.push(`${rel} → ${copyRel}`);
                            await rememberDiscarded(rel, localBuf.dataBase64, l.size, `首次同步保留云端,本机版本另存为 ${copyRel}`);
                        }
                        await doPull(rel, r);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        report.conflicts.push(rel);
                        skipRel(rel, `保留云端失败: ${(e as Error)?.message || e}`);
                        commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                    }
                } else {
                    report.conflicts.push(rel);
                    commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                }
                continue;
            }
            report.conflicts.push(rel);
            plan(rel, "conflict", l, r, conflictChoice === "skip" ? "首次同步:用户选择跳过" : "首次同步两侧内容不同");
            commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs,
                ...(l.hash ? {localHash: l.hash} : {}), ...(r.hash ? {remoteHash: r.hash} : {})});
            continue;
        }
        // 有基线、两侧都改过，但最终内容一致:直接补基线，不再生成内容相同的冲突副本。
        {
            const same = await sameContentAcrossSides(rel, l, r);
            if (same === "stale") {
                plan(rel, "skip", l, r, "本机文件在扫描后发生变化,下一轮重新扫描");
                skipRel(rel, "本机文件在扫描后发生变化,本轮跳过(下一轮重新扫描)");
                continue;
            }
            if (same === "same") {
                plan(rel, "skip", l, r, "两侧内容一致,仅更新基线");
                commit(rel, {
                    size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs,
                    ...(l.hash ? {localHash: l.hash} : {}), ...(r.hash ? {remoteHash: r.hash} : {}),
                });
                continue;
            }
        }
        // 两侧都改:先尝试非重叠文本自动合并;失败再按逐项选择/任务级冲突策略裁决。
        if (!explicitChoice) {
            try {
                if (await tryAutoMerge(rel, l, r)) continue;
            } catch (e) {
                if (isTransientSyncError(e)) throw e;
                skipRel(rel, `自动合并失败,转人工冲突: ${(e as Error)?.message || e}`);
            }
        }
        if (preview) {
            report.conflicts.push(rel);
            plan(rel, "conflict", l, r, conflictChoice === "keepBoth" ? "两侧都已修改(保留两者)" : conflictChoice === "keepLocal" ? "两侧都已修改(保留本机)" : conflictChoice === "keepRemote" ? "两侧都已修改(保留对端)" : conflictChoice === "skip" ? "两侧都已修改(跳过)" : "两侧都已修改");
            commit(rel, refresh(b, l, r));
            continue;
        }
        plan(rel, "conflict", l, r, conflictChoice === "keepBoth" ? "用户选择保留两者(对端留副本)" : conflictChoice === "skip" ? "用户选择跳过" : "两侧都已修改");
        if (conflictChoice === "skip") {
            report.conflicts.push(rel);
            commit(rel, refresh(b, l, r));
            continue;
        }
        if ((conflictChoice === "keepRemote" || (conflictChoice === "keepBoth" && !pushable)) && pullable) {
            try {
                // 保留云端:先把被舍弃的本机版本留一份副本,再拉云端覆盖原路径；已是冲突副本则不再套娃
                if (!isConflictCopyRel(rel)) {
                    const localBuf = await localFs.read(localRoot, rel);
                    const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                    await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs, writeOpts);
                    reserved.add(copyRel);
                    report.conflictCopies.push(`${rel} → ${copyRel}`);
                    await rememberDiscarded(rel, localBuf.dataBase64, l.size, `保留云端,本机版本另存为 ${copyRel}`);
                }
                await doPull(rel, r);
            } catch (e) {
                if (isTransientSyncError(e)) throw e;
                report.conflicts.push(rel);
                skipRel(rel, `保留云端失败: ${(e as Error)?.message || e}`);
                commit(rel, refresh(b, l, r));
            }
            continue;
        }
        if ((conflictChoice === "keepLocal" || conflictChoice === "keepBoth") && !pushable) {
            // 仅拉取模式无法上传本机版本:保留本机原样,等用户改方向
            report.conflicts.push(rel);
            skipRel(rel, `仅拉取模式无法保留本机版本到云端`);
            commit(rel, refresh(b, l, r));
            continue;
        }
        try {
            await resolveConflict(rel, l, r);
        } catch (e) {
            if (isTransientSyncError(e)) throw e;
            report.conflicts.push(rel);
            skipRel(rel, `冲突留副本失败: ${(e as Error)?.message || e}`);
            commit(rel, refresh(b, l, r));
        }
    }

    // 收尾前必须等所有并行推送/拉取落盘,否则基线/校验会漏掉还在传的文件。
    await Promise.all(pushQueue);
    if (pushFailure) throw pushFailure;
    await Promise.all(pullQueue);
    if (pullFailure) throw pullFailure;
    finalizeRevertReport();

    if (!preview) {
        // 收尾阶段要看得见:传输完成不代表已经落好盘。这里逐个回查本轮传过的文件,
        // 再把基线落盘;界面/日志会显示「校验 x/y」「写入基线」,而不是突然跳到完成。
        const verify = await verifyLandedFiles({
            taskId, localRoot, localFs, remote, signal, onProgress,
            pushed: [...pushedSizes.entries()],
            pulled: [...pulledSizes.entries()],
        });
        if (verify.checked > 0) report.verify = verify;
        // 校验未通过的文件回退其基线：否则本轮已记下的「已同步」会让下一轮以为两侧一致，
        // 既不重试也不消除失败项。回退后下一轮会按原方向重新推送/拉取（与 Syncthing 失败项重试语义一致）。
        if (verify.failed.length) {
            for (const rel of verify.failed) delete next[rel];
            detailLog(taskId, "warn", "verify:retry-rollback", `校验未通过 ${verify.failed.length} 个文件：已回退基线，下一轮重新同步`, {
                data: {数量: verify.failed.length, 文件: verify.failed.slice(0, 20)},
            });
        }
        onProgress?.(`写入同步基线(${Object.keys(next).length} 条)…`);
        detailLog(taskId, "info", "finalize:start", `收尾:写入同步基线(${Object.keys(next).length} 条)`, {
            data: {基线条目: Object.keys(next).length, 校验通过: verify.checked - verify.failed.length, 校验失败: verify.failed.length},
        });
        baselineAll[taskId] = next;
        await flushBaseline(plugin);
        detailLog(taskId, "info", "finalize:done", `收尾:基线已保存${verify.failed.length ? `,但 ${verify.failed.length} 个文件校验未通过` : ""}`, {
            data: {基线条目: Object.keys(next).length, 校验失败: verify.failed.length},
        });
    }
    finalizeSummaryStats();
    logRunSummary(taskId, report, preview);
    await persistIgnoredDeletes();
    await finalizeVersioning(versionRuntime);
    if (!preview) {
        try {
            await recordLanSyncFailedItems(plugin, taskId, report, {
                scanErrors,
                fullSync: !preserveFilteredBaseline && !report.partial && !report.incomplete && !report.cancelled,
            });
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 保存局域网同步失败项失败:", e);
        }
    }
    return report;
    } catch (e) {
        // 取消/中断/异常也要把已经提交的文件基线/忽略标记落盘,
        // 否则下一次同步会按旧基线重新下载这些"已完成"的文件。
        await persistIgnoredDeletes();
        await finalizeVersioning(versionRuntime);
        if (!preview) await flushBaseline(plugin);
        if (!preview) {
            try {
                await recordLanSyncFailedItems(plugin, taskId, report, {scanErrors, fullSync: false});
            } catch (recordErr) {
                console.warn("[siyuan-virtual-tree] 保存局域网同步失败项失败:", recordErr);
            }
        }
        if (aborted()) {
            report.cancelled = true;
            finalizeRevertReport();
            finalizeSummaryStats();
            logRunSummary(taskId, report, preview);
            return report;
        }
        detailLog(taskId, "error", "run-error", `同步中断:${(e as Error)?.message || e}`, {
            data: {已推送: report.pushed.length, 已拉取: report.pulled.length, 跳过: report.skipped.length},
        });
        throw e;
    }
}

/**
 * 收尾校验:把本轮真正传过的文件逐个回查落地体积。
 * 只做「存在 + 体积」核对(内容哈希在传输阶段已按需校验),4 路并发,
 * 既能挡住「日志说完成、对端其实没写进去」,也不会把一轮同步拖成两倍。
 */
async function verifyLandedFiles(opts: {
    taskId: string;
    localRoot: string;
    localFs: SyncFs;
    remote: RemoteFs;
    signal?: AbortSignal;
    onProgress?: (msg: string) => void;
    pushed: Array<[string, number]>;
    pulled: Array<[string, number]>;
}): Promise<{checked: number; failed: string[]}> {
    const {taskId, localRoot, localFs, remote, signal, onProgress} = opts;
    const failed: string[] = [];
    const total = opts.pushed.length + opts.pulled.length;
    if (total <= 0) {
        detailLog(taskId, "info", "verify:done", "校验:本轮没有新传文件,跳过回查");
        return {checked: 0, failed};
    }
    detailLog(taskId, "info", "verify:start", `校验:回查本轮 ${total} 个已传文件(推送 ${opts.pushed.length} · 拉取 ${opts.pulled.length})`, {
        data: {合计: total, 推送: opts.pushed.length, 拉取: opts.pulled.length},
    });
    onProgress?.(`校验落地 0/${total}…`);
    const statRemote = remote.stat ? remote.stat.bind(remote) : null;
    // 对端没有单文件 stat(老版本)时,退回一次性清单;清单也拿不到就只校验本端拉取。
    let remoteIndex: Record<string, FileMeta> | null = null;
    if (opts.pushed.length && !statRemote) {
        try { remoteIndex = await remote.list(); } catch { remoteIndex = null; }
    }
    const queue: Array<{rel: string; size: number; side: "push" | "pull"}> = [
        ...opts.pushed.map(([rel, size]) => ({rel, size, side: "push" as const})),
        ...opts.pulled.map(([rel, size]) => ({rel, size, side: "pull" as const})),
    ];
    let done = 0;
    const worker = async (): Promise<void> => {
        for (;;) {
            if (signal?.aborted) return;
            const it = queue.shift();
            if (!it) return;
            let ok = false;
            let actual: number | undefined;
            let why = "";
            try {
                const st = it.side === "push"
                    ? (statRemote ? await statRemote(it.rel) : (remoteIndex ? remoteIndex[it.rel] : null))
                    : await localFs.stat(localRoot, it.rel);
                if (!st) {
                    why = it.side === "push" ? "对端查不到这个文件" : "本端查不到这个文件";
                } else {
                    actual = Number(st.size);
                    if (!sizeKnown(actual)) ok = true;
                    else if (sizeKnown(it.size) && actual !== it.size) why = `实际 ${actual} 字节 ≠ 期望 ${it.size} 字节`;
                    else ok = true;
                }
            } catch (e) {
                why = String((e as Error)?.message || e);
            }
            done++;
            if (ok) {
                detailLog(taskId, "info", "verify:ok", `校验通过 ${sizeLabel(actual)}`, {
                    rel: it.rel,
                    data: {字节: actual ?? -1, 端: it.side === "push" ? "对端" : "本端"},
                });
            } else {
                failed.push(it.rel);
                detailLog(taskId, "error", "verify:fail", `校验失败:${why}`, {
                    rel: it.rel,
                    data: {期望: it.size, 实际: actual ?? -1, 端: it.side === "push" ? "对端" : "本端"},
                });
            }
            onProgress?.(`校验落地 ${done}/${total} · ${it.rel}`);
        }
    };
    await Promise.all(Array.from({length: Math.min(4, queue.length)}, worker));
    detailLog(taskId, failed.length ? "warn" : "info", "verify:done",
        failed.length
            ? `校验完成:${done - failed.length}/${done} 通过,${failed.length} 项未落地`
            : `校验完成:${done} 项全部落地`,
        {data: {校验: done, 通过: done - failed.length, 失败: failed.length}});
    return {checked: done, failed};
}

/** 一轮结束的汇总:跳过项按「路径 + 原因」逐条落日志,并额外写一条分类汇总 */
function logRunSummary(taskId: string, report: LanSyncReport, preview: boolean): void {
    const ignoredCount = report.ignoredRemoteDeletes?.length || 0;
    const ignoreDeleteCount = report.ignoredDeletes?.length || 0;
    const receiveOnlyCount = (report.localChanges?.length || 0) + (report.localAdditions?.length || 0) + (report.localDeletions?.length || 0);
    const revertedCount = report.revertedLocal?.length || 0;
    const renamedCount = (report.renamedLocal?.length || 0) + (report.renamedRemote?.length || 0);
    const total = report.pushed.length + report.pulled.length + renamedCount + report.skipped.length + ignoredCount + ignoreDeleteCount;
    const verified = report.verify ? ` · 校验 ${report.verify.checked - report.verify.failed.length}/${report.verify.checked}${report.verify.failed.length ? `(${report.verify.failed.length} 项未落地)` : ""}` : "";
    detailLog(taskId, "info", "run-done",
        `${preview ? "预演" : "同步"}结束:推送 ${report.pushed.length} · 拉取 ${report.pulled.length}${renamedCount ? ` · 重命名 ${renamedCount}` : ""} · 忽略对端删除 ${ignoredCount} · 跳过 ${report.skipped.length} · 冲突 ${report.conflicts.length}${ignoreDeleteCount ? ` · 忽略删除 ${ignoreDeleteCount}` : ""}${receiveOnlyCount ? ` · 仅拉取本机改动保护 ${receiveOnlyCount}` : ""}${revertedCount ? ` · 还原本地更改 ${revertedCount}` : ""}${verified}${report.partial ? " · 分片续跑" : ""}${report.cancelled ? " · 已取消" : ""}`,
        {data: {合计: total, 忽略对端删除: ignoredCount, 忽略删除: ignoreDeleteCount, 删除本端: report.deletedLocal.length, 删除远端: report.deletedRemote.length, 冲突副本: report.conflictCopies.length, 仅拉取保护: receiveOnlyCount, 还原: revertedCount, 本机重命名: report.renamedLocal?.length || 0, 远端重命名: report.renamedRemote?.length || 0}});
    if (preview) return;

    // 结构化明细优先;老报告只有「路径(原因)」整串,这里按计划里的跳过路径反拆,
    // 避免文件名本身带括号时把路径截错。
    const planSkips = report.plan
        .filter(p => p.kind === "skip")
        .map(p => ({rel: String(p.path || ""), reason: String(p.reason || "")}))
        .filter(p => p.rel)
        .sort((a, b) => b.rel.length - a.rel.length);
    const planReason = new Map(planSkips.map(p => [p.rel, p.reason]));
    const pairs: Array<{rel: string; reason: string}> = [];
    if (report.skippedDetail?.length) {
        for (const d of report.skippedDetail) {
            if (d?.rel) pairs.push({rel: String(d.rel), reason: String(d.reason || "")});
        }
    } else {
        for (const line of report.skipped) {
            const text = String(line || "");
            const hit = planSkips.find(p => text === p.rel || text.startsWith(p.rel + "("));
            if (hit) {
                const reason = text.startsWith(hit.rel + "(") ? text.slice(hit.rel.length + 1, text.endsWith(")") ? -1 : undefined) : hit.reason;
                pairs.push({rel: hit.rel, reason: reason || hit.reason});
                continue;
            }
            const paren = /^(.*)\(([^()]*)\)$/.exec(text);
            if (paren) pairs.push({rel: paren[1], reason: paren[2]});
            else pairs.push({rel: text, reason: ""});
        }
    }

    // 同一路径同一原因只留一次最终结论。运行时失败(推送失败/invalid file path)
    // 与计划期「超过上限」会落到同一个文件上,这里按 rel+reason 去重。
    const seen = new Set<string>();
    const reasons: string[] = [];
    for (const pair of pairs) {
        const key = `${pair.rel}\u0000${pair.reason}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const reason = pair.reason || planReason.get(pair.rel) || "原因未记录";
        reasons.push(reason);
        logSkipOnce(taskId, pair.rel, reason, "skip", {原因类别: lanSkipCategoryLabel(lanSkipCategory(reason))});
    }

    const summary = lanSkipCategorySummary(reasons);
    if (pairs.length) {
        detailLog(taskId, "warn", "skip-summary",
            `本轮跳过 ${pairs.length} 项${summary ? ` · ${summary}` : ""}(同类原因 30 分钟内只展开一次,完整清单见「同步历史」)`,
            {data: {跳过: pairs.length}});
    }
    for (const rel of report.conflicts) {
        detailLog(taskId, "warn", "conflict", "两侧都改过,已按策略保留副本", {rel});
    }
}

// LAN 远端实现:HTTP 对端直连/内核代理/agent 隧道请求(写入返回远端 utimes 后的真实值)
function lanRemoteFs(task: LanSyncTask, chunked = false, stignoreRules = ""): RemoteFs {
    const fs: RemoteFs = {
        list: async (hints, onListInfo) => {
            const result = await withRetry(() => lanList(task, hints, stignoreRules));
            onListInfo?.({scanErrors: result.scanErrors, scanErrorsTruncated: result.scanErrorsTruncated});
            return result.files;
        },
        read: async (rel) => {
            const rd = await withRetry(() => lanRead(task, rel));
            return {dataBase64: rd.data, size: rd.size, mtimeMs: rd.mtimeMs};
        },
        write: async (rel, dataBase64, mtimeMs, permissions) => await withRetry(() => lanWrite(task, rel, dataBase64, mtimeMs, permissions)),
        remove: (rel) => withRetry(() => lanDelete(task, rel)),
        rename: (fromRel, toRel) => withRetry(() => lanRename(task, fromRel, toRel)),
        // 设备隧道:问对端要单文件真实体积(内核 readDir 不带 size)
        stat: async (rel) => {
            const agent = localAgentFor(task);
            const r = agent
                ? await withRetry(() => forwardToAgent(agent, {op: "stat", rootId: task.remoteRootId, rel}))
                : await withRetry(() => remoteJson(task, `/api/lan-sync/stat?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}`, "GET", undefined, 12000));
            const size = Number(r?.size);
            const permissions = normalizeLanSyncPermissions(r?.permissions);
            return {size: sizeKnown(size) ? size : SIZE_UNKNOWN, mtimeMs: Number(r?.mtimeMs) || 0, ...(permissions !== undefined ? {permissions} : {})};
        },
        // 对端扫描进度:list 是一次长请求,靠它显示「对端正在扫哪个目录、已多少个文件」
        scanState: async () => {
            try {
                const agent = localAgentFor(task);
                const r = agent
                    ? await forwardToAgent(agent, {op: "scanState", rootId: task.remoteRootId})
                    : await remoteJson(task, `/api/lan-sync/scan-state?rootId=${encodeURIComponent(task.remoteRootId)}`, "GET", undefined, 8000);
                return {running: !!r?.running, dir: String(r?.dir || ""), files: Number(r?.files) || 0};
            } catch {
                return null;
            }
        },
    };
    // 只有对端声明支持分片(本地根,或声明了 readRange 的新版 agent)时才启用,旧版对端自动回退整文件
    if (chunked) {
        fs.readRange = (rel, offset, length) => lanReadRange(task, rel, offset, length);
        // agent 根的写入仍由下方 writeStream 块协议承担,不挂 /upload-status、/write-bin 分片接口
        if (!String(task.remoteRootId || "").startsWith("agent:")) {
            fs.uploadOffset = (rel, total, mtimeMs) => lanUploadOffset(task, rel, total, mtimeMs);
            fs.writeRange = (rel, dataBase64, offset, total, mtimeMs, permissions) => lanWriteRange(task, rel, dataBase64, offset, total, mtimeMs, permissions);
            if (lanBinaryUsable(task)) {
                fs.writeRangeBytes = (rel, bytes, offset, total, mtimeMs, permissions) => lanWriteRangeBytes(task, rel, bytes, offset, total, mtimeMs, permissions);
            }
        }
    }
    // 设备隧道:分块写入(块协议)。整文件单帧是之前把渲染进程撑到 1GB 的元凶,
    // 这里改成 1MiB 一块、逐块 ack,并从已有进度续传。
    // 参考 Syncthing f6428af4c:每块都必须带 SHA-256 并在接收端校验(缺失/格式错/内容不符均拒绝),
    // 发送端对即将发送的字节计算一次,接收端校验通过后才写入临时分块。
    if (String(task.remoteRootId || "").startsWith("agent:")) {
        fs.writeStream = async (rel, readChunk, size, mtimeMs, onSent, permissions) => {
            const begin = await withRetry(() => lanWriteBegin(task, rel, size, mtimeMs));
            let offset = Math.max(0, Math.min(begin.have, size));
            let guard = 0;
            const blockBytes = tunnelBlockSize(size);
            const maxSteps = Math.ceil(size / blockBytes) + 32;
            while (offset < size) {
                if (++guard > maxSteps) throw new Error(`分块重试次数过多:${rel}`);
                const want = Math.min(blockBytes, size - offset);
                const part = await readChunk(offset, want);
                if (!part.size) throw new Error(`读取本地分片失败:${rel}`);
                const blockHash = await computeLanBlockHash(base64ToBytes(part.dataBase64));
                const res = await withRetry(() => lanWriteBlock(task, rel, offset, part.dataBase64, blockHash));
                if (res.resync) {
                    // 对端进度与本地不一致:回到对端真实进度继续
                    offset = Math.max(0, Math.min(res.size, size));
                    continue;
                }
                offset = res.size > 0 ? res.size : offset + part.size;
                onSent?.(offset);
            }
            const fin = await withRetry(() => lanWriteFinish(task, rel, size, mtimeMs, permissions));
            const outPermissions = normalizeLanSyncPermissions(fin.permissions);
            return {size: fin.size || size, mtimeMs: fin.mtimeMs || mtimeMs, hash: fin.hash, ...(outPermissions !== undefined ? {permissions: outPermissions} : {})};
        };
    }
    return fs;
}

export interface LanSyncRunOptions {
    choices?: Record<string, SyncPlanChoice>;
    /** 任务级冲突策略（逐项 choices 优先；缺省保持旧行为 keep-both） */
    conflictStrategy?: ThreeWaySyncOptions["conflictStrategy"];
    signal?: AbortSignal;
    /** 同步前后留档钩子(版本回收站) */
    contentHooks?: SyncContentHooks;
    /** 本轮时间上限;到点提前返回 partial,调用方自动续跑 */
    budgetMs?: number;
    /** 只处理这些相对路径(面板里「重试此文件」用);其余路径的基线原样保留 */
    onlyPaths?: string[];
    /** 强制同步的路径:绕过任务规则、单文件上限、删除墓碑,只同步这些路径 */
    forcePaths?: string[];
    /** 用户已确认批量删除保护挂起的删除项；本轮放行推断删除 */
    allowBulkDeletes?: boolean;
    /** 仅拉取任务：还原本地更改（以远端版本覆盖本机修改/恢复本机删除/移除本机新增） */
    receiveOnlyRevert?: boolean;
    /** 仅推送任务：覆盖对端更改（以本机为准镜像到对端，对端多出的文件删除） */
    overrideRemote?: boolean;
}

// ===== Syncthing 文件夹标记(.stfolder)保护 =====
// 首次同步时在桌面端本机目录创建 .stfolder 并记录到 local-state；之后若标记消失
// (常见于移动硬盘未挂载、云盘目录被清空、盘符变成空目录)，立即拒绝同步，防止把空目录当成
// “本端全删”同步给对端。.stfolder 已在 isKernelInternalRel 中排除，不会被同步到对端。
const LAN_FOLDER_MARKERS_KEY = "lan-sync-folder-markers.json";
interface LanFolderMarkerRecord {
    root: string;
    updatedAt: number;
    /** 记录当时使用的标记目录名，切换 MarkerName 时允许自动创建新标记而不误报“标记缺失” */
    markerName?: string;
}

function normalizeFolderMarkerRoot(root: string): string {
    let p = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if ((globalThis as any).process?.platform === "win32") p = p.toLowerCase();
    return p;
}

// ===== 文件夹健康检查（参考 Syncthing FolderConfiguration.CheckPath + 9f7b4d410 health-check）=====
// 不依赖是否有同步在跑：即使任务暂停、上次同步已完成（两侧一致），也能发现
// 本端目录被卸载/删除、变成文件、或已有标记的目录缺失 .stfolder 的情况，
// 并在侧栏/诊断里持续显示文件夹错误。注意这里只检查、不创建标记（创建仍由同步时 ensureLanFolderMarker 负责）。
export type LanFolderHealthState = "ok" | "path-missing" | "path-not-directory" | "marker-missing" | "error";

export interface LanFolderHealthResult {
    taskId: string;
    state: LanFolderHealthState;
    ok: boolean;
    error?: string;
    root: string;
    markerName: string;
    checkedAt: number;
}

function folderHealthResult(
    taskId: string,
    state: LanFolderHealthState,
    root: string,
    markerName: string,
    error?: string,
): LanFolderHealthResult {
    return {taskId, state, ok: state === "ok", ...(error ? {error} : {}), root, markerName, checkedAt: Date.now()};
}

/** 检查单个任务的文件夹健康（桌面原生目录校验目录/标记；移动端/共享目录只做可用性探测）。 */
export async function checkLanFolderHealth(plugin: PluginWithConfig, task: LanSyncTask): Promise<LanFolderHealthResult> {
    let markerName = ".stfolder";
    try {
        markerName = resolveFolderMarkerName(task);
    } catch (e) {
        return folderHealthResult(task.id, "error", "", markerName, String((e as Error)?.message || e));
    }
    let fsInfo: {fs: SyncFs; root: string};
    try {
        fsInfo = pickSyncFs(task);
    } catch (e) {
        return folderHealthResult(task.id, "error", deviceLocalRoot(task), markerName, String((e as Error)?.message || e));
    }
    const {fs: localFs, root: localRoot} = fsInfo;
    if (localFs !== nativeSyncFs) {
        // 内核/安卓共享目录在首次推送前允许目录尚未创建（scan 会按空目录处理），
        // 标记保护只在桌面原生目录启用，避免对移动端误报。
        return folderHealthResult(task.id, "ok", localRoot, markerName);
    }
    const nreq = reqNode();
    const fs = nreq("fs");
    const pathMod = nreq("path");
    const rootAbs = resolveRootAbs(localRoot);
    let st: any;
    try {
        st = fs.statSync(rootAbs);
    } catch {
        return folderHealthResult(task.id, "path-missing", rootAbs, markerName, `本端同步目录不存在或未挂载：${rootAbs}`);
    }
    if (!st.isDirectory()) {
        return folderHealthResult(task.id, "path-not-directory", rootAbs, markerName, `本端同步目录不是文件夹：${rootAbs}`);
    }
    const markerAbs = pathMod.join(rootAbs, markerName);
    let hasMarker = false;
    try {
        hasMarker = fs.statSync(markerAbs).isDirectory();
    } catch { /* 不存在 */ }
    if (hasMarker) return folderHealthResult(task.id, "ok", rootAbs, markerName);
    // 与 ensureLanFolderMarker 同一判断：只有「之前确实用过该标记」时缺失才算错误；
    // 首次同步前的目录还没创建标记，不能当成磁盘被清空/卸载。
    let store: Record<string, LanFolderMarkerRecord> = {};
    try {
        const raw = await loadLocalStateJsonMigrated<Record<string, LanFolderMarkerRecord>>(plugin, LAN_FOLDER_MARKERS_KEY);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) store = raw;
    } catch { /* 读取失败按未初始化处理 */ }
    const rec = store[task.id];
    const sameRoot = !!rec && normalizeFolderMarkerRoot(rec.root) === normalizeFolderMarkerRoot(rootAbs);
    const sameMarker = (rec?.markerName || ".stfolder") === markerName;
    if (rec && sameRoot && sameMarker) {
        return folderHealthResult(
            task.id,
            "marker-missing",
            rootAbs,
            markerName,
            `文件夹标记缺失（${markerName} 不在「${rootAbs}」）：可能是磁盘未挂载或目录被清空，已停止同步以防误删；确认目录内容无误后重新创建 ${markerName} 文件夹再同步`,
        );
    }
    return folderHealthResult(task.id, "ok", rootAbs, markerName);
}

/** 测试辅助：登记一条文件夹标记记录（用于验证「已登记标记 → 标记缺失」的健康检查路径）。 */
export async function seedLanFolderMarkerRecordForTest(taskId: string, root: string, markerName = ".stfolder"): Promise<void> {
    let store: Record<string, LanFolderMarkerRecord> = {};
    try {
        const raw = await loadLocalStateJsonMigrated<Record<string, LanFolderMarkerRecord>>(undefined as any, LAN_FOLDER_MARKERS_KEY);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) store = raw;
    } catch { /* 首次使用 */ }
    store[taskId] = {root, updatedAt: Date.now(), markerName};
    await saveLocalStateJson(LAN_FOLDER_MARKERS_KEY, store);
}

/** 测试辅助：删除一条文件夹标记记录（清理测试数据）。 */
export async function clearLanFolderMarkerRecordForTest(taskId: string): Promise<void> {
    let store: Record<string, LanFolderMarkerRecord> = {};
    try {
        const raw = await loadLocalStateJsonMigrated<Record<string, LanFolderMarkerRecord>>(undefined as any, LAN_FOLDER_MARKERS_KEY);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) store = raw;
    } catch { return; }
    if (!(taskId in store)) return;
    delete store[taskId];
    await saveLocalStateJson(LAN_FOLDER_MARKERS_KEY, store);
}

async function ensureLanFolderMarker(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    localRoot: string,
    localFs: SyncFs,
    preview: boolean,
): Promise<void> {
    if (localFs !== nativeSyncFs) return;
    const nreq = reqNode();
    const fs = nreq("fs");
    const pathMod = nreq("path");
    const rootAbs = resolveRootAbs(localRoot);
    let st: any;
    try {
        st = fs.statSync(rootAbs);
    } catch {
        if (preview) return;
        throw new Error(`本端同步目录不存在或未挂载：${rootAbs}`);
    }
    if (!st.isDirectory()) {
        throw new Error(`本端同步目录不是文件夹：${rootAbs}`);
    }
    const markerName = resolveFolderMarkerName(task);
    const markerAbs = pathMod.join(rootAbs, markerName);
    let hasMarker = false;
    try {
        hasMarker = fs.statSync(markerAbs).isDirectory();
    } catch { /* 不存在 */ }
    let store: Record<string, LanFolderMarkerRecord> = {};
    try {
        const raw = await loadLocalStateJsonMigrated<Record<string, LanFolderMarkerRecord>>(plugin, LAN_FOLDER_MARKERS_KEY);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) store = raw;
    } catch { /* 首次使用/读取失败按未初始化处理 */ }
    const rec = store[task.id];
    const sameRoot = !!rec && normalizeFolderMarkerRoot(rec.root) === normalizeFolderMarkerRoot(rootAbs);
    const sameMarker = (rec?.markerName || ".stfolder") === markerName;
    if (!hasMarker) {
        if (rec && sameRoot && sameMarker) {
            throw new Error(
                `文件夹标记缺失（${markerName} 不在「${rootAbs}」）：可能是磁盘未挂载或目录被清空，已停止同步以防误删；` +
                `确认目录内容无误后重新创建 ${markerName} 文件夹再同步`,
            );
        }
        if (preview) return;
        try {
            fs.mkdirSync(markerAbs, {recursive: true});
            fs.writeFileSync(markerAbs + pathMod.sep + "siyuan-virtual-tree", JSON.stringify({
                taskId: task.id,
                root: rootAbs,
                markerName,
                createdAt: Date.now(),
            }, null, 2), "utf8");
        } catch (e) {
            throw new Error(`创建文件夹标记 ${markerName} 失败：${(e as Error)?.message || e}`);
        }
        store[task.id] = {root: rootAbs, updatedAt: Date.now(), markerName};
        await saveLocalStateJson(LAN_FOLDER_MARKERS_KEY, store);
        detailLog(task.id, "info", "folder-marker", `已创建文件夹标记 ${markerName}：${rootAbs}`);
        return;
    }
    if (!rec || !sameRoot || !sameMarker) {
        if (preview) return;
        store[task.id] = {root: rootAbs, updatedAt: Date.now(), markerName};
        await saveLocalStateJson(LAN_FOLDER_MARKERS_KEY, store);
    }
}

/** 同步完成后执行本端标记目录（默认 .stfolder，可自定义 MarkerName）下所有 *.sh（参数 sync_complete，工作目录为任务根；参考 Syncthing Android）。 */
async function runLanSyncCompleteScripts(task: LanSyncTask, localRoot: string, localFs: SyncFs): Promise<void> {
    if (task.syncCompleteScript !== true || localFs !== nativeSyncFs) return;
    const nreq = reqNode();
    const fs = nreq("fs");
    const pathMod = nreq("path");
    const cp = nreq("child_process");
    const rootAbs = resolveRootAbs(localRoot);
    const scriptDir = pathMod.join(rootAbs, resolveFolderMarkerName(task));
    let names: string[] = [];
    try {
        names = (fs.readdirSync(scriptDir) as unknown[])
            .map(n => String(n))
            .filter(n => n.toLowerCase().endsWith(".sh"))
            .sort();
    } catch { /* 没有 .stfolder 或不可读 */ }
    for (const name of names) {
        const scriptPath = pathMod.join(scriptDir, name);
        await new Promise<void>(resolve => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const finish = (message?: string, level: "info" | "warn" = "info"): void => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (message) detailLog(task.id, level, "folder-script", message);
                resolve();
            };
            let child: any;
            try {
                child = cp.spawn("sh", [scriptPath, "sync_complete"], {cwd: rootAbs, windowsHide: true, stdio: "ignore"});
            } catch (e) {
                finish(`同步完成脚本启动失败 ${name}: ${(e as Error)?.message || e}`, "warn");
                return;
            }
            child.on("error", (e: any) => finish(`同步完成脚本启动失败 ${name}: ${e?.message || e}`, "warn"));
            child.on("close", (code: number | null) => {
                if (code === 0) finish(`同步完成脚本已执行 ${name}`, "info");
                else finish(`同步完成脚本退出码 ${code}：${name}`, "warn");
            });
            timer = setTimeout(() => {
                try { child.kill(); } catch { /* 忽略 */ }
                finish(`同步完成脚本执行超时（60 秒）：${name}`, "warn");
            }, 60_000);
        });
    }
}

export async function runLanSyncTask(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
    options?: LanSyncRunOptions,
): Promise<LanSyncReport> {
    const releaseFolderSlot = await acquireLanFolderSlot(
        resolveLanMaxFolderConcurrency(plugin?.config?.lanSyncMaxFolderConcurrency),
        options?.signal,
        msg => {
            detailLog(task?.id || "", "info", "lan-wait", msg);
            onProgress?.(msg);
        },
    );
    try {
        return await runLanSyncTaskCore(plugin, task, preview, onProgress, options);
    } finally {
        releaseFolderSlot();
    }
}

async function runLanSyncTaskCore(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
    options?: LanSyncRunOptions,
): Promise<LanSyncReport> {
    const {fs: localFs, root: localRoot} = pickSyncFs(task);
    const releaseAwake = holdScreenAwake();
    // 同步期间本机写盘不是「新改动」:挂起共享根监听,避免把对端内容写回后再推给对端
    const watchHold = preview ? "" : String(task.id || "");
    if (watchHold) holdLanSyncRootWatch(watchHold);
    detailLog(task.id, "info", "lan-start",
        `${preview ? "预演" : "同步"}启动:${task.direction === "push" ? "仅推送" : task.direction === "pull" ? "仅拉取" : "双向"} → ${task.remoteUrl || "(设备隧道)"} / ${task.remoteRootId}`,
        {data: {本端: localRoot, 对端: task.remoteUrl, 共享根: task.remoteRootId, 上限MB: Math.round((task.maxFileBytes || 0) / 1048576)}});

    try {
        await assertLanRemoteAllowed(task);
        if (!preview) {
            onProgress?.("检查工作空间磁盘余量...");
            checkLanHomeDiskFree(plugin, `同步任务「${task.name || task.id}」`);
        }
        onProgress?.("检查文件夹标记...");
        await ensureLanFolderMarker(plugin, task, localRoot, localFs, preview);
        onProgress?.("连接对端...");
        let ping: LanPingResult;
        const pingOnce = (): Promise<LanPingResult> => lanPing(task, 6000);
        try {
            ping = await pingOnce();
        } catch (pingErr) {
            // 换热点/换 Wi-Fi/DHCP 换 IP 后旧地址会一直连不上:按当前网段扫同一令牌的服务,
            // 找到后写回任务地址并重试一轮。预演只在本轮内存里换地址,不落盘/不记录事件。
            const status = Number((pingErr as any)?.status) || 0;
            const aborted = !!options?.signal?.aborted;
            const fatalHttp = status >= 400 && status < 500;
            // 地址不可达经内核代理会变成 502:不能按普通 5xx 只重试旧地址,要像连接失败一样触发换网扫描
            const connectFailure = isLanConnectFailureError(pingErr);
            const transientHttp = status >= 500 && status <= 599 && !connectFailure;
            if (aborted || fatalHttp) throw pingErr;
            if (plugin.config.lanSyncAutoSwitch === false || transientHttp) {
                // 用户关了换网自动切换,或对端明确返回 5xx:按原来的瞬时错误退避重试
                ping = await withRetry(pingOnce, options?.signal);
            } else {
                onProgress?.("地址不可达，正在搜索同网段新地址...");
                let switched: Awaited<ReturnType<typeof autoSwitchLanSyncTask>> = null;
                if (preview) {
                    const token = String(task.remoteToken || plugin.config?.lanSyncToken || "").trim();
                    if (token && task.remoteUrl) {
                        switched = await scanLanSyncServer({
                            urls: [task.remoteUrl],
                            token,
                            expectedRootId: task.remoteRootId,
                        });
                    }
                } else {
                    switched = await autoSwitchLanSyncTask(plugin, task);
                }
                if (!switched) {
                    ping = await withRetry(pingOnce, options?.signal);
                } else {
                    await assertLanRemoteAllowed(task, switched.url);
                    const oldUrl = task.remoteUrl || "";
                    task.remoteUrl = switched.url;
                    // 本轮固定使用切到的新地址:预览不落盘,正式同步也避免请求前又被配置里的旧地址解析回去
                    lanAddressPinnedTasks.add(task);
                    if (!preview) {
                        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
                        const stored = tasks.find(t => t.id === task.id);
                        if (stored) stored.remoteUrl = switched.url;
                        await saveLanSyncTasks(plugin, tasks);
                        recordLanSyncEvent({
                            source: "client",
                            kind: "run",
                            taskId: task.id,
                            taskName: task.name,
                            message: `地址不可达，已自动切换到 ${switched.ip}:${switched.port}（${switched.device}）`,
                            detail: {旧地址: oldUrl, 新地址: switched.url},
                        });
                        detailLog(task.id, "info", "lan-auto-switch",
                            `换网自动切换地址:${oldUrl} → ${switched.url}(${switched.device})`,
                            {data: {旧地址: oldUrl, 新地址: switched.url, 设备: switched.device}});
                    }
                    ping = await withRetry(() => lanPing(task, 8000), options?.signal);
                }
            }
        }
        let remoteRoot = ping.roots.find(r => r.id === task.remoteRootId);
        if (!remoteRoot) {
            const wantedAgent = task.remoteRootId.startsWith("agent:");
            const agentRoots = ping.roots.filter(r => r.id.startsWith("agent:"));
            if (wantedAgent && agentRoots.length === 0) {
                throw new Error(
                    `手机/设备隧道未连接：对端当前只返回本机共享根。请打开手机端思源并确认「局域网同步 → 作为设备接入」在线，再重试`,
                );
            }
            if (wantedAgent) {
                // 设备重装/清数据后 deviceId 会变，但同一任务的 id 通常不变。
                // 只有在后缀唯一时才自动接管，避免把两个同名任务混在一起。
                const wantedTaskId = /^agent:[^:]+:(.+)$/.exec(task.remoteRootId)?.[1] || "";
                const sameTask = wantedTaskId
                    ? agentRoots.filter(r => r.id.endsWith(`:${wantedTaskId}`))
                    : [];
                if (sameTask.length === 1) {
                    remoteRoot = sameTask[0];
                    // 本次运行的所有远端请求都读 task.remoteRootId,先同步到内存;
                    // 预览模式不落配置(预览承诺“不做任何修改”)。
                    task.remoteRootId = remoteRoot.id;
                    if (!preview) {
                        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
                        const stored = tasks.find(t => t.id === task.id);
                        if (stored) {
                            stored.remoteRootId = remoteRoot.id;
                            await saveLanSyncTasks(plugin, tasks);
                        }
                    }
                }
            }
            if (!remoteRoot) {
                const available = ping.roots.map(r => r.id).join("、") || "无";
                throw new Error(
                    `对端没有共享根「${task.remoteRootId}」。对端当前可用：${available}。` +
                    `请在任务里点“测试连接”重新选择共享根`,
                );
            }
        }

        const onlySet = new Set((options?.onlyPaths || [])
            .map(p => String(p || "").replace(/\\/g, "/"))
            .filter(Boolean));
        const forceSet = new Set((options?.forcePaths || [])
            .map(p => String(p || "").replace(/\\/g, "/"))
            .filter(Boolean));
        for (const p of forceSet) onlySet.add(p);
        const scopeFilter = syncScopeFilter(localRoot, resolveTaskSyncScope(plugin.config, task.scopeId));
        const forceCap = String(task.remoteRootId || "").startsWith("agent:")
            ? AGENT_TUNNEL_MAX_FILE_BYTES
            : syncMaxFileBytes();
        // 对端 /list 的规则剪枝也要带上本端 .stignore（尤其是 ! 取反重新包含的文件）：
        // 否则客户端允许 task-excluded.md，但服务端按原任务黑名单提前剪掉，会被误判成对端已删除。
        const stignoreRules = task.ignoreSyntax === "glob" ? await loadLanStignoreRules(localFs, localRoot) : "";
        const report = await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot,
            localFs,
            remote: lanRemoteFs(task, remoteRoot.chunked === true, stignoreRules),
            remoteIdentity: lanRemoteIdentity(task),
            direction: task.direction,
            rules: task,
            pathFilter: onlySet.size ? ((rel: string): boolean => {
                // rel 可能是文件(精确匹配),也可能是遍历中的目录(带尾部 "/")。
                // 目录必须按“是否位于选中路径的祖先链上”放行,否则本地扫描在第一层目录就被剪掉,
                // 只会扫到 0 个文件;forcePaths 同时绕过 scope 过滤。
                const isDir = rel.endsWith("/");
                const norm = isDir ? rel.slice(0, -1) : rel;
                const matches = (set: Set<string>): boolean => {
                    if (set.has(rel) || set.has(norm)) return true;
                    for (const p of set) {
                        if (p.startsWith(norm + "/")) return true;
                        if (isDir && p === norm) return true;
                    }
                    return false;
                };
                if (matches(forceSet)) return true;
                if (!matches(onlySet)) return false;
                return !scopeFilter || scopeFilter(rel);
            }) : scopeFilter,
            // 只重试单个文件时,没被扫描到的其他路径必须保留基线,否则收尾会把它们全当「已删除」。
            preserveFilteredBaseline: onlySet.size > 0,
            forcePaths: forceSet.size ? forceSet : undefined,
            forceMaxFileBytes: forceSet.size ? forceCap : undefined,
            preview,
            onProgress,
            maxFileBytes: (() => {
                const configured = task.maxFileBytes && task.maxFileBytes > 0
                    ? Math.min(task.maxFileBytes, syncMaxFileBytes())
                    : syncMaxFileBytes();
                // 设备隧道走块协议(自适应块长 + 断点续传),上限只受接收端整文件组装的内存约束,
                // 这里按 AGENT_TUNNEL_MAX_FILE_BYTES(2GB)封顶,任务自身 maxFileBytes 再取小值。
                if (String(task.remoteRootId || "").startsWith("agent:")) {
                    return Math.min(configured, AGENT_TUNNEL_MAX_FILE_BYTES);
                }
                return configured;
            })(),
            choices: options?.choices,
            conflictStrategy: options?.conflictStrategy,
            localIsWindows: syncHostIsWindows(),
            remoteIsWindows: remoteRoot.windows === true,
            remoteSupportsRename: remoteRoot.rename === true,
            signal: options?.signal,
            contentHooks: options?.contentHooks,
            mirrorDeletes: task.mirrorDeletes === true,
            ignoreRemoteDeletes: task.ignoreRemoteDeletes === true,
            ignoreDeletes: task.ignoreDeletes === true,
            skipCloudPlaceholders: task.skipCloudPlaceholders === true,
            copyOwnershipFromParent: task.copyOwnershipFromParent === true,
            ignoredDeletePeer: task.remoteUrl || task.remoteRootId,
            // 仅拉取还原本地更改 / 仅推送覆盖对端更改（参考 Syncthing Receive Only / Send Only）
            receiveOnlyRevert: options?.receiveOnlyRevert === true && task.direction === "pull",
            pathStrategy: options?.overrideRemote === true && task.direction === "push" ? () => "mirror-local" : undefined,
            allowBulkDeletes: options?.allowBulkDeletes === true,
            // 设备隧道:每次最多跑 8 分钟就开始收尾,由调用方自动续跑,避免单轮太久
            budgetMs: options?.budgetMs,
            transferOrder: task.transferOrder && task.transferOrder !== "default" ? task.transferOrder : undefined,
            versioning: task.versioningType && task.versioningType !== "none" ? {
                type: task.versioningType,
                keep: task.versionKeep,
                cleanoutDays: task.versionCleanoutDays,
                maxAgeDays: task.versionMaxAgeDays,
                maxSizeMb: task.versionMaxSizeMb,
                cleanupIntervalMin: task.versionCleanupIntervalMin,
                dir: safeLanVersionDir(task),
                command: task.versionCommand,
                env: normalizeLanVersionEnv(task.versionEnv) || undefined,
            } : undefined,
            copyRangeMethod: normalizeLanCopyRangeMethod(task.copyRangeMethod),
            maxConflicts: task.maxConflicts,
            maxConcurrentWrites: Number(task.maxConcurrentWrites) || 0,
            maxPendingKiB: normalizeLanPullMaxPendingKiB(task.maxPendingKiB),
            // 参考 Syncthing LimitBandwidthInLan：关闭后对端属于局域网/本机地址时跳过限速；默认开启保持现有行为
            // 参考 Syncthing DeviceConfiguration.MaxSendKbps/MaxRecvKbps：命中该设备的连接方式限速与任务/全局限速叠加，取更严格者
            maxSendKbps: shouldLimitLanSyncPeer(plugin, task)
                ? minLanRateLimit(
                    resolveLanSyncRateLimit(task.maxSendKbps, plugin.config?.lanSyncMaxSendKbps),
                    resolveLanLinkRateLimitForTask(plugin.config, task, "send"),
                )
                : 0,
            maxRecvKbps: shouldLimitLanSyncPeer(plugin, task)
                ? minLanRateLimit(
                    resolveLanSyncRateLimit(task.maxRecvKbps, plugin.config?.lanSyncMaxRecvKbps),
                    resolveLanLinkRateLimitForTask(plugin.config, task, "recv"),
                )
                : 0,
            minDiskFreeBytes: resolveLanMinDiskFreeBytes(task.minDiskFreeMb, localRoot),
            modTimeWindowMs: Math.max(0, Number(task.modTimeWindowSec) || 0) * 1000,
            disableFsync: task.disableFsync === true,
            caseSensitiveFS: task.caseSensitiveFS === true,
            junctionsAsDirs: task.junctionsAsDirs === true,
            autoNormalize: task.autoNormalize !== false,
            keepTemporariesMs: resolveLanKeepTemporariesMs(task),
            scanProgressIntervalSec: task.scanProgressIntervalSec,
        });
        if (!preview && !report.cancelled && !report.partial && !report.incomplete) {
            await runLanSyncCompleteScripts(task, localRoot, localFs);
        }
        return report;
    } catch (e) {
        // 连对端就失败(手机没开、隧道没连、共享根不匹配)也要进详细日志,
        // 否则页签里只剩一片空白,根本看不出为什么没同步。
        detailLog(task.id, "error", "lan-error", `同步未能开始:${(e as Error)?.message || e}`);
        throw e;
    } finally {
        if (watchHold) releaseLanSyncRootWatch(watchHold);
        releaseAwake();
    }
}

// 报告 → 可展示文本(空类别不显示)
export function formatLanSyncReport(report: LanSyncReport): string {
    const lines: string[] = [];
    if (report.stats) {
        const s = report.stats;
        const fmt = (n: number): string => (n > 0 && n < 1024 ? `${n}B` : formatDiskBytes(Math.max(0, n)));
        const completion = Number.isFinite(Number(s.completion))
            ? Math.max(0, Math.min(100, Math.floor(Number(s.completion))))
            : lanSyncCompletionPercent(s.inSyncBytes + s.needBytes, s.needBytes, s.needFiles);
        const hasRemote = s.remoteCompletion !== undefined && s.remoteCompletion !== null && Number.isFinite(Number(s.remoteCompletion));
        const remoteCompletion = hasRemote
            ? Math.max(0, Math.min(100, Math.floor(Number(s.remoteCompletion))))
            : 100;
        const remoteNeedFiles = Math.max(0, Math.floor(Number(s.remoteNeedFiles) || 0));
        const remoteNeedBytes = Math.max(0, Math.floor(Number(s.remoteNeedBytes) || 0));
        const remotePart = hasRemote
            ? ` · 对端完成度 ${remoteCompletion}%${remoteNeedFiles > 0 || remoteNeedBytes > 0 ? `（对端还需 ${remoteNeedFiles} 个/${fmt(remoteNeedBytes)}）` : ""}`
            : "";
        lines.push(`同步统计: 完成度 ${completion}%${remotePart} · 本机 ${s.localFiles} 个/${fmt(s.localBytes)} · 对端 ${s.remoteFiles} 个/${fmt(s.remoteBytes)} · 需处理 ${s.needFiles} 个/${fmt(s.needBytes)} · 已同步 ${s.inSyncFiles} 个/${fmt(s.inSyncBytes)}${(Number(s.receiveOnlyChangedFiles) || 0) > 0 ? ` · 仅拉取本机变更 ${Number(s.receiveOnlyChangedFiles)} 个/${fmt(Number(s.receiveOnlyChangedBytes) || 0)}${(Number(s.receiveOnlyChangedDeletes) || 0) > 0 ? `（含本机删除 ${Number(s.receiveOnlyChangedDeletes)} 个）` : ""}` : ""}`);
    }
    const push = (label: string, list: string[]) => {
        if (list.length === 0) return;
        lines.push(`${label}(${list.length}):`);
        for (const it of list.slice(0, 50)) lines.push("  " + it);
        if (list.length > 50) lines.push(`  … 共 ${list.length} 条`);
    };
    push("推送远端", report.pushed);
    push("拉取本地", report.pulled);
    push("本机重命名(捷径，未重新下载)", report.renamedLocal || []);
    push("远端重命名(捷径，未重新上传)", report.renamedRemote || []);
    push("已提交远端删除", report.deletedRemote);
    push("远端已删除(本地保留)", report.remoteDeleted);
    push("已忽略对端删除(不回传)", report.ignoredRemoteDeletes || []);
    push("已忽略对端删除(任务开启忽略删除)", report.ignoredDeletes || []);
    push("已删除本机文件(远端已删)", report.deletedLocal);
    push("还原本地更改", report.revertedLocal || []);
    push("仅拉取保护：本机修改(未回传)", report.localChanges || []);
    push("仅拉取保护：本机新增(未回传)", report.localAdditions || []);
    push("仅拉取保护：本机删除(未删远端)", report.localDeletions || []);
    push("冲突已留副本", report.conflictCopies);
    if (report.autoMerged?.length) push("自动合并", report.autoMerged);
    if (report.heldDeletions?.length) {
        lines.push(`批量删除保护(已暂停 ${report.heldDeletions.length} 项,确认后才会删除):`);
        for (const it of report.heldDeletions.slice(0, 50)) {
            lines.push(`  ${it.direction === "deleteRemote" ? "[删除远端]" : "[删除本机]"} ${it.path}`);
        }
        if (report.heldDeletions.length > 50) lines.push(`  … 共 ${report.heldDeletions.length} 条`);
    }
    push("冲突跳过", report.conflicts);
    const detailedFailures = (report.skippedDetail || [])
        .map((d, i) => ({...d, index: i, kind: classifyLanSyncFailureReason(d.reason)}))
        .filter(d => !!d.kind);
    if (detailedFailures.length) {
        lines.push(`失败项(${detailedFailures.length},可在「失败项」面板重试或移除记录):`);
        for (const d of detailedFailures.slice(0, 50)) lines.push(`  ${d.rel} — ${d.reason}`);
        if (detailedFailures.length > 50) lines.push(`  … 共 ${detailedFailures.length} 条`);
    }
    const otherSkipped = detailedFailures.length && report.skippedDetail?.length === report.skipped.length
        ? report.skipped.filter((_, i) => !classifyLanSyncFailureReason(report.skippedDetail![i]?.reason))
        : report.skipped;
    push("其他跳过", otherSkipped);
    if (lines.length === 0) lines.push("两侧已一致,无需同步");
    return lines.join("\n");
}


// ===== 一键局域网更新插件(客户端) =====

export interface LanPluginPackage {
    bytes: ArrayBuffer;
    version: string;
    filename: string;
    size: number;
}

/** 从对端局域网服务端下载其当前已安装插件的 .syplugin.zip。 */
async function fetchLanPluginPackageRaw(task: LanSyncTask): Promise<LanPluginPackage> {
    const headers = remoteHeaders(task);
    const resp = await lanHttpRequest(remoteUrl(task, "/api/lan-sync/plugin-package"), "GET", headers, null, 600000);
    if (resp.status < 200 || resp.status >= 300) {
        throw lanBinaryError(resp.bytes, resp.status);
    }
    noteRemoteTaskPeerSeen(task);
    const h = resp.headers || {};
    let version = "";
    try { version = decodeURIComponent(String(h["x-lansync-package-version"] || "")); } catch { version = String(h["x-lansync-package-version"] || ""); }
    let filename = "";
    try { filename = decodeURIComponent(String(h["x-lansync-package-name"] || "")); } catch { filename = String(h["x-lansync-package-name"] || ""); }
    if (!filename) filename = `siyuan-virtual-tree-${version || "latest"}.syplugin.zip`;
    return {bytes: resp.bytes, version, filename, size: resp.bytes.byteLength};
}

export async function fetchLanPluginPackage(task: LanSyncTask): Promise<LanPluginPackage> {
    return await fetchLanPluginPackageRaw(taskWithResolvedAddress(task));
}

/** 把 .syplugin.zip 交给本机思源内核的本地插件安装接口(覆盖安装并触发内核推送更新)。 */
export async function installLanPluginPackage(pkg: LanPluginPackage): Promise<{updated?: boolean; packageName?: string}> {
    const blob = new Blob([pkg.bytes], {type: "application/zip"});
    const fd = new FormData();
    fd.append("file", blob, pkg.filename || "siyuan-virtual-tree.syplugin.zip");
    fd.append("overwrite", "true");
    fd.append("frontend", isMobileFrontend() ? "mobile" : "desktop");
    const resp = await fetch("/api/bazaar/installLocalBazaarPackage", {method: "POST", body: fd});
    const text = await resp.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
    if (!resp.ok || (data && Number(data.code) !== 0)) {
        throw new Error(String(data?.msg || data?.error || `本地安装失败: HTTP ${resp.status}`));
    }
    return {updated: data?.data?.updated, packageName: data?.data?.packageName};
}

/** 一键局域网更新插件时的候选对端地址:当前生效地址优先,再尝试同组其它可用链路。 */
function pluginUpdateTaskCandidates(plugin: any, task: LanSyncTask): LanSyncTask[] {
    const out: LanSyncTask[] = [];
    const seen = new Set<string>();
    const add = (t: LanSyncTask): void => {
        const url = String(t.remoteUrl || "").trim().replace(/\/+$/, "");
        if (!url) return;
        const key = `${url}|${String(t.remoteToken || "")}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({...t, remoteUrl: url});
    };
    add(taskWithResolvedAddress(task));
    // 保留任务自身填写且不是回环地址的地址(例如手机端手动填写的桌面局域网 IP)
    const rawUrl = String(task.remoteUrl || "").trim().replace(/\/+$/, "");
    if (rawUrl && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?=[:/]|$)/i.test(rawUrl)) add(task);
    try {
        const store = parseLanLinks(plugin?.config?.lanLinks);
        const active = localAgentLink(store);
        const token = String(active?.token || task.remoteToken || plugin?.config?.lanSyncToken || "");
        const pairId = String(active?.pairId || "");
        for (const l of store.links) {
            if (l.role !== "agent" || !l.url) continue;
            const sameGroup = (!!pairId && l.pairId === pairId)
                || (!!token && String(l.token || "") === token)
                || !token;
            if (!sameGroup) continue;
            add({...task, remoteUrl: l.url, remoteToken: String(l.token || token)});
        }
    } catch { /* 链路枚举失败时只用已解析地址 */ }
    return out.slice(0, 6);
}

/** 手机端一键局域网更新:从已配置任务的对端下载插件包并本地覆盖安装。 */
export async function lanUpdatePluginFromPeer(plugin: any, taskId?: string): Promise<{version: string; previousVersion: string; updated?: boolean}> {
    const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
    const task = (taskId ? tasks.find(t => t.id === taskId) : null)
        || tasks.find(t => t.remoteUrl && !String(t.remoteRootId || "").startsWith("agent:"))
        || tasks[0];
    if (!task) throw new Error("没有可用的局域网任务(请先在局域网同步里配置桌面端地址与令牌)");
    const candidates = pluginUpdateTaskCandidates(plugin, task);
    if (!candidates.length) throw new Error("局域网任务缺少对端地址");
    let previousVersion = "";
    try {
        const r = await fetch(`/plugins/${encodeURIComponent((plugin as any)?.name || "siyuan-virtual-tree")}/plugin.json`, {cache: "no-store"});
        if (r.ok) previousVersion = String((await r.json())?.version || "");
    } catch { /* 旧版本信息仅用于提示 */ }
    let pkg: LanPluginPackage | null = null;
    let lastErr: unknown = null;
    for (const cand of candidates) {
        try {
            // 先快速探测对端可达性(6 秒),避免旧地址/不可达地址把 50MB 下载拖到超时
            await remoteJson(cand, "/api/lan-sync/ping", "GET", undefined, 6000);
        } catch (e) {
            lastErr = e;
            const status = Number((e as any)?.status || 0);
            if (status >= 400 && status < 500) break;
            continue;
        }
        try {
            const downloaded = await fetchLanPluginPackageRaw(cand);
            if (downloaded.size) {
                pkg = downloaded;
                break;
            }
        } catch (e) {
            lastErr = e;
            const status = Number((e as any)?.status || 0);
            // 4xx 说明地址已到达对端但令牌/端点不对,换地址也多半无效(404 可能旧版本,不再试)
            if (status >= 400 && status < 500) break;
        }
    }
    if (!pkg || !pkg.size) {
        throw lastErr instanceof Error ? lastErr : new Error("下载对端插件包失败");
    }
    const res = await installLanPluginPackage(pkg);
    return {version: pkg.version, previousVersion, updated: res.updated};
}

/** 测试用：0.6.571 共享根本地读取/stat 无跟随与分片临时文件独占/无跟随加固。 */
export async function lanSyncIgnoreDelete0575ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => { checks.push({name, pass, detail}); };
    const taskId = `__syfe_0575_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const b64 = (text: string): string => bytesToBase64(enc.encode(text));
    const textOf = (b64Text: string): string => dec.decode(base64ToBytes(b64Text));
    let clock = Date.now() - 120000;
    const nextMtime = (): number => ++clock;
    type MemEntry = {data: Uint8Array; mtimeMs: number};
    const memLocal = new Map<string, MemEntry>();
    const memRemote = new Map<string, MemEntry>();
    const mkScan = (store: Map<string, MemEntry>) => async (_root: string, allow?: (rel: string) => boolean, _hints?: any, onScan?: (dir: string, files: number) => void): Promise<Record<string, FileMeta>> => {
        const out: Record<string, FileMeta> = {};
        for (const [rel, entry] of store) {
            if (isLanSyncInternalRel(rel)) continue;
            if (allow && !allow(rel)) continue;
            const hash = await sha256Hex(entry.data);
            out[rel] = {size: entry.data.length, mtimeMs: entry.mtimeMs, ...(hash ? {hash} : {})};
        }
        onScan?.("/", store.size);
        return out;
    };
    const memLocalFs: SyncFs = {
        scan: mkScan(memLocal),
        async read(_root, rel) {
            const entry = memLocal.get(rel);
            if (!entry) throw new Error(`ENOENT: ${rel}`);
            return {dataBase64: bytesToBase64(entry.data), size: entry.data.length};
        },
        async write(_root, rel, dataBase64, mtimeMs) {
            memLocal.set(rel, {data: base64ToBytes(dataBase64).slice(), mtimeMs: mtimeMs || nextMtime()});
        },
        async stat(_root, rel) {
            const entry = memLocal.get(rel);
            if (!entry) return null;
            const hash = await sha256Hex(entry.data);
            return {size: entry.data.length, mtimeMs: entry.mtimeMs, ...(hash ? {hash} : {})};
        },
        async remove(_root, rel) { memLocal.delete(rel); },
        async rename(_root, fromRel, toRel) {
            const entry = memLocal.get(fromRel);
            if (!entry || memLocal.has(toRel)) throw new Error(`rename failed: ${fromRel}`);
            memLocal.delete(fromRel);
            memLocal.set(toRel, entry);
        },
    };
    const memRemoteFs: RemoteFs = {
        async list(hints) { return await mkScan(memRemote)("", undefined, hints); },
        async read(rel) {
            const entry = memRemote.get(rel);
            if (!entry) throw new Error(`ENOENT: ${rel}`);
            return {dataBase64: bytesToBase64(entry.data), size: entry.data.length, mtimeMs: entry.mtimeMs};
        },
        async write(rel, dataBase64, mtimeMs) {
            const data = base64ToBytes(dataBase64).slice();
            const mt = mtimeMs || nextMtime();
            memRemote.set(rel, {data, mtimeMs: mt});
            const hash = await sha256Hex(data);
            return {size: data.length, mtimeMs: mt, ...(hash ? {hash} : {})};
        },
        async remove(rel) { memRemote.delete(rel); },
    };
    const putLocal = (rel: string, text: string): void => {
        memLocal.set(rel, {data: enc.encode(text), mtimeMs: nextMtime()});
    };
    const remoteText = (rel: string): string => {
        const entry = memRemote.get(rel);
        return entry ? dec.decode(entry.data) : "";
    };
    const opts = (extra: Record<string, any> = {}): ThreeWaySyncOptions => ({
        taskId,
        localRoot: "mem://local-0575",
        localFs: memLocalFs,
        remote: memRemoteFs,
        remoteIdentity: "mem://remote-0575",
        direction: "both",
        rules: {includeRules: "", excludeRules: ""},
        ...extra,
    });
    try {
        await clearSyncBaseline(plugin as any, taskId);
        putLocal("notes.md", "v1");
        const r1 = await runThreeWaySync(plugin, opts({ignoreDeletes: true}));
        record("initial_push", r1.pushed.includes("notes.md") && remoteText("notes.md") === "v1",
            JSON.stringify({pushed: r1.pushed, remote: remoteText("notes.md")}));

        memRemote.delete("notes.md");
        const r2 = await runThreeWaySync(plugin, opts({ignoreDeletes: true, mirrorDeletes: true}));
        const kept = memLocal.has("notes.md") && textOf(bytesToBase64(memLocal.get("notes.md")!.data)) === "v1";
        record("ignore_remote_delete_keeps_local",
            !!r2.ignoredDeletes?.includes("notes.md") && kept
            && !r2.remoteDeleted.includes("notes.md") && !r2.deletedLocal.includes("notes.md"),
            JSON.stringify({ignored: r2.ignoredDeletes, remoteDeleted: r2.remoteDeleted, deletedLocal: r2.deletedLocal, kept}));
        record("ignore_remote_delete_summary_in_sync",
            Number(r2.stats?.needFiles) === 0 && Number(r2.stats?.completion) === 100,
            JSON.stringify({needFiles: r2.stats?.needFiles, completion: r2.stats?.completion}));

        putLocal("notes.md", "v2-local-updated");
        const r3 = await runThreeWaySync(plugin, opts({ignoreDeletes: true}));
        record("local_modify_repushes_remote",
            r3.pushed.includes("notes.md") && remoteText("notes.md") === "v2-local-updated",
            JSON.stringify({pushed: r3.pushed, remote: remoteText("notes.md")}));

        putLocal("anchor.md", "anchor");
        memLocal.delete("notes.md");
        const r4 = await runThreeWaySync(plugin, opts({ignoreDeletes: true}));
        record("local_delete_propagates",
            r4.deletedRemote.includes("notes.md") && !memRemote.has("notes.md") && remoteText("anchor.md") === "anchor",
            JSON.stringify({deletedRemote: r4.deletedRemote, remoteNotesExists: memRemote.has("notes.md"), anchor: remoteText("anchor.md")}));

        await clearSyncBaseline(plugin as any, taskId);
        memLocal.clear();
        memRemote.clear();
        putLocal("contrast.md", "c1");
        await runThreeWaySync(plugin, opts({ignoreDeletes: false}));
        memRemote.delete("contrast.md");
        const r5 = await runThreeWaySync(plugin, opts({ignoreDeletes: false}));
        record("without_option_reports_remote_deleted",
            r5.remoteDeleted.includes("contrast.md") && !(r5.ignoredDeletes || []).includes("contrast.md"),
            JSON.stringify({remoteDeleted: r5.remoteDeleted, ignored: r5.ignoredDeletes || []}));
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    } finally {
        try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略清理失败 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

export async function lanSyncPathSafety0571ForTest(): Promise<any> {
    const hasBuffer = typeof Buffer !== "undefined";
    const nativeReq = typeof getNativeRequire === "function" ? getNativeRequire() : null;
    const f: any = nativeReq?.("fs");
    const os: any = nativeReq?.("os");
    const pathMod: any = nativeReq?.("path");
    if (!hasBuffer || !f?.promises || !os || !pathMod) {
        return {skipped: true, checks: [], ok: true};
    }
    const checks: Array<{name: string; pass: boolean; detail: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => { checks.push({name, pass, detail}); };
    const codeOf = async (fn: () => any): Promise<string> => {
        try { await fn(); return ""; } catch (e: any) { return String(e?.code || e?.message || e); }
    };
    const base = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-0571-"));
    const root = pathMod.join(base, "root");
    const outside = pathMod.join(base, "outside");
    const secret = "TOP-SECRET-0571";
    const okPath = pathMod.join(root, "ok.txt");
    const finalLink = pathMod.join(root, "link.txt");
    const dirLink = pathMod.join(root, "linkdir");
    try {
        f.mkdirSync(root, {recursive: true});
        f.mkdirSync(outside, {recursive: true});
        f.writeFileSync(okPath, "hello");
        f.writeFileSync(pathMod.join(outside, "secret.txt"), secret);
        let fileLinkReady = false;
        try { f.symlinkSync(pathMod.join(outside, "secret.txt"), finalLink, "file"); fileLinkReady = true; } catch { /* Windows 无权限时跳过文件链接用例 */ }
        let dirLinkReady = false;
        try {
            f.symlinkSync(outside, dirLink, syncHostIsWindows() ? "junction" : "dir");
            dirLinkReady = true;
        } catch { /* 跳过目录链接用例 */ }

        const guarded = lanSyncGuardNativeReadPath(root, "ok.txt", f, pathMod);
        record("guard_allows_regular", guarded === pathMod.resolve(root, "ok.txt"), guarded);
        const normalRead = await nativeSyncFs.read(root, "ok.txt");
        record("native_read_regular", Buffer.from(normalRead.dataBase64, "base64").toString("utf8") === "hello" && normalRead.size === 5, `size=${normalRead.size}`);
        const invalidCode = await codeOf(() => lanSyncGuardNativeReadPath(root, "../outside/secret.txt", f, pathMod));
        record("guard_rejects_invalid_rel", invalidCode === "LAN_INVALID_REL_PATH", invalidCode);
        const backslashCode = await codeOf(() => lanSyncGuardNativeReadPath(root, "..\\outside\\secret.txt", f, pathMod));
        record("guard_rejects_backslash_traversal", backslashCode === "LAN_INVALID_REL_PATH", backslashCode);

        if (dirLinkReady) {
            const parentCode = await codeOf(() => lanSyncGuardNativeReadPath(root, "linkdir/secret.txt", f, pathMod));
            record("guard_rejects_parent_link", parentCode === "LAN_SYMLINK_TRAVERSAL", parentCode);
            let leaked = false;
            const readCode = await codeOf(async () => {
                const r = await nativeSyncFs.read(root, "linkdir/secret.txt");
                leaked = Buffer.from(r.dataBase64, "base64").toString("utf8").includes(secret);
            });
            record("native_read_rejects_parent_link", readCode === "LAN_SYMLINK_TRAVERSAL" && !leaked, readCode);
            const statVal = await nativeSyncFs.stat(root, "linkdir/secret.txt");
            record("native_stat_rejects_parent_link", statVal === null, JSON.stringify(statVal));
            const writeCode = await codeOf(() => nativeSyncFs.write(root, "linkdir/evil.txt", Buffer.from("bad").toString("base64"), 0, {disableFsync: true}));
            record("native_write_rejects_parent_link", writeCode === "LAN_SYMLINK_TRAVERSAL" && !f.existsSync(pathMod.join(outside, "evil.txt")), writeCode);
            const finalCode = await codeOf(() => lanSyncGuardNativeReadPath(root, "linkdir", f, pathMod));
            record("guard_rejects_final_link", finalCode === "LAN_SYMLINK_TRAVERSAL", finalCode);
        } else {
            record("dir_link_setup", true, "skipped: 当前环境无法创建目录链接");
        }

        if (fileLinkReady) {
            const finalFileCode = await codeOf(() => lanSyncGuardNativeReadPath(root, "link.txt", f, pathMod));
            record("guard_rejects_final_file_link", finalFileCode === "LAN_SYMLINK_TRAVERSAL", finalFileCode);
            let leaked = false;
            const readCode = await codeOf(async () => {
                const r = await nativeSyncFs.read(root, "link.txt");
                leaked = Buffer.from(r.dataBase64, "base64").toString("utf8").includes(secret);
            });
            record("native_read_rejects_final_file_link", readCode === "LAN_SYMLINK_TRAVERSAL" && !leaked, readCode);
            const statVal = await nativeSyncFs.stat(root, "link.txt");
            record("native_stat_rejects_final_file_link", statVal === null, JSON.stringify(statVal));
            const tmpLink = `${root}/link.txt.lansync-upload-${secret.length}-x`;
            try { f.symlinkSync(pathMod.join(outside, "secret.txt"), tmpLink, "file"); } catch { /* 忽略 */ }
            if (f.existsSync(tmpLink)) {
                const inspectCode = await codeOf(() => lanSyncInspectChunkPartSync(f, tmpLink, "link.txt"));
                const appendCode = await codeOf(() => lanSyncAppendChunkPartAsync(f, tmpLink, "link.txt", Buffer.from("EVIL")));
                record("chunk_part_rejects_symlink", inspectCode === "LAN_SYMLINK_TRAVERSAL" && appendCode === "LAN_SYMLINK_TRAVERSAL"
                    && f.readFileSync(pathMod.join(outside, "secret.txt"), "utf8") === secret, `${inspectCode}/${appendCode}`);
            }
            const directWriteCode = await codeOf(() => lanSyncWriteFileNoFollowSync(f, finalLink, "link.txt", Buffer.from("BAD"), false));
            record("sync_write_no_follow_rejects_final_link", directWriteCode === "LAN_SYMLINK_TRAVERSAL"
                && f.readFileSync(pathMod.join(outside, "secret.txt"), "utf8") === secret, directWriteCode);
        } else {
            record("file_link_setup", true, "skipped: 当前环境无法创建文件符号链接");
        }

        const tmpOk = `${root}/normal.bin.lansync-upload-6-x`;
        const inspectBefore = lanSyncInspectChunkPartSync(f, tmpOk, "normal.bin");
        const first = await lanSyncAppendChunkPartAsync(f, tmpOk, "normal.bin", Buffer.from("abcd"));
        const second = await lanSyncAppendChunkPartAsync(f, tmpOk, "normal.bin", Buffer.from("ef"));
        const inspectAfter = lanSyncInspectChunkPartSync(f, tmpOk, "normal.bin");
        record("chunk_part_exclusive_and_append",
            !inspectBefore.exists && first.size === 4 && second.size === 6 && inspectAfter.exists && inspectAfter.size === 6
            && f.readFileSync(tmpOk, "utf8") === "abcdef", `${first.size}/${second.size}`);

        const dirPart = pathMod.join(root, "dir.bin.lansync-upload-10-x");
        f.mkdirSync(dirPart);
        const dirInspectCode = await codeOf(() => lanSyncInspectChunkPartSync(f, dirPart, "dir.bin"));
        const dirAppendCode = await codeOf(() => lanSyncAppendChunkPartAsync(f, dirPart, "dir.bin", Buffer.from("x")));
        record("chunk_part_rejects_directory", dirInspectCode === "LAN_NOT_REGULAR_FILE" && dirAppendCode === "LAN_NOT_REGULAR_FILE", `${dirInspectCode}/${dirAppendCode}`);

        if (fileLinkReady) {
            try { f.unlinkSync(finalLink); } catch { /* 忽略 */ }
            try { f.symlinkSync(pathMod.join(outside, "secret.txt"), finalLink, "file"); } catch { /* 忽略 */ }
            if (f.lstatSync(finalLink).isSymbolicLink()) {
                await nativeSyncFs.write(root, "link.txt", Buffer.from("SAFE-BODY").toString("base64"), 0, {disableFsync: true});
                const outsideStill = f.readFileSync(pathMod.join(outside, "secret.txt"), "utf8") === secret;
                const rootBody = f.readFileSync(finalLink, "utf8");
                record("native_write_replaces_link_not_target", outsideStill && rootBody === "SAFE-BODY", `outside=${outsideStill},root=${rootBody}`);
            }
        }
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    } finally {
        try { f.rmSync(base, {recursive: true, force: true}); } catch { /* 忽略清理失败 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

// 0.6.582 自检：参考 Syncthing f6428af4c/58d7abfae 的分块哈希强制校验。
// 纯函数在桌面与安卓 WebView 都跑；桌面端额外用真实 agent writeBegin/writeBlock/writeFinish
// 验证缺失/格式错/内容不符都被拒绝且正确哈希能完整落盘。
export async function lanSyncBlockHash0582ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 180)} : {})});
    };
    const errorOf = async (fn: () => any): Promise<string> => {
        try { await fn(); return ""; } catch (e: any) { return String(e?.message || e); }
    };
    const helloBytes = new TextEncoder().encode("hello");
    const helloHash = "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const emptyHash = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    try {
        record("normalize_accepts_valid", normalizeLanBlockHash(`  ${helloHash}  `) === helloHash);
        record("normalize_rejects_missing", normalizeLanBlockHash("") === "" && normalizeLanBlockHash(undefined) === "" && normalizeLanBlockHash(null) === "");
        record("normalize_rejects_short", normalizeLanBlockHash(helloHash.slice(0, -2)) === "");
        record("normalize_rejects_uppercase", normalizeLanBlockHash(helloHash.toUpperCase()) === "");
        record("normalize_rejects_wrong_prefix", normalizeLanBlockHash("sha1:" + helloHash.slice("sha256:".length)) === "");
        record("normalize_rejects_trailing", normalizeLanBlockHash(helloHash + "0") === "" && normalizeLanBlockHash(helloHash + "x") === "");

        const computed = await computeLanBlockHash(helloBytes);
        record("compute_known_vector", computed === helloHash, computed);
        const computedEmpty = await computeLanBlockHash(new Uint8Array(0));
        record("compute_empty_vector", computedEmpty === emptyHash, computedEmpty);

        const accept = await verifyLanBlockHash(helloHash, helloBytes);
        record("verify_accepts_match", accept.ok === true && accept.hash === helloHash, JSON.stringify(accept));
        const missing = await verifyLanBlockHash("", helloBytes);
        record("verify_rejects_missing", missing.ok === false && missing.reason === "missing", JSON.stringify(missing));
        const badFormat = await verifyLanBlockHash("sha256:abc", helloBytes);
        record("verify_rejects_format", badFormat.ok === false && badFormat.reason === "format", JSON.stringify(badFormat));
        const mismatch = await verifyLanBlockHash("sha256:" + "0".repeat(64), helloBytes);
        record("verify_rejects_mismatch", mismatch.ok === false && mismatch.reason === "mismatch", JSON.stringify(mismatch));
        record("error_messages_have_offset",
            lanBlockHashErrorMessage("missing", 4096).includes(LAN_BLOCK_HASH_FORMAT_HINT)
            && lanBlockHashErrorMessage("format", 4096).includes(LAN_BLOCK_HASH_FORMAT_HINT)
            && lanBlockHashErrorMessage("mismatch", 4096).includes("offset=4096"));
    } catch (e: any) {
        record("pure_harness_exception", false, String(e?.message || e));
    }

    let integrationSkipped = true;
    const plugin: any = typeof window !== "undefined" ? (window as any).syfePlugin : null;
    if (plugin?.config) {
        integrationSkipped = false;
        const testId = "syfe-test-0582-block-hash";
        const rootId = "agent:test:" + testId;
        const rel = "hash-test.txt";
        const content = "block-hash-payload-0582";
        const payload = new TextEncoder().encode(content);
        const b64 = bytesToBase64(payload);
        const size = payload.length;
        const mtimeMs = 1700000000000;
        const rawTasksBackup = String(plugin.config.lanSyncTasks || "");
        const root = `/data/storage/syfe-0582-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const deleteKernelTestPath = async (p: string): Promise<void> => {
            try {
                const w = window as any;
                const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
                await fetch("/api/file/removeFile", {
                    method: "POST",
                    headers: {...(token ? {Authorization: `Token ${token}`} : {}), "Content-Type": "application/json"},
                    body: JSON.stringify({path: p}),
                });
            } catch { /* 清理失败在最后一项断言中体现 */ }
        };
        let configRestored = false;
        let cleanupOk = false;
        try {
            const parsed = parseLanSyncTasks(rawTasksBackup).filter(t => t.id !== testId);
            plugin.config.lanSyncTasks = serializeLanSyncTasks([...parsed, {
                id: testId,
                name: "0.6.582 块哈希自检",
                localRoot: root,
                localRootDesktop: root,
                remoteUrl: "",
                remoteRootId: "",
                remoteToken: "",
                direction: "both",
                includeRules: "",
                excludeRules: "",
            } as LanSyncTask]);
            const begin = await executeAgentOp("writeBegin", rootId, {rel, size, mtimeMs});
            record("integration_begin", !!begin && Number(begin.size) === size && Number(begin.have) === 0, JSON.stringify(begin));
            const missingErr = await errorOf(() => executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: ""}));
            record("integration_reject_missing", /缺少分块哈希/.test(missingErr), missingErr);
            const formatErr = await errorOf(() => executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: "sha256:abc"}));
            record("integration_reject_bad_format", /块哈希格式无效/.test(formatErr), formatErr);
            const mismatchErr = await errorOf(() => executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: "sha256:" + "0".repeat(64)}));
            record("integration_reject_mismatch", /块校验失败 offset=0/.test(mismatchErr), mismatchErr);
            const accepted = await executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: await computeLanBlockHash(payload)});
            record("integration_accept_valid", !!accepted && Number(accepted.size) === size, JSON.stringify(accepted));
            const finished = await executeAgentOp("writeFinish", rootId, {rel, size, mtimeMs});
            const readBack = await kernelSyncFs.read(root, rel);
            const readText = new TextDecoder().decode(base64ToBytes(readBack.dataBase64));
            record("integration_finish_and_content",
                finished?.ok === true && readText === content && Number(readBack.size) === size
                && finished?.hash === await computeLanBlockHash(payload),
                `ok=${finished?.ok},body=${readText},hash=${finished?.hash}`);
            const badClientHash = await errorOf(() => lanWriteBlock({
                id: testId, name: "t", localRoot: root, remoteUrl: "", remoteRootId: rootId, remoteToken: "",
                direction: "both", includeRules: "", excludeRules: "",
            } as LanSyncTask, rel, 0, b64, ""));
            record("client_rejects_missing_hash_before_send", /缺少分块哈希/.test(badClientHash), badClientHash);
        } catch (e: any) {
            record("integration_harness_exception", false, String(e?.message || e));
        } finally {
            try { await executeAgentOp("writeAbort", rootId, {rel}); } catch { /* 忽略 */ }
            try { plugin.config.lanSyncTasks = rawTasksBackup; } catch { /* 忽略 */ }
            configRestored = String(plugin.config.lanSyncTasks || "") === rawTasksBackup;
            await deleteKernelTestPath(joinPath(root, rel));
            await deleteKernelTestPath(root);
            await new Promise(resolve => setTimeout(resolve, 120));
            try {
                await readDir(root);
                cleanupOk = false;
            } catch {
                cleanupOk = true;
            }
        }
        record("integration_restores_config_and_cleanup",
            configRestored && cleanupOk, `restored=${configRestored},removed=${cleanupOk}`);
    }
    return {skipped: false, integrationSkipped, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.583 同步扫描响应取消信号与拉取前磁盘余量预检（参考 Syncthing f7f2e7c70 / 42db6280e）。 */
export async function lanSyncScanAbort0583ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 220)} : {})});
    };
    const errorNameOf = async (fn: () => any): Promise<string> => {
        try { await fn(); return ""; } catch (e: any) { return String(e?.name || ""); }
    };
    const mkEntry = (name: string, kind: "file" | "dir"): any => ({
        name, isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => false,
    });
    try {
        // 1) walkFilesAsync 在 onScan 触发取消后立即中止，不再继续遍历子目录/stat 文件
        {
            const ctrl = new AbortController();
            let readdirCalls = 0, statCalls = 0;
            const fakePath = {join: (...parts: string[]): string => parts.filter(Boolean).join("/").replace(/\/+/g, "/")};
            const fakeFsp = {
                readdir: async (abs: string): Promise<any[]> => {
                    readdirCalls++;
                    return String(abs) === "/root" ? [mkEntry("sub", "dir"), mkEntry("a.txt", "file")] : [mkEntry("b.txt", "file")];
                },
                stat: async (): Promise<any> => { statCalls++; return {size: 1, mtimeMs: 1700000000000, ctimeMs: 1700000000000}; },
            };
            const out: Record<string, any> = {};
            const name = await errorNameOf(() => walkFilesAsync(fakeFsp, fakePath, "/root", "", out, undefined, undefined, (dir) => {
                if (!dir || dir === "/") ctrl.abort();
            }, undefined, false, false, undefined, undefined, ctrl.signal));
            record("walk_abort_stops_immediately", name === "AbortError" && readdirCalls === 1 && statCalls === 0 && Object.keys(out).length === 0,
                `name=${name},readdir=${readdirCalls},stat=${statCalls},files=${Object.keys(out).length}`);
        }
        // 2) 未取消时同一遍历正常完成（信号不影响正常扫描）
        {
            const ctrl = new AbortController();
            const fakePath = {join: (...parts: string[]): string => parts.filter(Boolean).join("/").replace(/\/+/g, "/")};
            const fakeFsp = {
                readdir: async (abs: string): Promise<any[]> => String(abs) === "/root" ? [mkEntry("sub", "dir"), mkEntry("a.txt", "file")] : [mkEntry("b.txt", "file")],
                stat: async (): Promise<any> => ({size: 1, mtimeMs: 1700000000000, ctimeMs: 1700000000000}),
            };
            const out: Record<string, any> = {};
            await walkFilesAsync(fakeFsp, fakePath, "/root", "", out, undefined, undefined, undefined, undefined, false, false, undefined, undefined, ctrl.signal);
            record("walk_with_signal_completes", !!out["a.txt"] && !!out["sub/b.txt"] && Object.keys(out).length === 2,
                JSON.stringify(Object.keys(out)));
        }
        // 3) 原生桌面扫描在入口检查取消信号（不存在的目录也不会误报「目录不存在」）
        {
            const ctrl = new AbortController();
            ctrl.abort();
            const name = await errorNameOf(() => nativeSyncFs.scan("/definitely-missing-syfe-0583", undefined, undefined, undefined, {signal: ctrl.signal}));
            record("native_scan_preaborted", name === "AbortError", name);
        }
        // 4) 移动端共享存储扫描在入口检查取消信号（无需调用 Android 桥接）
        {
            const ctrl = new AbortController();
            ctrl.abort();
            const name = await errorNameOf(() => sharedSyncFs.scan("/fake-shared-syfe-0583", undefined, undefined, undefined, {signal: ctrl.signal}));
            record("shared_scan_preaborted", name === "AbortError", name);
        }
        // 5) 内核后端真扫描：onScan 中取消立即中止，且 finally 复位 agent 扫描状态并清理临时文件
        {
            const root = `/data/storage/syfe-0583-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
            const deleteKernelTestPath = async (p: string): Promise<void> => {
                try {
                    const w = window as any;
                    const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
                    await fetch("/api/file/removeFile", {
                        method: "POST",
                        headers: {...(token ? {Authorization: `Token ${token}`} : {}), "Content-Type": "application/json"},
                        body: JSON.stringify({path: p}),
                    });
                } catch { /* 清理失败在断言中体现 */ }
            };
            let scanErrName = "", runningAfter = true, cleanupOk = false;
            try {
                await kernelSyncFs.write(root, "scan-a.txt", bytesToBase64(new TextEncoder().encode("scan-abort-0583")), 1700000000000);
                const ctrl = new AbortController();
                scanErrName = await errorNameOf(() => kernelSyncFs.scan(root, undefined, undefined, (dir) => {
                    if (!dir || dir === "/") ctrl.abort();
                }, {signal: ctrl.signal}));
                runningAfter = readAgentScanState().running;
            } catch (e: any) {
                scanErrName = "harness:" + String(e?.message || e);
            } finally {
                await deleteKernelTestPath(joinPath(root, "scan-a.txt"));
                await deleteKernelTestPath(root);
                await new Promise(resolve => setTimeout(resolve, 120));
                try {
                    await readDir(root);
                    cleanupOk = false;
                } catch {
                    cleanupOk = true;
                }
            }
            record("kernel_scan_abort_resets_state", scanErrName === "AbortError" && runningAfter === false && cleanupOk,
                `error=${scanErrName},runningAfter=${runningAfter},cleanup=${cleanupOk}`);
        }
        // 6) threeWaySync 把 signal 传入 localFs.scan；扫描抛 AbortError 后按取消收尾（不记失败、不传输）
        {
            const taskId = `__syfe_0583_abort_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            await clearSyncBaseline(plugin as any, taskId);
            const ctrl = new AbortController();
            let signalPassed = false;
            const localFsAbort: SyncFs = {
                async scan(_root, _allow, _hints, _onScan, opts) {
                    signalPassed = opts?.signal === ctrl.signal;
                    ctrl.abort();
                    const err: any = new Error("同步扫描已取消");
                    err.name = "AbortError";
                    throw err;
                },
                async read() { throw new Error("unused"); },
                async write() { throw new Error("unused"); },
                async stat() { return null; },
            };
            const remote: RemoteFs = {
                async list() { return {"remote-only.txt": {size: 5, mtimeMs: 1700000000000}}; },
                async read() { throw new Error("unused"); },
                async write() { return {size: 0, mtimeMs: 0}; },
                async remove() {},
            };
            let report: any = null, thrown = "";
            try {
                report = await runThreeWaySync(plugin, {
                    taskId,
                    localRoot: "mem://local-0583",
                    localFs: localFsAbort,
                    remote,
                    remoteIdentity: "mem://remote-0583",
                    direction: "both",
                    rules: {includeRules: "", excludeRules: ""},
                    signal: ctrl.signal,
                });
            } catch (e: any) {
                thrown = String(e?.message || e);
            }
            record("threeway_passes_signal_and_cancels",
                signalPassed && !thrown && report?.cancelled === true
                && (report?.pulled || []).length === 0 && (report?.skipped || []).length === 0 && (report?.pushed || []).length === 0,
                JSON.stringify({signalPassed, thrown, cancelled: report?.cancelled, pulled: report?.pulled, skipped: report?.skipped}));
            try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略清理失败 */ }
        }
        // 7/8) 拉取前磁盘余量预检：不足时在 remote.read 之前失败；充足时正常拉取
        {
            const runPullCase = async (freeBytes: number): Promise<{rep: any; readCalls: number; writeCalls: number}> => {
                const caseId = `__syfe_0583_disk_${freeBytes}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                await clearSyncBaseline(plugin as any, caseId);
                let readCalls = 0, writeCalls = 0;
                const written = new Map<string, {size: number; mtimeMs: number}>();
                const payload = new TextEncoder().encode("disk-preflight-0583-payload");
                const localFs: SyncFs = {
                    async scan() { return {}; },
                    async read() { throw new Error("unexpected local read"); },
                    async write(_root, rel, dataBase64, mtimeMs) {
                        writeCalls++;
                        written.set(rel, {size: base64ToBytes(dataBase64).length, mtimeMs: mtimeMs || 1700000000000});
                    },
                    async stat(_root, rel) {
                        const f = written.get(rel);
                        return f ? {size: f.size, mtimeMs: f.mtimeMs} : null;
                    },
                };
                const remote: RemoteFs = {
                    async list() { return {"payload.txt": {size: payload.length, mtimeMs: 1700000000000}}; },
                    async read() { readCalls++; return {dataBase64: bytesToBase64(payload), size: payload.length, mtimeMs: 1700000000000}; },
                    async write() { return {size: 0, mtimeMs: 0}; },
                    async remove() {},
                };
                diskFreeBytesForTestOverride = () => freeBytes;
                try {
                    const rep = await runThreeWaySync(plugin, {
                        taskId: caseId,
                        localRoot: "mem://local-0583-disk",
                        localFs,
                        remote,
                        remoteIdentity: "mem://remote-0583-disk",
                        direction: "pull",
                        rules: {includeRules: "", excludeRules: ""},
                        minDiskFreeBytes: 1024 * 1024,
                    });
                    return {rep, readCalls, writeCalls};
                } finally {
                    diskFreeBytesForTestOverride = null;
                    try { await clearSyncBaseline(plugin as any, caseId); } catch { /* 忽略清理失败 */ }
                }
            };
            const low = await runPullCase(1024);
            const lowSkip = (low.rep?.skippedDetail || []).find((x: any) => x.rel === "payload.txt")?.reason || (low.rep?.skipped || []).join("|");
            record("pull_preflight_blocks_before_read",
                low.readCalls === 0 && low.writeCalls === 0 && (low.rep?.pulled || []).length === 0 && /空间不足/.test(String(lowSkip)),
                JSON.stringify({readCalls: low.readCalls, writeCalls: low.writeCalls, pulled: low.rep?.pulled, skipped: low.rep?.skippedDetail || low.rep?.skipped}));
            const ok = await runPullCase(10 * 1024 * 1024);
            record("pull_preflight_allows_enough_space",
                ok.readCalls === 1 && ok.writeCalls === 1 && (ok.rep?.pulled || []).includes("payload.txt") && !(ok.rep?.skipped || []).some((s: string) => s.includes("payload.txt")),
                JSON.stringify({readCalls: ok.readCalls, writeCalls: ok.writeCalls, pulled: ok.rep?.pulled, skipped: ok.rep?.skipped}));
        }
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    } finally {
        diskFreeBytesForTestOverride = null;
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.584 同步重命名类型校验与 .stignore 符号链接读取（参考 Syncthing a5cbeeafe / c1d8045d8）。 */
export async function lanSyncFsGuards0584ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 260)} : {})});
    };
    const errorOf = async (fn: () => any): Promise<{code: string; message: string}> => {
        try { await fn(); return {code: "", message: ""}; } catch (e: any) { return {code: String(e?.code || ""), message: String(e?.message || e)}; }
    };
    try {
        // 1) .stignore 与 #include 读取显式传入 allowSymlinkFinal（仅忽略规则文件按 OptFollow 放行最终项链接）
        {
            const files: Record<string, string> = {".stignore": "#include ignores/extra\nsecret.txt\n", "ignores/extra": "*.tmp\n"};
            const reads: Array<{rel: string; allow: boolean}> = [];
            const mockFs: any = {
                async read(_root: string, rel: string, opts?: {allowSymlinkFinal?: boolean}) {
                    reads.push({rel, allow: opts?.allowSymlinkFinal === true});
                    if (!(rel in files)) { const err: any = new Error("ENOENT"); err.code = "ENOENT"; throw err; }
                    const bytes = new TextEncoder().encode(files[rel]);
                    return {dataBase64: bytesToBase64(bytes), size: bytes.length};
                },
                async scan() { return {}; },
                async write() {},
                async stat() { return null; },
            };
            const inspected = await inspectLanStignore(mockFs, "/mock-root");
            const allFollow = reads.length === 3 && reads.every(r => r.allow);
            record("stignore_loader_passes_follow_and_loads",
                inspected.exists && inspected.error === "" && inspected.raw.includes("#include")
                && inspected.patterns.includes("secret.txt") && inspected.patterns.includes("*.tmp") && allFollow,
                `reads=${reads.map(r => `${r.rel}:${r.allow ? "follow" : "nofollow"}`).join(",")},patterns=${JSON.stringify(inspected.patterns)},error=${inspected.error}`);
        }
        // 2) 原生文件系统：忽略文件可走 allowSymlinkFinal；默认读取仍无跟随；放行最终项时仍拒绝非普通文件
        {
            let nativePass = true;
            let nativeMode = "non-native";
            let nativeDetail = "native fs unavailable (shared/kernel backend ignores allowSymlinkFinal)";
            try {
                const nativeReq = typeof getNativeRequire === "function" ? getNativeRequire() : null;
                const f: any = nativeReq?.("fs");
                const os: any = nativeReq?.("os");
                const pathMod: any = nativeReq?.("path");
                if (f?.promises && os && pathMod && typeof Buffer !== "undefined") {
                    const base = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-0584-"));
                    try {
                        const root = pathMod.join(base, "root");
                        const outside = pathMod.join(base, "outside");
                        f.mkdirSync(root, {recursive: true});
                        f.mkdirSync(outside, {recursive: true});
                        f.writeFileSync(pathMod.join(outside, "secret.txt"), "outside-secret");
                        f.writeFileSync(pathMod.join(root, "real-ignores"), "secret.txt\n*.bak\n");
                        let realLink = false;
                        try { f.symlinkSync(pathMod.join(root, "real-ignores"), pathMod.join(root, ".stignore"), "file"); realLink = true; } catch { /* Windows 无权限时跳过文件链接用例 */ }
                        if (realLink) {
                            nativeMode = "real-symlink";
                            const insp = await inspectLanStignore(nativeSyncFs, root);
                            const defErr = await errorOf(() => nativeSyncFs.read(root, ".stignore"));
                            nativePass = insp.exists && insp.error === "" && insp.raw.includes("secret.txt")
                                && insp.patterns.includes("secret.txt") && insp.patterns.includes("*.bak") && !!defErr.message;
                            nativeDetail = `mode=${nativeMode},exists=${insp.exists},patterns=${JSON.stringify(insp.patterns)},defaultReject=${defErr.message.slice(0, 100)}`;
                        } else {
                            nativeMode = "native-regular+junction";
                            f.writeFileSync(pathMod.join(root, ".stignore"), "secret.txt\n*.bak\n");
                            const insp = await inspectLanStignore(nativeSyncFs, root);
                            const allowRead = await nativeSyncFs.read(root, ".stignore", {allowSymlinkFinal: true});
                            const jdir = pathMod.join(root, "jdir");
                            f.symlinkSync(outside, jdir, syncHostIsWindows() ? "junction" : "dir");
                            const dirErr = await errorOf(() => nativeSyncFs.read(root, "jdir", {allowSymlinkFinal: true}));
                            const allowText = new TextDecoder().decode(base64ToBytes(allowRead.dataBase64));
                            nativePass = insp.exists && insp.error === "" && insp.patterns.includes("secret.txt") && insp.patterns.includes("*.bak")
                                && allowText === "secret.txt\n*.bak\n" && !!dirErr.message;
                            nativeDetail = `mode=${nativeMode},patterns=${JSON.stringify(insp.patterns)},dirReject=${dirErr.code || dirErr.message.slice(0, 90)}`;
                        }
                    } finally {
                        try { f.rmSync(base, {recursive: true, force: true}); } catch { try { f.rmdirSync(base, {recursive: true}); } catch { /* 忽略 */ } }
                    }
                }
            } catch (e: any) {
                nativePass = false;
                nativeMode = "error";
                nativeDetail = String(e?.message || e);
            }
            record("stignore_native_follow_and_no_follow_default", nativePass, `mode=${nativeMode},${nativeDetail}`);
        }
        // 3-9) 重命名捷径类型校验（内存文件系统桩，跨端可运行）
        const makeRenameHarness = () => {
            const entries = new Map<string, {kind: "file" | "dir" | "symlink"; path: string}>();
            const key = (p: string): string => String(p).toLowerCase();
            const mkStat = (e: {kind: string}) => ({
                isFile: () => e.kind === "file",
                isDirectory: () => e.kind === "dir",
                isSymbolicLink: () => e.kind === "symlink",
            });
            const notFound = (): any => { const err: any = new Error("ENOENT"); err.code = "ENOENT"; return err; };
            const f: any = {
                mkdirSync: () => { /* 父目录已存在 */ },
                promises: {
                    mkdir: async () => { /* 父目录已存在 */ },
                    lstat: async (p: string) => {
                        const e = entries.get(key(p));
                        if (!e) throw notFound();
                        return mkStat(e);
                    },
                    realpath: async (p: string) => {
                        const e = entries.get(key(p));
                        if (!e) throw notFound();
                        return e.kind === "symlink" ? "/resolved/link" : e.path;
                    },
                    rename: async (a: string, b: string) => {
                        const src = entries.get(key(a));
                        if (!src) throw notFound();
                        entries.delete(key(a));
                        entries.set(key(b), {kind: String(b).endsWith("post-link.txt") ? "symlink" : src.kind, path: b});
                    },
                },
            };
            const pathMod: any = {
                dirname: (x: string) => { const s = String(x); const i = s.lastIndexOf("/"); return i >= 0 ? (i === 0 ? "/" : s.slice(0, i)) : "."; },
                basename: (x: string) => String(x).slice(String(x).lastIndexOf("/") + 1),
                join: (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/"),
            };
            const put = (name: string, kind: "file" | "dir" | "symlink"): void => {
                const p = `/root/${name}`;
                entries.set(key(p), {kind, path: p});
            };
            return {entries, f, pathMod, key, put};
        };
        {
            const h = makeRenameHarness();
            h.put("source-dir", "dir");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/source-dir", "/root/dest-dir", "source-dir"));
            record("rename_rejects_directory_source",
                err.code === "LAN_NOT_REGULAR_FILE" && !!h.entries.get(h.key("/root/source-dir")) && !h.entries.get(h.key("/root/dest-dir")),
                `${err.code}:${err.message}`);
        }
        {
            const h = makeRenameHarness();
            h.put("source-link", "symlink");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/source-link", "/root/moved-link", "source-link"));
            record("rename_rejects_symlink_source",
                err.code === "LAN_NOT_REGULAR_FILE" && /不是普通文件/.test(err.message)
                && !!h.entries.get(h.key("/root/source-link")) && !h.entries.get(h.key("/root/moved-link")),
                `${err.code}:${err.message}`);
        }
        {
            const h = makeRenameHarness();
            h.put("good.txt", "file");
            h.put("dest-link", "symlink");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/good.txt", "/root/dest-link", "good.txt"));
            record("rename_rejects_symlink_destination",
                /符号链接/.test(err.message) && !!h.entries.get(h.key("/root/good.txt")) && !!h.entries.get(h.key("/root/dest-link")),
                err.message);
        }
        {
            const h = makeRenameHarness();
            h.put("a.txt", "file");
            h.put("b.txt", "file");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/a.txt", "/root/b.txt", "a.txt"));
            record("rename_rejects_existing_regular_destination",
                /目标已存在/.test(err.message) && !!h.entries.get(h.key("/root/a.txt")) && !!h.entries.get(h.key("/root/b.txt")),
                err.message);
        }
        {
            const h = makeRenameHarness();
            h.put("old.txt", "file");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/old.txt", "/root/new.txt", "old.txt"));
            record("rename_allows_regular_file",
                err.message === "" && !h.entries.get(h.key("/root/old.txt")) && h.entries.get(h.key("/root/new.txt"))?.kind === "file",
                err.message || "renamed");
        }
        {
            const h = makeRenameHarness();
            h.put("Case.txt", "file");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/Case.txt", "/root/case.txt", "Case.txt"));
            const entry = h.entries.get(h.key("/root/case.txt"));
            record("rename_allows_case_only_same_entry",
                err.message === "" && entry?.kind === "file" && entry.path.endsWith("/case.txt"),
                err.message || `path=${entry?.path}`);
        }
        {
            const h = makeRenameHarness();
            h.put("pre.txt", "file");
            const err = await errorOf(() => renameNativeFile(h.f, h.pathMod, "/root/pre.txt", "/root/post-link.txt", "pre.txt"));
            record("rename_rejects_nonregular_post_target",
                err.code === "LAN_NOT_REGULAR_FILE" && /重命名后/.test(err.message),
                `${err.code}:${err.message}`);
        }
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.585 零长度分片读取与读取边界校验（参考 Syncthing 6be1ff848 handle zero-size requests）。 */
export function lanSyncZeroSize0585ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 260)} : {})});
    };
    try {
        record("length_zero_preserved_vs_default",
            parseLanSyncReadLength("0", CHUNK_BYTES) === 0
            && parseLanSyncReadLength("", CHUNK_BYTES) === CHUNK_BYTES
            && parseLanSyncReadLength(null, CHUNK_BYTES) === CHUNK_BYTES,
            `zero=${parseLanSyncReadLength("0", CHUNK_BYTES)},default=${parseLanSyncReadLength(null, CHUNK_BYTES)}`);
        record("length_rejects_invalid_and_clamps_large",
            parseLanSyncReadLength("-1", CHUNK_BYTES) === null
            && parseLanSyncReadLength("abc", CHUNK_BYTES) === null
            && parseLanSyncReadLength("1.5", CHUNK_BYTES) === null
            && parseLanSyncReadLength("999999999999999999999", CHUNK_BYTES) === null
            && parseLanSyncReadLength(String(CHUNK_BYTES * 4), CHUNK_BYTES) === CHUNK_BYTES
            && parseLanSyncReadLength("128", CHUNK_BYTES) === 128,
            `max=${parseLanSyncReadLength(String(CHUNK_BYTES * 4), CHUNK_BYTES)},small=${parseLanSyncReadLength("128", CHUNK_BYTES)}`);
        record("offset_parse_and_invalid",
            parseLanSyncReadOffset(null) === 0
            && parseLanSyncReadOffset("") === 0
            && parseLanSyncReadOffset("0") === 0
            && parseLanSyncReadOffset("123") === 123
            && parseLanSyncReadOffset("-1") === null
            && parseLanSyncReadOffset("abc") === null
            && parseLanSyncReadOffset("1.5") === null,
            `ok=${parseLanSyncReadOffset("123")},neg=${parseLanSyncReadOffset("-1")}`);
        {
            const plan = planLanSyncReadRange({ranged: true, offsetRaw: "10", lengthRaw: "0", fileSize: 4096});
            record("plan_zero_length_mid_file_not_eof",
                !!plan && plan.offset === 10 && plan.length === 0 && plan.eof === false,
                JSON.stringify(plan));
        }
        {
            const plan = planLanSyncReadRange({ranged: true, offsetRaw: "100", lengthRaw: "0", fileSize: 100});
            record("plan_zero_length_at_eof",
                !!plan && plan.offset === 100 && plan.length === 0 && plan.eof === true,
                JSON.stringify(plan));
        }
        {
            const plan = planLanSyncReadRange({ranged: true, offsetRaw: "4", lengthRaw: "999", fileSize: 10});
            record("plan_small_file_clamped_eof",
                !!plan && plan.offset === 4 && plan.length === 6 && plan.eof === true,
                JSON.stringify(plan));
        }
        {
            const plan = planLanSyncReadRange({ranged: true, offsetRaw: "0", lengthRaw: null, fileSize: CHUNK_BYTES * 2});
            record("plan_default_length_uses_chunk_cap",
                !!plan && plan.offset === 0 && plan.length === CHUNK_BYTES && plan.eof === false,
                JSON.stringify(plan));
        }
        {
            const plan = planLanSyncReadRange({ranged: false, offsetRaw: "bad", lengthRaw: "-9", fileSize: 12});
            record("plan_full_read_unchanged",
                !!plan && plan.offset === 0 && plan.length === 12 && plan.eof === true,
                JSON.stringify(plan));
        }
        {
            const a = planLanSyncReadRange({ranged: true, offsetRaw: "-1", lengthRaw: "10", fileSize: 100});
            const b = planLanSyncReadRange({ranged: true, offsetRaw: "0", lengthRaw: "-1", fileSize: 100});
            const c = planLanSyncReadRange({ranged: true, offsetRaw: "0", lengthRaw: "1.5", fileSize: 100});
            record("plan_rejects_invalid_range",
                a === null && b === null && c === null,
                `${a}/${b}/${c}`);
        }
        {
            const z = clampLanSyncRangeWindow(10, 0, 100);
            const over = clampLanSyncRangeWindow(200, 10, 100);
            const tail = clampLanSyncRangeWindow(5, 999, 100);
            const empty = clampLanSyncRangeWindow(0, 0, 0);
            record("clamp_window_zero_and_bounds",
                z.start === 10 && z.end === 10 && z.length === 0
                && over.start === 100 && over.end === 100 && over.length === 0
                && tail.start === 5 && tail.end === 100 && tail.length === 95
                && empty.start === 0 && empty.end === 0 && empty.length === 0,
                JSON.stringify({z, over, tail, empty}));
        }
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.586 归档目录权限、拒绝重定向与入站连接加固（参考 Syncthing 5464970c5 / LocalSend d99988eb、612aeef2）。 */
export async function lanSyncHardening0586ForTest(opts?: {okUrl?: string; redirectUrl?: string}): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
    };
    try {
        record("archive_dir_perm_adds_user_rwx",
            lanSyncArchivedDirPerm(0o750) === 0o750
            && lanSyncArchivedDirPerm(0o444) === 0o744
            && lanSyncArchivedDirPerm(0o000) === 0o700
            && lanSyncArchivedDirPerm(undefined) === 0o700
            && lanSyncArchivedDirPerm(undefined, 0o755) === 0o755
            && lanSyncArchivedDirPerm(null, 0o750) === 0o750,
            `750=${lanSyncArchivedDirPerm(0o750).toString(8)},444=${lanSyncArchivedDirPerm(0o444).toString(8)},undef=${lanSyncArchivedDirPerm(undefined, 0o755).toString(8)}`);
        {
            const plan = lanSyncArchiveDirPlan(".lansync-versions/versions/docs/sub", ".lansync-versions", "docs/sub");
            record("archive_dir_plan_versions_maps_source",
                plan.length === 4
                && plan[0].structural && plan[0].rel === ".lansync-versions" && !plan[0].sourceRel
                && plan[1].structural && plan[1].rel === ".lansync-versions/versions" && !plan[1].sourceRel
                && !plan[2].structural && plan[2].rel === ".lansync-versions/versions/docs" && plan[2].sourceRel === "docs"
                && !plan[3].structural && plan[3].rel === ".lansync-versions/versions/docs/sub" && plan[3].sourceRel === "docs/sub",
                JSON.stringify(plan));
        }
        {
            const custom = lanSyncArchiveDirPlan("history/versions/versions/a/b", "history/versions", "a/b");
            const trash = lanSyncArchiveDirPlan(".lansync-versions/trashcan/docs", ".lansync-versions", "docs");
            record("archive_dir_plan_custom_base_and_trashcan",
                custom.length === 5 && custom.slice(0, 3).every(s => s.structural)
                && custom[3].sourceRel === "a" && custom[4].sourceRel === "a/b"
                && trash.length === 3 && trash[0].structural && trash[1].structural
                && !trash[2].structural && trash[2].sourceRel === "docs",
                JSON.stringify({custom, trash}));
        }
        {
            const root = lanSyncArchiveDirPlan(".lansync-versions/versions", ".lansync-versions", "");
            record("archive_dir_plan_root_file",
                root.length === 2 && root.every(s => s.structural) && root.every(s => !s.sourceRel),
                JSON.stringify(root));
        }
        {
            const yes = [301, 302, 303, 307, 308].every(s => isLanSyncRedirectStatus(s))
                && isLanSyncRedirectStatus("302");
            const no = [200, 204, 300, 304, 306, 399, 400, 0, "abc", null].every(s => !isLanSyncRedirectStatus(s));
            record("redirect_status_exact_set", yes && no, `yes=${yes},no=${no}`);
        }
        {
            const calls: Array<[string, ...any[]]> = [];
            const tuned = tuneLanHttpAcceptedSocket({
                setNoDelay: (v: any) => calls.push(["noDelay", v]),
                setKeepAlive: (v: any, d: any) => calls.push(["keepAlive", v, d]),
            });
            let safeNoThrow = true;
            let partialResult = true;
            try {
                partialResult = tuneLanHttpAcceptedSocket({
                    setNoDelay: () => { throw new Error("noDelay failed"); },
                    setKeepAlive: () => { calls.push(["keepAliveThrew", true]); },
                });
                tuneLanHttpAcceptedSocket(null);
                tuneLanHttpAcceptedSocket({setNoDelay: () => { throw new Error("only"); }});
            } catch {
                safeNoThrow = false;
            }
            record("accepted_socket_nodelay_keepalive",
                tuned && safeNoThrow && partialResult
                && calls.some(c => c[0] === "noDelay" && c[1] === true)
                && calls.some(c => c[0] === "keepAlive" && c[1] === true && c[2] === LAN_HTTP_KEEPALIVE_DELAY_MS)
                && tuneLanHttpAcceptedSocket({}) === false,
                JSON.stringify({tuned, safeNoThrow, partialResult, calls}));
        }
        if (isNodeModulesAvailable()) {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const os = nreq("os");
            const dir = f.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-archive-0586-"));
            const oldDocs = pathMod.join(dir, ".lansync-versions", "versions", "docs");
            try {
                const srcDocs = pathMod.join(dir, "docs");
                const srcSub = pathMod.join(srcDocs, "sub");
                f.mkdirSync(srcSub, {recursive: true});
                f.writeFileSync(pathMod.join(srcSub, "a.txt"), "hello");
                f.mkdirSync(oldDocs, {recursive: true});
                if (!syncHostIsWindows()) {
                    f.chmodSync(srcDocs, 0o750);
                    f.chmodSync(srcSub, 0o750);
                    f.chmodSync(oldDocs, 0o500);
                }
                await ensureLanArchiveParentDirsNative(f, pathMod, dir, ".lansync-versions/versions/docs/sub", "docs/sub", ".lansync-versions");
                const subOut = pathMod.join(oldDocs, "sub");
                const existingStat = f.statSync(oldDocs);
                const subStat = f.statSync(subOut);
                f.writeFileSync(pathMod.join(subOut, "out.txt"), "copied");
                const contentOk = f.readFileSync(pathMod.join(subOut, "out.txt"), "utf8") === "copied";
                const modesOk = syncHostIsWindows()
                    ? true
                    : ((existingStat.mode & 0o777) === 0o700 && (subStat.mode & 0o777) === 0o750);
                record("archive_parent_dirs_native",
                    contentOk && modesOk,
                    JSON.stringify({
                        windows: syncHostIsWindows(), contentOk, modesOk,
                        existingMode: (existingStat.mode & 0o777).toString(8),
                        subMode: (subStat.mode & 0o777).toString(8),
                    }));
            } catch (e: any) {
                record("archive_parent_dirs_native", false, String(e?.message || e));
            } finally {
                try { if (!syncHostIsWindows()) f.chmodSync(oldDocs, 0o700); } catch { /* 忽略 */ }
                try { f.rmSync(dir, {recursive: true, force: true}); } catch { /* 忽略 */ }
            }
        } else {
            record("archive_parent_dirs_native", true, "skipped: native fs unavailable on this platform");
        }
        if (opts?.okUrl) {
            const direct = await lanFetchDirectForTest(opts.okUrl, "GET", {}, null, 5000);
            const full = await lanHttpRequestForTest(opts.okUrl, "GET", {}, null, 5000);
            record("normal_http_still_ok",
                direct.ok === true && direct.status === 200
                && full.ok === true && full.status === 200,
                JSON.stringify({direct, full}));
        }
        if (opts?.redirectUrl) {
            const direct = await lanFetchDirectForTest(opts.redirectUrl, "GET", {}, null, 5000);
            record("redirect_direct_fetch_rejected",
                direct.ok === false && direct.name === "RedirectError" && direct.final === true && /重定向/.test(String(direct.message || "")),
                JSON.stringify(direct));
            const full = await lanHttpRequestForTest(opts.redirectUrl, "GET", {}, null, 5000);
            record("redirect_lan_http_request_rejected",
                full.ok === false && full.name === "RedirectError" && full.final === true && /重定向/.test(String(full.message || "")),
                JSON.stringify(full));
        }
    } catch (e: any) {
        record("harness_exception", false, String(e?.message || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.587 设备隧道分块写入参数边界与协议错误回传（参考 Syncthing ab8dcf844 / f1d631d66）。 */
export async function lanSyncWriteProtocol0587ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
    };
    const errorInfo = async (fn: () => any): Promise<{message: string; status?: number; code?: string; name?: string}> => {
        try {
            await fn();
            return {message: ""};
        } catch (e: any) {
            return {message: String(e?.message || e), status: e?.status, code: e?.code, name: e?.name};
        }
    };
    try {
        {
            const err: any = lanSyncProtocolError("bad input");
            record("protocol_error_shape_and_status_mapping",
                err.name === "LanSyncProtocolError" && err.code === "LAN_PROTOCOL_ERROR" && err.status === 400
                && lanSyncBodyErrorStatus(err, 502) === 400
                && lanSyncBodyErrorStatus(new Error("plain"), 502) === 502
                && lanSyncBodyErrorStatus({status: 413}, 502) === 413,
                `name=${err.name},code=${err.code},status=${err.status},mapped=${lanSyncBodyErrorStatus(err, 502)}`);
        }
        {
            const max = AGENT_TUNNEL_MAX_FILE_BYTES;
            record("write_size_parser_strict",
                parseLanSyncWriteSize(1024) === 1024
                && parseLanSyncWriteSize("2048") === 2048
                && parseLanSyncWriteSize(" 32 ") === 32
                && parseLanSyncWriteSize(max) === max
                && [0, "0", -1, "-1", 1.5, "1.5", "abc", "", null, undefined, NaN, Infinity, max + 1, "999999999999999999999"].every(v => parseLanSyncWriteSize(v) === null),
                `ok=${parseLanSyncWriteSize("2048")},zero=${parseLanSyncWriteSize(0)},frac=${parseLanSyncWriteSize(1.5)},big=${parseLanSyncWriteSize(max + 1)}`);
        }
        {
            record("write_offset_parser_strict",
                parseLanSyncWriteOffset(0) === 0
                && parseLanSyncWriteOffset("0") === 0
                && parseLanSyncWriteOffset(4096) === 4096
                && parseLanSyncWriteOffset(" 4096 ") === 4096
                && [undefined, null, "", -1, "-1", 1.5, "1.5", "abc", "1e3", NaN, Infinity].every(v => parseLanSyncWriteOffset(v) === null),
                `zero=${parseLanSyncWriteOffset("0")},abc=${parseLanSyncWriteOffset("abc")},missing=${parseLanSyncWriteOffset(undefined)}`);
        }
        {
            record("write_mtime_parser_strict",
                parseLanSyncWriteMtime(undefined) === 0
                && parseLanSyncWriteMtime(null) === 0
                && parseLanSyncWriteMtime("") === 0
                && parseLanSyncWriteMtime(0) === 0
                && parseLanSyncWriteMtime("1700000000000") === 1700000000000
                && parseLanSyncWriteMtime(1.9) === 1
                && ["-1", -1, "abc", NaN, Infinity].every(v => parseLanSyncWriteMtime(v) === null),
                `ms=${parseLanSyncWriteMtime("1700000000000")},frac=${parseLanSyncWriteMtime(1.9)},neg=${parseLanSyncWriteMtime(-1)}`);
        }
        {
            record("strict_base64_validator",
                isLanSyncStrictBase64("") === true
                && isLanSyncStrictBase64("aGVsbG8=") === true
                && isLanSyncStrictBase64("YWJj") === true
                && !isLanSyncStrictBase64("aGVsbG8")
                && !isLanSyncStrictBase64("!!!!")
                && !isLanSyncStrictBase64("YWJj\n")
                && !isLanSyncStrictBase64(undefined)
                && !isLanSyncStrictBase64(123),
                `hello=${isLanSyncStrictBase64("aGVsbG8=")},nopad=${isLanSyncStrictBase64("aGVsbG8")}`);
        }
        {
            const helloHash = "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
            const beginArgs = normalizeLanTunnelWriteRequest("writeBegin", {path: "docs/a.txt", size: "123", mtimeMs: 1700000000000.9});
            const okBegin = beginArgs.rel === "docs/a.txt" && beginArgs.size === 123 && beginArgs.mtimeMs === 1700000000000;
            const badPath = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBegin", {path: "", size: 10}));
            const badSize = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBegin", {path: "a.txt", size: "abc"}));
            const badSizeFrac = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBegin", {path: "a.txt", size: 1.5}));
            const badMtime = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBegin", {path: "a.txt", size: 10, mtimeMs: -1}));
            const tooBig = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBegin", {path: "a.txt", size: AGENT_TUNNEL_MAX_FILE_BYTES + 1}));
            record("normalize_http_write_begin",
                okBegin && badPath.status === 400 && badPath.code === "LAN_PROTOCOL_ERROR"
                && badSize.status === 400 && badSize.message === "文件大小无效"
                && badSizeFrac.status === 400 && badMtime.status === 400 && /修改时间参数无效/.test(badMtime.message)
                && tooBig.status === 400 && /超过隧道上限/.test(tooBig.message),
                JSON.stringify({okBegin, badPath, badSize, badSizeFrac, badMtime, tooBig}));
            const blockArgs = normalizeLanTunnelWriteRequest("writeBlock", {path: "docs/a.txt", offset: "0", data: "aGVsbG8=", hash: ` ${helloHash} `});
            const okBlock = blockArgs.offset === 0 && blockArgs.dataBase64 === "aGVsbG8=" && blockArgs.hash === helloHash;
            const noOffset = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBlock", {path: "a.txt", data: "aGVsbG8=", hash: helloHash}));
            const badOffset = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBlock", {path: "a.txt", offset: "abc", data: "aGVsbG8=", hash: helloHash}));
            const negOffset = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBlock", {path: "a.txt", offset: -1, data: "aGVsbG8=", hash: helloHash}));
            const badData = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBlock", {path: "a.txt", offset: 0, data: "not base64!", hash: helloHash}));
            const missingHash = await errorInfo(() => normalizeLanTunnelWriteRequest("writeBlock", {path: "a.txt", offset: 0, data: "aGVsbG8="}));
            record("normalize_http_write_block",
                okBlock && noOffset.status === 400 && /分块偏移无效/.test(noOffset.message)
                && badOffset.status === 400 && /分块偏移无效/.test(badOffset.message)
                && negOffset.status === 400 && /分块偏移无效/.test(negOffset.message)
                && badData.status === 400 && /分块数据无效/.test(badData.message)
                && missingHash.status === 400 && /缺少分块哈希/.test(missingHash.message),
                JSON.stringify({okBlock, noOffset, badOffset, negOffset, badData, missingHash}));
            const finishArgs = normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 5, mtimeMs: 1});
            const abortArgs = normalizeLanTunnelWriteRequest("writeAbort", {path: "a.txt"});
            const badFinish = await errorInfo(() => normalizeLanTunnelWriteRequest("writeFinish", {path: "a.txt", size: 0}));
            const badAbort = await errorInfo(() => normalizeLanTunnelWriteRequest("writeAbort", {path: 42}));
            record("normalize_http_write_finish_abort",
                finishArgs.size === 5 && finishArgs.mtimeMs === 1 && abortArgs.rel === "a.txt"
                && badFinish.status === 400 && /文件大小无效/.test(badFinish.message)
                && badAbort.status === 400 && /写入路径参数无效/.test(badAbort.message),
                JSON.stringify({finishArgs, abortArgs, badFinish, badAbort}));
        }
    } catch (e: any) {
        record("pure_harness_exception", false, String(e?.message || e));
    }

    let integrationSkipped = true;
    const plugin: any = typeof window !== "undefined" ? (window as any).syfePlugin : null;
    if (plugin?.config) {
        integrationSkipped = false;
        const testId = "syfe-test-0587-write-protocol";
        const rootId = "agent:test:" + testId;
        const rel = "write-protocol-0587.txt";
        const content = "write-protocol-0587-ok";
        const payload = new TextEncoder().encode(content);
        const b64 = bytesToBase64(payload);
        const size = payload.length;
        const mtimeMs = 1700000000000;
        const rawTasksBackup = String(plugin.config.lanSyncTasks || "");
        const root = `/data/storage/syfe-0587-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const deleteKernelTestPath = async (p: string): Promise<void> => {
            try {
                const w = window as any;
                const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
                await fetch("/api/file/removeFile", {
                    method: "POST",
                    headers: {...(token ? {Authorization: `Token ${token}`} : {}), "Content-Type": "application/json"},
                    body: JSON.stringify({path: p}),
                });
            } catch { /* 清理失败在最后一项断言中体现 */ }
        };
        let configRestored = false;
        let cleanupOk = false;
        try {
            const parsed = parseLanSyncTasks(rawTasksBackup).filter(t => t.id !== testId);
            plugin.config.lanSyncTasks = serializeLanSyncTasks([...parsed, {
                id: testId,
                name: "0.6.587 写入协议自检",
                localRoot: root,
                localRootDesktop: root,
                remoteUrl: "",
                remoteRootId: "",
                remoteToken: "",
                direction: "both",
                includeRules: "",
                excludeRules: "",
            } as LanSyncTask]);

            const badBegin0 = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size: 0, mtimeMs}));
            const badBeginNeg = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size: -1, mtimeMs}));
            const badBeginFrac = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size: 1.5, mtimeMs}));
            const badBeginStr = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size: "abc", mtimeMs}));
            const badBeginBig = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size: AGENT_TUNNEL_MAX_FILE_BYTES + 1, mtimeMs}));
            const badBeginMtime = await errorInfo(() => executeAgentOp("writeBegin", rootId, {rel, size, mtimeMs: -1}));
            record("integration_rejects_bad_begin",
                [badBegin0, badBeginNeg, badBeginFrac, badBeginStr].every(x => x.status === 400 && x.code === "LAN_PROTOCOL_ERROR" && /文件大小无效/.test(x.message))
                && badBeginBig.status === 400 && /超过隧道上限/.test(badBeginBig.message)
                && badBeginMtime.status === 400 && /修改时间参数无效/.test(badBeginMtime.message),
                JSON.stringify({badBegin0, badBeginNeg, badBeginFrac, badBeginStr, badBeginBig, badBeginMtime}));

            const begin = await executeAgentOp("writeBegin", rootId, {rel, size, mtimeMs});
            record("integration_accepts_valid_begin",
                !!begin && Number(begin.size) === size && Number(begin.have) === 0,
                JSON.stringify(begin));

            const badOffStr = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, offset: "abc", dataBase64: b64, hash: "sha256:" + "0".repeat(64)}));
            const badOffNeg = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, offset: -1, dataBase64: b64, hash: "sha256:" + "0".repeat(64)}));
            const badOffFrac = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, offset: 1.5, dataBase64: b64, hash: "sha256:" + "0".repeat(64)}));
            const badOffMissing = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, dataBase64: b64, hash: "sha256:" + "0".repeat(64)}));
            const badData = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: "not base64!", hash: "sha256:" + "0".repeat(64)}));
            const missingHash = await errorInfo(() => executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: ""}));
            record("integration_rejects_bad_block_params",
                [badOffStr, badOffNeg, badOffFrac, badOffMissing].every(x => x.status === 400 && /分块偏移无效/.test(x.message))
                && badData.status === 400 && /分块数据无效/.test(badData.message)
                && missingHash.status === 400 && /缺少分块哈希/.test(missingHash.message),
                JSON.stringify({badOffStr, badOffNeg, badOffFrac, badOffMissing, badData, missingHash}));

            const resync = await executeAgentOp("writeBlock", rootId, {rel, offset: 1, dataBase64: b64, hash: "sha256:" + "0".repeat(64)});
            const accepted = await executeAgentOp("writeBlock", rootId, {rel, offset: 0, dataBase64: b64, hash: await computeLanBlockHash(payload)});
            record("integration_resync_and_accept_block",
                resync?.resync === true && Number(resync?.size) === 0
                && !!accepted && Number(accepted.size) === size,
                JSON.stringify({resync, accepted}));

            const badFinish = await errorInfo(() => executeAgentOp("writeFinish", rootId, {rel, size: size + 1, mtimeMs}));
            const finished = await executeAgentOp("writeFinish", rootId, {rel, size, mtimeMs});
            const readBack = await kernelSyncFs.read(root, rel);
            const readText = new TextDecoder().decode(base64ToBytes(readBack.dataBase64));
            record("integration_finish_size_mismatch_and_content",
                badFinish.status === 400 && badFinish.code === "LAN_PROTOCOL_ERROR" && /完成大小与开始大小不一致/.test(badFinish.message)
                && finished?.ok === true && readText === content && Number(readBack.size) === size
                && finished?.hash === await computeLanBlockHash(payload),
                JSON.stringify({badFinish, ok: finished?.ok, readText, size: readBack.size, hash: finished?.hash}));
        } catch (e: any) {
            record("integration_harness_exception", false, String(e?.message || e));
        } finally {
            try { await executeAgentOp("writeAbort", rootId, {rel}); } catch { /* 忽略 */ }
            try { plugin.config.lanSyncTasks = rawTasksBackup; } catch { /* 忽略 */ }
            configRestored = String(plugin.config.lanSyncTasks || "") === rawTasksBackup;
            await deleteKernelTestPath(joinPath(root, rel));
            await deleteKernelTestPath(root);
            await new Promise(resolve => setTimeout(resolve, 120));
            try {
                await readDir(root);
                cleanupOk = false;
            } catch {
                cleanupOk = true;
            }
        }
        record("integration_restores_config_and_cleanup",
            configRestored && cleanupOk, `restored=${configRestored},removed=${cleanupOk}`);
    }
    return {skipped: false, integrationSkipped, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.588 同内容捷径本地扫描快照核验与仅拉取条目一致性（参考 Syncthing f07853b51 / d6d0181f7）。 */
export async function lanSyncShortcutVerify0588ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
    };
    const HASH_A = "sha256:" + "a".repeat(64);
    const HASH_B = "sha256:" + "b".repeat(64);
    const MTIME = 1700000000000;
    try {
        record("size_consistency_precedes_hash_shortcut",
            lanSyncFirstSyncFastSameContent({size: 10, mtimeMs: MTIME, hash: HASH_A}, {size: 12, mtimeMs: MTIME, hash: HASH_A}) === false
            && lanSyncFirstSyncFastSameContent({size: 10, mtimeMs: MTIME, hash: HASH_A}, {size: 10, mtimeMs: MTIME, hash: HASH_B}) === false
            && lanSyncFirstSyncFastSameContent({size: 10, mtimeMs: MTIME, hash: HASH_A}, {size: 10, mtimeMs: MTIME, hash: HASH_A}) === true,
            `sizeMismatch=${lanSyncFirstSyncFastSameContent({size: 10, hash: HASH_A}, {size: 12, hash: HASH_A})},same=${lanSyncFirstSyncFastSameContent({size: 10, hash: HASH_A}, {size: 10, hash: HASH_A})}`);
        record("mtime_shortcut_requires_known_equal_sizes",
            lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME + 500}) === true
            && lanSyncFirstSyncFastSameContent({size: -1, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME}) === null
            && lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: -1, mtimeMs: MTIME}) === null
            && lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME + 30000}) === null
            && lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: 9, mtimeMs: MTIME}) === false,
            `unknown=${lanSyncFirstSyncFastSameContent({size: -1, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME})},knownSame=${lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME})},far=${lanSyncFirstSyncFastSameContent({size: 8, mtimeMs: MTIME}, {size: 8, mtimeMs: MTIME + 30000})}`);
        {
            const fsOf = (statResult: any, throwStat = false): Pick<SyncFs, "stat"> => ({
                async stat() {
                    if (throwStat) throw new Error("stat failed");
                    return statResult;
                },
            }) as any;
            const ok1 = await lanSyncVerifyScannedLocalItem(fsOf({size: 10, mtimeMs: MTIME}), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const ok2 = await lanSyncVerifyScannedLocalItem(fsOf({size: 10, mtimeMs: MTIME + 1500}), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const missing = await lanSyncVerifyScannedLocalItem(fsOf(null), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const sizeDiff = await lanSyncVerifyScannedLocalItem(fsOf({size: 11, mtimeMs: MTIME}), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const mtimeDiff = await lanSyncVerifyScannedLocalItem(fsOf({size: 10, mtimeMs: MTIME + 5000}), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const noMtime = await lanSyncVerifyScannedLocalItem(fsOf({size: 10}), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            const threw = await lanSyncVerifyScannedLocalItem(fsOf(null, true), "mem://r", "a.txt", {size: 10, mtimeMs: MTIME});
            record("snapshot_verify_accepts_unchanged", ok1 && ok2, `exact=${ok1},drift1500=${ok2}`);
            record("snapshot_verify_rejects_missing_or_changed",
                !missing && !sizeDiff && !mtimeDiff && !noMtime && !threw,
                JSON.stringify({missing, sizeDiff, mtimeDiff, noMtime, threw}));
        }
    } catch (e: any) {
        record("pure_harness_exception", false, String(e?.message || e));
    }

    let integrationSkipped = true;
    if (plugin?.config) {
        integrationSkipped = false;
        const enc = new TextEncoder();
        const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const task1 = `__syfe_0588_first_${runId}`;
        const task2 = `__syfe_0588_base_${runId}`;
        const mkRemote = (list: Record<string, any>, counters: {reads: number; writes: number}): RemoteFs => ({
            async list() { return JSON.parse(JSON.stringify(list)); },
            async read(rel) {
                counters.reads++;
                throw new Error(`unexpected remote read: ${rel}`);
            },
            async write() {
                counters.writes++;
                return {size: 0, mtimeMs: 0};
            },
            async remove() { counters.writes++; },
        });
        try {
            // 1) 首次同步（无基线）：同内容 mtime 捷径需通过本地快照核验；扫描后已变化的本地文件跳过不写基线
            await clearSyncBaseline(plugin as any, task1);
            const sameBytes = enc.encode("same-content-0588");
            const staleScanSize = 8;
            const scan1 = {
                "same.txt": {size: sameBytes.length, mtimeMs: MTIME},
                "stale.txt": {size: staleScanSize, mtimeMs: MTIME},
            };
            const actual1: Record<string, {data: Uint8Array; size: number; mtimeMs: number}> = {
                "same.txt": {data: sameBytes, size: sameBytes.length, mtimeMs: MTIME},
                "stale.txt": {data: enc.encode("changed-content-0588"), size: 21, mtimeMs: MTIME + 5000},
            };
            const counts1 = {reads: 0, writes: 0, localReads: 0, statCalls: 0};
            const local1: SyncFs = {
                async scan() { return JSON.parse(JSON.stringify(scan1)); },
                async read(_r, rel) { counts1.localReads++; return {dataBase64: bytesToBase64(actual1[rel].data), size: actual1[rel].size, mtimeMs: actual1[rel].mtimeMs}; },
                async write(_r, rel, dataBase64, mtimeMs) {
                    counts1.writes++;
                    const data = base64ToBytes(dataBase64);
                    actual1[rel] = {data, size: data.length, mtimeMs: mtimeMs || MTIME};
                },
                async stat(_r, rel) {
                    counts1.statCalls++;
                    const e = actual1[rel];
                    return e ? {size: e.size, mtimeMs: e.mtimeMs} : null;
                },
                async remove(_r, rel) { delete actual1[rel]; counts1.writes++; },
            };
            const remote1 = mkRemote(scan1, counts1);
            const rep1 = await runThreeWaySync(plugin as any, {
                taskId: task1,
                localRoot: "mem://local-0588-first",
                localFs: local1,
                remote: remote1,
                remoteIdentity: "mem://remote-0588-first",
                direction: "both",
                rules: {includeRules: "", excludeRules: ""},
            });
            const base1 = await getLanSyncBaselineEntries(plugin as any, task1);
            const plan1 = Object.fromEntries((rep1.plan || []).map(p => [p.path, p]));
            const staleReason1 = String(plan1["stale.txt"]?.reason || rep1.skippedDetail?.find((s: any) => s.rel === "stale.txt")?.reason || "");
            record("first_sync_fast_same_commits_baseline",
                !!base1["same.txt"] && base1["same.txt"].size === sameBytes.length
                && String(plan1["same.txt"]?.reason || "").includes("两侧内容一致")
                && Number(plan1["same.txt"]?.size) === sameBytes.length,
                JSON.stringify({base: base1["same.txt"], plan: plan1["same.txt"]}));
            record("first_sync_stale_snapshot_skips_without_baseline",
                !base1["stale.txt"] && plan1["stale.txt"]?.kind === "skip"
                && /扫描后发生变化/.test(staleReason1),
                JSON.stringify({base: base1["stale.txt"], plan: plan1["stale.txt"], staleReason1}));
            record("first_sync_no_reads_writes_for_shortcuts",
                counts1.localReads === 0 && counts1.reads === 0 && counts1.writes === 0
                && counts1.statCalls === 2 && (rep1.conflicts || []).length === 0
                && (rep1.pulled || []).length === 0 && (rep1.pushed || []).length === 0,
                JSON.stringify({counts1, conflicts: rep1.conflicts, pulled: rep1.pulled, pushed: rep1.pushed}));

            // 2) 已有基线两侧都改且扫描哈希一致：同样先核验本地快照；过期条目不覆盖基线
            const payload2 = enc.encode("baseline-same-0588");
            const hash2 = await sha256Hex(payload2);
            const oldMtime = MTIME - 60000;
            const newMtime = MTIME + 1000;
            const oldBase = {size: 4, localMtime: oldMtime, remoteSize: 4, remoteMtime: oldMtime, localHash: HASH_A, remoteHash: HASH_A};
            await seedLanSyncBaselineForTest(plugin as any, task2, {
                "same2.txt": {...oldBase},
                "stale2.txt": {...oldBase},
            });
            const scan2 = {
                "same2.txt": {size: payload2.length, mtimeMs: newMtime, hash: hash2},
                "stale2.txt": {size: payload2.length, mtimeMs: newMtime, hash: hash2},
            };
            const actual2: Record<string, {data: Uint8Array; size: number; mtimeMs: number}> = {
                "same2.txt": {data: payload2, size: payload2.length, mtimeMs: newMtime},
                "stale2.txt": {data: enc.encode("changed-after-scan-0588"), size: 24, mtimeMs: newMtime + 7000},
            };
            const counts2 = {reads: 0, writes: 0, localReads: 0, statCalls: 0};
            const local2: SyncFs = {
                async scan() { return JSON.parse(JSON.stringify(scan2)); },
                async read(_r, rel) { counts2.localReads++; return {dataBase64: bytesToBase64(actual2[rel].data), size: actual2[rel].size, mtimeMs: actual2[rel].mtimeMs}; },
                async write(_r, rel, dataBase64, mtimeMs) {
                    counts2.writes++;
                    const data = base64ToBytes(dataBase64);
                    actual2[rel] = {data, size: data.length, mtimeMs: mtimeMs || newMtime};
                },
                async stat(_r, rel) {
                    counts2.statCalls++;
                    const e = actual2[rel];
                    return e ? {size: e.size, mtimeMs: e.mtimeMs} : null;
                },
                async remove(_r, rel) { delete actual2[rel]; counts2.writes++; },
            };
            const remote2 = mkRemote(scan2, counts2);
            const rep2 = await runThreeWaySync(plugin as any, {
                taskId: task2,
                localRoot: "mem://local-0588-base",
                localFs: local2,
                remote: remote2,
                remoteIdentity: "mem://remote-0588-base",
                direction: "both",
                rules: {includeRules: "", excludeRules: ""},
            });
            const base2 = await getLanSyncBaselineEntries(plugin as any, task2);
            const plan2 = Object.fromEntries((rep2.plan || []).map(p => [p.path, p]));
            const staleReason2 = String(plan2["stale2.txt"]?.reason || rep2.skippedDetail?.find((s: any) => s.rel === "stale2.txt")?.reason || "");
            record("baseline_same_content_fast_commits_baseline",
                base2["same2.txt"]?.localMtime === newMtime && base2["same2.txt"]?.remoteMtime === newMtime
                && base2["same2.txt"]?.localHash === hash2 && base2["same2.txt"]?.remoteHash === hash2
                && String(plan2["same2.txt"]?.reason || "").includes("仅更新基线"),
                JSON.stringify({base: base2["same2.txt"], plan: plan2["same2.txt"]}));
            record("baseline_stale_snapshot_skips_without_overwrite",
                base2["stale2.txt"]?.localMtime === oldMtime && base2["stale2.txt"]?.localHash === HASH_A
                && plan2["stale2.txt"]?.kind === "skip" && /扫描后发生变化/.test(staleReason2),
                JSON.stringify({base: base2["stale2.txt"], plan: plan2["stale2.txt"], staleReason2}));
            record("baseline_no_reads_writes_for_shortcuts",
                counts2.localReads === 0 && counts2.reads === 0 && counts2.writes === 0
                && counts2.statCalls === 2 && (rep2.conflicts || []).length === 0
                && (rep2.pulled || []).length === 0 && (rep2.pushed || []).length === 0,
                JSON.stringify({counts2, conflicts: rep2.conflicts, pulled: rep2.pulled, pushed: rep2.pushed}));
        } catch (e: any) {
            record("integration_harness_exception", false, String(e?.message || e));
        } finally {
            try { await clearSyncBaseline(plugin as any, task1); } catch { /* 忽略 */ }
            try { await clearSyncBaseline(plugin as any, task2); } catch { /* 忽略 */ }
        }
        try {
            const left1 = await getLanSyncBaselineEntries(plugin as any, task1);
            const left2 = await getLanSyncBaselineEntries(plugin as any, task2);
            record("integration_cleanup_clears_temp_baseline",
                Object.keys(left1).length === 0 && Object.keys(left2).length === 0,
                `left1=${Object.keys(left1).length},left2=${Object.keys(left2).length}`);
        } catch (e: any) {
            record("integration_cleanup_clears_temp_baseline", false, String(e?.message || e));
        }
    }
    return {skipped: false, integrationSkipped, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.589 忽略规则与匹配路径的 Unicode 规范化一致（参考 Syncthing 605fd6d72）。 */
export async function lanSyncIgnoreUnicode0589ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 300)} : {})});
    };
    const COMPOSED = "caf\u00e9.txt";
    const DECOMPOSED = "cafe\u0301.txt";
    const MTIME = 1700000000000;
    try {
        const hostPlatform = String((globalThis as any)?.process?.platform || "").toLowerCase();
        const expectedDefault = hostPlatform === "darwin" ? COMPOSED.normalize("NFD") : COMPOSED.normalize("NFC");
        record("native_normalization_platform_forms",
            normalizeLanIgnoreUnicode("e\u0301", "darwin") === "e\u0301"
            && normalizeLanIgnoreUnicode("\u00e9", "darwin") === "e\u0301"
            && normalizeLanIgnoreUnicode("e\u0301", "win32") === "\u00e9"
            && normalizeLanIgnoreUnicode("\u00e9", "linux") === "\u00e9"
            && normalizeLanIgnoreUnicode(COMPOSED) === expectedDefault,
            `darwin=${JSON.stringify(normalizeLanIgnoreUnicode("\u00e9", "darwin"))},win=${JSON.stringify(normalizeLanIgnoreUnicode("e\u0301", "win32"))},default=${JSON.stringify(normalizeLanIgnoreUnicode(COMPOSED))}`);

        const composedMatcher = compileSyncthingIgnore(COMPOSED);
        const composedInspect = inspectLanIgnorePath(COMPOSED, DECOMPOSED);
        record("composed_pattern_matches_decomposed_path",
            composedMatcher(DECOMPOSED) === true && composedInspect.ignored === true,
            JSON.stringify({matcher: composedMatcher(DECOMPOSED), inspect: composedInspect}));

        const decomposedMatcher = compileSyncthingIgnore(DECOMPOSED);
        const decomposedInspect = inspectLanIgnorePath(DECOMPOSED, COMPOSED);
        record("decomposed_pattern_matches_composed_path",
            decomposedMatcher(COMPOSED) === true && decomposedInspect.ignored === true,
            JSON.stringify({matcher: decomposedMatcher(COMPOSED), inspect: decomposedInspect}));

        const wildcardPattern = "**/caf\u00e9-*.txt";
        const wildcardMatcher = compileSyncthingIgnore(wildcardPattern);
        const wildcardHit = wildcardMatcher("deep/dir/cafe\u0301-1.txt");
        const wildcardInspect = inspectLanIgnorePath(wildcardPattern, "deep/dir/cafe\u0301-1.txt");
        record("glob_wildcards_and_nested_unicode",
            wildcardHit === true && wildcardInspect.ignored === true && wildcardInspect.matched?.raw === wildcardPattern,
            JSON.stringify({hit: wildcardHit, inspect: wildcardInspect}));

        const dirPattern = "caf\u00e9/";
        const dirMatcher = compileSyncthingIgnore(dirPattern);
        record("dir_pattern_unicode_normalized",
            dirMatcher("cafe\u0301", true) === true
            && dirMatcher("sub/cafe\u0301/x.txt", false) === true
            && dirMatcher("sub/other.txt", false) === false,
            `dir=${dirMatcher("cafe\u0301", true)},child=${dirMatcher("sub/cafe\u0301/x.txt")},other=${dirMatcher("sub/other.txt")}`);

        const negationRules = `${COMPOSED}\n!important/${DECOMPOSED}`;
        const negationMatcher = compileSyncthingIgnore(negationRules);
        const negationInspect = inspectLanIgnorePath(negationRules, `important/${COMPOSED}`);
        record("negation_unicode_normalized",
            negationMatcher(DECOMPOSED) === true
            && negationMatcher(`important/${DECOMPOSED}`) === false
            && negationInspect.ignored === false,
            `top=${negationMatcher(DECOMPOSED)},important=${negationMatcher(`important/${DECOMPOSED}`)},inspect=${negationInspect.ignored}`);

        const taskRules = {includeRules: "", excludeRules: `${COMPOSED}\n*.tmp`, ignoreSyntax: "glob" as const};
        record("rel_path_allowed_glob_unicode_normalized",
            relPathAllowed(taskRules, DECOMPOSED) === false
            && relPathAllowed(taskRules, `sub/${DECOMPOSED.replace(".txt", ".tmp")}`) === false
            && relPathAllowed(taskRules, "safe.txt") === true,
            `decomposed=${relPathAllowed(taskRules, DECOMPOSED)},tmp=${relPathAllowed(taskRules, `sub/${DECOMPOSED.replace(".txt", ".tmp")}`)},safe=${relPathAllowed(taskRules, "safe.txt")}`);

        const rawSummaries = listLanIgnoreRuleSummaries(DECOMPOSED);
        const rawInspect = inspectLanIgnorePath(DECOMPOSED, COMPOSED);
        record("raw_rule_text_preserved",
            rawSummaries.length === 1 && rawSummaries[0].raw === DECOMPOSED && rawInspect.matched?.raw === DECOMPOSED,
            JSON.stringify({summary: rawSummaries[0]?.raw, matched: rawInspect.matched?.raw}));

        const ciMatcher = compileSyncthingIgnore("(?i)caf\u00e9.txt");
        record("case_insensitive_unicode_normalized",
            ciMatcher("CAFE\u0301.TXT") === true,
            `hit=${ciMatcher("CAFE\u0301.TXT")}`);

        const classMatcher = compileSyncthingIgnore("caf\u00e9 [0-9].txt");
        record("unicode_with_glob_classes_preserved",
            classMatcher("cafe\u0301 3.txt") === true && classMatcher("cafe\u0301 x.txt") === false,
            `hit=${classMatcher("cafe\u0301 3.txt")},miss=${classMatcher("cafe\u0301 x.txt")}`);

        let integrationOk = true;
        let cleanupLeft = -1;
        let integrationDetail = "";
        if (plugin?.config) {
            const enc = new TextEncoder();
            const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
            const taskId = `__syfe_0589_ignore_${runId}`;
            try {
                await clearSyncBaseline(plugin as any, taskId);
                const stignoreBytes = enc.encode(`${COMPOSED}\n`);
                const ignoredBytes = enc.encode("should-be-ignored-0589");
                const scanAll: Record<string, any> = {
                    [DECOMPOSED]: {size: ignoredBytes.length, mtimeMs: MTIME},
                };
                const counts = {reads: 0, writes: 0, list: 0};
                const localFs: SyncFs = {
                    async read(_root, rel) {
                        if (rel === ".stignore") {
                            return {dataBase64: bytesToBase64(stignoreBytes), size: stignoreBytes.length, mtimeMs: MTIME};
                        }
                        throw Object.assign(new Error(`ENOENT: ${rel}`), {code: "ENOENT"});
                    },
                    async scan(_root, allow) {
                        const out: Record<string, any> = {};
                        for (const [rel, meta] of Object.entries(scanAll)) {
                            if (!allow || allow(rel)) out[rel] = JSON.parse(JSON.stringify(meta));
                        }
                        return out;
                    },
                    async write() { throw new Error("unexpected local write"); },
                    async stat() { return null; },
                    async remove() { throw new Error("unexpected local remove"); },
                };
                const remote: RemoteFs = {
                    async list() { counts.list++; return {}; },
                    async read(rel) { counts.reads++; throw new Error(`unexpected remote read: ${rel}`); },
                    async write() { counts.writes++; return {size: 0, mtimeMs: 0}; },
                    async remove() { counts.writes++; },
                };
                const rep = await runThreeWaySync(plugin as any, {
                    taskId,
                    localRoot: "mem://local-0589-ignore",
                    localFs,
                    remote,
                    remoteIdentity: "mem://remote-0589-ignore",
                    direction: "both",
                    rules: {includeRules: "", excludeRules: "", ignoreSyntax: "glob"},
                });
                const planKeys = (rep.plan || []).map((p: any) => String(p.path || p.rel || ""));
                const base = await getLanSyncBaselineEntries(plugin as any, taskId);
                integrationOk = !planKeys.includes(DECOMPOSED)
                    && (rep.pushed || []).length === 0
                    && (rep.pulled || []).length === 0
                    && (rep.conflicts || []).length === 0
                    && Object.keys(base).length === 0
                    && counts.reads === 0 && counts.writes === 0 && counts.list === 1;
                integrationDetail = JSON.stringify({planKeys, pushed: rep.pushed, pulled: rep.pulled, conflicts: rep.conflicts, baseKeys: Object.keys(base), counts});
            } catch (e: any) {
                integrationOk = false;
                integrationDetail = `exception: ${String(e?.message || e)}`;
            } finally {
                try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略 */ }
            }
            record("stignore_unicode_ignores_decomposed_name", integrationOk, integrationDetail);
            try {
                cleanupLeft = Object.keys(await getLanSyncBaselineEntries(plugin as any, taskId)).length;
            } catch { cleanupLeft = 0; }
            record("integration_cleanup_clears_temp_baseline", cleanupLeft === 0, `left=${cleanupLeft}`);
        } else {
            record("stignore_unicode_ignores_decomposed_name", true, "skipped_no_plugin");
        }
    } catch (e: any) {
        record("pure_harness_exception", false, String(e?.message || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.590 本机扫描失败路径不按“本机已删除/本地缺少”处理（参考 Syncthing scanErrors/防误删）。 */
export async function lanSyncScanErrorGuard0590ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    const MTIME = 1700000000000;
    const SIZE = 6;
    const baseEntry = {size: SIZE, localMtime: MTIME, remoteSize: SIZE, remoteMtime: MTIME};
    const meta = {size: SIZE, mtimeMs: MTIME};
    const lockedRels = Array.from({length: 12}, (_, i) => `locked/f${String(i).padStart(2, "0")}.bin`);
    const healthyLocalRels = ["keep.txt", "deep/other.txt"];
    let integrationSkipped = true;
    if (plugin?.config) {
        integrationSkipped = false;
        const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const taskId = `__syfe_0590_scan_error_${runId}`;
        try {
            await clearSyncBaseline(plugin as any, taskId);
            const seeded: Record<string, any> = {
                "keep.txt": {...baseEntry},
                "deep/other.txt": {...baseEntry},
                "deep/sub/x.txt": {...baseEntry},
                "single.txt": {...baseEntry},
                "gone.txt": {...baseEntry},
            };
            for (const rel of lockedRels) seeded[rel] = {...baseEntry};
            await seedLanSyncBaselineForTest(plugin as any, taskId, seeded as any);

            const localScan: Record<string, any> = {};
            for (const rel of healthyLocalRels) localScan[rel] = {...meta};
            const remoteList: Record<string, any> = {};
            for (const rel of Object.keys(seeded)) remoteList[rel] = {...meta};
            remoteList["locked/new-from-remote.txt"] = {size: 4, mtimeMs: MTIME + 1};
            const reads: string[] = [];
            const writes: string[] = [];
            let localRemoves = 0;
            const localFs: SyncFs = {
                async scan(_root, allow, _hints, _onScan, opts) {
                    const out: Record<string, any> = {};
                    for (const [rel, m] of Object.entries(localScan)) {
                        if (!allow || allow(rel)) out[rel] = JSON.parse(JSON.stringify(m));
                    }
                    // 模拟子目录不可读、单文件 stat 失败；健康文件仍正常返回
                    opts?.onScanError?.("locked", "读取目录失败: EACCES");
                    opts?.onScanError?.("deep/sub", "读取目录失败: EACCES");
                    opts?.onScanError?.("single.txt", "读取文件信息失败: EACCES");
                    return out;
                },
                async read(_root, rel) { throw new Error(`unexpected local read: ${rel}`); },
                async write(_root, rel) {
                    writes.push(rel);
                },
                async stat(_root, rel) { return localScan[rel] ? {...localScan[rel]} : null; },
                async remove() { localRemoves++; },
            };
            const removed: string[] = [];
            const remote: RemoteFs = {
                async list() { return JSON.parse(JSON.stringify(remoteList)); },
                async read(rel) { reads.push(rel); throw new Error(`unexpected remote read: ${rel}`); },
                async write(rel) { writes.push(rel); return {size: 0, mtimeMs: 0}; },
                async remove(rel) { removed.push(rel); },
            };
            const rep = await runThreeWaySync(plugin as any, {
                taskId,
                localRoot: "mem://local-0590-scan-error",
                localFs,
                remote,
                remoteIdentity: "mem://remote-0590-scan-error",
                direction: "both",
                rules: {includeRules: "", excludeRules: ""},
            });
            const baseAfter = await getLanSyncBaselineEntries(plugin as any, taskId);
            const planMap = Object.fromEntries((rep.plan || []).map((p: any) => [String(p.path || ""), p]));
            const skipWithScanReason = (rel: string): boolean => {
                const p = planMap[rel];
                return !!p && p.kind === "skip" && /扫描|本地状态未知/.test(String(p.reason || ""));
            };
            record("scan_error_directory_blocks_remote_delete",
                lockedRels.every(rel => !removed.includes(rel) && skipWithScanReason(rel) && !!baseAfter[rel] && baseAfter[rel].localMtime === MTIME),
                JSON.stringify({removed, plans: lockedRels.slice(0, 2).map(rel => planMap[rel]), kept: !!baseAfter[lockedRels[0]]}));
            record("scan_error_nested_directory_blocks_remote_delete",
                !removed.includes("deep/sub/x.txt") && skipWithScanReason("deep/sub/x.txt") && !!baseAfter["deep/sub/x.txt"],
                JSON.stringify({plan: planMap["deep/sub/x.txt"], kept: !!baseAfter["deep/sub/x.txt"]}));
            record("scan_error_file_blocks_remote_delete",
                !removed.includes("single.txt") && skipWithScanReason("single.txt") && !!baseAfter["single.txt"],
                JSON.stringify({plan: planMap["single.txt"], kept: !!baseAfter["single.txt"]}));
            record("scan_error_blocks_pull_into_unknown_local",
                !reads.includes("locked/new-from-remote.txt") && !writes.includes("locked/new-from-remote.txt")
                && !(rep.pulled || []).includes("locked/new-from-remote.txt")
                && skipWithScanReason("locked/new-from-remote.txt") && !baseAfter["locked/new-from-remote.txt"],
                JSON.stringify({plan: planMap["locked/new-from-remote.txt"], reads, writes, pulled: rep.pulled, base: baseAfter["locked/new-from-remote.txt"]}));
            record("scan_error_paths_not_counted_as_bulk_deletion",
                (rep.heldDeletions || []).length === 0
                && !lockedRels.some(rel => /批量删除保护/.test(String(planMap[rel]?.reason || ""))),
                JSON.stringify({held: (rep.heldDeletions || []).length, reason: planMap[lockedRels[0]]?.reason}));
            record("scan_error_still_syncs_unrelated_delete",
                removed.length === 1 && removed[0] === "gone.txt"
                && (rep.deletedRemote || []).includes("gone.txt") && !baseAfter["gone.txt"] && localRemoves === 0,
                JSON.stringify({removed, deletedRemote: rep.deletedRemote, baseGone: baseAfter["gone.txt"], localRemoves}));
            record("scan_error_preserves_healthy_entries",
                !!baseAfter["keep.txt"] && !!baseAfter["deep/other.txt"]
                && !removed.includes("keep.txt") && !removed.includes("deep/other.txt")
                && !writes.includes("keep.txt") && !writes.includes("deep/other.txt"),
                JSON.stringify({keep: baseAfter["keep.txt"], other: baseAfter["deep/other.txt"], writes}));
        } catch (e: any) {
            record("integration_harness_exception", false, String(e?.stack || e));
        } finally {
            try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略 */ }
        }
        try {
            const left = Object.keys(await getLanSyncBaselineEntries(plugin as any, taskId)).length;
            record("integration_cleanup_clears_temp_baseline", left === 0, `left=${left}`);
        } catch (e: any) {
            record("integration_cleanup_clears_temp_baseline", false, String(e?.message || e));
        }
    }
    return {skipped: false, integrationSkipped, checks, ok: checks.every(c => c.pass)};
}

// 0.6.591 自检：参考 Syncthing 738262989（os.Root + O_NOFOLLOW 混合边界）补齐 nativeSyncFs 全路径加固。
// 10 项跨端（桌面与安卓 WebView 都运行的内存文件系统沙箱）+ 桌面端 4 项真实 Node fs 集成校验。
export async function lanSyncRootConfinement0591ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, detail: String(detail || "").slice(0, 220)});
    };
    const codeOf = async (fn: () => any): Promise<string> => {
        try { await fn(); return ""; } catch (e: any) { return String(e?.code || e?.message || e); }
    };
    const decoder = new TextDecoder();
    const u8 = (s: string): Uint8Array => new TextEncoder().encode(s);
    const normPath = (p: string): string => {
        const out: string[] = [];
        for (const seg of String(p || "").replace(/\\/g, "/").split("/")) {
            if (!seg || seg === ".") continue;
            if (seg === "..") { if (out.length) out.pop(); continue; }
            out.push(seg);
        }
        return "/" + out.join("/");
    };
    const pm: any = {
        sep: "/",
        resolve: (...parts: any[]) => normPath(parts.map(p => String(p || "")).join("/")),
        join: (...parts: any[]) => normPath(parts.map(p => String(p || "")).filter(Boolean).join("/")),
        dirname: (p: string) => { const n = normPath(p); if (n === "/") return "/"; const i = n.lastIndexOf("/"); return i <= 0 ? "/" : n.slice(0, i); },
        basename: (p: string) => { const n = normPath(p); if (n === "/") return ""; return n.slice(n.lastIndexOf("/") + 1); },
        isAbsolute: (p: string) => String(p || "").startsWith("/"),
        relative: (from: string, to: string) => {
            const a = normPath(from), b = normPath(to);
            if (a === b) return "";
            if (a === "/") return b.slice(1);
            if (b.startsWith(a + "/")) return b.slice(a.length + 1);
            return "../" + b.slice(1);
        },
    };
    const makeFakeFs = () => {
        const files = new Map<string, Uint8Array>();
        const dirs = new Set<string>(["/root"]);
        const links = new Map<string, string>();
        const overrides = new Map<string, string>();
        const fds = new Map<number, {path: string; content: Uint8Array}>();
        let nextFd = 1;
        let handles = 0;
        let closed = 0;
        const statObj = (kind: string, size = 0): any => ({
            isFile: () => kind === "file", isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "symlink", size,
        });
        const exists = (p: string): boolean => {
            const n = normPath(p);
            if (files.has(n) || links.has(n) || dirs.has(n)) return true;
            for (const k of Array.from(files.keys()).concat(Array.from(links.keys()))) {
                if (k.startsWith(n + "/")) return true;
            }
            return false;
        };
        const resolveLinks = (p: string, depth = 0): string => {
            const n = normPath(p);
            if (depth > 8) return n;
            const segs = n.split("/").filter(Boolean);
            let cur = "";
            for (const seg of segs) {
                cur += "/" + seg;
                if (links.has(cur)) {
                    const rest = n.slice(cur.length);
                    return resolveLinks(normPath(String(links.get(cur) || "") + rest), depth + 1);
                }
            }
            return n;
        };
        const applyOverride = (n: string): string => {
            if (overrides.has(n)) return String(overrides.get(n));
            for (const [k, v] of overrides) {
                if (n.startsWith(k + "/")) return normPath(String(v) + n.slice(k.length));
            }
            return "";
        };
        const realpathSync: any = (p: string): string => {
            const n = normPath(p);
            const ov = applyOverride(n);
            if (ov) return ov;
            if (links.has(n)) return resolveLinks(n);
            if (!exists(n)) { const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
            return n;
        };
        realpathSync.native = realpathSync;
        const lstatSync = (p: string): any => {
            const n = normPath(p);
            if (links.has(n)) return statObj("symlink", 0);
            if (files.has(n)) return statObj("file", files.get(n)!.length);
            if (dirs.has(n) || exists(n)) return statObj("dir", 0);
            const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e;
        };
        const openHandle = (n: string): any => {
            handles++;
            let isClosed = false;
            const isDir = !files.has(n) && dirs.has(n);
            const ensureFile = (): Uint8Array => {
                if (!files.has(n)) files.set(n, new Uint8Array(0));
                return files.get(n)!;
            };
            return {
                async stat(): Promise<any> { return statObj(isDir ? "dir" : "file", isDir ? 0 : ensureFile().length); },
                async truncate(len: number): Promise<void> { const cur = ensureFile(); files.set(n, cur.slice(0, Math.max(0, len))); },
                truncateSync(len: number): void { const cur = ensureFile(); files.set(n, cur.slice(0, Math.max(0, len))); },
                async write(buf: any, off: number, len: number, pos: number): Promise<any> {
                    const cur = ensureFile();
                    const start = Math.max(0, pos);
                    const out = new Uint8Array(Math.max(cur.length, start + len));
                    out.set(cur);
                    out.set(buf.subarray(off, off + len), start);
                    files.set(n, out);
                    return {bytesWritten: len};
                },
                async writeFile(buf: any): Promise<void> { files.set(n, new Uint8Array(buf)); },
                async sync(): Promise<void> { /* fake */ },
                async close(): Promise<void> { if (!isClosed) { isClosed = true; closed++; } },
            };
        };
        const promises = {
            async lstat(p: string): Promise<any> { return lstatSync(p); },
            async open(p: string, flags: any): Promise<any> {
                const n = normPath(p);
                if (flags === "wx") {
                    if (exists(n)) { const e: any = new Error("EEXIST"); e.code = "EEXIST"; throw e; }
                    files.set(n, new Uint8Array(0));
                    return openHandle(n);
                }
                if (flags === "r+" || flags === "w") {
                    if (!files.has(n)) { const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
                    return openHandle(n);
                }
                if (!exists(n)) { const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e; }
                return openHandle(n);
            },
            async rename(a: string, b: string): Promise<void> {
                const na = normPath(a), nb = normPath(b);
                if (files.has(na)) { files.set(nb, files.get(na)!); files.delete(na); return; }
                const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e;
            },
        };
        const f: any = {
            constants: {},
            lstatSync,
            statSync: (p: string) => (links.has(normPath(p)) ? lstatSync(resolveLinks(p)) : lstatSync(p)),
            realpathSync,
            promises,
            existsSync: exists,
            openSync(p: string, flags: any): number {
                const n = normPath(p);
                if (flags === "wx") {
                    if (exists(n)) { const e: any = new Error("EEXIST"); e.code = "EEXIST"; throw e; }
                    files.set(n, new Uint8Array(0));
                } else if (!files.has(n)) {
                    const e: any = new Error("ENOENT"); e.code = "ENOENT"; throw e;
                }
                const fd = nextFd++;
                fds.set(fd, {path: n, content: files.get(n) || new Uint8Array(0)});
                return fd;
            },
            fstatSync(fd: number): any {
                const h = fds.get(fd);
                if (!h) { const e: any = new Error("EBADF"); e.code = "EBADF"; throw e; }
                const content = files.get(h.path) || new Uint8Array(0);
                return statObj("file", content.length);
            },
            ftruncateSync(fd: number, len: number): void {
                const h = fds.get(fd);
                if (!h) return;
                const cur = files.get(h.path) || new Uint8Array(0);
                files.set(h.path, cur.slice(0, Math.max(0, len)));
            },
            truncateSync(p: string, len: number): void {
                const n = normPath(p);
                const cur = files.get(n) || new Uint8Array(0);
                files.set(n, cur.slice(0, Math.max(0, len)));
            },
            writeSync(fd: number, buf: any, off: number, len: number, pos: number | null): number {
                const h = fds.get(fd);
                if (!h) return 0;
                const cur = files.get(h.path) || new Uint8Array(0);
                const start = pos === null || pos === undefined ? cur.length : Math.max(0, Number(pos));
                const out = new Uint8Array(Math.max(cur.length, start + len));
                out.set(cur);
                out.set(buf.subarray(off, off + len), start);
                files.set(h.path, out);
                return len;
            },
            fsyncSync(): void { /* fake */ },
            closeSync(fd: number): void { fds.delete(fd); },
            mkdirSync(p: string): void { dirs.add(normPath(p)); },
        };
        return {f, files, dirs, links, overrides, stats: () => ({handles, closed})};
    };
    try {
        // 1) 读取守卫：lstat 看起来是普通文件，但真实路径落到根外（模拟检查后被替换/junction）→ 拒绝
        {
            const fs = makeFakeFs();
            fs.files.set("/root/ok.txt", u8("ok"));
            fs.overrides.set("/root/ok.txt", "/outside/secret.txt");
            const bad = await codeOf(() => lanSyncGuardNativeReadPath("/root", "ok.txt", fs.f, pm));
            fs.overrides.delete("/root/ok.txt");
            const good = lanSyncGuardNativeReadPath("/root", "ok.txt", fs.f, pm);
            record("guard_read_rechecks_realpath_escape", bad === "LAN_SYMLINK_TRAVERSAL" && good === "/root/ok.txt", `${bad}/${good}`);
        }
        // 2) 写入准备：父目录 lstat 为普通目录但真实路径已跳到根外 → 拒绝，正常目录仍通过
        {
            const fs = makeFakeFs();
            fs.dirs.add("/root/sub");
            fs.overrides.set("/root/sub", "/outside/sub");
            const bad = await codeOf(() => lanSyncPrepareNativeWritePath("/root", "sub/new.txt", fs.f, pm));
            fs.overrides.delete("/root/sub");
            const good = lanSyncPrepareNativeWritePath("/root", "sub/new.txt", fs.f, pm);
            record("guard_prepare_write_rechecks_parent_realpath", bad === "LAN_SYMLINK_TRAVERSAL" && good.full === "/root/sub/new.txt", `${bad}/${good.full}`);
        }
        // 3) 不存在的深层目标向上找最近已存在祖先；祖先真实路径在根外时仍拒绝
        {
            const fs = makeFakeFs();
            fs.overrides.set("/root", "/real/root");
            const allowed = lanSyncAssertNativePathWithinRoot("/root", "/root/new/deep/file.txt", "new/deep/file.txt", fs.f, pm);
            fs.overrides.delete("/root");
            fs.dirs.add("/root/sub");
            fs.overrides.set("/root/sub", "/outside/sub");
            const bad = await codeOf(() => lanSyncAssertNativePathWithinRoot("/root", "/root/sub/new.txt", "sub/new.txt", fs.f, pm));
            record("root_assert_missing_target_uses_nearest_existing", allowed === "/root/new/deep/file.txt" && bad === "LAN_SYMLINK_TRAVERSAL", `${allowed}/${bad}`);
        }
        // 4) 统一读句柄：打开后再次复核真实路径，越界时关闭句柄且不返回
        {
            const fs = makeFakeFs();
            fs.files.set("/root/ok.txt", u8("ok"));
            fs.overrides.set("/root/ok.txt", "/outside/secret.txt");
            const bad = await codeOf(() => lanSyncOpenReadHandleAsync(fs.f, "/root/ok.txt", "ok.txt", {root: "/root", pathMod: pm}));
            fs.overrides.delete("/root/ok.txt");
            const fh: any = await lanSyncOpenReadHandleAsync(fs.f, "/root/ok.txt", "ok.txt", {root: "/root", pathMod: pm});
            await fh.close();
            const st = fs.stats();
            record("open_read_handle_rechecks_containment_and_closes", bad === "LAN_SYMLINK_TRAVERSAL" && st.handles === st.closed, `${bad}/${JSON.stringify(st)}`);
        }
        // 5) 分片追加：根边界复核在打开/写入前执行，越界时不改动分片内容
        {
            const fs = makeFakeFs();
            const tmp = "/root/a.bin.lansync-part-3-1";
            fs.files.set(tmp, u8("abc"));
            fs.overrides.set(tmp, "/outside/secret.bin");
            const bad = await codeOf(() => lanSyncAppendChunkPartAsync(fs.f, tmp, "a.bin", u8("XYZ"), {root: "/root", pathMod: pm}));
            const remain = decoder.decode(fs.files.get(tmp) || new Uint8Array(0));
            record("append_part_checks_root_before_any_write", bad === "LAN_SYMLINK_TRAVERSAL" && remain === "abc", `${bad}/${remain}`);
        }
        // 6) 已有分片：先按 truncateTo 截断，再从显式偏移写入（不依赖 O_APPEND）
        {
            const fs = makeFakeFs();
            const tmp = "/root/b.bin.lansync-part-4-1";
            fs.files.set(tmp, u8("abcdef"));
            const r1 = await lanSyncAppendChunkPartAsync(fs.f, tmp, "b.bin", u8("XY"), {root: "/root", pathMod: pm, truncateTo: 2});
            const mid = decoder.decode(fs.files.get(tmp) || new Uint8Array(0));
            const r2 = await lanSyncAppendChunkPartAsync(fs.f, tmp, "b.bin", u8("Z"), {root: "/root", pathMod: pm});
            const end = decoder.decode(fs.files.get(tmp) || new Uint8Array(0));
            record("append_part_existing_truncates_and_appends", r1.size === 4 && mid === "abXY" && r2.size === 5 && end === "abXYZ", `${r1.size}/${mid}/${r2.size}/${end}`);
        }
        // 7) 新建分片独占创建，随后追加并保留 existed 语义
        {
            const fs = makeFakeFs();
            const tmp = "/root/c.bin.lansync-part-6-1";
            const r1 = await lanSyncAppendChunkPartAsync(fs.f, tmp, "c.bin", u8("abcd"), {root: "/root", pathMod: pm});
            const r2 = await lanSyncAppendChunkPartAsync(fs.f, tmp, "c.bin", u8("ef"), {root: "/root", pathMod: pm});
            const end = decoder.decode(fs.files.get(tmp) || new Uint8Array(0));
            record("append_part_exclusive_create_and_append", r1.existed === false && r1.size === 4 && r2.existed === true && r2.size === 6 && end === "abcdef", `${r1.existed}/${r2.existed}/${end}`);
        }
        // 8) 覆盖写：真实路径越界时拒绝且不截断旧内容；正常路径先复核再截断，变短不留尾字节
        {
            const fs = makeFakeFs();
            fs.files.set("/root/target.txt", u8("OLD-LONG"));
            fs.overrides.set("/root/target.txt", "/outside/secret.txt");
            const bad = await codeOf(() => lanSyncWriteFileNoFollowSync(fs.f, "/root/target.txt", "target.txt", u8("NEW"), false, {root: "/root", pathMod: pm}));
            const before = decoder.decode(fs.files.get("/root/target.txt") || new Uint8Array(0));
            fs.overrides.delete("/root/target.txt");
            const size = lanSyncWriteFileNoFollowSync(fs.f, "/root/target.txt", "target.txt", u8("NEW"), false, {root: "/root", pathMod: pm});
            const after = decoder.decode(fs.files.get("/root/target.txt") || new Uint8Array(0));
            record("write_file_rejects_escape_without_truncate", bad === "LAN_SYMLINK_TRAVERSAL" && before === "OLD-LONG" && size === 3 && after === "NEW", `${bad}/${before}/${size}/${after}`);
        }
        // 9) 独占临时文件遇根内符号链接越界拒绝，外部文件保持原样
        {
            const fs = makeFakeFs();
            fs.files.set("/outside/file.txt", u8("SAFE"));
            fs.links.set("/root/tmp.bin", "/outside/file.txt");
            const bad = await codeOf(() => lanSyncWriteNewTempSync(fs.f, "/root/tmp.bin", "tmp.bin", u8("BAD"), false, {root: "/root", pathMod: pm}));
            const keep = decoder.decode(fs.files.get("/outside/file.txt") || new Uint8Array(0));
            record("write_temp_exclusive_rejects_existing_link", bad === "LAN_SYMLINK_TRAVERSAL" && keep === "SAFE", `${bad}/${keep}`);
        }
        // 10) 正常的独占新建与覆盖写保持可用
        {
            const fs = makeFakeFs();
            const n1 = lanSyncWriteNewTempSync(fs.f, "/root/t.txt", "t.txt", u8("helloworld"), false, {root: "/root", pathMod: pm});
            const mid = decoder.decode(fs.files.get("/root/t.txt") || new Uint8Array(0));
            const n2 = lanSyncWriteFileNoFollowSync(fs.f, "/root/t.txt", "t.txt", u8("hi"), false, {root: "/root", pathMod: pm});
            const end = decoder.decode(fs.files.get("/root/t.txt") || new Uint8Array(0));
            record("write_new_temp_and_exact_write_healthy", n1 === 10 && mid === "helloworld" && n2 === 2 && end === "hi", `${n1}/${mid}/${n2}/${end}`);
        }
    } catch (e: any) {
        record("pure_harness_exception", false, String(e?.stack || e));
    }

    let nativeSkipped = true;
    try {
        const nreq = typeof getNativeRequire === "function" ? getNativeRequire() : null;
        const f: any = nreq?.("fs");
        const os: any = nreq?.("os");
        const path: any = nreq?.("path");
        if (f?.promises && os && path && typeof Buffer !== "undefined") {
            nativeSkipped = false;
            const nfs: any = nativeSyncFs;
            const base = f.mkdtempSync(path.join(os.tmpdir(), "syfe-0591-"));
            const root = path.join(base, "root");
            const outside = path.join(base, "outside");
            try {
                f.mkdirSync(root, {recursive: true});
                f.mkdirSync(outside, {recursive: true});
                f.writeFileSync(path.join(outside, "secret.txt"), "SECRET0591");
                f.writeFileSync(path.join(root, "normal.txt"), "0123456789");
                let dirLink = false;
                let fileLink = false;
                try { f.symlinkSync(outside, path.join(root, "linkdir"), syncHostIsWindows() ? "junction" : "dir"); dirLink = true; } catch { /* 无权限时跳过 */ }
                try { f.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"), "file"); fileLink = true; } catch { /* 无权限时跳过 */ }
                // 11) 真实分块读取：普通文件窗口正确；目录 junction/文件链接越界拒绝
                {
                    const normal = await nfs.readRange(root, "normal.txt", 2, 4);
                    const normalText = Buffer.from(normal.dataBase64, "base64").toString("utf8");
                    const dirCode = dirLink ? await codeOf(() => nfs.readRange(root, "linkdir/secret.txt", 0, 6)) : "skipped";
                    const fileCode = fileLink ? await codeOf(() => nfs.readRange(root, "link.txt", 0, 6)) : "skipped";
                    const linksOk = (!dirLink || dirCode === "LAN_SYMLINK_TRAVERSAL") && (!fileLink || fileCode === "LAN_SYMLINK_TRAVERSAL");
                    record("native_read_range_guards_boundary_and_reads_normal",
                        normalText === "2345" && normal.size === 4 && normal.total === 10 && linksOk,
                        `normal=${normalText}/${normal.size}/${normal.total},dir=${dirCode},file=${fileCode}`);
                }
                // 12) 原生分片追加：分片为越界符号链接、父目录为 junction 都拒绝且根外无副作用
                {
                    const mtime = 1700000000591;
                    let fileOk = true, fileCode = "skipped";
                    let dirOk = true, dirCode = "skipped";
                    if (fileLink) {
                        const rel = "danger.bin";
                        const total = 12;
                        const partPath = path.join(root, rel) + `.lansync-part-${total}-${mtime}`;
                        f.symlinkSync(path.join(outside, "secret.txt"), partPath, "file");
                        const before = f.readFileSync(path.join(outside, "secret.txt"), "utf8");
                        fileCode = await codeOf(() => nfs.appendPart(root, rel, Buffer.from("EVIL").toString("base64"), 0, total, mtime));
                        fileOk = fileCode === "LAN_SYMLINK_TRAVERSAL"
                            && f.readFileSync(path.join(outside, "secret.txt"), "utf8") === before
                            && !f.existsSync(path.join(root, rel));
                    }
                    if (dirLink) {
                        dirCode = await codeOf(() => nfs.appendPart(root, "linkdir/danger.bin", Buffer.from("EVIL").toString("base64"), 0, 10, mtime));
                        dirOk = dirCode === "LAN_SYMLINK_TRAVERSAL" && !f.existsSync(path.join(outside, "danger.bin"));
                    }
                    record("native_append_part_rejects_symlink_and_parent_link", fileOk && dirOk, `file=${fileCode},dir=${dirCode}`);
                }
                // 13) 原生提交：分片是越界符号链接时拒绝；正常分片分块追加后提交成功
                {
                    const mtime = 1700000000592;
                    const rel = "commit.bin";
                    const total = 5;
                    const partPath = path.join(root, rel) + `.lansync-part-${total}-${mtime}`;
                    let linkOk = true;
                    let linkCode = "skipped";
                    if (fileLink) {
                        f.symlinkSync(path.join(outside, "secret.txt"), partPath, "file");
                        linkCode = await codeOf(() => nfs.commitPart(root, rel, total, mtime, {disableFsync: true}));
                        linkOk = linkCode === "LAN_SYMLINK_TRAVERSAL"
                            && f.readFileSync(path.join(outside, "secret.txt"), "utf8") === "SECRET0591"
                            && !f.existsSync(path.join(root, rel));
                        try { f.unlinkSync(partPath); } catch { /* 忽略 */ }
                    }
                    const rel2 = "healthy.bin";
                    const m2 = 1700000000593;
                    const n1 = await nfs.appendPart(root, rel2, Buffer.from("he").toString("base64"), 0, 5, m2);
                    const n2 = await nfs.appendPart(root, rel2, Buffer.from("llo").toString("base64"), 2, 5, m2);
                    const meta = await nfs.commitPart(root, rel2, 5, m2, {disableFsync: true});
                    const body = f.readFileSync(path.join(root, rel2), "utf8");
                    const oldPartGone = !f.existsSync(path.join(root, rel2) + `.lansync-part-5-${m2}`);
                    record("native_commit_part_rejects_symlink_part", linkOk && n1 === 2 && n2 === 5 && meta.size === 5 && body === "hello" && oldPartGone,
                        `link=${linkCode},append=${n1}/${n2},meta=${meta.size},body=${body},oldPartGone=${oldPartGone}`);
                }
                // 14) partSize/dropPart 与 remove 对链接边界处理正确，根外原文件不受影响
                {
                    const mtime = 1700000000594;
                    const rel = "drop.bin";
                    const total = 10;
                    const partPath = path.join(root, rel) + `.lansync-part-${total}-${mtime}`;
                    let linkOk = true, detail = "";
                    if (fileLink) {
                        f.symlinkSync(path.join(outside, "secret.txt"), partPath, "file");
                        const size = await nfs.partSize(root, rel, total, mtime);
                        await nfs.dropPart(root, rel, total, mtime);
                        linkOk = size === 0 && !f.existsSync(partPath) && f.readFileSync(path.join(outside, "secret.txt"), "utf8") === "SECRET0591";
                        detail += `size=${size},partGone=${!f.existsSync(partPath)};`;
                    }
                    let removeOk = true, removeCode = "skipped";
                    if (dirLink) {
                        f.writeFileSync(path.join(outside, "victim.txt"), "KEEP0591");
                        removeCode = await codeOf(() => nfs.remove(root, "linkdir/victim.txt"));
                        removeOk = removeCode === "LAN_SYMLINK_TRAVERSAL" && f.readFileSync(path.join(outside, "victim.txt"), "utf8") === "KEEP0591";
                    }
                    record("native_part_size_drop_and_remove_guard_links", linkOk && removeOk, `${detail}remove=${removeCode}`);
                }
            } catch (e: any) {
                record("native_harness_exception", false, String(e?.stack || e));
            } finally {
                try { f.rmSync(base, {recursive: true, force: true}); } catch { /* 忽略清理失败 */ }
            }
        }
    } catch (e: any) {
        record("native_setup_exception", false, String(e?.message || e));
    }
    return {skipped: false, nativeSkipped, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.592 对端 /list 扫描失败路径保护（对端缺失不误删本端、不推入未知区域、保留基线，参考 Syncthing scanErrors）。 */
export async function lanSyncRemoteScanErrorGuard0592ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    // 纯解析/收集器校验（桌面与安卓都能跑）
    try {
        const legacy = parseLanRemoteListPayload({files: {"a.txt": {size: 1, mtimeMs: 2}}});
        record("parse_legacy_plain_payload",
            Object.keys(legacy.files).length === 1 && !!legacy.files["a.txt"]
            && legacy.scanErrors.length === 0 && legacy.scanErrorsTruncated === false,
            JSON.stringify({files: Object.keys(legacy.files), errors: legacy.scanErrors}));
        const parsed = parseLanRemoteListPayload({
            files: {},
            scanErrors: [
                {rel: "locked\\sub", reason: "读取目录失败: EACCES"},
                {rel: "single.txt", reason: "读取文件信息失败: EPERM"},
                {rel: "locked/sub", reason: "dup"},
            ],
        });
        record("parse_scan_errors_normalized_deduped",
            parsed.scanErrors.length === 2
            && parsed.scanErrors[0]?.rel === "locked/sub"
            && parsed.scanErrors[0]?.reason.includes("EACCES")
            && parsed.scanErrors[1]?.rel === "single.txt"
            && parsed.scanErrorsTruncated === false,
            JSON.stringify(parsed.scanErrors));
        const truncated = parseLanRemoteListPayload({
            files: {},
            scanErrors: [{rel: "locked", reason: "EACCES"}],
            scanErrorsTruncated: true,
        });
        record("parse_truncated_marks_root_unknown",
            truncated.scanErrorsTruncated === true
            && truncated.scanErrors.some(item => item.rel === "")
            && truncated.scanErrors.some(item => item.rel === "locked"),
            JSON.stringify(truncated.scanErrors));
        const malformed = parseLanRemoteListPayload({files: {}, scanErrors: "bad"});
        record("parse_malformed_scan_errors_marks_root_unknown",
            malformed.scanErrorsTruncated === true && malformed.scanErrors.some(item => item.rel === ""),
            JSON.stringify(malformed.scanErrors));
        const collector = createLanListScanErrorCollector();
        collector.add("locked", "读取目录失败: EACCES");
        collector.add("locked/", "重复");
        collector.add("", "读取目录失败: 根不可读");
        record("collector_normalizes_dedupes_and_marks_root",
            collector.scanErrors.length === 2
            && collector.scanErrors[0]?.rel === "locked"
            && collector.scanErrors[1]?.rel === ""
            && collector.truncated === false,
            JSON.stringify(collector.scanErrors));
        const capped = createLanListScanErrorCollector();
        for (let i = 0; i <= LAN_LIST_SCAN_ERRORS_MAX; i++) capped.add(`dir${i}`, "EACCES");
        record("collector_caps_error_list",
            capped.truncated === true && capped.scanErrors.length === LAN_LIST_SCAN_ERRORS_MAX,
            `len=${capped.scanErrors.length},truncated=${capped.truncated}`);
    } catch (e: any) {
        record("pure_parse_exception", false, String(e?.stack || e));
    }

    const MTIME = 1700000000000;
    const baseEntry = {size: 6, localMtime: MTIME, remoteSize: 6, remoteMtime: MTIME};
    const meta = {size: 6, mtimeMs: MTIME};
    const lockedRels = Array.from({length: 12}, (_, i) => `locked/f${String(i).padStart(2, "0")}.bin`);
    let integrationSkipped = true;
    if (plugin?.config) {
        integrationSkipped = false;
        const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const taskId = `__syfe_0592_remote_scan_error_${runId}`;
        const rootTaskId = `${taskId}_root`;
        const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
        try {
            await clearSyncBaseline(plugin as any, taskId);
            await clearLanFailedItems(plugin as any, taskId);
            await clearSyncBaseline(plugin as any, rootTaskId);
            await clearLanFailedItems(plugin as any, rootTaskId);
            const seeded: Record<string, any> = {
                "keep.txt": {...baseEntry},
                "deep/other.txt": {...baseEntry},
                "deep/sub/x.txt": {...baseEntry},
                "single.txt": {...baseEntry},
                "gone.txt": {...baseEntry},
            };
            for (const rel of lockedRels) seeded[rel] = {...baseEntry};
            await seedLanSyncBaselineForTest(plugin as any, taskId, seeded as any);
            const localScan: Record<string, any> = {
                "keep.txt": {...meta},
                "deep/other.txt": {...meta},
                "deep/sub/x.txt": {...meta},
                "single.txt": {...meta},
                "locked/new-from-local.txt": {size: 6, mtimeMs: MTIME + 2},
                "upload.txt": {size: 6, mtimeMs: MTIME + 3},
            };
            for (const rel of lockedRels) localScan[rel] = {...meta};
            const remoteList: Record<string, any> = {
                "keep.txt": {...meta},
                "deep/other.txt": {...meta},
                "download.txt": {size: 8, mtimeMs: MTIME + 4},
                "gone.txt": {...meta},
            };
            const localWrites: string[] = [];
            const remoteWrites: string[] = [];
            const localReads: string[] = [];
            const removed: string[] = [];
            let localRemoves = 0;
            const writtenMeta: Record<string, any> = {};
            const localFs: SyncFs = {
                async scan(_root, allow) {
                    const out: Record<string, any> = {};
                    for (const [rel, m] of Object.entries(localScan)) {
                        if (!allow || allow(rel)) out[rel] = clone(m);
                    }
                    return out;
                },
                async read(_root, rel) {
                    localReads.push(rel);
                    if (rel === "upload.txt") return {dataBase64: "dXBsb2Fk", size: 6, mtimeMs: MTIME};
                    throw new Error(`unexpected local read: ${rel}`);
                },
                async write(_root, rel, dataBase64) {
                    localWrites.push(rel);
                    const size = rel === "download.txt" ? 8 : Math.floor(String(dataBase64 || "").length * 3 / 4);
                    writtenMeta[rel] = {size, mtimeMs: MTIME + 4};
                },
                async stat(_root, rel) {
                    return localScan[rel] ? clone(localScan[rel]) : (writtenMeta[rel] ? clone(writtenMeta[rel]) : null);
                },
                async remove() { localRemoves++; },
            };
            const remote: RemoteFs = {
                async list(_hints, onListInfo) {
                    onListInfo?.({
                        scanErrors: [
                            {rel: "locked", reason: "读取目录失败: EACCES"},
                            {rel: "deep/sub", reason: "读取目录失败: EACCES"},
                            {rel: "single.txt", reason: "读取文件信息失败: EACCES"},
                        ],
                        scanErrorsTruncated: false,
                    });
                    return clone(remoteList);
                },
                async read(rel) {
                    if (rel === "download.txt") return {dataBase64: "ZG93bmxvYWQ=", size: 8, mtimeMs: MTIME + 4};
                    throw new Error(`unexpected remote read: ${rel}`);
                },
                async write(rel, dataBase64, mtimeMs) {
                    remoteWrites.push(rel);
                    const size = rel === "upload.txt" ? 6 : Math.floor(String(dataBase64 || "").length * 3 / 4);
                    if (rel === "upload.txt") remoteList[rel] = {size, mtimeMs};
                    return {size, mtimeMs};
                },
                async remove(rel) { removed.push(rel); },
            };
            const rep = await runThreeWaySync(plugin as any, {
                taskId,
                localRoot: "mem://local-0592-remote-scan-error",
                localFs,
                remote,
                remoteIdentity: "mem://remote-0592-scan-error",
                direction: "both",
                mirrorDeletes: true,
                rules: {includeRules: "", excludeRules: ""},
            });
            const baseAfter = await getLanSyncBaselineEntries(plugin as any, taskId);
            const planMap = Object.fromEntries((rep.plan || []).map((p: any) => [String(p.path || ""), p]));
            const skipRemoteScan = (rel: string): boolean => {
                const p = planMap[rel];
                return !!p && p.kind === "skip" && /对端扫描/.test(String(p.reason || ""));
            };
            const protectedRels = [...lockedRels, "deep/sub/x.txt", "single.txt", "locked/new-from-local.txt"];
            record("remote_scan_error_directory_blocks_local_delete",
                localRemoves === 0
                && lockedRels.every(rel => !(rep.remoteDeleted || []).includes(rel) && skipRemoteScan(rel) && !!baseAfter[rel] && baseAfter[rel].localMtime === MTIME),
                JSON.stringify({localRemoves, plans: lockedRels.slice(0, 2).map(rel => planMap[rel]), kept: !!baseAfter[lockedRels[0]]}));
            record("remote_scan_error_nested_and_file_paths_skipped",
                protectedRels.every(skipRemoteScan)
                && !!baseAfter["deep/sub/x.txt"] && !!baseAfter["single.txt"]
                && !(rep.remoteDeleted || []).includes("deep/sub/x.txt")
                && !(rep.remoteDeleted || []).includes("single.txt"),
                JSON.stringify({deep: planMap["deep/sub/x.txt"], single: planMap["single.txt"]}));
            record("remote_scan_error_blocks_push_into_unknown_remote",
                !localReads.includes("locked/new-from-local.txt")
                && !remoteWrites.includes("locked/new-from-local.txt")
                && !(rep.pushed || []).includes("locked/new-from-local.txt")
                && !baseAfter["locked/new-from-local.txt"]
                && skipRemoteScan("locked/new-from-local.txt"),
                JSON.stringify({plan: planMap["locked/new-from-local.txt"], localReads, remoteWrites, pushed: rep.pushed}));
            record("remote_scan_error_paths_not_counted_as_bulk_deletion",
                (rep.heldDeletions || []).length === 0
                && !lockedRels.some(rel => /批量删除保护/.test(String(planMap[rel]?.reason || ""))),
                JSON.stringify({held: (rep.heldDeletions || []).length, reason: planMap[lockedRels[0]]?.reason}));
            record("remote_scan_error_still_syncs_unrelated_paths",
                removed.length === 1 && removed[0] === "gone.txt"
                && (rep.deletedRemote || []).includes("gone.txt") && !baseAfter["gone.txt"]
                && remoteWrites.includes("upload.txt") && (rep.pushed || []).includes("upload.txt")
                && !!baseAfter["upload.txt"]
                && localWrites.includes("download.txt") && (rep.pulled || []).includes("download.txt")
                && !!baseAfter["download.txt"] && localRemoves === 0,
                JSON.stringify({removed, remoteWrites, localWrites, pushed: rep.pushed, pulled: rep.pulled, baseUpload: baseAfter["upload.txt"], baseDownload: baseAfter["download.txt"]}));
            const failed = await listLanFailedItems(plugin as any, taskId);
            const failedByPath = Object.fromEntries(failed.map(item => [item.path, item]));
            record("remote_scan_errors_recorded_as_scan_failed_items",
                !!failedByPath["locked"] && failedByPath["locked"].kind === "scan" && /对端扫描失败/.test(failedByPath["locked"].reason)
                && !!failedByPath["single.txt"] && failedByPath["single.txt"].kind === "scan"
                && !!failedByPath["deep/sub"] && failedByPath["deep/sub"].kind === "scan",
                JSON.stringify(failed.filter(item => ["locked", "deep/sub", "single.txt"].includes(item.path)).map(item => ({path: item.path, kind: item.kind, reason: item.reason}))));

            // 根目录/错误列表截断：远端整体状态未知，所有路径都必须跳过并保留基线
            await seedLanSyncBaselineForTest(plugin as any, rootTaskId, {"root.txt": {...baseEntry}} as any);
            const rootLocal: Record<string, any> = {"root.txt": {...meta}, "root-new.txt": {size: 6, mtimeMs: MTIME + 5}};
            const rootLocalWrites: string[] = [];
            const rootRemoteWrites: string[] = [];
            const rootRemoved: string[] = [];
            let rootLocalRemoves = 0;
            const rootLocalFs: SyncFs = {
                async scan(_root, allow) {
                    const out: Record<string, any> = {};
                    for (const [rel, m] of Object.entries(rootLocal)) {
                        if (!allow || allow(rel)) out[rel] = clone(m);
                    }
                    return out;
                },
                async read(_root, rel) { throw new Error(`unexpected root local read: ${rel}`); },
                async write(_root, rel) { rootLocalWrites.push(rel); },
                async stat(_root, rel) { return rootLocal[rel] ? clone(rootLocal[rel]) : null; },
                async remove() { rootLocalRemoves++; },
            };
            const rootRemote: RemoteFs = {
                async list(_hints, onListInfo) {
                    onListInfo?.({
                        scanErrors: [{rel: "locked", reason: "读取目录失败: EACCES"}],
                        scanErrorsTruncated: true,
                    });
                    return {};
                },
                async read(rel) { throw new Error(`unexpected root remote read: ${rel}`); },
                async write(rel) { rootRemoteWrites.push(rel); return {size: 0, mtimeMs: 0}; },
                async remove(rel) { rootRemoved.push(rel); },
            };
            const rootRep = await runThreeWaySync(plugin as any, {
                taskId: rootTaskId,
                localRoot: "mem://local-0592-root-scan-error",
                localFs: rootLocalFs,
                remote: rootRemote,
                remoteIdentity: "mem://remote-0592-root-scan-error",
                direction: "both",
                mirrorDeletes: true,
                rules: {includeRules: "", excludeRules: ""},
            });
            const rootBaseAfter = await getLanSyncBaselineEntries(plugin as any, rootTaskId);
            const rootPlanMap = Object.fromEntries((rootRep.plan || []).map((p: any) => [String(p.path || ""), p]));
            const rootSkip = (rel: string): boolean => {
                const p = rootPlanMap[rel];
                return !!p && p.kind === "skip" && /对端扫描/.test(String(p.reason || ""));
            };
            record("remote_scan_truncated_treats_root_unknown_and_preserves_all",
                rootLocalRemoves === 0 && rootRemoved.length === 0
                && rootLocalWrites.length === 0 && rootRemoteWrites.length === 0
                && !!rootBaseAfter["root.txt"] && rootBaseAfter["root.txt"].localMtime === MTIME
                && !rootBaseAfter["root-new.txt"]
                && rootSkip("root.txt") && rootSkip("root-new.txt"),
                JSON.stringify({rootLocalRemoves, rootRemoved, rootLocalWrites, rootRemoteWrites, rootPlan: rootPlanMap, baseKept: !!rootBaseAfter["root.txt"]}));
        } catch (e: any) {
            record("integration_harness_exception", false, String(e?.stack || e));
        } finally {
            try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略 */ }
            try { await clearSyncBaseline(plugin as any, rootTaskId); } catch { /* 忽略 */ }
            try { await clearLanFailedItems(plugin as any, taskId); } catch { /* 忽略 */ }
            try { await clearLanFailedItems(plugin as any, rootTaskId); } catch { /* 忽略 */ }
        }
        try {
            const left = Object.keys(await getLanSyncBaselineEntries(plugin as any, taskId)).length
                + Object.keys(await getLanSyncBaselineEntries(plugin as any, rootTaskId)).length;
            const leftFailed = (await listLanFailedItems(plugin as any, taskId)).length
                + (await listLanFailedItems(plugin as any, rootTaskId)).length;
            record("integration_cleanup_clears_temp_state", left === 0 && leftFailed === 0, `baseline=${left},failed=${leftFailed}`);
        } catch (e: any) {
            record("integration_cleanup_clears_temp_state", false, String(e?.message || e));
        }
    }
    return {skipped: false, integrationSkipped, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.602 对端 /list 清单严格协议校验与扫描错误保护接入（纯逻辑，跨端）。 */
export function lanSyncRemoteListStrict0602ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    const hasRoot = (r: LanRemoteListResult): boolean => r.scanErrors.some(item => item.rel === "");
    try {
        const empty = parseLanRemoteListPayload({files: {}});
        record("parse_empty_valid_list_no_root_error",
            Object.keys(empty.files).length === 0 && empty.scanErrors.length === 0 && !empty.scanErrorsTruncated,
            JSON.stringify(empty));
    } catch (e: any) {
        record("parse_empty_valid_list_no_root_error", false, String(e?.stack || e));
    }
    try {
        const badPayloads: Array<[string, unknown]> = [
            ["null_payload", null],
            ["array_payload", []],
            ["missing_files", {}],
            ["null_files", {files: null}],
            ["array_files", {files: []}],
        ];
        const failures: string[] = [];
        for (const [name, payload] of badPayloads) {
            const parsed = parseLanRemoteListPayload(payload);
            if (!hasRoot(parsed) || Object.keys(parsed.files).length !== 0) failures.push(name);
        }
        record("parse_invalid_payload_or_files_marks_root_unknown", failures.length === 0, `failures=${failures.join(",")}`);
    } catch (e: any) {
        record("parse_invalid_payload_or_files_marks_root_unknown", false, String(e?.stack || e));
    }
    try {
        const badPaths = ["../evil.txt", "/abs.txt", "a\\b.txt", "./a.txt", "a//b.txt", "C:/x.txt", "__proto__"];
        const failures: string[] = [];
        for (const rel of badPaths) {
            const payload = JSON.parse('{"files":{}}') as any;
            Object.defineProperty(payload.files, rel, {value: {size: 1, mtimeMs: 2}, enumerable: true, writable: true, configurable: true});
            const parsed = parseLanRemoteListPayload(payload);
            if (!hasRoot(parsed) || Object.keys(parsed.files).length !== 0) failures.push(rel);
        }
        const protoParsed = parseLanRemoteListPayload(JSON.parse('{"files":{"ok.txt":{"size":1,"mtimeMs":2},"__proto__":{"size":9,"mtimeMs":9}}}'));
        record("parse_noncanonical_or_unsafe_path_marks_root_unknown",
            failures.length === 0 && hasRoot(protoParsed) && Object.keys(protoParsed.files).length === 0
            && !Object.prototype.hasOwnProperty.call(protoParsed.files, "__proto__")
            && ({} as any).size === undefined,
            JSON.stringify({failures, protoErrors: protoParsed.scanErrors}));
    } catch (e: any) {
        record("parse_noncanonical_or_unsafe_path_marks_root_unknown", false, String(e?.stack || e));
    }
    try {
        const mixed = parseLanRemoteListPayload({
            files: {
                "ok.txt": {size: 1, mtimeMs: 2},
                "unknown.bin": {size: -1, mtimeMs: 0},
                "float-time.txt": {size: 3, mtimeMs: 12.5},
                "bad-size-type.txt": {size: "1", mtimeMs: 2},
                "bad-size-neg.txt": {size: -2, mtimeMs: 2},
                "bad-mtime.txt": {size: 1, mtimeMs: "x"},
                "null.txt": null,
                "array.txt": [],
            },
        });
        const fileKeys = Object.keys(mixed.files).sort().join(",");
        const errorRels = mixed.scanErrors.map(item => item.rel).sort().join(",");
        record("parse_invalid_entry_marks_path_scan_error_and_keeps_valid",
            fileKeys === "float-time.txt,ok.txt,unknown.bin"
            && errorRels === "array.txt,bad-mtime.txt,bad-size-neg.txt,bad-size-type.txt,null.txt"
            && !hasRoot(mixed) && !mixed.scanErrorsTruncated
            && mixed.files["unknown.bin"].size === -1 && mixed.files["unknown.bin"].mtimeMs === 0,
            JSON.stringify({fileKeys, errorRels, errors: mixed.scanErrors}));
    } catch (e: any) {
        record("parse_invalid_entry_marks_path_scan_error_and_keeps_valid", false, String(e?.stack || e));
    }
    try {
        const files: Record<string, any> = {};
        for (let i = 0; i <= LAN_LIST_SCAN_ERRORS_MAX; i++) files[`bad${i}.txt`] = {size: "x", mtimeMs: 1};
        files["good.txt"] = {size: 4, mtimeMs: 5};
        const capped = parseLanRemoteListPayload({files});
        record("parse_malformed_entry_overflow_marks_root_unknown",
            capped.scanErrorsTruncated === true && hasRoot(capped)
            && !!capped.files["good.txt"] && Object.keys(capped.files).length === 1
            && capped.scanErrors.length <= LAN_LIST_SCAN_ERRORS_MAX + 1,
            JSON.stringify({len: capped.scanErrors.length, truncated: capped.scanErrorsTruncated, root: hasRoot(capped)}));
    } catch (e: any) {
        record("parse_malformed_entry_overflow_marks_root_unknown", false, String(e?.stack || e));
    }
    try {
        const withErrors = parseLanRemoteListPayload({
            files: {"ok.txt": {size: 1, mtimeMs: 2}},
            scanErrors: [{rel: "locked\\sub", reason: "EACCES"}],
        });
        record("parse_valid_list_preserves_remote_scan_errors",
            Object.keys(withErrors.files).length === 1 && !!withErrors.files["ok.txt"]
            && withErrors.scanErrors.length === 1 && withErrors.scanErrors[0]?.rel === "locked/sub"
            && /EACCES/.test(withErrors.scanErrors[0]?.reason || "")
            && !hasRoot(withErrors) && withErrors.scanErrorsTruncated === false,
            JSON.stringify(withErrors.scanErrors));
    } catch (e: any) {
        record("parse_valid_list_preserves_remote_scan_errors", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.603 同步根路径分段折叠相对解析（参考 Syncthing 8b76c4fae，纯逻辑跨端）。 */
export function lanSyncRootFoldRel0603ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    try {
        const cases: Array<[string, string, string, boolean, string | null]> = [
            ["long_s_fold", "C:\\ſync\\dir\\File.txt", "C:\\Sync", true, "dir/File.txt"],
            ["case_fold", "C:\\SYNC\\Sub\\X.txt", "c:\\sync", true, "Sub/X.txt"],
            ["root_self", "c:\\SYNC", "C:\\Sync", true, ""],
            ["nfd_equivalent", "C:\\cafe\u0301\\sub\\x.txt", "C:\\café", true, "sub/x.txt"],
            ["unc_fold", "\\\\SERVER\\Share\\ſync\\a\\b.txt", "\\\\server\\share\\Sync", true, "a/b.txt"],
        ];
        const failures: string[] = [];
        for (const [name, target, root, win, expected] of cases) {
            if (lanSyncPathRelUnderRoot(target, root, win) !== expected) failures.push(name);
        }
        record("windows_folded_segment_relative", failures.length === 0, `failures=${failures.join(",")}`);
    } catch (e: any) {
        record("windows_folded_segment_relative", false, String(e?.stack || e));
    }
    try {
        const outsideCases: Array<[string, string, string, boolean]> = [
            ["sibling_prefix", "C:\\SyncOther\\x.txt", "C:\\Sync", true],
            ["different_drive", "D:\\Sync\\x.txt", "C:\\Sync", true],
            ["parent_traversal", "C:\\Sync\\..\\x.txt", "C:\\Sync", true],
            ["relative_path", "Sync\\x.txt", "C:\\Sync", true],
            ["posix_case_mismatch", "/Sync/x.txt", "/sync", false],
        ];
        const failures: string[] = [];
        for (const [name, target, root, win] of outsideCases) {
            if (lanSyncPathRelUnderRoot(target, root, win) !== null) failures.push(name);
        }
        record("outside_root_rejected_strictly", failures.length === 0, `failures=${failures.join(",")}`);
    } catch (e: any) {
        record("outside_root_rejected_strictly", false, String(e?.stack || e));
    }
    try {
        const ok = lanSyncPathRelUnderRoot("/sync/Sub/x.txt", "/sync", false) === "Sub/x.txt"
            && lanSyncPathRelUnderRoot("/sync", "/sync", false) === ""
            && lanSyncPathRelUnderRoot("/syncx/a.txt", "/sync", false) === null
            && lanSyncPathRelUnderRoot("/sync/../a.txt", "/sync", false) === null
            && lanSyncPathRelUnderRoot("relative/x", "/sync", false) === null;
        record("posix_relative_case_sensitive", ok,
            `${lanSyncPathRelUnderRoot("/sync/Sub/x.txt", "/sync", false)}`);
    } catch (e: any) {
        record("posix_relative_case_sensitive", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.603 暂停连接的失败拨号状态隐藏（参考 Syncthing 421505891，纯逻辑跨端）。 */
export function lanSyncPausedDialFilter0603ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    const linksRaw = JSON.stringify({
        activeId: "p1",
        links: [
            {id: "p1", role: "agent", name: "暂停设备", url: "http://192.168.1.20:39199/path?x=1", token: "abcdef123456", paused: true},
            {id: "s1", role: "server", name: "本机服务", url: "http://192.168.1.10:39199", token: "abcdef654321"},
            {id: "p2", role: "agent", name: "启用设备", url: "https://192.168.1.30:39199", token: "abcdef777777"},
        ],
    });
    const mk = (target: string, ok: boolean, at: number): any => ({
        target, ok, status: ok ? 200 : 0, error: ok ? "" : "ETIMEDOUT", via: "direct", at, ms: 2,
    });
    try {
        const base = [mk("http://192.168.1.20:39199", false, 1)];
        const filtered = filterPausedLanDialStatuses(base, linksRaw);
        record("paused_link_failure_hidden", filtered.length === 0 && base.length === 1,
            JSON.stringify(filtered));
    } catch (e: any) {
        record("paused_link_failure_hidden", false, String(e?.stack || e));
    }
    try {
        const entries = [
            mk("http://192.168.1.20:39199", false, 1),
            mk("http://192.168.1.10:39199", false, 2),
            mk("http://192.168.1.30:39199", false, 3),
            mk("http://192.168.1.20:39199", true, 4),
            mk("http://192.168.1.99:39199", false, 5),
        ];
        const filtered = filterPausedLanDialStatuses(entries, linksRaw);
        const keys = filtered.map(e => `${e.target}:${e.ok ? "ok" : "fail"}`).join(",");
        record("only_paused_link_failures_hidden",
            keys === "http://192.168.1.10:39199:fail,http://192.168.1.30:39199:fail,http://192.168.1.20:39199:ok,http://192.168.1.99:39199:fail",
            keys);
    } catch (e: any) {
        record("only_paused_link_failures_hidden", false, String(e?.stack || e));
    }
    try {
        const entries = [mk("http://192.168.1.20:39199", false, 1)];
        const noPaused = filterPausedLanDialStatuses(entries, JSON.stringify({
            activeId: "p2",
            links: [{id: "p2", role: "agent", url: "https://192.168.1.30:39199", token: "abcdef777777"}],
        }));
        const storeObject = filterPausedLanDialStatuses(entries, parseLanLinks(linksRaw));
        const invalid = filterPausedLanDialStatuses(entries, "{bad json");
        const missing = filterPausedLanDialStatuses(entries, undefined);
        const empty = filterPausedLanDialStatuses([], linksRaw);
        record("no_paused_or_invalid_config_keeps_entries",
            noPaused.length === 1 && storeObject.length === 0 && invalid.length === 1
            && missing.length === 1 && Array.isArray(empty) && empty.length === 0,
            JSON.stringify({noPaused: noPaused.length, storeObject: storeObject.length, invalid: invalid.length, missing: missing.length}));
    } catch (e: any) {
        record("no_paused_or_invalid_config_keeps_entries", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.604 监听浮点秒换算为整数毫秒与定时器上限（参考 Syncthing 9bb4747df，跨端纯逻辑）。 */
export function lanSyncDuration0604ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    try {
        const d03 = resolveLanRootWatchDelayMs({watcherDelaySec: 0.3});
        const d35 = resolveLanRootWatchDelayMs({watcherDelaySec: 3.5});
        const dHalfMs = resolveLanRootWatchDelayMs({watcherDelaySec: 0.0005});
        const dSubMs = resolveLanRootWatchDelayMs({watcherDelaySec: 0.0001});
        record("fractional_seconds_integer_ms",
            d03 === 300 && d35 === 3500 && dHalfMs === 1 && dSubMs === 0
            && Number.isInteger(d03) && Number.isInteger(d35),
            JSON.stringify({d03, d35, dHalfMs, dSubMs}));
    } catch (e: any) {
        record("fractional_seconds_integer_ms", false, String(e?.stack || e));
    }
    try {
        const huge = resolveLanRootWatchDelayMs({watcherDelaySec: 1e12});
        const overflow = resolveLanRootWatchDelayMs({watcherDelaySec: 1e308});
        const negative = resolveLanRootWatchDelayMs({watcherDelaySec: -0.5});
        const nan = resolveLanRootWatchDelayMs({watcherDelaySec: "abc" as any});
        const timeoutHuge = resolveLanWatcherTimeoutMs({fsWatcherTimeoutSec: 1e12}, 1.2);
        const timeoutFraction = resolveLanWatcherTimeoutMs(undefined, 0.3 / 1000);
        record("timer_delay_clamped_and_invalid_fallback",
            huge === LAN_ROOT_WATCH_MAX_DELAY_MS && overflow === LAN_ROOT_WATCH_MAX_DELAY_MS
            && negative === LAN_ROOT_WATCH_DEFAULT_DELAY_MS && nan === LAN_ROOT_WATCH_DEFAULT_DELAY_MS
            && timeoutHuge === LAN_ROOT_WATCH_MAX_DELAY_MS && timeoutFraction === 2
            && LAN_ROOT_WATCH_MAX_DELAY_MS === 2147483647,
            JSON.stringify({huge, overflow, negative, nan, timeoutHuge, timeoutFraction}));
    } catch (e: any) {
        record("timer_delay_clamped_and_invalid_fallback", false, String(e?.stack || e));
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.593 共享根监听事件聚合与最长等待（参考 Syncthing watchaggregator，跨端纯逻辑）。 */
export async function lanSyncRootWatchAggregator0593ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, detail});
    };
    try {
        const delayDefault = resolveLanRootWatchDelayMs(undefined);
        const delayConfigured = resolveLanRootWatchDelayMs({watcherDelaySec: 3.5});
        const delayZero = resolveLanRootWatchDelayMs({watcherDelaySec: 0});
        const delayInvalid = resolveLanRootWatchDelayMs({watcherDelaySec: -1});
        const timeoutDefault = resolveLanWatcherTimeoutMs(undefined, 1.2);
        const timeoutConfigured = resolveLanWatcherTimeoutMs({fsWatcherTimeoutSec: undefined}, 3.5);
        const timeoutExplicit = resolveLanWatcherTimeoutMs({fsWatcherTimeoutSec: 5}, 1.2);
        const timeoutClamped = resolveLanWatcherTimeoutMs({fsWatcherTimeoutSec: 1}, 3.5);
        const timeoutLong = resolveLanWatcherTimeoutMs({fsWatcherTimeoutSec: undefined}, 90);
        record("default_delay_and_timeout_formula",
            delayDefault === 1200 && delayConfigured === 3500 && delayZero === 0 && delayInvalid === 1200
            && timeoutDefault === 7200 && timeoutConfigured === 21000 && timeoutExplicit === 5000
            && timeoutClamped === 3500 && timeoutLong === 90000,
            JSON.stringify({delayDefault, delayConfigured, delayZero, delayInvalid, timeoutDefault, timeoutConfigured, timeoutExplicit, timeoutClamped, timeoutLong}));
    } catch (e: any) {
        record("default_delay_and_timeout_formula", false, String(e?.stack || e));
    }
    try {
        const constantsOk = LAN_ROOT_WATCH_MAX_EVENTS === 512 && LAN_ROOT_WATCH_MAX_PER_DIR === 128 && LAN_ROOT_WATCH_DEFAULT_DELAY_MS === 1200;
        record("constants_default_limits", constantsOk, `${LAN_ROOT_WATCH_MAX_EVENTS}/${LAN_ROOT_WATCH_MAX_PER_DIR}/${LAN_ROOT_WATCH_DEFAULT_DELAY_MS}`);
    } catch (e: any) {
        record("constants_default_limits", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator();
        const r1 = ag.add("/dir//a.txt", "change", 100);
        const r2 = ag.add("dir\\a.txt", "remove", 200);
        const s = ag.summary();
        record("aggregator_same_path_merges_mixed",
            r1.updated === false && r2.updated === true && !r2.collapsed
            && s.total === 1 && s.paths.join(",") === "dir/a.txt"
            && s.removes === 1 && s.nonRemoves === 1 && s.firstAt === 100 && s.lastAt === 200,
            JSON.stringify({r1, r2, s}));
    } catch (e: any) {
        record("aggregator_same_path_merges_mixed", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator();
        ag.add("dir", "change", 10);
        const child = ag.add("dir/child.txt", "change", 20);
        const s = ag.summary();
        record("aggregator_ancestor_event_drops_child",
            child.dropped === true && child.path === "dir" && s.total === 1 && s.paths.join(",") === "dir",
            JSON.stringify({child, s}));
    } catch (e: any) {
        record("aggregator_ancestor_event_drops_child", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator({maxTotal: 512, maxPerDir: 3});
        ag.add("dir/a", "change", 1);
        ag.add("dir/b", "change", 2);
        ag.add("dir/c", "change", 3);
        const before = ag.summary();
        const res = ag.add("dir/d", "change", 4);
        const after = ag.summary();
        record("aggregator_per_dir_limit_collapses_root",
            before.collapsed === false && before.total === 3
            && res.collapsed === true && res.reason === "per-dir-limit" && res.path === "."
            && after.collapsed === true && after.total === 1 && after.paths.join(",") === "." && after.collapsedReason === "per-dir-limit",
            JSON.stringify({before, res, after}));
    } catch (e: any) {
        record("aggregator_per_dir_limit_collapses_root", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator({maxTotal: 4, maxPerDir: 128});
        for (let i = 0; i < 4; i++) ag.add(`f${i}.txt`, "change", i + 1);
        const before = ag.summary();
        const res = ag.add("f4.txt", "change", 5);
        const after = ag.summary();
        record("aggregator_total_limit_collapses_root",
            before.collapsed === false && before.total === 4
            && res.collapsed === true && res.reason === "total-limit"
            && after.collapsed === true && after.total === 1 && after.paths.join(",") === "." && after.collapsedReason === "total-limit",
            JSON.stringify({before, res, after}));
    } catch (e: any) {
        record("aggregator_total_limit_collapses_root", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator();
        ag.add("dir/a", "change", 1);
        const rootRes = ag.add(".", "change", 2);
        const afterRoot = ag.summary();
        const dropped = ag.add("x.txt", "change", 3);
        const afterDrop = ag.summary();
        record("aggregator_root_event_immediate_collapse",
            rootRes.collapsed === true && rootRes.reason === "root-event" && rootRes.path === "."
            && afterRoot.total === 1 && afterRoot.paths.join(",") === "." && afterRoot.collapsedReason === "root-event"
            && dropped.dropped === true && dropped.collapsed === true && afterDrop.total === 1 && afterDrop.paths.join(",") === ".",
            JSON.stringify({rootRes, afterRoot, dropped, afterDrop}));
    } catch (e: any) {
        record("aggregator_root_event_immediate_collapse", false, String(e?.stack || e));
    }
    try {
        const ag = createLanRootWatchAggregator();
        ag.add("dir/a", "change", 1);
        ag.reset();
        const reset = ag.summary();
        ag.add("b.txt", "change", 5);
        const fresh = ag.summary();
        record("aggregator_reset_clears_state",
            reset.total === 0 && reset.collapsed === false && reset.paths.length === 0 && reset.firstAt === 0 && reset.lastAt === 0
            && fresh.total === 1 && fresh.paths.join(",") === "b.txt" && fresh.collapsed === false && fresh.firstAt === 5,
            JSON.stringify({reset, fresh}));
    } catch (e: any) {
        record("aggregator_reset_clears_state", false, String(e?.stack || e));
    }
    const createClock = () => {
        let t = 0;
        let seq = 1;
        const timers = new Map<number, {at: number; fn: () => void}>();
        return {
            now: () => t,
            setTimeout: (fn: () => void, ms: number) => {
                const id = seq++;
                timers.set(id, {at: t + Math.max(0, Number(ms) || 0), fn});
                return id;
            },
            clearTimeout: (id: number) => { timers.delete(id); },
            advanceTo: (target: number) => {
                let guard = 0;
                while (guard++ < 1000) {
                    let bestId = 0;
                    let bestAt = Infinity;
                    for (const [id, item] of timers) {
                        const at = item.at;
                        if (at < bestAt || (at === bestAt && (!bestId || id < bestId))) {
                            bestAt = at;
                            bestId = id;
                        }
                    }
                    if (!bestId || bestAt > target) break;
                    const item = timers.get(bestId)!;
                    timers.delete(bestId);
                    t = Math.max(t, bestAt);
                    item.fn();
                }
                if (target > t) t = target;
            },
            pendingCount: () => timers.size,
        };
    };
    try {
        const clock = createClock();
        const fires: LanRootWatchFireInfo[] = [];
        const scheduler = createLanRootWatchScheduler({
            delayMs: 100, timeoutMs: 300,
            now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
            onFire: info => fires.push(info),
        });
        scheduler.record("a.txt", "change");
        clock.advanceTo(80);
        scheduler.record("b.txt", "change");
        clock.advanceTo(179);
        const early = fires.length;
        clock.advanceTo(180);
        const f = fires[0];
        record("scheduler_debounce_resets_and_fires",
            early === 0 && fires.length === 1 && f?.reason === "debounce" && f?.total === 2
            && f?.paths.join(",") === "a.txt,b.txt" && f?.firedAt === 180 && clock.pendingCount() === 0,
            JSON.stringify({early, fires, pending: clock.pendingCount()}));
    } catch (e: any) {
        record("scheduler_debounce_resets_and_fires", false, String(e?.stack || e));
    }
    try {
        const clock = createClock();
        const fires: LanRootWatchFireInfo[] = [];
        const scheduler = createLanRootWatchScheduler({
            delayMs: 100, timeoutMs: 300,
            now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
            onFire: info => fires.push(info),
        });
        for (let i = 0; i < 4; i++) {
            if (i > 0) clock.advanceTo(i * 80);
            scheduler.record(`f${i}.txt`, "change");
        }
        clock.advanceTo(299);
        const early = fires.length;
        clock.advanceTo(300);
        const f = fires[0];
        record("scheduler_timeout_caps_continuous_events",
            early === 0 && fires.length === 1 && f?.reason === "timeout" && f?.total === 4
            && f?.firedAt === 300 && f?.firstEventAt === 0 && f?.paths.length === 4,
            JSON.stringify({early, fires}));
        clock.advanceTo(340);
        scheduler.record("after.txt", "change");
        clock.advanceTo(439);
        const early2 = fires.length;
        clock.advanceTo(440);
        const f2 = fires[1];
        record("scheduler_starts_new_cycle_after_fire",
            early2 === 1 && fires.length === 2 && f2?.reason === "debounce" && f2?.total === 1
            && f2?.paths.join(",") === "after.txt" && f2?.firstEventAt === 340 && f2?.firedAt === 440,
            JSON.stringify({early2, fires}));
    } catch (e: any) {
        record("scheduler_timeout_caps_continuous_events", false, String(e?.stack || e));
        record("scheduler_starts_new_cycle_after_fire", false, String(e?.stack || e));
    }
    try {
        const clock = createClock();
        const fires: LanRootWatchFireInfo[] = [];
        const scheduler = createLanRootWatchScheduler({
            delayMs: 100, timeoutMs: 300,
            now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
            onFire: info => fires.push(info),
        });
        scheduler.record("x.txt", "change");
        clock.advanceTo(50);
        scheduler.cancel();
        clock.advanceTo(1000);
        record("scheduler_cancel_discards_pending",
            fires.length === 0 && clock.pendingCount() === 0,
            JSON.stringify({fires, pending: clock.pendingCount()}));
    } catch (e: any) {
        record("scheduler_cancel_discards_pending", false, String(e?.stack || e));
    }
    try {
        const clock = createClock();
        const fires: LanRootWatchFireInfo[] = [];
        const collapses: LanRootWatchCollapseInfo[] = [];
        const scheduler = createLanRootWatchScheduler({
            delayMs: 100, timeoutMs: 300, maxTotal: 3, maxPerDir: 2,
            now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
            onFire: info => fires.push(info),
            onCollapse: info => collapses.push(info),
        });
        scheduler.record("a.txt", "change");
        scheduler.record("b.txt", "change");
        scheduler.record("c.txt", "change");
        scheduler.record("d.txt", "change");
        scheduler.record("e.txt", "change");
        clock.advanceTo(100);
        const f = fires[0];
        const c = collapses[0];
        record("scheduler_collapse_limit_notifies_once_and_fires",
            collapses.length === 1 && c?.reason === "total-limit" && c?.path === "." && c?.total === 1
            && c?.maxTotal === 3 && c?.maxPerDir === 2
            && fires.length === 1 && f?.collapsed === true && f?.collapsedReason === "total-limit"
            && f?.total === 1 && f?.paths.join(",") === "." && f?.reason === "debounce" && f?.firedAt === 100,
            JSON.stringify({fires, collapses}));
    } catch (e: any) {
        record("scheduler_collapse_limit_notifies_once_and_fires", false, String(e?.stack || e));
    }
    return {skipped: false, integrationSkipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 调试/测试：0.6.594 外部版本命令模板注入防护（参考 Syncthing 97cb72a60 / 733f63592）。 */
export async function lanSyncExternalVersionCommand0594ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail?: string): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail} : {})});
    };
    try {
        const r = validateLanExternalVersionCommand("echo %FOLDER_PATH% %FILE_PATH%");
        record("safe_unquoted_placeholders",
            r.ok && r.args.length === 3 && r.args[0] === "echo" && r.args[1] === "%FOLDER_PATH%" && r.args[2] === "%FILE_PATH%",
            JSON.stringify(r));
    } catch (e: any) {
        record("safe_unquoted_placeholders", false, String(e?.stack || e));
    }
    try {
        const r1 = validateLanExternalVersionCommand(`echo "%FOLDER_PATH%/%FILE_PATH%"`);
        const r2 = validateLanExternalVersionCommand(`echo '%FOLDER_PATH%/%FILE_PATH%'`);
        record("quoted_combined_path_safe",
            r1.ok && r1.args.length === 2 && r1.args[1] === "%FOLDER_PATH%/%FILE_PATH%"
            && r2.ok && r2.args.length === 2 && r2.args[1] === "%FOLDER_PATH%/%FILE_PATH%",
            JSON.stringify({r1, r2}));
    } catch (e: any) {
        record("quoted_combined_path_safe", false, String(e?.stack || e));
    }
    try {
        const r = validateLanExternalVersionCommand(`archive --root %FOLDER_PATH% --file %FILE_PATH% --rel %RELATIVE_PATH% --fs %FOLDER_FILESYSTEM%`);
        const all = r.args.join(" ");
        record("safe_all_placeholder_context_keys",
            r.ok && r.args.length === 9 && ["%FOLDER_PATH%", "%FILE_PATH%", "%RELATIVE_PATH%", "%FOLDER_FILESYSTEM%"].every(k => all.includes(k)),
            JSON.stringify(r));
    } catch (e: any) {
        record("safe_all_placeholder_context_keys", false, String(e?.stack || e));
    }
    const rejectedCases: Array<[string, string]> = [
        ["nested_quote_token_rejected", `echo "'%FOLDER_PATH%/%FILE_PATH%'"`],
        ["sh_c_quoted_placeholder_rejected", `sh -c "echo '%FOLDER_PATH%/%FILE_PATH%'"`],
        ["sh_c_unquoted_placeholder_rejected", `sh -c "echo %FOLDER_PATH%/%FILE_PATH%"`],
        ["quoted_space_combination_rejected", `echo "%FOLDER_PATH% %FILE_PATH%"`],
    ];
    for (const [name, cmd] of rejectedCases) {
        try {
            const r = validateLanExternalVersionCommand(cmd);
            record(name, !r.ok && r.error.includes("不安全") && r.error.includes("占位符"), JSON.stringify({cmd, r}));
        } catch (e: any) {
            record(name, false, String(e?.stack || e));
        }
    }
    try {
        const specials = [";", "|", "&", "$", "\u0060", "<", ">", "!", "#", "*", "?"];
        const results = specials.map(ch => {
            const r = validateLanExternalVersionCommand("archive " + ch + "%FILE_PATH%");
            return {ch, ok: r.ok, error: r.error};
        });
        record("shell_metacharacters_with_placeholder_rejected",
            results.every(x => !x.ok && x.error.includes("不安全")),
            JSON.stringify(results));
    } catch (e: any) {
        record("shell_metacharacters_with_placeholder_rejected", false, String(e?.stack || e));
    }
    try {
        const safeExe = validateLanExternalVersionCommand(`%FOLDER_PATH%/archive.sh %FILE_PATH%`);
        const unsafeExe = validateLanExternalVersionCommand(`"%FOLDER_PATH%/my script.sh" %FILE_PATH%`);
        record("placeholder_in_executable_token_checked",
            safeExe.ok && safeExe.args[0] === "%FOLDER_PATH%/archive.sh"
            && !unsafeExe.ok && unsafeExe.error.includes("不安全"),
            JSON.stringify({safeExe, unsafeExe}));
    } catch (e: any) {
        record("placeholder_in_executable_token_checked", false, String(e?.stack || e));
    }
    try {
        const r = validateLanExternalVersionCommand(`echo "hello;world" --note "a|b"`);
        record("safe_literal_special_without_placeholder",
            r.ok && r.args.length === 4 && r.args[1] === "hello;world" && r.args[2] === "--note" && r.args[3] === "a|b",
            JSON.stringify(r));
    } catch (e: any) {
        record("safe_literal_special_without_placeholder", false, String(e?.stack || e));
    }
    try {
        const emptyPlain = validateLanExternalVersionCommand("");
        const emptySpaces = validateLanExternalVersionCommand("   ");
        const emptyQuoted = validateLanExternalVersionCommand(`""`);
        record("empty_or_blank_command_rejected",
            !emptyPlain.ok && emptyPlain.error.includes("为空")
            && !emptySpaces.ok && emptySpaces.error.includes("为空")
            && !emptyQuoted.ok && emptyQuoted.error.includes("为空"),
            JSON.stringify({emptyPlain, emptySpaces, emptyQuoted}));
    } catch (e: any) {
        record("empty_or_blank_command_rejected", false, String(e?.stack || e));
    }
    try {
        const r = validateLanExternalVersionCommand(`echo "%FILE_PATH%`);
        record("unterminated_quote_rejected",
            !r.ok && r.error.includes("外部版本命令无效") && r.error.includes("引号未闭合"),
            JSON.stringify(r));
    } catch (e: any) {
        record("unterminated_quote_rejected", false, String(e?.stack || e));
    }
    try {
        let msg = "";
        try {
            await runExternalLanVersionCommand(`sh -c "echo %FILE_PATH%"`, "C:/sync", "a.txt");
        } catch (e: any) {
            msg = String(e?.message || e);
        }
        record("runtime_rejects_unsafe_before_spawn", msg.includes("不安全") && msg.includes("%FILE_PATH%"), msg);
    } catch (e: any) {
        record("runtime_rejects_unsafe_before_spawn", false, String(e?.stack || e));
    }
    try {
        let msg = "";
        try {
            await runExternalLanVersionCommand(`""`, "C:/sync", "a.txt");
        } catch (e: any) {
            msg = String(e?.message || e);
        }
        record("runtime_rejects_empty_before_spawn", msg.includes("为空"), msg);
    } catch (e: any) {
        record("runtime_rejects_empty_before_spawn", false, String(e?.stack || e));
    }
    return {skipped: false, integrationSkipped: false, checks, ok: checks.every(c => c.pass)};
}
/** 调试/测试：0.6.631 仅拉取本机改动与远端内容一致时自动并回基线（参考 Syncthing d7df27a36）。 */
export async function lanSyncReceiveOnlyReconcile0631ForTest(plugin: PluginWithConfig): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail: String(detail).slice(0, 500)} : {})});
    };
    const MTIME = 1700000000000;
    const LOCAL_MTIME = MTIME + 5000;
    const HELLO = "aGVsbG8="; // hello
    const WORLD = "d29ybGQ="; // world
    const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v));
    if (!plugin?.config) {
        record("plugin_config_available", false, "plugin.config unavailable");
        return {skipped: true, checks, ok: false};
    }
    const runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const taskId = `__syfe_0631_receive_only_reconcile_${runId}`;
    try {
        await clearSyncBaseline(plugin as any, taskId);
        await clearLanFailedItems(plugin as any, taskId);
        const seeded: Record<string, any> = {
            "same.txt": {size: 5, localMtime: MTIME, remoteSize: 5, remoteMtime: MTIME},
            "diff.txt": {size: 5, localMtime: MTIME, remoteSize: 5, remoteMtime: MTIME},
            "hash.txt": {
                size: 5, localMtime: MTIME, remoteSize: 5, remoteMtime: MTIME,
                localHash: "sha256:old", remoteHash: "sha256:new",
            },
        };
        await seedLanSyncBaselineForTest(plugin as any, taskId, seeded as any);
        const localScan: Record<string, any> = {
            "same.txt": {size: 5, mtimeMs: LOCAL_MTIME},
            "diff.txt": {size: 5, mtimeMs: LOCAL_MTIME},
            "hash.txt": {size: 5, mtimeMs: LOCAL_MTIME, hash: "sha256:new"},
            "new-local.txt": {size: 5, mtimeMs: LOCAL_MTIME},
        };
        const remoteList: Record<string, any> = {
            "same.txt": {size: 5, mtimeMs: MTIME},
            "diff.txt": {size: 5, mtimeMs: MTIME},
            "hash.txt": {size: 5, mtimeMs: MTIME, hash: "sha256:new"},
        };
        const localWrites: string[] = [];
        const remoteWrites: string[] = [];
        const localReads: string[] = [];
        const remoteReads: string[] = [];
        let localRemoves = 0;
        let remoteRemoves = 0;
        const localFs: SyncFs = {
            async scan(_root, allow) {
                const out: Record<string, any> = {};
                for (const [rel, m] of Object.entries(localScan)) {
                    if (!allow || allow(rel)) out[rel] = clone(m);
                }
                return out;
            },
            async read(_root, rel) {
                localReads.push(rel);
                if (rel === "same.txt") return {dataBase64: HELLO, size: 5, mtimeMs: LOCAL_MTIME};
                if (rel === "diff.txt") return {dataBase64: HELLO, size: 5, mtimeMs: LOCAL_MTIME};
                throw new Error(`unexpected local read: ${rel}`);
            },
            async write(_root, rel) { localWrites.push(rel); },
            async stat(_root, rel) { return localScan[rel] ? clone(localScan[rel]) : null; },
            async remove() { localRemoves++; },
        };
        const remote: RemoteFs = {
            async list(_hints, onListInfo) {
                onListInfo?.({scanErrors: [], scanErrorsTruncated: false});
                return clone(remoteList);
            },
            async read(rel) {
                remoteReads.push(rel);
                if (rel === "same.txt") return {dataBase64: HELLO, size: 5, mtimeMs: MTIME};
                if (rel === "diff.txt") return {dataBase64: WORLD, size: 5, mtimeMs: MTIME};
                throw new Error(`unexpected remote read: ${rel}`);
            },
            async write(rel: string) { remoteWrites.push(rel); return {size: 5, mtimeMs: MTIME}; },
            async remove() { remoteRemoves++; },
        };
        const opts = {
            taskId,
            localRoot: "mem://local-0631-receive-only-reconcile",
            localFs,
            remote,
            remoteIdentity: "mem://remote-0631-receive-only-reconcile",
            direction: "pull" as const,
            mirrorDeletes: false,
            rules: {includeRules: "", excludeRules: ""},
        };
        const previewRep = await runThreeWaySync(plugin as any, {...opts, preview: true});
        const baseAfterPreview = await getLanSyncBaselineEntries(plugin as any, taskId);
        const previewPlan = Object.fromEntries((previewRep.plan || []).map((p: any) => [String(p.path || ""), p]));
        record("preview_reconciles_visibly_without_persisting_baseline",
            (previewRep.localChanges || []).length === 1
            && (previewRep.localChanges || []).includes("diff.txt")
            && !(previewRep.localChanges || []).includes("same.txt")
            && !(previewRep.localChanges || []).includes("hash.txt")
            && previewPlan["same.txt"]?.kind === "skip"
            && /内容一致/.test(String(previewPlan["same.txt"]?.reason || ""))
            && /内容一致/.test(String(previewPlan["hash.txt"]?.reason || ""))
            && baseAfterPreview["same.txt"]?.localMtime === MTIME
            && baseAfterPreview["hash.txt"]?.localHash === "sha256:old"
            && localWrites.length === 0 && remoteWrites.length === 0 && localRemoves === 0 && remoteRemoves === 0,
            JSON.stringify({
                localChanges: previewRep.localChanges,
                samePlan: previewPlan["same.txt"], hashPlan: previewPlan["hash.txt"],
                baseSame: baseAfterPreview["same.txt"], baseHash: baseAfterPreview["hash.txt"],
            }));

        localReads.length = 0;
        remoteReads.length = 0;
        const rep = await runThreeWaySync(plugin as any, {...opts, preview: false});
        const baseAfter = await getLanSyncBaselineEntries(plugin as any, taskId);
        const planMap = Object.fromEntries((rep.plan || []).map((p: any) => [String(p.path || ""), p]));
        record("same_content_with_changed_local_mtime_reconciled_to_baseline",
            !(rep.localChanges || []).includes("same.txt")
            && planMap["same.txt"]?.kind === "skip"
            && /内容一致/.test(String(planMap["same.txt"]?.reason || ""))
            && baseAfter["same.txt"]?.localMtime === LOCAL_MTIME
            && baseAfter["same.txt"]?.remoteMtime === MTIME
            && baseAfter["same.txt"]?.size === 5
            && baseAfter["same.txt"]?.remoteSize === 5,
            JSON.stringify({localChanges: rep.localChanges, plan: planMap["same.txt"], base: baseAfter["same.txt"]}));
        record("matching_local_and_remote_hash_reconciled_to_baseline",
            !(rep.localChanges || []).includes("hash.txt")
            && /内容一致/.test(String(planMap["hash.txt"]?.reason || ""))
            && baseAfter["hash.txt"]?.localHash === "sha256:new"
            && baseAfter["hash.txt"]?.remoteHash === "sha256:new"
            && baseAfter["hash.txt"]?.localMtime === LOCAL_MTIME
            && baseAfter["hash.txt"]?.remoteMtime === MTIME,
            JSON.stringify({localChanges: rep.localChanges, plan: planMap["hash.txt"], base: baseAfter["hash.txt"]}));
        record("different_content_same_size_remains_protected",
            (rep.localChanges || []).length === 1
            && (rep.localChanges || []).includes("diff.txt")
            && /已保护/.test(String(planMap["diff.txt"]?.reason || ""))
            && baseAfter["diff.txt"]?.localMtime === MTIME,
            JSON.stringify({localChanges: rep.localChanges, plan: planMap["diff.txt"], base: baseAfter["diff.txt"]}));
        record("receive_only_local_addition_still_protected",
            (rep.localAdditions || []).length === 1
            && (rep.localAdditions || []).includes("new-local.txt")
            && !baseAfter["new-local.txt"],
            JSON.stringify({localAdditions: rep.localAdditions, baseNew: baseAfter["new-local.txt"]}));
        record("reconcile_transfers_no_files_and_reads_only_candidates",
            localWrites.length === 0 && remoteWrites.length === 0 && localRemoves === 0 && remoteRemoves === 0
            && localReads.slice().sort().join(",") === "diff.txt,same.txt"
            && remoteReads.slice().sort().join(",") === "diff.txt,same.txt",
            JSON.stringify({localWrites, remoteWrites, localRemoves, remoteRemoves, localReads, remoteReads}));

        const rep2 = await runThreeWaySync(plugin as any, {...opts, preview: false});
        const baseAfter2 = await getLanSyncBaselineEntries(plugin as any, taskId);
        record("second_run_no_longer_reports_reconciled_paths",
            (rep2.localChanges || []).length === 1
            && (rep2.localChanges || []).includes("diff.txt")
            && !(rep2.localChanges || []).includes("same.txt")
            && !(rep2.localChanges || []).includes("hash.txt")
            && baseAfter2["same.txt"]?.localMtime === LOCAL_MTIME
            && baseAfter2["hash.txt"]?.localHash === "sha256:new",
            JSON.stringify({
                localChanges: rep2.localChanges,
                baseSame: baseAfter2["same.txt"], baseHash: baseAfter2["hash.txt"],
            }));
    } catch (e: any) {
        record("reconcile_test_exception", false, String(e?.stack || e));
    } finally {
        try { await clearSyncBaseline(plugin as any, taskId); } catch { /* 忽略清理失败 */ }
        try { await clearLanFailedItems(plugin as any, taskId); } catch { /* 忽略清理失败 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}
