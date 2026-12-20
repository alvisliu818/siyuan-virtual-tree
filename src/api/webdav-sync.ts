// WebDAV 同步（sync-engine 的 WebDAV 后端）
//
// 复用 LAN/OneDrive 的三方引擎：本地文件系统 + WebDAV RemoteFs + 基线比对。
// 只实现标准 WebDAV 子集：PROPFIND / GET / PUT / MKCOL / DELETE。
// 认证支持 Basic；密码存在插件配置里，和 OneDrive 令牌同级，不做额外加密。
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

export interface WebdavSyncTask extends SyncEngineExtras {
    id: string;
    name: string;
    localRoot: string;
    remoteUrl: string;
    username?: string;
    password?: string;
    direction: "both" | "push" | "pull";
    includeRules: string;
    excludeRules: string;
    autoMinutes?: number;
    lastSyncTs?: number;
}

const CONFIG_KEY = "webdavSyncTasks";
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function parseWebdavSyncTasks(raw: string | undefined): WebdavSyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string"
            && typeof t.localRoot === "string"
            && typeof t.remoteUrl === "string") as WebdavSyncTask[];
    } catch {
        return [];
    }
}

export function serializeWebdavSyncTasks(tasks: WebdavSyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveWebdavSyncTasks(plugin: PluginWithConfig, tasks: WebdavSyncTask[]): Promise<void> {
    plugin.config[CONFIG_KEY] = serializeWebdavSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
}

function utf8Binary(text: string): string {
    const bytes = new TextEncoder().encode(text);
    let out = "";
    for (const byte of bytes) out += String.fromCharCode(byte);
    return out;
}

function basicAuth(task: WebdavSyncTask): Record<string, string> {
    if (!task.username && !task.password) return {};
    return {Authorization: `Basic ${btoa(utf8Binary(`${task.username || ""}:${task.password || ""}`))}`};
}

interface DavBase {
    root: string;
    basePath: string;
}

function davBase(task: WebdavSyncTask): DavBase {
    let url: URL;
    try {
        url = new URL(task.remoteUrl.trim());
    } catch {
        throw new Error("WebDAV 地址不是合法 URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("WebDAV 地址必须以 http:// 或 https:// 开头");
    }
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return {
        root: url.toString(),
        basePath: decodeURIComponent(url.pathname),
    };
}

function encodeRel(rel: string): string {
    return rel.split("/").filter(Boolean).map((part) => encodeURIComponent(part)).join("/");
}

function davUrl(base: DavBase, rel: string, dir = false): string {
    const clean = rel.replace(/^\/+|\/+$/g, "");
    const path = encodeRel(clean);
    return base.root + path + (dir && path ? "/" : "");
}

function relOf(base: DavBase, href: string): string | null {
    let path: string;
    try {
        path = decodeURIComponent(new URL(href, base.root).pathname);
    } catch {
        return null;
    }
    if (path === base.basePath || path === base.basePath.replace(/\/$/, "")) return "";
    if (!path.startsWith(base.basePath)) return null;
    return path.slice(base.basePath.length).replace(/\/+$/, "");
}

function textOf(parent: Element | Document, name: string): string {
    const nodes = parent.getElementsByTagNameNS("*", name);
    return nodes.length ? (nodes[0]!.textContent || "").trim() : "";
}

interface DavEntry {
    rel: string;
    dir: boolean;
    size: number;
    mtimeMs: number;
}

function parsePropfind(xml: string, base: DavBase): DavEntry[] {
    let doc: Document;
    try {
        doc = new DOMParser().parseFromString(xml, "application/xml");
    } catch {
        throw new Error("WebDAV 返回的 PROPFIND 不是合法 XML");
    }
    if (doc.getElementsByTagName("parsererror").length) {
        throw new Error("WebDAV 返回的 PROPFIND 不是合法 XML");
    }
    const out: DavEntry[] = [];
    const responses = Array.from(doc.getElementsByTagNameNS("*", "response"));
    for (const response of responses) {
        const rel = relOf(base, textOf(response, "href"));
        if (rel === null || rel === "") continue;
        const propstats = Array.from(response.getElementsByTagNameNS("*", "propstat"));
        let prop: Element | Document = response;
        for (const stat of propstats) {
            if (/\b200\b/.test(textOf(stat, "status"))) {
                prop = (stat.getElementsByTagNameNS("*", "prop")[0] as Element) || stat;
                break;
            }
        }
        if (prop === response) {
            prop = response.getElementsByTagNameNS("*", "prop")[0] || response;
        }
        const dir = prop.getElementsByTagNameNS("*", "collection").length > 0;
        const size = Number(textOf(prop, "getcontentlength"));
        const mtimeMs = Date.parse(textOf(prop, "getlastmodified"));
        out.push({
            rel,
            dir,
            size: Number.isFinite(size) ? size : 0,
            mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : Date.now(),
        });
    }
    return out;
}

function webdavRemoteFs(task: WebdavSyncTask): RemoteFs {
    const base = davBase(task);
    let rootReady: Promise<void> | null = null;
    const ensured = new Set<string>();

    const request = async (
        rel: string,
        method: string,
        headers: Record<string, string> = {},
        body: string | Uint8Array | null = null,
        dir = false,
    ): Promise<{status: number; bytes: ArrayBuffer; headers: Record<string, string>}> => {
        const res = await httpRequest(davUrl(base, rel, dir), {
            method,
            headers: {...customHeadersOf(task), ...basicAuth(task), ...headers},
            body,
        });
        if (res.status === 401 || res.status === 403) {
            throw new Error(`WebDAV 认证失败（HTTP ${res.status}），请检查用户名/密码`);
        }
        return res;
    };

    const ensureDir = async (rel: string): Promise<void> => {
        const clean = rel.replace(/^\/+|\/+$/g, "");
        if (ensured.has(clean)) return;
        const parent = clean.includes("/") ? clean.slice(0, clean.lastIndexOf("/")) : "";
        if (parent) await ensureDir(parent);
        const res = await request(clean, "MKCOL", {}, null, true);
        // 405 = 已存在；409 = 父目录未就绪（递归后仍失败才是真错误）
        if (res.status >= 400 && res.status !== 405 && res.status !== 409) {
            throw new Error(`WebDAV 无法创建目录 ${clean || "/"}（HTTP ${res.status}）`);
        }
        ensured.add(clean);
    };

    const ensureRoot = async (): Promise<void> => {
        if (!rootReady) {
            rootReady = ensureDir("").catch((e) => {
                rootReady = null;
                throw e;
            });
        }
        await rootReady;
    };

    const scanDir = async (dirRel: string, out: Record<string, {size: number; mtimeMs: number}>): Promise<void> => {
        const res = await request(dirRel, "PROPFIND", {
            Depth: "1",
            "Content-Type": "application/xml; charset=utf-8",
        }, `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`, true);
        if (res.status === 404) return;
        if (res.status !== 207 && res.status !== 200) {
            throw new Error(`WebDAV 读取目录失败 ${dirRel || "/"}（HTTP ${res.status}）`);
        }
        const xml = new TextDecoder().decode(new Uint8Array(res.bytes));
        for (const entry of parsePropfind(xml, base)) {
            if (entry.dir) {
                // PROPFIND Depth:1 会包含当前目录自身;不跳过会无限递归
                if (entry.rel !== dirRel) await scanDir(entry.rel, out);
            } else {
                out[entry.rel] = {size: entry.size, mtimeMs: entry.mtimeMs};
            }
        }
    };

    return {
        async list() {
            await ensureRoot();
            const out: Record<string, {size: number; mtimeMs: number}> = {};
            await scanDir("", out);
            return out;
        },
        async read(rel) {
            await ensureRoot();
            const res = await request(rel, "GET");
            if (res.status >= 400) throw new Error(`WebDAV 读取失败 ${rel}（HTTP ${res.status}）`);
            const last = Date.parse(res.headers["last-modified"] || "");
            const oc = Number(res.headers["x-oc-mtime"]);
            return {
                dataBase64: bytesToBase64(new Uint8Array(res.bytes)),
                size: res.bytes.byteLength,
                mtimeMs: Number.isFinite(oc) && oc > 0 ? oc * 1000 : (Number.isFinite(last) ? last : Date.now()),
            };
        },
        async write(rel, dataBase64, mtimeMs) {
            await ensureRoot();
            const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
            if (parent) await ensureDir(parent);
            const bytes = base64ToBytes(dataBase64);
            const res = await request(rel, "PUT", {
                "Content-Type": "application/octet-stream",
                // Nextcloud/ownCloud 扩展；不支持的服务器会忽略，仍能正常写入
                "X-OC-Mtime": String(Math.floor(mtimeMs / 1000)),
            }, bytes);
            if (res.status >= 400) throw new Error(`WebDAV 写入失败 ${rel}（HTTP ${res.status}）`);
            const last = Date.parse(res.headers["last-modified"] || "");
            return {
                size: bytes.byteLength,
                mtimeMs: Number.isFinite(last) ? last : mtimeMs,
            };
        },
        async remove(rel) {
            await ensureRoot();
            const res = await request(rel, "DELETE");
            if (res.status >= 400 && res.status !== 404) {
                throw new Error(`WebDAV 删除失败 ${rel}（HTTP ${res.status}）`);
            }
        },
    };
}

const runningTasks = new Set<string>();

export async function runWebdavSyncTask(
    plugin: PluginWithConfig,
    task: WebdavSyncTask,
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
            remote: prepareSyncRemote(task, webdavRemoteFs(task)),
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

export async function previewWebdavSyncTask(
    plugin: PluginWithConfig,
    task: WebdavSyncTask,
    onProgress?: LanSyncProgress,
): Promise<LanSyncReport> {
    return await runWebdavSyncTask(plugin, task, true, onProgress);
}

// ===== 自动同步（按任务 autoMinutes 轮询）=====
let autoTimer: ReturnType<typeof setInterval> | null = null;
const lastTry = new Map<string, number>();
const LOCK_PREFIX = "syfe-webdav-autosync-lock:";
const LOCK_TTL = 15 * 60_000;

function acquireLock(taskId: string): string | null {
    const key = LOCK_PREFIX + taskId;
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                if (Number(JSON.parse(raw)?.until) > Date.now()) return null;
            } catch {
                // 坏值按过期处理
            }
        }
        localStorage.setItem(key, JSON.stringify({token, until: Date.now() + LOCK_TTL}));
        return token;
    } catch {
        return token;
    }
}

