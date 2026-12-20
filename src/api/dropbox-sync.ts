// Dropbox 同步（sync-engine 的 Dropbox 后端）
//
// 复用 LAN/OneDrive/WebDAV/S3 的三方引擎：本地文件系统 + Dropbox RemoteFs + 基线比对。
// 只用 Dropbox 标准 HTTP API：list_folder / list_folder/continue / download / upload / delete_v2。
// 支持两种凭据：
//   1) 直接粘贴短期 Access Token（Dropbox App Console 可生成）；
//   2) Access Token + Refresh Token + App Key/Secret（自动续期，长期使用推荐）。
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
import {httpRequest} from "./http";
import {
    buildSyncPathStrategy,
    conflictStrategyOf,
    createSyncEngineContentHooks,
    customHeadersOf,
    prepareSyncRemote,
    type SyncEngineExtras,
} from "./sync-engine-extras";
import {configureSyncEngineTriggers, stopSyncEngineTriggers} from "./sync-engine-triggers";

type PluginWithConfig = Plugin & {config: any};

export interface DropboxSyncTask extends SyncEngineExtras {
    id: string;
    name: string;
    localRoot: string;
    rootPath: string;
    accessToken?: string;
    refreshToken?: string;
    appKey?: string;
    appSecret?: string;
    /** 可选：经反向代理/企业网关访问 Dropbox 时覆盖官方端点（普通用户不用填） */
    apiBase?: string;
    contentBase?: string;
    tokenUrl?: string;
    direction: "both" | "push" | "pull";
    includeRules: string;
    excludeRules: string;
    autoMinutes?: number;
    lastSyncTs?: number;
}

const CONFIG_KEY = "dropboxSyncTasks";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_API = "https://api.dropboxapi.com/2/files";
const DEFAULT_CONTENT_API = "https://content.dropboxapi.com/2/files";
const DEFAULT_TOKEN_API = "https://api.dropboxapi.com/oauth2/token";

function trimBase(value: string | undefined): string {
    return String(value || "").trim().replace(/\/+$/, "");
}

export function parseDropboxSyncTasks(raw: string | undefined): DropboxSyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string"
            && typeof t.localRoot === "string"
            && typeof t.rootPath === "string") as DropboxSyncTask[];
    } catch {
        return [];
    }
}

