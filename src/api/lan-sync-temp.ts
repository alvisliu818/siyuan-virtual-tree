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
import {isMobileFrontend} from "../utils/platform";
import {isSharedStoragePath, sharedStorageParent} from "../utils/shared-storage-path";
import {decodeBase64} from "../utils/base64";
import {isSharedStorageBridgeAvailable, sharedMkdir, sharedRemove, sharedRename, sharedStat, sharedWriteRange} from "./shared-storage";
import {localHttp} from "./search-service";
import {lanDeviceDisplayName, lanLocalDeviceId, lanLocalIPv4, isLanOrLocalHost} from "./lan-sync-discovery";

export const LAN_TEMP_DEFAULT_DESKTOP_DIR = "Downloads";
export const LAN_TEMP_DEFAULT_MOBILE_DIR = "shared://Download";
export const LAN_TEMP_CHUNK_BYTES = 4 * 1024 * 1024;
export const LAN_TEMP_MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
export const LAN_TEMP_MAX_TOTAL_BYTES = 16 * 1024 * 1024 * 1024;
export const LAN_TEMP_MAX_FILES = 2000;
const TEMP_BODY_LIMIT = 12 * 1024 * 1024;
const TEMP_PENDING_TTL_MS = 10 * 60 * 1000;
const TEMP_STATUS_WAIT_MS = 3 * 60 * 1000;
const TEMP_TERMINAL_HISTORY_MS = 2 * 60 * 60 * 1000;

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
    size: number;
    mtimeMs?: number;
}

export interface LanTempSavedFile {
    rel: string;
    path: string;
    size: number;
}

export interface LanTempTransferView {
    id: string;
    senderId: string;
    senderName: string;
    senderAddress: string;
    message: string;
    files: LanTempFileEntry[];
    totalBytes: number;
    receivedBytes: number;
    createdAt: number;
    updatedAt: number;
    status: LanTempTransferStatus;
    autoAccepted: boolean;
    savedDir: string;
    savedFiles: LanTempSavedFile[];
    error: string;
}

interface LanTempIncomingState extends LanTempTransferView {
    stagingDir: string;
    fileWritten: number[];
    doneFiles: boolean[];
}

export interface LanTempConnection {
    baseUrl: string;
    token: string;
}

export interface LanTempSendProgress {
    stage: "scanning" | "waiting" | "uploading" | "done";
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
    totalBytes: number;
}

