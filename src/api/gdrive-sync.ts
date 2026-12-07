// Google Drive 同步（sync-engine 的 Google Drive 后端）
//
// 复用现有三方引擎：本地文件系统 + Drive RemoteFs + 基线比对。
// 只用 Drive v3 标准 API：files.list / files.get(alt=media) / files.create / files.update /
// files.delete；新建/更新文件走 multipart upload，文件夹按需自动创建。
// 鉴权支持直接粘贴 Access Token，或 Refresh Token + Client ID/Secret 自动续期。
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

type PluginWithConfig = Plugin & {config: any};

export interface GdriveSyncTask {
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
    /** 可选：测试/企业网关覆盖官方端点（普通用户不用填） */
    apiBase?: string;
    uploadBase?: string;
    tokenUrl?: string;
}

const CONFIG_KEY = "gdriveSyncTasks";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_API = "https://www.googleapis.com/drive/v3";
const DEFAULT_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const DEFAULT_TOKEN = "https://oauth2.googleapis.com/token";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,md5Checksum,parents";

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

interface DriveItem {
    id: string;
    name: string;
    mimeType?: string;
    size?: string;
    modifiedTime?: string;
    md5Checksum?: string;
    parents?: string[];
}

interface CachedMeta {
    id: string;
    size: number;
    mtimeMs: number;
    hash?: string;
}

function metaFromItem(item: DriveItem): CachedMeta {
    const size = Number(item.size) || 0;
    const mtime = Date.parse(item.modifiedTime || "");
    return {
        id: item.id,
        size,
        mtimeMs: Number.isFinite(mtime) ? mtime : Date.now(),
        ...(item.md5Checksum ? {hash: `gdrive:${item.md5Checksum}`} : {}),
    };
}

function gdriveRemoteFs(task: GdriveSyncTask): RemoteFs {
    const API = trimBase(task.apiBase) || DEFAULT_API;
    const UPLOAD = trimBase(task.uploadBase) || DEFAULT_UPLOAD;
    const TOKEN = trimBase(task.tokenUrl) || DEFAULT_TOKEN;
    const rootId = (task.folderId || "root").trim() || "root";
    const metaByRel = new Map<string, CachedMeta>();
    const folderByRel = new Map<string, string>([["", rootId]]);
    let token = task.accessToken?.trim() || "";
    let expiresAt = 0;

    const refresh = async (): Promise<string> => {
        if (!task.refreshToken || !task.clientId || !task.clientSecret) {
            if (token) return token;
            throw new Error("Google Drive 未配置 Access Token");
        }
        const res = await httpRequest(TOKEN, {
            method: "POST",
            headers: {"Content-Type": "application/x-www-form-urlencoded"},
            body: formEncode({
                grant_type: "refresh_token",
                refresh_token: task.refreshToken,
                client_id: task.clientId,
                client_secret: task.clientSecret,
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
            throw new Error(`Google Drive 刷新令牌失败（HTTP ${res.status}）: ${json.error_description || json.error || text.slice(0, 200)}`);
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

    const api = async (
        path: string,
        method = "GET",
        body?: Record<string, unknown>,
    ): Promise<{status: number; json: any; text: string}> => {
        const bearer = await authToken();
        const res = await httpRequest(`${API}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${bearer}`,
                ...(body ? {"Content-Type": "application/json"} : {}),
            },
            body: body ? JSON.stringify(body) : null,
        });
        const text = new TextDecoder().decode(new Uint8Array(res.bytes));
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
            const rel = prefix ? `${prefix}/${item.name}` : item.name;
            if (item.mimeType === FOLDER_MIME) {
                folderByRel.set(rel, item.id);
                await walk(item.id, rel);
                continue;
            }
            if ((item.mimeType || "").startsWith("application/vnd.google-apps.")) continue;
            metaByRel.set(rel, metaFromItem(item));
        }
    };

    const multipartUpload = async (
        rel: string,
        parentId: string,
        existing: CachedMeta | undefined,
        bytes: Uint8Array,
    ): Promise<CachedMeta> => {
        const boundary = `----syfe${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const metadata = JSON.stringify({
            name: basename(rel),
            ...(existing ? {} : {parents: [parentId]}),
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
        const bearer = await authToken();
        const res = await httpRequest(url, {
            method: existing ? "PATCH" : "POST",
            headers: {
                Authorization: `Bearer ${bearer}`,
                "Content-Type": `multipart/related; boundary=${boundary}`,
            },
            body,
        });
        const text = new TextDecoder().decode(new Uint8Array(res.bytes));
        let json: any = {};
        try {
            json = JSON.parse(text);
        } catch {
            // fallthrough
        }
        if (res.status === 401) throw new Error("Google Drive 认证失败（HTTP 401），请更新 Access Token");
        if (res.status >= 400 || !json.id) {
            throw new Error(`Google Drive 写入失败 ${rel}（HTTP ${res.status}）: ${json.error?.message || text.slice(0, 200)}`);
        }
        const out = metaFromItem(json as DriveItem);
        metaByRel.set(rel, out);
        return out;
    };

    return {
        async list() {
            metaByRel.clear();
            folderByRel.clear();
            folderByRel.set("", rootId);
            await walk(rootId, "");
            const out: Record<string, {size: number; mtimeMs: number; hash?: string}> = {};
            for (const [rel, meta] of metaByRel) {
                out[rel] = {
                    size: meta.size,
                    mtimeMs: meta.mtimeMs,
                    ...(meta.hash ? {hash: meta.hash} : {}),
                };
            }
            return out;
        },
        async read(rel) {
            const meta = metaByRel.get(rel);
            if (!meta) throw new Error(`Google Drive 未找到文件 ${rel}（请先刷新目录）`);
            const bearer = await authToken();
            const res = await httpRequest(`${API}/files/${encodeURIComponent(meta.id)}?alt=media`, {
                headers: {Authorization: `Bearer ${bearer}`},
            });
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
        async write(rel, dataBase64) {
            const bytes = base64ToBytes(dataBase64);
            const parentId = await ensureParent(rel);
            let existing = metaByRel.get(rel);
            if (!existing) {
                const found = await findChild(parentId, basename(rel), false);
                if (found) existing = metaFromItem(found);
            }
            return await multipartUpload(rel, parentId, existing, bytes);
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
    };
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
    try {
        const {fs, root} = pickSyncFs(task);
        return await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot: root,
            localFs: fs,
            remote: gdriveRemoteFs(task),
            direction: task.direction,
            rules: task,
            preview,
            onProgress,
            maxFileBytes: MAX_FILE_BYTES,
        });
    } finally {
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
}

export function stopGdriveAutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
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