export function serializeDropboxSyncTasks(tasks: DropboxSyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveDropboxSyncTasks(plugin: PluginWithConfig, tasks: DropboxSyncTask[]): Promise<void> {
    plugin.config[CONFIG_KEY] = serializeDropboxSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
}

function utf8Binary(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let out = "";
    for (const byte of bytes) out += String.fromCharCode(byte);
    return out;
}

function basic(token: string): string {
    return `Basic ${btoa(utf8Binary(token))}`;
}

function formEncode(obj: Record<string, string>): string {
    return Object.entries(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

// HTTP 头只能是 Latin-1；Dropbox 的 Dropbox-API-Arg 是 JSON，非 ASCII 路径必须转 \uXXXX，
// 否则 Node 会直接拒绝 "Invalid character in header content"。
function headerJson(value: unknown): string {
    return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) =>
        `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function normalizeRoot(value: string): string {
    const s = (value || "").trim().replace(/\/+$/, "");
    if (!s) return "";
    return s.startsWith("/") ? s : "/" + s;
}

function fullPath(root: string, rel: string): string {
    return `${root}/${rel.replace(/^\/+/, "")}`.replace(/\/+/g, "/");
}

interface DropboxEntry {
    ".tag"?: string;
    tag?: string;
    path_display?: string;
    path_lower?: string;
    size?: number;
    server_modified?: string;
    client_modified?: string;
    content_hash?: string;
}

interface DropboxList {
    entries?: DropboxEntry[];
    cursor?: string;
    has_more?: boolean;
}

function entryTag(entry: DropboxEntry): string {
    return entry[".tag"] || entry.tag || "";
}

function metaOf(entry: DropboxEntry): {size: number; mtimeMs: number; hash?: string} | null {
    if (entryTag(entry) !== "file") return null;
    const size = Number(entry.size) || 0;
    const mtime = Date.parse(entry.client_modified || entry.server_modified || "");
    return {
        size,
        mtimeMs: Number.isFinite(mtime) ? mtime : Date.now(),
        ...(entry.content_hash ? {hash: `dropbox:${entry.content_hash}`} : {}),
    };
}

function dropboxRemoteFs(task: DropboxSyncTask): RemoteFs {
    const root = normalizeRoot(task.rootPath);
    const API = trimBase(task.apiBase) || DEFAULT_API;
    const CONTENT_API = trimBase(task.contentBase) || DEFAULT_CONTENT_API;
    const TOKEN_API = trimBase(task.tokenUrl) || DEFAULT_TOKEN_API;
    let token = task.accessToken?.trim() || "";
    let expiresAt = 0;
    let ensured = false;

    const refresh = async (): Promise<string> => {
        const refreshToken = task.refreshToken?.trim();
        const appKey = task.appKey?.trim();
        const appSecret = task.appSecret?.trim();
        if (!refreshToken || !appKey || !appSecret) {
            if (token) return token;
            throw new Error("Dropbox 未配置 Access Token");
        }
        const res = await httpRequest(TOKEN_API, {
            method: "POST",
            headers: {
                Authorization: basic(`${appKey}:${appSecret}`),
                "Content-Type": "application/x-www-form-urlencoded",
            },
            body: formEncode({
                grant_type: "refresh_token",
                refresh_token: refreshToken,
                client_id: appKey,
                client_secret: appSecret,
            }),
        });
        const text = new TextDecoder().decode(new Uint8Array(res.bytes));
        let json: any = {};
        try {
            json = JSON.parse(text);
        } catch {
            // fallthrough
        }
        if (res.status >= 400 || !json.access_token) {
            throw new Error(`Dropbox 刷新令牌失败（HTTP ${res.status}）: ${json.error_description || json.error || text.slice(0, 200)}`);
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

    const api = async (endpoint: string, body: Record<string, unknown>): Promise<{status: number; json: any; text: string}> => {
        const bearer = await authToken();
        const res = await httpRequest(`${API}/${endpoint}`, {
            method: "POST",
            headers: {
                ...customHeadersOf(task),
                Authorization: `Bearer ${bearer}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
        const text = new TextDecoder().decode(new Uint8Array(res.bytes));
        let json: any = {};
        try {
            json = JSON.parse(text);
        } catch {
            // fallthrough
        }
        return {status: res.status, json, text};
    };

    const content = async (
        endpoint: string,
        arg: Record<string, unknown>,
        body: Uint8Array | null,
    ): Promise<{status: number; bytes: ArrayBuffer; headers: Record<string, string>; meta: any}> => {
        const bearer = await authToken();
        const res = await httpRequest(`${CONTENT_API}/${endpoint}`, {
            method: "POST",
            headers: {
                ...customHeadersOf(task),
                Authorization: `Bearer ${bearer}`,
                "Dropbox-API-Arg": headerJson(arg),
                ...(body ? {"Content-Type": "application/octet-stream"} : {}),
            },
            body,
        });
        let meta: any = {};
        try {
            meta = JSON.parse(res.headers["dropbox-api-result"] || "{}");
        } catch {
            // fallthrough
        }
        return {status: res.status, bytes: res.bytes, headers: res.headers, meta};
    };

    const ensureRoot = async (): Promise<void> => {
        if (ensured || !root) {
            ensured = true;
            return;
        }
        const res = await api("create_folder_v2", {path: root, autorename: false});
        // 409 = 已存在；其他错误留给后续请求暴露
        if (res.status >= 400 && res.status !== 409) {
            throw new Error(`Dropbox 无法创建远端目录 ${root}（HTTP ${res.status}）: ${res.json?.error_summary || res.text.slice(0, 160)}`);
        }
        ensured = true;
    };

    return {
        async list() {
            await ensureRoot();
            const out: Record<string, {size: number; mtimeMs: number; hash?: string}> = {};
            let data: DropboxList;
            try {
                const first = await api("list_folder", {
                    path: root,
                    recursive: true,
                    include_deleted: false,
                    limit: 2000,
                });
                if (first.status === 401) throw new Error("Dropbox 认证失败（HTTP 401），请更新 Access Token");
                if (first.status === 409 && String(first.json?.error_summary || "").includes("path/not_found")) {
                    return out;
                }
                if (first.status >= 400) {
                    throw new Error(`Dropbox 列举失败（HTTP ${first.status}）: ${first.json?.error_summary || first.text.slice(0, 160)}`);
                }
                data = first.json as DropboxList;
            } catch (e) {
                throw e;
            }
            for (;;) {
                for (const entry of data.entries || []) {
                    const display = entry.path_display || entry.path_lower || "";
                    if (!display) continue;
                    const rel = root
                        ? display.slice(root.length).replace(/^\/+/, "")
                        : display.replace(/^\/+/, "");
                    if (!rel) continue;
                    const meta = metaOf(entry);
                    if (meta) out[rel] = meta;
                }
                if (!data.has_more || !data.cursor) break;
                const next = await api("list_folder/continue", {cursor: data.cursor});
                if (next.status >= 400) {
                    throw new Error(`Dropbox 继续列举失败（HTTP ${next.status}）: ${next.json?.error_summary || next.text.slice(0, 160)}`);
                }
                data = next.json as DropboxList;
            }
            return out;
        },
        async read(rel) {
            const path = fullPath(root, rel);
            const res = await content("download", {path}, null);
            if (res.status === 401) throw new Error("Dropbox 认证失败（HTTP 401），请更新 Access Token");
            if (res.status >= 400) throw new Error(`Dropbox 读取失败 ${rel}（HTTP ${res.status}）`);
            const meta = res.meta || {};
            const mtime = Date.parse(meta.client_modified || meta.server_modified || "");
            const hash = meta.content_hash ? `dropbox:${meta.content_hash}` : undefined;
            return {
                dataBase64: bytesToBase64(new Uint8Array(res.bytes)),
                size: res.bytes.byteLength,
                mtimeMs: Number.isFinite(mtime) ? mtime : Date.now(),
                ...(hash ? {hash} : {}),
            };
        },
        async write(rel, dataBase64, mtimeMs) {
            const path = fullPath(root, rel);
            const bytes = base64ToBytes(dataBase64);
            const clientMtime = Number.isFinite(mtimeMs) && mtimeMs > 0 ? new Date(mtimeMs) : new Date();
            const res = await content("upload", {
                path,
                mode: "overwrite",
                autorename: false,
                mute: true,
                client_modified: clientMtime.toISOString(),
            }, bytes);
            if (res.status === 401) throw new Error("Dropbox 认证失败（HTTP 401），请更新 Access Token");
            if (res.status >= 400) throw new Error(`Dropbox 写入失败 ${rel}（HTTP ${res.status}）`);
            const meta = res.meta || {};
            const mtime = Date.parse(meta.client_modified || meta.server_modified || "");
            const hash = meta.content_hash ? `dropbox:${meta.content_hash}` : undefined;
            return {
                size: Number(meta.size) || bytes.byteLength,
                mtimeMs: Number.isFinite(mtime) ? mtime : clientMtime.getTime(),
                ...(hash ? {hash} : {}),
            };
        },
        async remove(rel) {
            const res = await api("delete_v2", {path: fullPath(root, rel)});
            if (res.status >= 400 && res.status !== 409) {
                throw new Error(`Dropbox 删除失败 ${rel}（HTTP ${res.status}）`);
            }
        },
    };
}

const runningTasks = new Set<string>();

export async function runDropboxSyncTask(
    plugin: PluginWithConfig,
    task: DropboxSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    if (runningTasks.has(task.id)) throw new Error(`任务「${task.name || task.id}」正在同步，请稍候`);
    runningTasks.add(task.id);
    try {
        const {fs, root} = pickSyncFs(task);
        return await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot: root,
            localFs: fs,
            remote: prepareSyncRemote(task, dropboxRemoteFs(task)),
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
        runningTasks.delete(task.id);
    }
}

export async function previewDropboxSyncTask(
    plugin: PluginWithConfig,
    task: DropboxSyncTask,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    return await runDropboxSyncTask(plugin, task, true, onProgress);
}

// ===== 自动同步 =====
let autoTimer: ReturnType<typeof setInterval> | null = null;
const lastTry = new Map<string, number>();
const LOCK_PREFIX = "syfe-dropbox-autosync-lock:";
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

export function startDropboxAutoSync(plugin: PluginWithConfig): void {
    stopDropboxAutoSync();
    setTimeout(() => void autoTick(plugin), 20_000);
    autoTimer = setInterval(() => void autoTick(plugin), 60_000);
    configureSyncEngineTriggers(plugin, {
        key: "dropbox",
        getTasks: (p) => parseDropboxSyncTasks(p.config?.[CONFIG_KEY]),
        runTask: (p, t) => runDropboxSyncTask(p, t, false),
    });
}

export function stopDropboxAutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
    stopSyncEngineTriggers("dropbox");
}

async function autoTick(plugin: PluginWithConfig): Promise<void> {
    if (isMobileFrontend()) return;
    const tasks = parseDropboxSyncTasks(plugin.config?.[CONFIG_KEY]);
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
            const report = await runDropboxSyncTask(plugin, task, false);
            const fresh = parseDropboxSyncTasks(plugin.config?.[CONFIG_KEY]);
            const hit = fresh.find((t) => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveDropboxSyncTasks(plugin, fresh);
            }
            console.log("[siyuan-file-editor] Dropbox 自动同步完成:", formatLanSyncReport(report));
        } catch (e) {
            console.error("[siyuan-file-editor] Dropbox 自动同步失败:", task.name || task.id, e);
        } finally {
            releaseLock(task.id, lock);
        }
    }
}
