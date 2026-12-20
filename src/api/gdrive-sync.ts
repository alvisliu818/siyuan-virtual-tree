// Google Drive 同步（sync-engine 的 Google Drive 后端）
//
// 复用现有三方引擎：本地文件系统 + Drive RemoteFs + 基线比对。
// 只用 Drive v3 标准 API：files.list / files.get(alt=media) / files.create / files.update /
// files.delete；新建/更新文件走 multipart upload，文件夹按需自动创建。
// 鉴权支持直接粘贴 Access Token，或 Refresh Token + Client ID/Secret 自动续期。
//
// 并入 Momentum driveSync 的 Drive 专属能力：
// - 429 / 5xx 指数退避重试（尊重 Retry-After），Access Token 401 自动刷新重试一次；
// - 上传时写入 appProperties.momentumPath / momentumOrigin，Drive 侧改名/移动后仍按稳定逻辑路径识别；
// - Changes API 游标 + 本地远端快照缓存：无远端变化时跳过整棵目录树扫描；
// - 同步期间在 Drive 目录写 .momentum-drive-sync.lock 远端锁，避免多设备并发覆盖；
// - 冲突策略 keep-both / local-wins / remote-wins / newer-wins（交给通用三方引擎裁决）。
import type {Plugin} from "siyuan";
import {
    base64ToBytes,
    bytesToBase64,
    formatLanSyncReport,
    LanSyncProgress,
    LanSyncReport,
    pickSyncFs,
    RemoteFs,
    runThreeWaySync,
} from "./lan-sync";
import {isMobileFrontend} from "../utils/platform";
import {httpRequest, type HttpResponse} from "./http";
import {
    buildSyncPathStrategy,
    conflictStrategyOf,
    createSyncEngineContentHooks,
    customHeadersOf,
    prepareSyncRemote,
    type SyncConflictStrategy,
    type SyncEngineExtras,
} from "./sync-engine-extras";
import {configureSyncEngineTriggers, stopSyncEngineTriggers} from "./sync-engine-triggers";

type PluginWithConfig = Plugin & {config: any};

export type GdriveConflictStrategy = SyncConflictStrategy;

export interface GdriveSyncTask extends SyncEngineExtras {
    id: string;
    name: string;
    localRoot: string;
    folderId: string;
    accessToken?: string;
    refreshToken?: string;
    clientId?: string;
    clientSecret?: string;
    direction: "both" | "push" | "pull";
    includeRules: string;
    excludeRules: string;
    autoMinutes?: number;
    lastSyncTs?: number;
    /** 两侧都修改时的冲突策略（默认 keep-both，输的一侧仍会留冲突副本） */
    conflictStrategy?: GdriveConflictStrategy;
    /** 可选：测试/企业网关覆盖官方端点（普通用户不用填） */
    apiBase?: string;
    uploadBase?: string;
    tokenUrl?: string;
}

export interface GdriveBrowserEntry {
    id: string;
    name: string;
    /** 稳定逻辑路径（优先 appProperties.momentumPath，否则 Drive 相对路径） */
    path: string;
    mimeType: string;
    size: number;
    modifiedTime: string;
    md5Checksum?: string;
    isGoogleNative: boolean;
    isFolder?: boolean;
}

export const GDRIVE_EXPORT_MIME: Record<string, {mime: string; ext: string}> = {
    "application/vnd.google-apps.document": {mime: "text/markdown", ext: "md"},
    "application/vnd.google-apps.spreadsheet": {mime: "text/csv", ext: "csv"},
    "application/vnd.google-apps.presentation": {mime: "text/plain", ext: "txt"},
    "application/vnd.google-apps.drawing": {mime: "image/png", ext: "png"},
};

const CONFIG_KEY = "gdriveSyncTasks";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_API = "https://www.googleapis.com/drive/v3";
const DEFAULT_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const DEFAULT_TOKEN = "https://oauth2.googleapis.com/token";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,md5Checksum,parents,appProperties";
// Momentum driveSync 对齐：把逻辑路径写进 Drive 的 appProperties，文件在 Drive 侧改名/移动后
// 仍能按稳定逻辑路径识别为同一文件；同时用远端锁文件与 Changes API 游标避免多设备并发/全量扫描。
const MOMENTUM_PATH_KEY = "momentumPath";
const MOMENTUM_ORIGIN_KEY = "momentumOrigin";
const MOMENTUM_MTIME_KEY = "momentumMtime";
export const GDRIVE_LOCK_NAME = ".momentum-drive-sync.lock";
const GDRIVE_LOCK_TTL_MS = 15 * 60 * 1000;
const REMOTE_CACHE_PREFIX = "syfe-gdrive-remote-cache:";
const LOCK_ID_PREFIX = "syfe-gdrive-lock-ids:";
const DEVICE_ID_KEY = "syfe-gdrive-device-id";