function releaseLock(taskId: string, token: string): void {
    try {
        const raw = localStorage.getItem(LOCK_PREFIX + taskId);
        if (raw && JSON.parse(raw)?.token === token) localStorage.removeItem(LOCK_PREFIX + taskId);
    } catch {
        // ignore
    }
}

export function startWebdavAutoSync(plugin: PluginWithConfig): void {
    stopWebdavAutoSync();
    setTimeout(() => void autoTick(plugin), 20_000);
    autoTimer = setInterval(() => void autoTick(plugin), 60_000);
    configureSyncEngineTriggers(plugin, {
        key: "webdav",
        getTasks: (p) => parseWebdavSyncTasks(p.config?.[CONFIG_KEY]),
        runTask: (p, t) => runWebdavSyncTask(p, t, false),
    });
}

export function stopWebdavAutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
    stopSyncEngineTriggers("webdav");
}

async function autoTick(plugin: PluginWithConfig): Promise<void> {
    if (isMobileFrontend()) return; // WebDAV 需要 Node 网络栈/大请求体，先只开桌面端
    const tasks = parseWebdavSyncTasks(plugin.config?.[CONFIG_KEY]);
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
            const report = await runWebdavSyncTask(plugin, task, false);
            const fresh = parseWebdavSyncTasks(plugin.config?.[CONFIG_KEY]);
            const hit = fresh.find((t) => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveWebdavSyncTasks(plugin, fresh);
            }
            console.log("[siyuan-file-editor] WebDAV 自动同步完成:", formatLanSyncReport(report));
        } catch (e) {
            console.error("[siyuan-file-editor] WebDAV 自动同步失败:", task.name || task.id, e);
        } finally {
            releaseLock(task.id, lock);
        }
    }
}