export interface LanTempSendOptions {
    message?: string;
    signal?: AbortSignal;
    onProgress?: (p: LanTempSendProgress) => void;
    /** 等待对方接受的超时，默认 3 分钟 */
    waitTimeoutMs?: number;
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

/** 默认接收目录：电脑端系统下载目录，移动端共享目录的下载目录（shared://Download）。 */
export function defaultLanTempReceiveDir(): string {
    if (isMobileFrontend()) return LAN_TEMP_DEFAULT_MOBILE_DIR;
    const req = getNativeRequire();
    if (req) {
        try {
            const electron = req("electron");
            const downloads = electron?.app?.getPath?.("downloads");
            if (downloads) return String(downloads);
        } catch { /* 回退到 os.homedir()/Downloads */ }
        try {
            const os = req("os");
            const pathMod = req("path");
            const home = String(os?.homedir?.() || "");
            if (home) return pathMod.join(home, LAN_TEMP_DEFAULT_DESKTOP_DIR);
        } catch { /* 回退到工作空间 */ }
    }
    const ws = getWorkspacePath();
    if (ws) return (ws.replace(/[\\/]+$/, "") + "/Downloads");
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
    return abs;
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
    const ip = lanLocalIPv4()[0] || "";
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

function cleanTempRel(input: string): string {
    let rel = String(input || "").replace(/\\/g, "/").trim();
    rel = rel.replace(/^\/+/, "");
    while (rel.startsWith("./")) rel = rel.slice(2);
    if (!rel || rel.length > 1024) throw new Error("文件名无效");
    const parts = rel.split("/");
    for (const p of parts) {
        if (!p || p === "." || p === "..") throw new Error(`路径非法: ${rel}`);
    }
    const safeParts = parts.map(p => p
        .replace(/[<>:"|?*\x00-\x1f]/g, "_")
        .replace(/[. ]+$/g, "")
        .trim());
    if (safeParts.some(p => !p || p === "." || p === "..")) throw new Error(`路径非法: ${rel}`);
    return safeParts.join("/");
}

function dedupeTempRel(rel: string, used: Set<string>): string {
    if (!used.has(rel)) {
        used.add(rel);
        return rel;
    }
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 1; n < 100000; n++) {
        const candidate = `${dir}${stem} (${n})${ext}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    throw new Error("同名文件过多，无法生成副本名");
}

function uniqueDestinationAbs(receiveDir: string, rel: string, fs: any, pathMod: any): {abs: string; rel: string} {
    let candidateRel = rel;
    let candidate = pathMod.join(receiveDir, ...candidateRel.split("/"));
    if (!fs.existsSync(candidate)) return {abs: candidate, rel: candidateRel};
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 1; n < 100000; n++) {
        candidateRel = `${dir}${stem} (${n})${ext}`;
        candidate = pathMod.join(receiveDir, ...candidateRel.split("/"));
        if (!fs.existsSync(candidate)) return {abs: candidate, rel: candidateRel};
    }
    throw new Error("同名文件过多，无法保存");
}

/**
 * 同名覆盖（参考 Syncthing Android allow overwrite files）：
 * overwrite=true 且目标已存在的是普通文件时沿用原名覆盖；目标是目录或 overwrite=false 时退回 uniqueDestinationAbs 自动改名。
 */
function pickDestinationAbs(receiveDir: string, rel: string, fs: any, pathMod: any, overwrite: boolean): {abs: string; rel: string; overwrite: boolean} {
    const candidate = pathMod.join(receiveDir, ...rel.split("/"));
    if (overwrite) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return {abs: candidate, rel, overwrite: true};
            }
        } catch { /* 无法 stat 时按自动改名处理 */ }
    }
    return {...uniqueDestinationAbs(receiveDir, rel, fs, pathMod), overwrite: false};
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

/** 临时接收保留发送端 mtime（与同步传输一致；失败不影响文件落盘）。 */
function applyTempMtimeAbs(fs: any, abs: string, mtimeMs?: number): void {
    const mt = Number(mtimeMs);
    if (!Number.isFinite(mt) || mt <= 0) return;
    try {
        fs.utimesSync(abs, new Date(mt), new Date(mt));
    } catch { /* 忽略 */ }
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
        senderName: state.senderName,
        senderAddress: state.senderAddress,
        message: state.message,
        files: state.files.map(f => ({...f})),
        totalBytes: state.totalBytes,
        receivedBytes: state.receivedBytes,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        status: state.status,
        autoAccepted: state.autoAccepted,
        savedDir: state.savedDir,
        savedFiles: state.savedFiles.map(f => ({...f})),
        error: state.error,
    };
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
            state.status = "expired";
            state.error = "等待确认超时";
            state.updatedAt = now;
            continue;
        }
        if (isTerminalTempStatus(state.status) && now - state.updatedAt > TEMP_TERMINAL_HISTORY_MS) {
            incomingTransfers.delete(id);
        }
    }
}

function emitTempChanged(plugin: any, id: string, kind: string, state?: LanTempIncomingState): void {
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
    const {fs} = readNodeFs();
    fs.mkdirSync(state.stagingDir, {recursive: true});
    fs.mkdirSync(state.savedDir, {recursive: true});
}

function failTempState(state: LanTempIncomingState, message: string, plugin: any): void {
    state.status = "failed";
    state.error = message;
    state.updatedAt = Date.now();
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

export function acceptLanTempTransfer(plugin: any, id: string): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || state.status !== "pending") return state ? tempView(state) : null;
    try {
        state.savedDir = resolveLanTempReceiveDir(plugin);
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
    state.status = "accepted";
    state.error = "";
    state.updatedAt = Date.now();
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
    removeDirQuiet(state.stagingDir);
    emitTempChanged(plugin, state.id, "rejected", state);
    return tempView(state);
}

export function cancelLanTempTransfer(plugin: any, id: string): LanTempTransferView | null {
    pruneTempIncoming();
    const state = incomingTransfers.get(String(id || ""));
    if (!state || isTerminalTempStatus(state.status)) return state ? tempView(state) : null;
    state.status = "cancelled";
    state.error = "传输已取消";
    state.updatedAt = Date.now();
    removeDirQuiet(state.stagingDir);
    emitTempChanged(plugin, state.id, "cancelled", state);
    return tempView(state);
}

export function clearFinishedLanTempTransfers(): void {
    for (const [id, state] of incomingTransfers) {
        if (isTerminalTempStatus(state.status)) incomingTransfers.delete(id);
    }
}

export function resetLanTempState(): void {
    for (const state of incomingTransfers.values()) removeDirQuiet(state.stagingDir);
    incomingTransfers.clear();
}

export function openLanTempReceiveFolder(pathToShow?: string): Promise<void> {
    return new Promise(resolve => {
        try {
            const req = getNativeRequire();
            if (!req) {
                resolve();
                return;
            }
            const {shell} = req("electron");
            if (pathToShow && shell?.showItemInFolder) {
                shell.showItemInFolder(pathToShow);
                resolve();
                return;
            }
            resolve(shell?.openPath ? shell.openPath(pathToShow || "") : undefined);
        } catch {
            resolve();
        }
    });
}

function readTempBody(req: any): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > TEMP_BODY_LIMIT) {
                reject(new Error("请求体过大"));
                try { req.destroy(); } catch { /* 忽略 */ }
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => {
            try {
                const raw = Buffer.concat(chunks).toString("utf8") || "{}";
                resolve(JSON.parse(raw));
            } catch (e) {
                reject(new Error(`请求体不是有效 JSON: ${(e as Error)?.message || e}`));
            }
        });
        req.on("error", reject);
    });
}

function tempStatusPayload(state: LanTempIncomingState): Record<string, unknown> {
    return {
        id: state.id,
        status: state.status,
        totalBytes: state.totalBytes,
        receivedBytes: state.receivedBytes,
        error: state.error,
        savedCount: state.savedFiles.length,
    };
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
        json(res, 200, {
            ok: true,
            name: lanDeviceDisplayName(plugin),
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            maxTotalBytes: LAN_TEMP_MAX_TOTAL_BYTES,
            maxFiles: LAN_TEMP_MAX_FILES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        });
        return;
    }

    if (pathname === "/api/lan-sync/temp/offer" && method === "POST") {
        let body: any;
        try {
            body = await readTempBody(req);
        } catch (e) {
            json(res, 400, {error: (e as Error)?.message || String(e)});
            return;
        }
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
            totalBytes += size;
            if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) {
                json(res, 413, {error: `文件总量超过上限 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB`});
                return;
            }
            const unique = dedupeTempRel(rel, used);
            files.push({rel: unique, size, mtimeMs: Number(f?.mtimeMs) || Date.now()});
        }
        const receiveDir = resolveLanTempReceiveDir(plugin);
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
        const state: LanTempIncomingState = {
            id,
            senderId: String(body?.senderId || "").slice(0, 120),
            senderName: String(body?.senderName || "局域网设备").slice(0, 120) || "局域网设备",
            senderAddress: remoteAddr,
            message: String(body?.message || "").slice(0, 1000),
            files,
            totalBytes,
            receivedBytes: 0,
            createdAt: now,
            updatedAt: now,
            status: "pending",
            autoAccepted: false,
            savedDir: receiveDir,
            savedFiles: [],
            error: "",
            stagingDir,
            fileWritten: files.map(() => 0),
            doneFiles: files.map(() => false),
        };
        incomingTransfers.set(id, state);
        if (configOf(plugin).lanTempAutoAccept === true) {
            acceptLanTempTransfer(plugin, id);
            state.autoAccepted = state.status === "accepted";
        }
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
            json(res, 400, {error: (e as Error)?.message || String(e)});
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
                await throttleTempBytes(plugin, "recv", chunk.length, undefined, remoteAddr);
                fs.mkdirSync(state.stagingDir, {recursive: true});
                fs.appendFileSync(partAbs, chunk);
            }
            const newSize = currentSize + chunk.length;
            state.fileWritten[index] = newSize;
            state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
            state.updatedAt = Date.now();
            let fileDone = state.doneFiles[index] === true;
            if (newSize === entry.size) {
                state.savedDir = resolveLanTempReceiveDir(plugin);
                fs.mkdirSync(state.savedDir, {recursive: true});
                const dest = pickDestinationAbs(state.savedDir, entry.rel, fs, pathMod, lanTempOverwriteEnabled(plugin));
                fs.mkdirSync(pathMod.dirname(dest.abs), {recursive: true});
                if (entry.size === 0) {
                    if (!fs.existsSync(partAbs)) fs.writeFileSync(partAbs, Buffer.alloc(0));
                }
                moveIntoPlaceAbs(partAbs, dest.abs, dest.overwrite, fs);
                applyTempMtimeAbs(fs, dest.abs, entry.mtimeMs);
                state.savedFiles.push({rel: dest.rel, path: dest.abs, size: entry.size});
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
        } catch {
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
            removeDirQuiet(state.stagingDir);
            emitTempChanged(plugin, state.id, "cancelled", state);
        }
        json(res, 200, tempStatusPayload(state));
        return;
    }

    json(res, 404, {error: "未知临时传送端点"});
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

async function uniqueDestinationShared(receiveDir: string, rel: string): Promise<{vpath: string; rel: string}> {
    const exists = async (candidateRel: string): Promise<boolean> => {
        const st = await sharedStat(tempJoinVPath(receiveDir, candidateRel));
        return !!st;
    };
    if (!(await exists(rel))) return {vpath: tempJoinVPath(receiveDir, rel), rel};
    const slash = rel.lastIndexOf("/");
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 1; n < 100000; n++) {
        const candidateRel = `${dir}${stem} (${n})${ext}`;
        if (!(await exists(candidateRel))) return {vpath: tempJoinVPath(receiveDir, candidateRel), rel: candidateRel};
    }
    throw new Error("同名文件过多，无法保存");
}

/** 移动端共享存储版本的 pickDestinationAbs：目标是普通文件且开启覆盖时沿用原名，目录则自动改名。 */
async function pickDestinationShared(receiveDir: string, rel: string, overwrite: boolean): Promise<{vpath: string; rel: string; overwrite: boolean}> {
    if (overwrite) {
        try {
            const target = tempJoinVPath(receiveDir, rel);
            const st = await sharedStat(target);
            if (st && !st.isDir) return {vpath: target, rel, overwrite: true};
        } catch { /* 无法 stat 时按自动改名处理 */ }
    }
    return {...(await uniqueDestinationShared(receiveDir, rel)), overwrite: false};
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
            maxFileBytes: LAN_TEMP_MAX_FILE_BYTES,
            maxTotalBytes: LAN_TEMP_MAX_TOTAL_BYTES,
            maxFiles: LAN_TEMP_MAX_FILES,
            chunkBytes: LAN_TEMP_CHUNK_BYTES,
        };
    }
    if (!lanTempReceiveEnabled(plugin)) return tempAgentError(403, "本机未开启临时接收");
    if (op === "tempOffer") {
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
            totalBytes += size;
            if (totalBytes > LAN_TEMP_MAX_TOTAL_BYTES) {
                return tempAgentError(413, `文件总量超过上限 ${Math.round(LAN_TEMP_MAX_TOTAL_BYTES / 1024 / 1024 / 1024)}GB`);
            }
            files.push({rel: dedupeTempRel(rel, used), size, mtimeMs: Number(f?.mtimeMs) || Date.now()});
        }
        let receiveDir: string;
        try {
            receiveDir = resolveAgentReceiveDir(plugin);
        } catch (e) {
            return tempAgentError(400, (e as Error)?.message || String(e));
        }
        const now = Date.now();
        const id = "tmp" + now.toString(36) + (++tempSeq).toString(36) + Math.random().toString(36).slice(2, 6);
        const state: LanTempIncomingState = {
            id,
            senderId: String(args?.senderId || "").slice(0, 120),
            senderName: String(args?.senderName || "局域网设备").slice(0, 120) || "局域网设备",
            senderAddress: String(args?.senderAddress || "").slice(0, 120),
            message: String(args?.message || "").slice(0, 1000),
            files,
            totalBytes,
            receivedBytes: 0,
            createdAt: now,
            updatedAt: now,
            status: "pending",
            autoAccepted: false,
            savedDir: receiveDir,
            savedFiles: [],
            error: "",
            stagingDir: tempJoinVPath(receiveDir, ".syfe-temp-" + id),
            fileWritten: files.map(() => 0),
            doneFiles: files.map(() => false),
        };
        incomingTransfers.set(id, state);
        if (configOf(plugin).lanTempAutoAccept === true) {
            acceptLanTempTransfer(plugin, id);
            state.autoAccepted = state.status === "accepted";
        }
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
            }
            const newSize = currentSize + chunk.length;
            state.fileWritten[index] = newSize;
            state.receivedBytes = state.fileWritten.reduce((n, v) => n + Math.max(0, Number(v) || 0), 0);
            state.updatedAt = Date.now();
            let fileDone = state.doneFiles[index] === true;
            if (newSize === entry.size) {
                state.savedDir = resolveAgentReceiveDir(plugin);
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
                state.savedFiles.push({rel: dest.rel, path: dest.vpath, size: entry.size});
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
): Promise<any> {
    const baseUrl = tempNormalizeBase(conn.baseUrl);
    const token = String(conn.token || "").trim();
    if (!token) throw new Error("缺少临时传送令牌（请重新从连接码或附近设备获取）");
    const headers: Record<string, string> = {"x-lansync-temp-token": token};
    let payload: string | null = null;
    if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
    }
    let resp: any;
    try {
        resp = await localHttp(baseUrl + pathQuery, method, headers, payload, timeoutMs);
    } catch (e) {
        throw new Error(`无法连接 ${baseUrl}: ${(e as Error)?.message || e}`);
    }
    const text = new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes));
    let data: any = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch { /* 非 JSON */ }
    if (resp.status < 200 || resp.status >= 300) {
        const err: any = new Error(data?.error || `请求失败: HTTP ${resp.status}`);
        err.status = resp.status;
        err.data = data;
        throw err;
    }
    return data;
}

export async function lanTempPing(conn: LanTempConnection, timeoutMs = 6000): Promise<any> {
    return await tempRequest(conn, "/api/lan-sync/temp/ping", "GET", undefined, timeoutMs);
}

function checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const err = new Error("已取消");
        err.name = "AbortError";
        throw err;
    }
}

function walkTempSendDir(
    fs: any,
    pathMod: any,
    dir: string,
    relPrefix: string,
    out: Array<{rel: string; absPath: string; size: number; mtimeMs: number}>,
    depth: number,
): void {
    if (depth > 32) return;
    let entries: any[];
    try {
        entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch (e) {
        throw new Error(`读取文件夹失败: ${(e as Error)?.message || e}`);
    }
    for (const e of entries) {
        if (e.name.includes(".syfe-temp-") || e.name.includes(".lansync-part-") || e.name.includes(".lansync-upload-")) continue;
        const abs = pathMod.join(dir, e.name);
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (e.isDirectory()) {
            walkTempSendDir(fs, pathMod, abs, rel, out, depth + 1);
        } else if (e.isFile()) {
            const st = fs.statSync(abs);
            out.push({rel, absPath: abs, size: st.size, mtimeMs: st.mtimeMs});
        }
    }
}

function scanTempSendPaths(paths: string[], onProgress?: (p: LanTempSendProgress) => void): Array<{rel: string; absPath: string; size: number; mtimeMs: number}> {
    const {fs, path: pathMod} = readNodeFs();
    const out: Array<{rel: string; absPath: string; size: number; mtimeMs: number}> = [];
    for (const raw of paths) {
        const src = String(raw || "").trim().replace(/[\\/]+$/, "");
        if (!src) continue;
        let st: any;
        try {
            st = fs.statSync(src);
        } catch {
            throw new Error(`本地路径不存在: ${src}`);
        }
        if (st.isDirectory()) {
            const base = pathMod.basename(src);
            walkTempSendDir(fs, pathMod, src, base, out, 0);
        } else if (st.isFile()) {
            out.push({rel: pathMod.basename(src), absPath: src, size: st.size, mtimeMs: st.mtimeMs});
        }
        onProgress?.({stage: "scanning", message: `已扫描 ${out.length} 个文件…`, current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
        if (out.length > LAN_TEMP_MAX_FILES) throw new Error(`文件数超过上限 ${LAN_TEMP_MAX_FILES}`);
    }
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

function readFileChunk(fs: any, absPath: string, offset: number, length: number): Buffer {
    const buf = Buffer.alloc(length);
    if (length === 0) return buf;
    const fd = fs.openSync(absPath, "r");
    try {
        let read = 0;
        while (read < length) {
            const n = fs.readSync(fd, buf, read, length - read, offset + read);
            if (!n) break;
            read += n;
        }
        if (read !== length) throw new Error(`读取文件分片不足: ${absPath}`);
        return buf;
    } finally {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
}

/** 把本地文件/文件夹临时发送给已开启临时接收的对端（无需配对共享根）。 */
export async function lanTempSendPaths(
    conn: LanTempConnection,
    paths: string[],
    opts: LanTempSendOptions = {},
): Promise<LanTempSendResult> {
    const {fs} = readNodeFs();
    const report = (p: LanTempSendProgress): void => {
        try { opts.onProgress?.(p); } catch { /* 忽略 */ }
    };
    const cleanPaths = (Array.isArray(paths) ? paths : []).map(p => String(p || "").trim()).filter(Boolean);
    if (!cleanPaths.length) throw new Error("请先选择要发送的文件或文件夹");
    checkAbort(opts.signal);
    report({stage: "scanning", message: "正在扫描本地文件…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0});
    const scan = scanTempSendPaths(cleanPaths, report);
    const totalBytes = scan.reduce((n, f) => n + f.size, 0);
    checkAbort(opts.signal);
    let offer: any;
    try {
        offer = await tempRequest({
            baseUrl: conn.baseUrl,
            token: conn.token,
        }, "/api/lan-sync/temp/offer", "POST", {
            senderId: lanLocalDeviceId(),
            senderName: lanDeviceDisplayName(),
            message: String(opts.message || "").slice(0, 1000),
            files: scan.map(f => ({rel: f.rel, size: f.size, mtimeMs: f.mtimeMs})),
        }, 20000);
    } catch (e) {
        throw new Error(`发送请求失败: ${(e as Error)?.message || e}`);
    }
    const id = String(offer?.id || "");
    if (!id) throw new Error("对端未返回临时传送编号");
    const files: LanTempFileEntry[] = Array.isArray(offer?.files) ? offer.files : scan.map(f => ({rel: f.rel, size: f.size}));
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
        checkAbort(opts.signal);
        if (Date.now() > waitDeadline) {
            try {
                await tempRequest({baseUrl: conn.baseUrl, token: conn.token}, "/api/lan-sync/temp/cancel", "POST", {id, reason: "等待确认超时"}, 6000);
            } catch { /* 忽略 */ }
            throw new Error("等待对方确认超时，已取消发送");
        }
        await new Promise(r => setTimeout(r, 600));
        checkAbort(opts.signal);
        const st = await tempRequest({baseUrl: conn.baseUrl, token: conn.token}, `/api/lan-sync/temp/status?id=${encodeURIComponent(id)}`, "GET", undefined, 8000);
        status = String(st?.status || "pending");
        if (status === "rejected") throw new Error("对方拒绝了接收");
        if (status === "cancelled") throw new Error("对方已取消接收");
        if (status === "expired") throw new Error("接收请求已过期");
        if (status === "failed") throw new Error(st?.error || "接收方处理失败");
        if (status === "accepted" || status === "receiving") break;
    }
    if (status !== "accepted" && status !== "receiving" && status !== "completed") {
        throw new Error(`对方未接受请求（${status}）`);
    }
    let bytesDone = 0;
    const sentFiles: string[] = [];
    const sentPaths: string[] = [];
    const totalFiles = files.length;
    try {
        for (let i = 0; i < totalFiles; i++) {
            const entry = files[i];
            const local = scan[i];
            if (!local) throw new Error(`找不到本地文件: ${entry.rel}`);
            const size = Number(entry.size) || 0;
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
                let uploadRes = await tempRequest({baseUrl: conn.baseUrl, token: conn.token}, "/api/lan-sync/temp/upload", "POST", {
                    id, index: i, offset: 0, total: 0, data: "",
                }, 60000);
                if (!uploadRes?.done && uploadRes?.error) throw new Error(String(uploadRes.error));
                sentFiles.push(entry.rel);
                sentPaths.push(local.absPath);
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
                const chunk = readFileChunk(fs, local.absPath, offset, length);
                let res: any = null;
                let lastErr: unknown = null;
                let resync = false;
                for (let attempt = 0; attempt < 4; attempt++) {
                    checkAbort(opts.signal);
                    try {
                        res = await tempRequest({baseUrl: conn.baseUrl, token: conn.token}, "/api/lan-sync/temp/upload", "POST", {
                            id,
                            index: i,
                            offset,
                            total: size,
                            data: chunk.toString("base64"),
                        }, 120000);
                        break;
                    } catch (e: any) {
                        lastErr = e;
                        const httpStatus = Number(e?.status) || 0;
                        const expected = Number(e?.data?.expectedOffset);
                        if (httpStatus === 409 && Number.isFinite(expected) && expected >= 0 && expected <= size && expected !== offset) {
                            offset = expected;
                            resync = true;
                            break;
                        }
                        if (httpStatus >= 400 && httpStatus < 500) throw e;
                        if (attempt < 3) await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
                    }
                }
                if (resync) continue;
                if (!res) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || "分片上传失败"));
                offset += length;
                if (res?.done) {
                    bytesDone += size;
                    sentFiles.push(entry.rel);
                    sentPaths.push(local.absPath);
                    break;
                }
                if (offset >= size) {
                    bytesDone += size;
                    sentFiles.push(entry.rel);
                    sentPaths.push(local.absPath);
                }
            }
        }
    } catch (e) {
        checkAbort(opts.signal);
        try {
            await tempRequest({baseUrl: conn.baseUrl, token: conn.token}, "/api/lan-sync/temp/cancel", "POST", {id, reason: "发送失败或已取消"}, 6000);
        } catch { /* 忽略 */ }
        throw e instanceof Error ? e : new Error(String(e));
    }
    report({
        stage: "done",
        message: `已发送 ${sentFiles.length}/${totalFiles} 个文件`,
        current: totalFiles,
        total: totalFiles,
        bytesDone: totalBytes,
        bytesTotal: totalBytes,
        transferId: id,
    });
    return {transferId: id, sentFiles, sentPaths, totalBytes: bytesDone};
}