export function parseGdriveSyncTasks(raw: string | undefined): GdriveSyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string"
            && typeof t.localRoot === "string"
            && typeof t.folderId === "string") as GdriveSyncTask[];
    } catch {
        return [];
    }
}

export function serializeGdriveSyncTasks(tasks: GdriveSyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveGdriveSyncTasks(plugin: PluginWithConfig, tasks: GdriveSyncTask[]): Promise<void> {
    plugin.config[CONFIG_KEY] = serializeGdriveSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
}

function trimBase(value: string | undefined): string {
    return String(value || "").trim().replace(/\/+$/, "");
}

function formEncode(obj: Record<string, string>): string {
    return Object.entries(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

function escapeQuery(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function parentQuery(folderId: string): string {
    return `'${escapeQuery(folderId)}' in parents and trashed=false`;
}

function basename(rel: string): string {
    const parts = rel.split("/");
    return parts[parts.length - 1] || rel;
}

function parentDirs(rel: string): string[] {
    const parts = rel.split("/");
    parts.pop();
    return parts.filter(Boolean);
}

function normalizeLogical(value: unknown): string {
    return String(value || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function decodeJson(res: HttpResponse): any {
    const text = new TextDecoder().decode(new Uint8Array(res.bytes));
    try {
        return JSON.parse(text);
    } catch {
        return {};
    }
}

function textOf(res: HttpResponse): string {
    return new TextDecoder().decode(new Uint8Array(res.bytes));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function retryAfterMs(headers?: Record<string, string>): number {
    const raw = headers?.["retry-after"];
    if (!raw) return 0;
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return Math.min(num * 1000, 30_000);
    const at = Date.parse(raw);
    if (Number.isFinite(at) && at > Date.now()) return Math.min(at - Date.now(), 30_000);
    return 0;
}

/** 429 / 5xx 指数退避重试，尊重 Retry-After；网络异常也重试。 */
async function withHttpRetry(url: string, init: any, label: string, maxAttempts = 4): Promise<HttpResponse> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let res: HttpResponse;
        try {
            res = await httpRequest(url, init);
        } catch (e) {
            lastErr = e;
            if (attempt < maxAttempts - 1) {
                await sleep(Math.min(500 * 2 ** attempt, 8000));
                continue;
            }
            throw e;
        }
        if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts - 1) {
            const wait = retryAfterMs(res.headers) || Math.min(1000 * 2 ** attempt, 16000);
            await sleep(wait);
            continue;
        }
        return res;
    }
    throw lastErr instanceof Error ? lastErr : new Error(`${label} 请求失败`);
}

function getDeviceId(): string {
    try {
        let id = localStorage.getItem(DEVICE_ID_KEY) || "";
        if (!id) {
            id = "web-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
            localStorage.setItem(DEVICE_ID_KEY, id);
        }
        return id;
    } catch {
        return "web-unknown";
    }
}

function readLockIds(taskId: string): Set<string> {
    try {
        const raw = localStorage.getItem(LOCK_ID_PREFIX + taskId);
        const arr = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
    } catch {
        return new Set();
    }
}

function rememberLockId(taskId: string, id: string): void {
    if (!id) return;
    try {
        const ids = readLockIds(taskId);
        ids.add(id);
        localStorage.setItem(LOCK_ID_PREFIX + taskId, JSON.stringify([...ids].slice(-30)));
    } catch {
        // ignore
    }
}

interface DriveItem {
    id: string;
    name: string;
    mimeType?: string;
    size?: string;
    modifiedTime?: string;
    md5Checksum?: string;
    parents?: string[];
    trashed?: boolean;
    appProperties?: Record<string, string>;
}

interface DriveChange {
    fileId?: string;
    removed?: boolean;
    file?: DriveItem;
}

interface CachedMeta {
    id: string;
    size: number;
    mtimeMs: number;
    hash?: string;
}

interface RemoteCacheRecord {
    folderId: string;
    cursor: string;
    snapshot: Record<string, CachedMeta>;
}

function loadRemoteCache(taskId: string, folderId: string): RemoteCacheRecord | null {
    try {
        const raw = localStorage.getItem(REMOTE_CACHE_PREFIX + taskId);
        if (!raw) return null;
        const rec = JSON.parse(raw);
        if (!rec || typeof rec !== "object" || rec.folderId !== folderId || typeof rec.cursor !== "string" || !rec.snapshot || typeof rec.snapshot !== "object") {
            return null;
        }
        const snapshot: Record<string, CachedMeta> = {};
        for (const [rel, m] of Object.entries(rec.snapshot as Record<string, any>)) {
            if (!rel || !m || typeof m.id !== "string") continue;
            snapshot[rel] = {
                id: m.id,
                size: Number(m.size) || 0,
                mtimeMs: Number(m.mtimeMs) || 0,
                ...(m.hash ? {hash: String(m.hash)} : {}),
            };
        }
        return {folderId, cursor: rec.cursor, snapshot};
    } catch {
        return null;
    }
}

function saveRemoteCache(taskId: string, rec: RemoteCacheRecord): void {
    try {
        localStorage.setItem(REMOTE_CACHE_PREFIX + taskId, JSON.stringify(rec));
    } catch {
        // 缓存只是快路径优化，写不下时下次走全量扫描即可
    }
}

function metaFromItem(item: DriveItem): CachedMeta {
    const size = Number(item.size) || 0;
    const storedMtime = Number(item.appProperties?.[MOMENTUM_MTIME_KEY]);
    const mtime = Number.isFinite(storedMtime) && storedMtime > 0
        ? storedMtime
        : Date.parse(item.modifiedTime || "");
    return {
        id: item.id,
        size,
        mtimeMs: Number.isFinite(mtime) ? mtime : Date.now(),
        ...(item.md5Checksum ? {hash: `gdrive:${item.md5Checksum}`} : {}),
    };
}

interface GdriveRemoteFs extends RemoteFs {
    acquireRemoteLock(deviceId: string): Promise<{ok: boolean; holder?: string}>;
    releaseRemoteLock(deviceId: string): Promise<void>;
    browserTree(): Promise<GdriveBrowserEntry[]>;
    browserFolders(parentId?: string): Promise<GdriveBrowserEntry[]>;
    browserCreateFolder(name: string, parentId?: string): Promise<GdriveBrowserEntry>;
    browserDownload(entry: GdriveBrowserEntry): Promise<{bytes: Uint8Array; ext: string}>;
    browserUpload(rel: string, dataBase64: string, existingId?: string): Promise<GdriveBrowserEntry>;
}

function gdriveRemoteFs(task: GdriveSyncTask): GdriveRemoteFs {
    const API = trimBase(task.apiBase) || DEFAULT_API;
    const UPLOAD = trimBase(task.uploadBase) || DEFAULT_UPLOAD;
    const TOKEN = trimBase(task.tokenUrl) || DEFAULT_TOKEN;
    const rootId = (task.folderId || "root").trim() || "root";
    const deviceId = getDeviceId();
    const metaByRel = new Map<string, CachedMeta>();
    const folderByRel = new Map<string, string>([["", rootId]]);
    let token = task.accessToken?.trim() || "";
    let expiresAt = 0;

    const refresh = async (): Promise<string> => {
        if (!task.refreshToken || !task.clientId || !task.clientSecret) {
            if (token) return token;
            throw new Error("Google Drive 未配置 Access Token");
        }
        const res = await withHttpRetry(TOKEN, {
            method: "POST",
            headers: {"Content-Type": "application/x-www-form-urlencoded"},
            body: formEncode({
                grant_type: "refresh_token",
                refresh_token: task.refreshToken,
                client_id: task.clientId,
                client_secret: task.clientSecret,
            }),
        }, "Google Drive 刷新令牌");
        const json = decodeJson(res);
        if (res.status >= 400 || !json.access_token) {
            throw new Error(`Google Drive 刷新令牌失败（HTTP ${res.status}）: ${json.error_description || json.error || textOf(res).slice(0, 200)}`);
        }
        token = String(json.access_token);
        const ttl = Number(json.expires_in) || 0;
        expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : 0;
        return token;
    };

    const authToken = async (): Promise<string> => {
        if (token && (!expiresAt || expiresAt - Date.now() > 60_000)) return token;
        return await refresh();
    };

    const requestAuth = async (
        url: string,
        init: {method?: string; headers?: Record<string, string>; body?: any},
        label: string,
    ): Promise<HttpResponse> => {
        const send = async (): Promise<HttpResponse> => {
            const bearer = await authToken();
            return await withHttpRetry(url, {
                ...init,
                headers: {...customHeadersOf(task), ...(init.headers || {}), Authorization: `Bearer ${bearer}`},
            }, label);
        };
        let res = await send();
        if (res.status === 401 && task.refreshToken && task.clientId && task.clientSecret) {
            token = "";
            expiresAt = 0;
            try {
                res = await send();
            } catch {
                // 保留原始 401 响应交给上层报错
            }
        }
        return res;
    };

    const api = async (
        path: string,
        method = "GET",
        body?: Record<string, unknown>,
    ): Promise<{status: number; json: any; text: string}> => {
        const res = await requestAuth(`${API}${path}`, {
            method,
            headers: body ? {"Content-Type": "application/json"} : undefined,
            body: body ? JSON.stringify(body) : null,
        }, `Google Drive ${method} ${path}`);
        const text = textOf(res);
        let json: any = {};
        try {
            json = JSON.parse(text);
        } catch {
            // fallthrough
        }
        if (res.status === 401) throw new Error("Google Drive 认证失败（HTTP 401），请更新 Access Token");
        return {status: res.status, json, text};
    };

    const listChildren = async (parentId: string): Promise<DriveItem[]> => {
        const out: DriveItem[] = [];
        let pageToken = "";
        for (let page = 0; page < 1000; page++) {
            const params = new URLSearchParams();
            params.set("q", parentQuery(parentId));
            params.set("pageSize", "1000");
            params.set("fields", `nextPageToken,files(${FILE_FIELDS})`);
            if (pageToken) params.set("pageToken", pageToken);
            const res = await api(`/files?${params.toString()}`);
            if (res.status >= 400) {
                throw new Error(`Google Drive 列举失败（HTTP ${res.status}）: ${res.json?.error?.message || res.text.slice(0, 200)}`);
            }
            for (const item of (res.json?.files || []) as DriveItem[]) out.push(item);
            pageToken = String(res.json?.nextPageToken || "");
            if (!pageToken) break;
        }
        return out;
    };

    const findChild = async (parentId: string, name: string, folder: boolean): Promise<DriveItem | null> => {
        const mime = folder ? FOLDER_MIME : undefined;
        const q = `${parentQuery(parentId)} and name='${escapeQuery(name)}'` + (mime ? ` and mimeType='${mime}'` : "");
        const params = new URLSearchParams();
        params.set("q", q);
        params.set("pageSize", "10");
        params.set("fields", `files(${FILE_FIELDS})`);
        const res = await api(`/files?${params.toString()}`);
        if (res.status >= 400) return null;
        return (res.json?.files?.[0] as DriveItem) || null;
    };

    const getStartPageToken = async (): Promise<string> => {
        const res = await api("/changes/startPageToken");
        if (res.status >= 400) {
            throw new Error(`Google Drive changes.getStartPageToken 失败（HTTP ${res.status}）: ${res.json?.error?.message || res.text.slice(0, 200)}`);
        }
        return String(res.json?.startPageToken || "");
    };

    const listChanges = async (pageToken: string): Promise<{changes: DriveChange[]; newStartPageToken: string; invalid?: boolean}> => {
        const changes: DriveChange[] = [];
        let cursor = pageToken;
        for (let page = 0; page < 1000; page++) {
            const params = new URLSearchParams();
            params.set("pageToken", cursor);
            params.set("spaces", "drive");
            params.set("includeRemoved", "true");
            params.set("restrictToMyDrive", "false");
            params.set("pageSize", "1000");
            params.set("fields", `newStartPageToken,nextPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`);
            const res = await api(`/changes?${params.toString()}`);
            // 400/404/410 一律视为游标过期：本轮退回全量扫描并重新播种游标
            if (res.status === 400 || res.status === 404 || res.status === 410) {
                return {changes, newStartPageToken: "", invalid: true};
            }
            if (res.status >= 400) {
                throw new Error(`Google Drive changes.list 失败（HTTP ${res.status}）: ${res.json?.error?.message || res.text.slice(0, 200)}`);
            }
            if (Array.isArray(res.json?.changes)) changes.push(...res.json.changes as DriveChange[]);
            if (res.json?.nextPageToken) {
                cursor = String(res.json.nextPageToken);
                continue;
            }
            return {changes, newStartPageToken: String(res.json?.newStartPageToken || cursor)};
        }
        return {changes, newStartPageToken: cursor};
    };

    const ensureParent = async (rel: string): Promise<string> => {
        const dirs = parentDirs(rel);
        let parentId = rootId;
        let prefix = "";
        for (const name of dirs) {
            prefix = prefix ? `${prefix}/${name}` : name;
            const cached = folderByRel.get(prefix);
            if (cached) {
                parentId = cached;
                continue;
            }
            const found = await findChild(parentId, name, true);
            if (found) {
                parentId = found.id;
            } else {
                const created = await api("/files", "POST", {
                    name,
                    mimeType: FOLDER_MIME,
                    parents: [parentId],
                });
                if (created.status >= 400 || !created.json?.id) {
                    throw new Error(`Google Drive 无法创建目录 ${prefix}（HTTP ${created.status}）`);
                }
                parentId = String(created.json.id);
            }
            folderByRel.set(prefix, parentId);
        }
        return parentId;
    };

    const walk = async (folderId: string, prefix: string): Promise<void> => {
        const children = await listChildren(folderId);
        for (const item of children) {
            if (item.name === GDRIVE_LOCK_NAME) continue; // 远端锁文件不参与同步
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.mimeType === FOLDER_MIME) {
                folderByRel.set(rel, item.id);
                await walk(item.id, rel);
                continue;
            }
            if ((item.mimeType || "").startsWith("application/vnd.google-apps.")) continue;
            if (item.trashed) continue;
            // appProperties.momentumPath 是稳定逻辑路径：Drive 侧改名/移动后仍映射回原路径，避免重复文件
            const logical = normalizeLogical(item.appProperties?.[MOMENTUM_PATH_KEY]) || rel;
            const meta = metaFromItem(item);
            const existing = metaByRel.get(logical);
            if (!existing || meta.mtimeMs >= existing.mtimeMs) metaByRel.set(logical, meta);
        }
    };

    const publicSnapshot = (): Record<string, {size: number; mtimeMs: number; hash?: string}> => {
        const out: Record<string, {size: number; mtimeMs: number; hash?: string}> = {};
        for (const [rel, meta] of metaByRel) {
            out[rel] = {
                size: meta.size,
                mtimeMs: meta.mtimeMs,
                ...(meta.hash ? {hash: meta.hash} : {}),
            };
        }
        return out;
    };

    const uploadFile = async (
        rel: string,
        parentId: string,
        existing: CachedMeta | undefined,
        bytes: Uint8Array,
        track = true,
        mtimeMs?: number,
    ): Promise<CachedMeta> => {
        const boundary = `----syfe${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const metadata = JSON.stringify({
            name: basename(rel),
            ...(existing ? {} : {parents: [parentId]}),
            appProperties: {
                [MOMENTUM_PATH_KEY]: rel,
                [MOMENTUM_ORIGIN_KEY]: deviceId,
                ...(Number.isFinite(mtimeMs) && (mtimeMs as number) > 0
                    ? {[MOMENTUM_MTIME_KEY]: String(Math.floor(mtimeMs as number))}
                    : {}),
            },
        });
        const chunks: Uint8Array[] = [
            new TextEncoder().encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
            bytes,
            new TextEncoder().encode(`\r\n--${boundary}--\r\n`),
        ];
        const total = chunks.reduce((n, c) => n + c.byteLength, 0);
        const body = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            body.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const url = `${UPLOAD}/files${existing ? "/" + encodeURIComponent(existing.id) : ""}` +
            `?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`;
        const res = await requestAuth(url, {
            method: existing ? "PATCH" : "POST",
            headers: {"Content-Type": `multipart/related; boundary=${boundary}`},
            body,
        }, `Google Drive 写入 ${rel}`);
        const json = decodeJson(res);
        if (res.status >= 400 || !json.id) {
            throw new Error(`Google Drive 写入失败 ${rel}（HTTP ${res.status}）: ${json.error?.message || textOf(res).slice(0, 200)}`);
        }
        const out = metaFromItem(json as DriveItem);
        if (track) metaByRel.set(rel, out);
        return out;
    };

    const downloadItem = async (id: string, label: string): Promise<HttpResponse> => {
        return await requestAuth(`${API}/files/${encodeURIComponent(id)}?alt=media`, {}, label);
    };

    const findLock = async (): Promise<DriveItem | null> => {
        const params = new URLSearchParams();
        params.set("q", `${parentQuery(rootId)} and name='${escapeQuery(GDRIVE_LOCK_NAME)}'`);
        params.set("pageSize", "10");
        params.set("fields", `files(${FILE_FIELDS})`);
        const res = await api(`/files?${params.toString()}`);
        if (res.status >= 400) return null;
        return (res.json?.files?.[0] as DriveItem) || null;
    };

    const browserEntryOf = (item: DriveItem, path: string, folder = false): GdriveBrowserEntry => {
        const mime = String(item.mimeType || "");
        return {
            id: item.id,
            name: item.name,
            path,
            mimeType: mime,
            size: Number(item.size) || 0,
            modifiedTime: String(item.modifiedTime || ""),
            ...(item.md5Checksum ? {md5Checksum: item.md5Checksum} : {}),
            isGoogleNative: mime.startsWith("application/vnd.google-apps.") && mime !== FOLDER_MIME,
            ...(folder ? {isFolder: true} : {}),
        };
    };

    const browserWalk = async (folderId: string, prefix: string, out: Map<string, GdriveBrowserEntry>): Promise<void> => {
        const children = await listChildren(folderId);
        for (const item of children) {
            if (item.trashed || item.name === GDRIVE_LOCK_NAME) continue;
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.mimeType === FOLDER_MIME) {
                await browserWalk(item.id, rel, out);
                continue;
            }
            const logical = normalizeLogical(item.appProperties?.[MOMENTUM_PATH_KEY]) || rel;
            const entry = browserEntryOf(item, logical);
            const existing = out.get(logical);
            if (!existing || Date.parse(entry.modifiedTime || "") >= Date.parse(existing.modifiedTime || "")) {
                out.set(logical, entry);
            }
        }
    };

    return {
        async browserTree() {
            const out = new Map<string, GdriveBrowserEntry>();
            await browserWalk(rootId, "", out);
            return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
        },
        async browserFolders(parentId?: string) {
            const pid = (parentId || "").trim() || rootId;
            const children = await listChildren(pid);
            return children
                .filter((item) => item.mimeType === FOLDER_MIME && !item.trashed && item.name !== GDRIVE_LOCK_NAME)
                .map((item) => browserEntryOf(item, item.name, true))
                .sort((a, b) => a.name.localeCompare(b.name));
        },
        async browserCreateFolder(name: string, parentId?: string) {
            const clean = name.trim();
            if (!clean) throw new Error("文件夹名不能为空");
            const pid = (parentId || "").trim() || rootId;
            const res = await api("/files", "POST", {
                name: clean,
                mimeType: FOLDER_MIME,
                parents: [pid],
            });
            if (res.status >= 400 || !res.json?.id) {
                throw new Error(`Google Drive 创建文件夹失败（HTTP ${res.status}）: ${res.json?.error?.message || res.text.slice(0, 200)}`);
            }
            const item = {id: String(res.json.id), name: clean, mimeType: FOLDER_MIME, modifiedTime: res.json.modifiedTime} as DriveItem;
            return browserEntryOf(item, clean, true);
        },
        async browserDownload(entry: GdriveBrowserEntry) {
            if (entry.isGoogleNative) {
                const exp = GDRIVE_EXPORT_MIME[entry.mimeType];
                if (!exp) {
                    throw new Error(`暂不支持导出该 Google 文档类型（${entry.mimeType || "未知"}）`);
                }
                const res = await requestAuth(
                    `${API}/files/${encodeURIComponent(entry.id)}/export?mimeType=${encodeURIComponent(exp.mime)}`,
                    {},
                    `Google Drive 导出 ${entry.name}`,
                );
                if (res.status >= 400) {
                    throw new Error(`Google Drive 导出失败 ${entry.name}（HTTP ${res.status}）: ${textOf(res).slice(0, 200)}`);
                }
                return {bytes: new Uint8Array(res.bytes), ext: exp.ext};
            }
            const res = await downloadItem(entry.id, `Google Drive 下载 ${entry.name}`);
            if (res.status >= 400) {
                throw new Error(`Google Drive 下载失败 ${entry.name}（HTTP ${res.status}）`);
            }
            const idx = entry.name.lastIndexOf(".");
            return {bytes: new Uint8Array(res.bytes), ext: idx > 0 ? entry.name.slice(idx + 1) : ""};
        },
        async browserUpload(rel: string, dataBase64: string, existingId?: string) {
            const bytes = base64ToBytes(dataBase64);
            const parentId = await ensureParent(rel);
            let existing = existingId ? {id: existingId, size: 0, mtimeMs: 0} : metaByRel.get(rel);
            if (!existing) {
                const found = await findChild(parentId, basename(rel), false);
                if (found) existing = metaFromItem(found);
            }
            const saved = await uploadFile(rel, parentId, existing, bytes, true);
            return {
                id: saved.id,
                name: basename(rel),
                path: rel,
                mimeType: "application/octet-stream",
                size: saved.size,
                modifiedTime: new Date(saved.mtimeMs).toISOString(),
                isGoogleNative: false,
            };
        },
        async list() {
            metaByRel.clear();
            folderByRel.clear();
            folderByRel.set("", rootId);
            const cached = loadRemoteCache(task.id, rootId);
            let chainedCursor = "";
            if (cached && cached.cursor) {
                try {
                    const ch = await listChanges(cached.cursor);
                    if (!ch.invalid) {
                        chainedCursor = ch.newStartPageToken || "";
                        const lockIds = readLockIds(task.id);
                        const relevant = ch.changes.filter((c) =>
                            c.file?.name !== GDRIVE_LOCK_NAME && !(c.fileId && lockIds.has(c.fileId)));
                        if (relevant.length === 0) {
                            for (const [rel, meta] of Object.entries(cached.snapshot)) metaByRel.set(rel, {...meta});
                            // 游标前移：即使一直走快路径，下次也从最新 token 继续查变化
                            saveRemoteCache(task.id, {
                                folderId: rootId,
                                cursor: chainedCursor || cached.cursor,
                                snapshot: cached.snapshot,
                            });
                            return publicSnapshot();
                        }
                    }
                } catch {
                    // Changes 检查失败时退回全量扫描，不影响同步本身
                }
            }
            await walk(rootId, "");
            let cursor = chainedCursor;
            if (!cursor) {
                try {
                    cursor = await getStartPageToken();
                } catch {
                    cursor = "";
                }
            }
            if (cursor) {
                saveRemoteCache(task.id, {
                    folderId: rootId,
                    cursor,
                    snapshot: Object.fromEntries(metaByRel),
                });
            }
            return publicSnapshot();
        },
        async read(rel) {
            const meta = metaByRel.get(rel);
            if (!meta) throw new Error(`Google Drive 未找到文件 ${rel}（请先刷新目录）`);
            const res = await downloadItem(meta.id, `Google Drive 读取 ${rel}`);
            if (res.status >= 400) {
                throw new Error(`Google Drive 读取失败 ${rel}（HTTP ${res.status}）`);
            }
            return {
                dataBase64: bytesToBase64(new Uint8Array(res.bytes)),
                size: res.bytes.byteLength,
                mtimeMs: meta.mtimeMs,
                ...(meta.hash ? {hash: meta.hash} : {}),
            };
        },
        async write(rel, dataBase64, mtimeMs) {
            const bytes = base64ToBytes(dataBase64);
            const parentId = await ensureParent(rel);
            let existing = metaByRel.get(rel);
            if (!existing) {
                const found = await findChild(parentId, basename(rel), false);
                if (found) existing = metaFromItem(found);
            }
            return await uploadFile(rel, parentId, existing, bytes, true, mtimeMs);
        },
        async remove(rel) {
            const meta = metaByRel.get(rel);
            if (!meta) return;
            const res = await api(`/files/${encodeURIComponent(meta.id)}`, "DELETE");
            if (res.status >= 400 && res.status !== 404) {
                throw new Error(`Google Drive 删除失败 ${rel}（HTTP ${res.status}）`);
            }
            metaByRel.delete(rel);
        },
        async acquireRemoteLock(lockDeviceId: string) {
            const lock = await findLock();
            if (lock) {
                try {
                    const res = await downloadItem(lock.id, "Google Drive 读取锁");
                    if (res.status < 400) {
                        const data = decodeJson(res);
                        const holder = String(data?.deviceId || "");
                        const ts = Number(data?.ts) || 0;
                        if (holder && holder !== lockDeviceId && ts && Date.now() - ts < GDRIVE_LOCK_TTL_MS) {
                            return {ok: false, holder};
                        }
                    }
                } catch {
                    // 锁损坏或读不到内容时按过期处理，允许接管
                }
                const saved = await uploadFile(
                    GDRIVE_LOCK_NAME,
                    rootId,
                    metaFromItem(lock),
                    new TextEncoder().encode(JSON.stringify({deviceId: lockDeviceId, ts: Date.now()})),
                    false,
                );
                rememberLockId(task.id, saved.id);
                return {ok: true};
            }
            const saved = await uploadFile(
                GDRIVE_LOCK_NAME,
                rootId,
                undefined,
                new TextEncoder().encode(JSON.stringify({deviceId: lockDeviceId, ts: Date.now()})),
                false,
            );
            rememberLockId(task.id, saved.id);
            return {ok: true};
        },
        async releaseRemoteLock(lockDeviceId: string) {
            try {
                const lock = await findLock();
                if (!lock) return;
                let holder = "";
                try {
                    const res = await downloadItem(lock.id, "Google Drive 读取锁");
                    if (res.status < 400) holder = String(decodeJson(res)?.deviceId || "");
                } catch {
                    // ignore
                }
                if (holder && holder !== lockDeviceId) return;
                await api(`/files/${encodeURIComponent(lock.id)}`, "DELETE");
            } catch {
                // 释放锁是 best-effort，失败时等待 TTL 过期
            }
        },
    };
}

// ===== Drive 浏览器 / 文件夹选择器（并入 Momentum driveBrowser + driveFolderPicker） =====

export async function listGdriveBrowserTree(task: GdriveSyncTask): Promise<GdriveBrowserEntry[]> {
    return await gdriveRemoteFs(task).browserTree();
}

export async function listGdriveFolders(task: GdriveSyncTask, parentId?: string): Promise<GdriveBrowserEntry[]> {
    return await gdriveRemoteFs(task).browserFolders(parentId);
}

export async function createGdriveFolder(task: GdriveSyncTask, name: string, parentId?: string): Promise<GdriveBrowserEntry> {
    return await gdriveRemoteFs(task).browserCreateFolder(name, parentId);
}

export async function downloadGdriveBrowserEntry(
    task: GdriveSyncTask,
    entry: GdriveBrowserEntry,
): Promise<{bytes: Uint8Array; ext: string}> {
    return await gdriveRemoteFs(task).browserDownload(entry);
}

export async function uploadGdriveBrowserFile(
    task: GdriveSyncTask,
    rel: string,
    dataBase64: string,
    existingId?: string,
): Promise<GdriveBrowserEntry> {
    return await gdriveRemoteFs(task).browserUpload(rel, dataBase64, existingId);
}

const runningTasks = new Set<string>();

export async function runGdriveSyncTask(
    plugin: PluginWithConfig,
    task: GdriveSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    if (runningTasks.has(task.id)) throw new Error(`任务「${task.name || task.id}」正在同步，请稍候`);
    runningTasks.add(task.id);
    const remote = gdriveRemoteFs(task);
    const deviceId = getDeviceId();
    let lockHeld = false;
    try {
        if (!preview) {
            const lock = await remote.acquireRemoteLock(deviceId);
            if (!lock.ok) {
                throw new Error(`Google Drive 远端锁被另一台设备（${lock.holder || "未知设备"}）持有，请稍后重试`);
            }
            lockHeld = true;
        }
        const {fs, root} = pickSyncFs(task);
        return await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot: root,
            localFs: fs,
            remote: prepareSyncRemote(task, remote),
            direction: task.direction,
            rules: task,
            preview,
            onProgress,
            maxFileBytes: MAX_FILE_BYTES,
            conflictStrategy: conflictStrategyOf(task),
            pathStrategy: buildSyncPathStrategy(task),
            contentHooks: createSyncEngineContentHooks(task),
        });
    } finally {
        if (lockHeld) {
            try {
                await remote.releaseRemoteLock(deviceId);
            } catch {
                // ignore
            }
        }
        runningTasks.delete(task.id);
    }
}

export async function previewGdriveSyncTask(
    plugin: PluginWithConfig,
    task: GdriveSyncTask,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    return await runGdriveSyncTask(plugin, task, true, onProgress);
}

// ===== 自动同步 =====
let autoTimer: ReturnType<typeof setInterval> | null = null;
const lastTry = new Map<string, number>();
const LOCK_PREFIX = "syfe-gdrive-autosync-lock:";
const LOCK_TTL = 15 * 60_000;

function acquireLock(taskId: string): string | null {
    const key = LOCK_PREFIX + taskId;
    const tokenValue = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                if (Number(JSON.parse(raw)?.until) > Date.now()) return null;
            } catch {
                // 坏值按过期处理
            }
        }
        localStorage.setItem(key, JSON.stringify({token: tokenValue, until: Date.now() + LOCK_TTL}));
        return tokenValue;
    } catch {
        return tokenValue;
    }
}

function releaseLock(taskId: string, tokenValue: string): void {
    try {
        const raw = localStorage.getItem(LOCK_PREFIX + taskId);
        if (raw && JSON.parse(raw)?.token === tokenValue) localStorage.removeItem(LOCK_PREFIX + taskId);
    } catch {
        // ignore
    }
}

export function startGdriveAutoSync(plugin: PluginWithConfig): void {
    stopGdriveAutoSync();
    setTimeout(() => void autoTick(plugin), 20_000);
    autoTimer = setInterval(() => void autoTick(plugin), 60_000);
    configureSyncEngineTriggers(plugin, {
        key: "gdrive",
        getTasks: (p) => parseGdriveSyncTasks(p.config?.[CONFIG_KEY]),
        runTask: (p, t) => runGdriveSyncTask(p, t, false),
    });
}

export function stopGdriveAutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
    stopSyncEngineTriggers("gdrive");
}

async function autoTick(plugin: PluginWithConfig): Promise<void> {
    if (isMobileFrontend()) return;
    const tasks = parseGdriveSyncTasks(plugin.config?.[CONFIG_KEY]);
    if (!tasks.length) return;
    const now = Date.now();
    for (const task of tasks) {
        const minutes = Number(task.autoMinutes) || 0;
        if (minutes <= 0 || runningTasks.has(task.id)) continue;
        const last = Math.max(Number(task.lastSyncTs) || 0, lastTry.get(task.id) || 0);
        if (now - last < minutes * 60_000) continue;
        lastTry.set(task.id, now);
        const lock = acquireLock(task.id);
        if (!lock) continue;
        try {
            const report = await runGdriveSyncTask(plugin, task, false);
            const fresh = parseGdriveSyncTasks(plugin.config?.[CONFIG_KEY]);
            const hit = fresh.find((t) => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveGdriveSyncTasks(plugin, fresh);
            }
            console.log("[siyuan-file-editor] Google Drive 自动同步完成:", formatLanSyncReport(report));
        } catch (e) {
            console.error("[siyuan-file-editor] Google Drive 自动同步失败:", task.name || task.id, e);
        } finally {
            releaseLock(task.id, lock);
        }
    }
}