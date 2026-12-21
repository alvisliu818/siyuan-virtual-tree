// OneDrive 云同步(EasySync 模式:云中转,无本地服务器,移动端天然支持)。
//
// 复用 LAN 同步的通用三方引擎(runThreeWaySync):同一套基线/删除语义/冲突策略,
// 这里只提供 OneDrive 远端实现(Graph API):
//   list  = Graph delta 增量(首次全量枚举 + deltaLink;失败回退递归 children)
//   read  = odDownloadFile → base64
//   write = odUploadFileMeta(PUT /content,响应体即 driveItem 元数据)→ 返回云端真实 size/mtime
//   remove= odRemove
// 移动端:引擎不依赖 Node —— 本地走内核 API(pickSyncFs),云端走 odGraph(直连优先/
// 内核代理兜底),两端行为一致;本端目录移动端须为 /data/... 内核路径。
//
// 增量索引:按任务持久化 {rootId, deltaLink, files(id→name/parent/size/mtime),
// folders(id→name/parent)}。路径不存,每次由 parent 链现算 —— 云端改名/移动后
// 重新算出的 rel 自然跟着变,不需要单独处理 oldPath。delta 任何异常都回退全量
// 扫描并清空索引(下一轮重新建),正确性优先于省请求。
import type {Plugin} from "siyuan";
import {
    odListDir,
    odDownloadFile,
    odRemoveWithId,
    odCreateDir,
    odUploadFileMeta,
    odBase64ToBytes,
    odItemId,
    odDelta,
    odHashOf,
    isOneDriveConfigured,
    odAuthNeedsReauth,
    getOdAuthIssue,
    OdDeltaItem,
} from "./onedrive";
import {
    runThreeWaySync,
    pickSyncFs,
    bytesToBase64,
    formatLanSyncReport,
    LanSyncReport,
    LanSyncProgress,
    RemoteFs,
    FileMeta,
    SyncPlanChoice,
    hasSyncBaseline,
    isTransientSyncError,
    relPathAllowed,
} from "./lan-sync";
import {dirname, joinPath} from "../utils/path";
import {isMobileFrontend} from "../utils/platform";
import {holdScreenAwake} from "../utils/screen-awake";
import {OD_PREFIX} from "../utils/onedrive-path";
import {recordOdDeletions} from "./od-recovery";
import {recordOdSyncRun} from "./od-diagnostics";
import {getOdBaseText, recordOdVersion} from "./od-versions";

export {hasSyncBaseline};
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {resolveTaskSyncScope, syncScopeFilter, type SyncScope} from "../utils/sync-scope";
import {deviceLocalRoot} from "../utils/sync-root";
import {loadLocalStateJsonMigrated, saveLocalStateJson} from "../utils/local-state";
import {SYNC_TASKS_CHANGED_EVENT} from "../constants";

// Plugin 泛型上没有 config 字段(插件实例才有),统一收窄
type PluginWithConfig = Plugin & {config: any};

// ===== 任务存取(配置里的 odSyncTasks JSON 串) =====

// 同步内容范围类型保留旧导出名，实际定义在 utils/sync-scope.ts，供 OneDrive 与局域网共用
export type OdSyncScope = SyncScope;

export interface OdSyncTask {
    id: string;
    name: string;
    /** 旧字段/共用值:平台专属字段缺失时回退到它(见 utils/sync-root.ts) */
    localRoot?: string;
    /** 桌面端专用本端目录(内核路径或盘符/UNC) */
    localRootDesktop?: string;
    /** 移动端专用本端目录(工作空间内路径,如 /data/xxx、/external) */
    localRootMobile?: string;
    remotePath: string;     // OneDrive 目录(onedrive:// 虚拟路径,如 onedrive:///docs/backup)
    direction: "both" | "push" | "pull";
    includeRules: string;
    excludeRules: string;
    autoMinutes?: number;   // 自动同步间隔(分钟;0/空 = 关闭)
    /** 本地文件变化后自动推送(实时同步;桌面端) */
    liveSync?: boolean;
    /** 两侧都改过同一文本文件且改动不重叠时自动合并(默认开启;关闭后一律保留冲突副本) */
    autoMergeText?: boolean;
    maxFileBytes?: number;  // 本任务单文件上限(空 = 用 odMaxFileBytes 默认)
    /** 引用的同步内容配置 id；空 = 用全局默认配置 */
    scopeId?: string;
    /** @deprecated 旧版任务级范围；仅在没有任何新配置时兜底 */
    scope?: OdSyncScope;
    /**
     * 跟随删除：云端删了、本端没改过的文件，本端也移入插件回收站（可恢复），
     * 不再只报告等人确认。默认关闭；与局域网同步同一个开关语义。
     */
    mirrorDeletes?: boolean;
    lastSyncTs?: number;
}

export function parseOdSyncTasks(raw: string | undefined): OdSyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string"
            && (typeof t.localRoot === "string" || typeof t.localRootDesktop === "string" || typeof t.localRootMobile === "string")) as OdSyncTask[];
    } catch {
        return [];
    }
}

export function serializeOdSyncTasks(tasks: OdSyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveOdSyncTasks(plugin: PluginWithConfig, tasks: OdSyncTask[]): Promise<void> {
    plugin.config.odSyncTasks = serializeOdSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
    // 虚拟文档树行末圆点依赖任务范围,任务变化后立即重绘
    window.dispatchEvent(new CustomEvent(SYNC_TASKS_CHANGED_EVENT));
}

// ===== 增量索引(按任务持久化;路径由 parent 链现算) =====

interface OdIndexFile {
    name: string;
    parentId: string;
    size: number;
    mtimeMs: number;
    /** 服务端内容哈希(quickXorHash 等),用于内容级变更检测 */
    hash?: string;
}

interface OdIndexFolder {
    name: string;
    parentId: string;
}

interface OdIndex {
    root: string;       // 规范化后的远端根(onedrive:///...)
    rootId: string;
    link: string;       // Graph deltaLink
    files: Record<string, OdIndexFile>;     // driveItem id → 元数据
    folders: Record<string, OdIndexFolder>; // driveItem id → 元数据
}

const OD_INDEX_KEY = "od-sync-index.json";
type OdIndexStore = Record<string, OdIndex>;

// 分片上传后同步单文件上限:桌面 256MB / 移动 64MB。
// 本地读接口返回整文件 base64(峰值内存约 2×),再大容易把渲染进程撑爆。
export function odMaxFileBytes(): number {
    return isMobileFrontend() ? 64 * 1024 * 1024 : 256 * 1024 * 1024;
}
let indexCache: OdIndexStore | null = null;
let indexWriteChain: Promise<void> = Promise.resolve();

async function loadIndexStore(plugin: Plugin): Promise<OdIndexStore> {
    if (indexCache) return indexCache;
    try {
        const data = await loadLocalStateJsonMigrated<OdIndexStore>(plugin, OD_INDEX_KEY);
        indexCache = data && typeof data === "object" ? data as OdIndexStore : {};
    } catch {
        indexCache = {};
    }
    return indexCache;
}

function saveIndexStore(plugin: Plugin): Promise<void> {
    if (!indexCache) return Promise.resolve();
    // 冻结快照:异步写盘期间索引还会继续变
    const snapshot = JSON.parse(JSON.stringify(indexCache)) as OdIndexStore;
    indexWriteChain = indexWriteChain.then(async () => {
        try {
            await saveLocalStateJson(OD_INDEX_KEY, snapshot);
        } catch (e) {
            console.error("[siyuan-file-editor] 保存 OneDrive 增量索引失败:", e);
        }
    });
    return indexWriteChain;
}

async function getIndex(plugin: Plugin, taskId: string, root: string): Promise<OdIndex> {
    const store = await loadIndexStore(plugin);
    const cur = store[taskId];
    if (cur && cur.root === root && cur.files && cur.folders) return cur;
    const fresh: OdIndex = {root, rootId: "", link: "", files: {}, folders: {}};
    store[taskId] = fresh;
    return fresh;
}

async function resetIndex(plugin: Plugin, taskId: string, root: string): Promise<void> {
    const store = await loadIndexStore(plugin);
    store[taskId] = {root, rootId: "", link: "", files: {}, folders: {}};
    await saveIndexStore(plugin);
}

// delta 条目合并进索引:删除按 id 清;文件夹/文件按 parentId 归位
function applyDelta(index: OdIndex, items: OdDeltaItem[]): void {
    for (const it of items) {
        const id = String(it.id || "");
        if (!id || id === index.rootId) continue;
        if (it.deleted) {
            delete index.files[id];
            delete index.folders[id];
            continue;
        }
        const name = String(it.name || "");
        const parentId = String(it.parentReference?.id || "");
        if (!name || !parentId) continue;
        if (it.folder) {
            index.folders[id] = {name, parentId};
            delete index.files[id];
        } else {
            const at = Date.parse(String(it.lastModifiedDateTime || ""));
            index.files[id] = {
                name,
                parentId,
                size: Number(it.size) || 0,
                mtimeMs: Number.isFinite(at) && at > 0 ? at : 0,
                hash: odHashOf(it.file),
            };
            delete index.folders[id];
        }
    }
}

// 索引 → {rel: FileMeta};父链断掉的条目(父目录已删/未同步)直接丢弃
function indexToFiles(index: OdIndex): Record<string, FileMeta> {
    const folderRel = new Map<string, string>();
    if (index.rootId) folderRel.set(index.rootId, "");
    let pending = Object.entries(index.folders).filter(([id]) => id !== index.rootId);
    for (let pass = 0; pass < 64 && pending.length > 0; pass++) {
        const rest: Array<[string, OdIndexFolder]> = [];
        let progressed = false;
        for (const [id, folder] of pending) {
            const parentRel = folderRel.get(folder.parentId);
            if (parentRel === undefined) {
                rest.push([id, folder]);
                continue;
            }
            folderRel.set(id, parentRel ? parentRel + "/" + folder.name : folder.name);
            progressed = true;
        }
        pending = rest;
        if (!progressed) break;
    }
    const out: Record<string, FileMeta> = {};
    for (const file of Object.values(index.files)) {
        const parentRel = folderRel.get(file.parentId);
        if (parentRel === undefined) continue;
        const rel = parentRel ? parentRel + "/" + file.name : file.name;
        if (!rel) continue;
        out[rel] = {size: file.size, mtimeMs: file.mtimeMs, ...(file.hash ? {hash: file.hash} : {})};
    }
    return out;
}

function is404(e: unknown): boolean {
    return (e as any)?.status === 404 || /(^|\D)404(\D|$)/.test(String((e as Error)?.message || e));
}

function is410(e: unknown): boolean {
    return (e as any)?.status === 410 || /(^|\D)410(\D|$)/.test(String((e as Error)?.message || e));
}

// 增量列目录:首次全量枚举,之后按 deltaLink 只拉变更。目录不存在(404)按空远端。
async function odListViaDelta(plugin: Plugin, taskId: string, root: string, signal?: AbortSignal): Promise<Record<string, FileMeta>> {
    const index = await getIndex(plugin, taskId, root);
    console.log("[od-scan] index", taskId, Object.keys(index.files).length, "files", Object.keys(index.folders).length, "folders");
    // 每轮重取根 id:目录被删后重建会换 id,旧索引/旧 deltaLink 全部作废
    let rootId = "";
    try {
        rootId = await odItemId(root, signal);
    } catch (e) {
        if (is404(e)) return {};
        throw e;
    }
    console.log("[od-scan] rootId", rootId.slice(0, 12));
    if (index.rootId !== rootId) {
        index.rootId = rootId;
        index.link = "";
        index.files = {};
        index.folders = {};
    }
    let resp;
    try {
        resp = await odDelta(root, index.link || undefined, signal);
    } catch (e) {
        // delta 游标过期(Graph 410 resyncRequired):清索引重建一次
        if (index.link && is410(e)) {
            index.link = "";
            index.files = {};
            index.folders = {};
            resp = await odDelta(root, undefined, signal);
        } else {
            throw e;
        }
    }
    applyDelta(index, resp.items);
    index.link = resp.deltaLink;
    console.log("[od-scan] delta applied", resp.items.length, "index", Object.keys(index.files).length, "files");
    await saveIndexStore(plugin);
    const files = indexToFiles(index);
    console.log("[od-scan] resolved", Object.keys(files).length, "files");
    return files;
}

// 全量递归列目录(delta 不可用时的兜底;不建增量索引,下一轮重新走 delta)
async function odListFull(root: string, signal?: AbortSignal): Promise<Record<string, FileMeta>> {
    const out: Record<string, FileMeta> = {};
    // Graph children 兜底也限制并发:移动端串行递归在大目录下会被
    // 每个目录的往返延迟拖慢;3 路并发低于触发限流的阈值。
    const DIR_CONCURRENCY = 3;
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
    const walk = async (vDir: string, rel: string): Promise<void> => {
        let entries;
        try {
            entries = await withDirSlot(() => odListDir(vDir, signal));
        } catch (e) {
            // 远端目录尚未创建(首次同步常态):按空远端处理,后续写入会逐级建目录;
            // 其他错误(网络/令牌)照常抛出
            if (is404(e)) return;
            throw e;
        }
        const childDirs: Promise<void>[] = [];
        for (const e of entries || []) {
            if (e.isDir) {
                childDirs.push(walk(e.path || joinPath(vDir, e.name), rel ? rel + "/" + e.name : e.name));
            } else {
                const relChild = rel ? rel + "/" + e.name : e.name;
                if (!relChild) continue;
                const updated = Date.parse(String(e.updated || ""));
                out[relChild] = {
                    size: Number(e.size) || 0,
                    mtimeMs: Number.isFinite(updated) && updated > 0 ? updated : 0,
                    ...(e.hash ? {hash: e.hash} : {}),
                };
            }
        }
        if (childDirs.length > 0) await Promise.all(childDirs);
    };
    await walk(root, "");
    return out;
}

// ===== 远端目录创建(运行期缓存,避免每个文件都逐级 POST 一遍) =====

let ensuredDirs = new Set<string>();

export function resetOdDirCache(): void {
    ensuredDirs = new Set();
}

async function odEnsureDirs(vDir: string, signal?: AbortSignal): Promise<void> {
    const body = vDir.slice(OD_PREFIX.length).replace(/^\/+/, "").replace(/\/+$/, "");
    if (!body) return;
    let cloud = "";
    for (const seg of body.split("/").filter(Boolean)) {
        cloud = cloud ? cloud + "/" + seg : seg;
        if (ensuredDirs.has(cloud)) continue;
        try {
            await odCreateDir(`${OD_PREFIX}/${cloud}`, signal);
        } catch (e) {
            // 已存在(409 nameAlreadyExists)是常态;其他错误不缓存,留给实际写入报
            const msg = String((e as Error)?.message || e);
            if (!/已存在|nameAlreadyExists|409/.test(msg)) continue;
        }
        ensuredDirs.add(cloud);
    }
}

// ===== OneDrive 远端实现(RemoteFs) =====

// 规范化远端根:一律 onedrive:/// + 无首尾斜杠(容忍用户手输 onedrive://docs 或 /docs)
export function normOdRoot(remotePath: string): string {
    const raw = (remotePath || "").trim();
    const body = (raw.startsWith(OD_PREFIX) ? raw.slice(OD_PREFIX.length) : raw)
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
    return body ? `${OD_PREFIX}/${body}` : `${OD_PREFIX}/`;
}

/** OneDrive 任务范围过滤（实现与局域网共用；scope 未传时使用任务旧字段，兼容旧调用） */
export function odScopeFilter(task: OdSyncTask, scope?: SyncScope): ((rel: string) => boolean) | undefined {
    return syncScopeFilter(deviceLocalRoot(task), scope ?? task.scope);
}

function odRemoteFs(plugin: Plugin, task: OdSyncTask): RemoteFs {
    const root = normOdRoot(task.remotePath);
    const vPathOf = (rel: string): string => joinPath(root, rel);
    let signal: AbortSignal | undefined;
    return {
        setSignal(next?: AbortSignal): void {
            signal = next;
        },
        async list(): Promise<Record<string, FileMeta>> {
            try {
                return await odListViaDelta(plugin, task.id, root, signal);
            } catch (e) {
                if (signal?.aborted) throw e;
                // 网络/超时不是“delta 不支持”:回退全量只会再失败一次,
                // 而且会把 deltaLink 重置,下一轮又要全量枚举。
                if (isTransientSyncError(e)) throw e;
                console.warn("[siyuan-file-editor] OneDrive 增量扫描失败,回退全量扫描:", e);
                await resetIndex(plugin, task.id, root);
                return await odListFull(root, signal);
            }
        },
        async read(rel: string): Promise<{dataBase64: string; size: number; mtimeMs: number}> {
            const buf = new Uint8Array(await odDownloadFile(vPathOf(rel), task.id, signal));
            return {dataBase64: bytesToBase64(buf), size: buf.length, mtimeMs: 0};
        },
        async write(rel: string, dataBase64: string, mtimeMs: number): Promise<{size: number; mtimeMs: number; hash?: string}> {
            const vPath = vPathOf(rel);
            await odEnsureDirs(dirname(vPath), signal);
            const bytes = odBase64ToBytes(dataBase64);
            try {
                void mtimeMs; // PUT /content 不能设云端 mtime;基线记云端响应的真实时间即可
                return await odUploadFileMeta(vPath, bytes, signal);
            } catch (e) {
                // 目录缓存可能与云端不一致(目录被别处删除):清缓存重建一次
                if (!signal?.aborted && is404(e)) {
                    resetOdDirCache();
                    await odEnsureDirs(dirname(vPath), signal);
                    return await odUploadFileMeta(vPath, bytes, signal);
                }
                throw e;
            }
        },
        async remove(rel: string): Promise<string> {
            return await odRemoveWithId(vPathOf(rel), signal);
        },
    };
}

// 任务远端文件清单(历史版本选择器、冲突差异预览用;复用同步的增量索引/全量回退逻辑)
export async function listOdTaskFiles(plugin: Plugin, task: OdSyncTask): Promise<Record<string, FileMeta>> {
    return await odRemoteFs(plugin, task).list();
}

export interface OdRemoteOnlyFile {
    rel: string;
    size: number;
    mtimeMs: number;
}

export interface OdRemoteOnlyListing {
    /** 云端存在、本端同一相对路径不存在的文件(已按任务规则与同步范围过滤) */
    files: OdRemoteOnlyFile[];
    /** 云端任务范围内文件总数 */
    remoteCount: number;
    /** 本端任务范围内文件总数 */
    localCount: number;
}

/**
 * 列出「云端有、本地没有」的文件，供 OneDrive 选择性拉取面板使用。
 * 只扫描清单，不写本端、不改基线；真正下载仍复用 runThreeWaySync，
 * 由它负责目录创建、断点续传、单文件上限与基线落盘。
 */
export async function listOdRemoteOnlyFiles(
    plugin: PluginWithConfig,
    task: OdSyncTask,
    onProgress?: LanSyncProgress,
): Promise<OdRemoteOnlyListing> {
    const scopeFilter = odScopeFilter(task, resolveTaskSyncScope(plugin.config, task.scopeId, task.scope));
    const allow = (rel: string): boolean => relPathAllowed(task, rel) && (!scopeFilter || scopeFilter(rel));
    const {fs: localFs, root: localRoot} = pickSyncFs(task);
    onProgress?.("扫描本端文件…");
    // 面板只判断“路径是否存在”，传空 hints 让扫描跳过内容哈希（大目录快很多）。
    const local = await localFs.scan(localRoot, allow, {});
    onProgress?.("读取 OneDrive 文件清单…");
    const remote = await listOdTaskFiles(plugin, task);
    const files: OdRemoteOnlyFile[] = [];
    for (const [rel, meta] of Object.entries(remote)) {
        if (!allow(rel) || local[rel]) continue;
        files.push({rel, size: Number(meta.size) || 0, mtimeMs: Number(meta.mtimeMs) || 0});
    }
    files.sort((a, b) => a.rel.localeCompare(b.rel));
    return {files, remoteCount: Object.keys(remote).filter(allow).length, localCount: Object.keys(local).length};
}

/** 读取任务内某个文件的云端内容(冲突差异预览) */
export async function readOdTaskRemoteFile(plugin: Plugin, task: OdSyncTask, rel: string): Promise<Uint8Array> {
    const got = await odRemoteFs(plugin, task).read(rel);
    return odBase64ToBytes(got.dataBase64);
}

/** 读取任务内某个文件的本端内容(冲突差异预览,桌面/移动端同一套解析) */
export async function readOdTaskLocalFile(task: OdSyncTask, rel: string): Promise<Uint8Array> {
    const {fs, root} = pickSyncFs(task);
    const got = await fs.read(root, rel);
    return odBase64ToBytes(got.dataBase64);
}

/** 写回任务内某个本端文本文件(仅用于用户确认后的冲突合并) */
export async function writeOdTaskLocalText(task: OdSyncTask, rel: string, text: string): Promise<void> {
    const {fs, root} = pickSyncFs(task);
    const bytes = new TextEncoder().encode(text);
    await fs.write(root, rel, bytesToBase64(bytes), Date.now());
}

// ===== 同步执行 =====

// 同一任务不允许并发(手动点 + 自动调度/多窗口)
const runningTasks = new Set<string>();

// ----- 运行状态(供侧边栏「OneDrive 同步」面板显示) -----
// 内存态保存最新进度;开始/结束写 localStorage,让其他窗口也能看到。
// 进度消息可能很密集,只在阶段变化时落盘,避免每个文件都写一次 localStorage。

export type OdSyncRunPhase = "running" | "paused" | "done" | "error" | "cancelled";

export interface OdSyncRunState {
    taskId: string;
    phase: OdSyncRunPhase;
    message: string;
    startedAt: number;
    finishedAt?: number;
    /** 最近一次进度/心跳时间:插件崩溃或应用被杀后,靠它判断 running 是否已失效 */
    updatedAt?: number;
    preview?: boolean;
    error?: string;
    /** 本次失败是网络/服务端瞬时故障;网络恢复后应自动再试一次 */
    networkError?: boolean;
    /** 运行被暂停或取消;两者都只保留已完成部分与基线,不会回滚文件 */
    cancelled?: boolean;
    /** 暂停(而非取消):用户可用「继续同步」从差异处接着跑 */
    paused?: boolean;
    summary?: {
        pushed: number;
        pulled: number;
        deletedRemote: number;
        deletedLocal?: number;
        remoteDeleted: number;
        conflicts: number;
        autoMerged?: number;
        skipped: number;
    };
}

export const OD_SYNC_STATE_EVENT = "syfe-od-sync-state";
export const OD_SYNC_STATE_KEY = "syfe-od-sync-states";

const runStates = new Map<string, OdSyncRunState>();
let runStatesLoaded = false;

function loadRunStates(): void {
    if (runStatesLoaded) return;
    runStatesLoaded = true;
    try {
        const raw = localStorage.getItem(OD_SYNC_STATE_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object") return;
        for (const [id, st] of Object.entries<any>(data)) {
            if (!st || typeof st !== "object") continue;
            // 运行中的状态可能是别的窗口正在跑,不能一律当失败;
            // 但超过 90s 没有心跳/进度,基本就是应用退出或网络把请求挂死了。
            const startedAt = Number(st.startedAt) || 0;
            const updatedAt = Number(st.updatedAt) || startedAt;
            const staleRunning = st.phase === "running" && updatedAt > 0 && Date.now() - updatedAt > 90_000;
            const rawPhase = String(st.phase || "");
            const phase: OdSyncRunPhase = rawPhase === "running"
                ? (staleRunning ? "error" : "running")
                : rawPhase === "paused" || rawPhase === "cancelled" ? rawPhase
                    : rawPhase === "done" ? "done" : "error";
            runStates.set(id, {
                taskId: id,
                phase,
                message: staleRunning ? "上次同步被中断(网络中断或应用退出)" : String(st.message || ""),
                startedAt,
                updatedAt,
                finishedAt: Number(st.finishedAt) || Date.now(),
                preview: st.preview === true,
                error: staleRunning ? "上次同步被中断(网络中断或应用退出)" : (st.error ? String(st.error) : undefined),
                networkError: staleRunning ? true : (st.networkError === true || undefined),
                cancelled: st.cancelled === true || rawPhase === "cancelled" || undefined,
                paused: st.paused === true || rawPhase === "paused" || undefined,
                summary: st.summary,
            });
        }
    } catch {
        // 坏数据当没有
    }
}

function persistRunStates(): void {
    try {
        const out: Record<string, OdSyncRunState> = {};
        for (const [id, st] of runStates) out[id] = st;
        localStorage.setItem(OD_SYNC_STATE_KEY, JSON.stringify(out));
    } catch {
        // localStorage 不可用:只保留内存态
    }
}

function publishOdState(state: OdSyncRunState, persist = false): void {
    state.updatedAt = Date.now();
    runStates.set(state.taskId, state);
    if (persist) persistRunStates();
    try {
        window.dispatchEvent(new CustomEvent(OD_SYNC_STATE_EVENT, {detail: {...state}}));
    } catch {
        // 非浏览器环境(理论上不会走到)忽略
    }
}

export function getOdSyncState(taskId: string): OdSyncRunState | undefined {
    loadRunStates();
    return runStates.get(taskId);
}

export function getOdSyncStates(): Record<string, OdSyncRunState> {
    loadRunStates();
    const out: Record<string, OdSyncRunState> = {};
    for (const [id, st] of runStates) out[id] = st;
    return out;
}

/** 其他窗口改了 localStorage 后重读;本窗口正在跑的任务保留内存里的实时进度 */
export function reloadOdSyncStates(): Record<string, OdSyncRunState> {
    const localRunning = new Map<string, OdSyncRunState>();
    for (const [id, st] of runStates) {
        if (runningTasks.has(id)) localRunning.set(id, st);
    }
    runStatesLoaded = false;
    runStates.clear();
    loadRunStates();
    for (const [id, st] of localRunning) runStates.set(id, st);
    return getOdSyncStates();
}

export function isOdTaskRunning(taskId: string): boolean {
    return runningTasks.has(taskId);
}

// ----- 暂停/取消/继续 -----
// 同步主循环每个文件之间检查 AbortSignal:暂停/取消都让当前文件先完成,基线按文件
// 落盘,所以「继续同步」只需要重新跑一轮三方比对,已完成的文件会自动跳过。
type OdSyncControlAction = "pause" | "cancel";
interface ActiveOdRun {
    taskId: string;
    controller: AbortController;
    intent?: OdSyncControlAction;
}
const activeRuns = new Map<string, ActiveOdRun>();
const OD_CONTROL_KEY_PREFIX = "syfe-od-sync-control:";

function applyOdControl(taskId: string, action: OdSyncControlAction): boolean {
    const active = activeRuns.get(taskId);
    if (!active) return false;
    active.intent = action;
    const st = runStates.get(taskId);
    if (st?.phase === "running") {
        publishOdState({
            ...st,
            message: action === "pause"
                ? "正在暂停:当前文件完成后停止…"
                : "正在取消:当前文件完成后停止…",
        });
    }
    active.controller.abort();
    return true;
}

function requestOdControl(taskId: string, action: OdSyncControlAction): boolean {
    if (applyOdControl(taskId, action)) return true;
    // 任务可能跑在另一个窗口(自动同步)。用 localStorage 命令让持有 active run
    // 的窗口在 storage 事件里收到同一条暂停/取消指令。
    try {
        localStorage.setItem(OD_CONTROL_KEY_PREFIX + taskId, JSON.stringify({action, at: Date.now()}));
    } catch {
        // localStorage 不可用时退化为仅本窗口控制
    }
    // 本窗口没有 active run,但状态仍是 running:通常是插件刚重载、上次运行已中断。
    // 把状态收敛成暂停/取消,避免 UI 永远显示「同步中」却无法操作。
    const st = getOdSyncState(taskId);
    if (st?.phase === "running") {
        publishOdState({
            ...st,
            phase: action === "pause" ? "paused" : "cancelled",
            message: action === "pause" ? "已暂停,可继续同步" : "同步已取消(已完成部分保留)",
            error: undefined,
            cancelled: true,
            paused: action === "pause" || undefined,
            finishedAt: Date.now(),
        }, true);
        return true;
    }
    return false;
}

/** 暂停当前任务:当前文件完成后停止,保留基线与已完成文件。 */
export function pauseOdSyncTask(taskId: string): boolean {
    clearOdNetworkRetry(taskId);
    return requestOdControl(taskId, "pause");
}

/** 取消当前任务:当前文件完成后停止,保留基线与已完成文件;下次可重新开始。 */
export function cancelOdSyncTask(taskId: string): boolean {
    clearOdNetworkRetry(taskId);
    const active = activeRuns.get(taskId);
    if (active) return requestOdControl(taskId, "cancel");
    const st = getOdSyncState(taskId);
    if (st?.phase === "paused" || st?.phase === "running") {
        publishOdState({
            ...st,
            phase: "cancelled",
            message: "同步已取消(已完成部分保留)",
            error: undefined,
            cancelled: true,
            paused: undefined,
            finishedAt: Date.now(),
        }, true);
        return true;
    }
    return false;
}

/** 自动同步/实时同步上次尝试时间(用于面板估算下一次自动同步) */
export function getOdAutoLastTry(taskId: string): number {
    return autoLastTry.get(taskId) || 0;
}

// ----- 网络中断后的自动续同步 -----
// 网络故障不是“文件坏了”:保留基线/断点，短退避后重跑同一任务即可从已完成
// 文件之后继续。最多 5 次（10s/30s/60s/2min/5min），之后交回正常自动间隔；
// 浏览器 online 事件会立即打断等待，不必等满定时器。
const NETWORK_RETRY_DELAYS = [10_000, 30_000, 60_000, 120_000, 300_000];
const networkRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const networkRetryAttempts = new Map<string, number>();
let networkRetryPlugin: PluginWithConfig | null = null;

function clearOdNetworkRetry(taskId: string, resetAttempts = true): void {
    const timer = networkRetryTimers.get(taskId);
    if (timer) clearTimeout(timer);
    networkRetryTimers.delete(taskId);
    if (resetAttempts) networkRetryAttempts.delete(taskId);
}

function clearAllOdNetworkRetries(): void {
    for (const timer of networkRetryTimers.values()) clearTimeout(timer);
    networkRetryTimers.clear();
    networkRetryAttempts.clear();
}

async function saveOdLastSync(plugin: PluginWithConfig, taskId: string): Promise<void> {
    try {
        const fresh = parseOdSyncTasks(plugin.config?.odSyncTasks);
        const hit = fresh.find(t => t.id === taskId);
        if (!hit) return;
        hit.lastSyncTs = Date.now();
        await saveOdSyncTasks(plugin, fresh);
    } catch {
        // 回写失败不影响同步结果
    }
}

function scheduleOdNetworkRetry(plugin: PluginWithConfig, taskId: string): void {
    networkRetryPlugin = plugin;
    if (networkRetryTimers.has(taskId)) return;
    const attempt = networkRetryAttempts.get(taskId) || 0;
    if (attempt >= NETWORK_RETRY_DELAYS.length) {
        const st = runStates.get(taskId);
        if (st?.phase === "error" && st.networkError) {
            publishOdState({
                ...st,
                message: "网络仍不可用,已停止自动重试;可点「开始」或等下次自动同步",
            }, true);
        }
        return;
    }
    const delay = NETWORK_RETRY_DELAYS[attempt];
    networkRetryAttempts.set(taskId, attempt + 1);
    const timer = setTimeout(() => {
        networkRetryTimers.delete(taskId);
        void fireOdNetworkRetry(taskId);
    }, delay);
    networkRetryTimers.set(taskId, timer);
    const st = runStates.get(taskId);
    if (st?.phase === "error" && st.networkError) {
        publishOdState({
            ...st,
            message: `网络中断,${Math.round(delay / 1000)} 秒后自动重试…`,
        }, true);
    }
    console.warn(`[siyuan-file-editor] OneDrive 同步将在 ${Math.round(delay / 1000)}s 后自动重试:`, taskId);
}

async function fireOdNetworkRetry(taskId: string): Promise<void> {
    const plugin = networkRetryPlugin;
    if (!plugin) return;
    if (runningTasks.has(taskId)) {
        // 已有另一轮在跑,它的结束逻辑会决定是否再排一次。
        return;
    }
    const task = parseOdSyncTasks(plugin.config?.odSyncTasks).find(t => t.id === taskId);
    if (!task) {
        clearOdNetworkRetry(taskId);
        return;
    }
    const st = getOdSyncState(taskId);
    if (st?.preview) {
        clearOdNetworkRetry(taskId);
        return;
    }
    if (st?.phase === "paused" || st?.phase === "cancelled") {
        clearOdNetworkRetry(taskId);
        return;
    }
    const lock = acquireAutoLock(taskId);
    if (!lock) return;
    try {
        const report = await runOdSyncTask(plugin, task, false, undefined, {networkRetry: true});
        if (!report.cancelled) {
            await saveOdLastSync(plugin, taskId);
            clearOdNetworkRetry(taskId);
        } else {
            clearOdNetworkRetry(taskId);
        }
        console.log("[siyuan-file-editor] OneDrive 网络恢复后自动续同步完成:", formatLanSyncReport(report));
    } catch (e) {
        // runOdSyncTask 的错误分支已经安排了下一次退避;这里只记录。
        console.warn("[siyuan-file-editor] OneDrive 自动重试仍失败:", task.name || task.id, e);
    } finally {
        releaseAutoLock(taskId, lock);
    }
}

function handleOdOnline(): void {
    const plugin = networkRetryPlugin;
    if (!plugin) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    // 定时器等不到网络恢复:online 事件直接提前触发
    for (const [taskId, timer] of Array.from(networkRetryTimers)) {
        clearTimeout(timer);
        networkRetryTimers.delete(taskId);
        void fireOdNetworkRetry(taskId);
    }
    // 已耗尽重试次数、停在 error 的任务,网络恢复后再给一次机会
    for (const [taskId, st] of Object.entries(getOdSyncStates())) {
        if (st.phase !== "error" || !st.networkError) continue;
        if (st.preview) continue;
        if (runningTasks.has(taskId) || networkRetryTimers.has(taskId)) continue;
        networkRetryAttempts.delete(taskId);
        scheduleOdNetworkRetry(plugin, taskId);
    }
}

// 移动端切回前台时也补一次:部分 WebView 在后台恢复网络时不会派发 online。
function handleOdVisibility(): void {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
        handleOdOnline();
    }
}

/** 插件重载/应用被杀后,把没有心跳的 running 收敛成可重试的 error */
function reapStaleOdRuns(): void {
    reloadOdSyncStates();
    for (const [taskId, st] of Array.from(runStates)) {
        if (st.phase !== "running" || runningTasks.has(taskId)) continue;
        if (st.preview) continue;
        if (Date.now() - (Number(st.updatedAt) || st.startedAt) <= 90_000) continue;
        publishOdState({
            ...st,
            phase: "error",
            message: "上次同步被中断(网络中断或应用退出)",
            error: "上次同步被中断(网络中断或应用退出)",
            networkError: true,
            finishedAt: Date.now(),
        }, true);
        if (networkRetryPlugin) scheduleOdNetworkRetry(networkRetryPlugin, taskId);
    }
}

export interface OdSyncRunOptions {
    choices?: Record<string, SyncPlanChoice>;
    signal?: AbortSignal;
    /** 内部网络重试标记:不要重置退避计数,否则断网时会无限快速重试 */
    networkRetry?: boolean;
    /** 只处理这些相对路径(选择性拉取面板用;其余文件不扫描、不推送、不动基线) */
    onlyPaths?: string[];
    /** 覆盖任务方向(选择性拉取固定用 pull) */
    direction?: OdSyncTask["direction"];
}

/** 把选中路径拼成精确匹配的白名单，避免用户原有白名单/正则把选择性拉取挡掉 */
function exactPathRules(paths: string[]): string {
    return paths.map(rel => `^${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).join("\n");
}

export async function runOdSyncTask(plugin: PluginWithConfig, task: OdSyncTask, preview = false, onProgress?: LanSyncProgress, options?: OdSyncRunOptions): Promise<LanSyncReport> {
    const root = normOdRoot(task.remotePath);
    if (!task.remotePath || root === `${OD_PREFIX}/`) {
        throw new Error("请先配置 OneDrive 远端目录(onedrive:// 路径)");
    }
    const onlyPaths = Array.from(new Set((options?.onlyPaths || []).map(rel => String(rel || "").replace(/\\/g, "/")).filter(Boolean)));
    if (options?.onlyPaths && onlyPaths.length === 0) {
        throw new Error("没有选择要拉取的文件");
    }
    const direction = options?.direction || task.direction;
    const engineRules = onlyPaths.length ? {...task, includeRules: exactPathRules(onlyPaths)} : task;
    if (runningTasks.has(task.id)) {
        throw new Error(`任务「${task.name || task.id}」正在同步,请稍候`);
    }
    // 手动「开始/继续」或自动调度是一次新的尝试;内部网络重试则保留退避计数。
    if (!options?.networkRetry) clearOdNetworkRetry(task.id);
    // 授权已失效:直接给可执行结论,不等到 Graph 401 才报"令牌无效"
    if (odAuthNeedsReauth()) {
        throw new Error(getOdAuthIssue()?.message || "OneDrive 授权已失效,请重新授权");
    }
    runningTasks.add(task.id);
    // 移动端同步期间临时保持屏幕常亮；手动开关打开时由 screen-awake 自己叠加。
    const releaseAwake = holdScreenAwake();
    const startedAt = Date.now();
    const controller = new AbortController();
    const active: ActiveOdRun = {taskId: task.id, controller};
    activeRuns.set(task.id, active);
    let detachExternal: (() => void) | undefined;
    if (options?.signal) {
        if (options.signal.aborted) controller.abort();
        else {
            const forward = (): void => controller.abort();
            options.signal.addEventListener("abort", forward, {once: true});
            detachExternal = () => options.signal?.removeEventListener("abort", forward);
        }
    }
    let controlStorageHandler: ((e: StorageEvent) => void) | undefined;
    if (typeof window !== "undefined") {
        controlStorageHandler = (e: StorageEvent): void => {
            if (e.key !== OD_CONTROL_KEY_PREFIX + task.id || !e.newValue) return;
            if (activeRuns.get(task.id) !== active) return;
            try {
                const cmd = JSON.parse(e.newValue);
                if (Date.now() - Number(cmd?.at) > 15_000) return;
                if (cmd?.action === "pause" || cmd?.action === "cancel") {
                    active.intent = cmd.action;
                    controller.abort();
                }
            } catch {
                // 坏命令忽略
            }
        };
        window.addEventListener("storage", controlStorageHandler);
    }
    let state: OdSyncRunState = {
        taskId: task.id,
        phase: "running",
        message: preview ? "预览差异…" : "扫描本地与远端…",
        startedAt,
        preview,
    };
    publishOdState(state, true);
    // 每 20s 写一次心跳:应用被系统杀掉/断电后,下次启动能判断
    // localStorage 里的 running 已经失效,而不是继续显示“同步中”卡住操作。
    const heartbeatTimer = setInterval(() => {
        const cur = runStates.get(task.id);
        if (cur?.phase === "running" && runningTasks.has(task.id)) {
            runStates.set(task.id, {...cur, updatedAt: Date.now()});
            persistRunStates();
        }
    }, 20_000);
    const deletedItems: {rel: string; remoteId: string}[] = [];
    const flushDeletions = async (): Promise<void> => {
        if (!deletedItems.length) return;
        await recordOdDeletions(plugin, task, deletedItems);
        deletedItems.length = 0;
    };
    try {
        resetOdDirCache();
        const {fs: localFs, root: localRoot} = pickSyncFs(task);
        const contentHooks: any = {
            onSyncedVersion: (rel: string, dataBase64: string, size: number) => recordOdVersion(plugin, task, rel, dataBase64, "base", `同步内容 ${size} B`),
            onDiscardedLocal: (rel: string, dataBase64: string, size: number, note: string) => recordOdVersion(plugin, task, rel, dataBase64, "discardedLocal", note),
            onLocalDelete: (rel: string, dataBase64: string, size: number) => recordOdVersion(plugin, task, rel, dataBase64, "localDeleted", `云端已删,删除本机前留档 ${size} B`),
        };
        if (task.autoMergeText !== false) {
            contentHooks.autoMergeText = {
                maxBytes: 2 * 1024 * 1024,
                loadBase: (rel: string) => getOdBaseText(plugin, task.id, rel),
            };
        }
        const report = await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot,
            localFs,
            remote: odRemoteFs(plugin, task),
            remoteIdentity: root,
            direction,
            order: "pull-first",
            rules: engineRules,
            preserveFilteredBaseline: onlyPaths.length > 0,
            forcePullPaths: onlyPaths.length > 0 ? new Set(onlyPaths) : undefined,
            preview,
            onProgress: (msg: string) => {
                state = {...state, message: msg};
                publishOdState(state);
                onProgress?.(msg);
            },
            maxFileBytes: task.maxFileBytes && task.maxFileBytes > 0
                ? Math.min(task.maxFileBytes, odMaxFileBytes())
                : odMaxFileBytes(),
            choices: options?.choices,
            signal: controller.signal,
            mirrorDeletes: task.mirrorDeletes === true,
            baselineFlushMs: 5000,
            pathFilter: odScopeFilter(task, resolveTaskSyncScope(plugin.config, task.scopeId, task.scope)),
            contentHooks,
            onRemoteDeleted: (rel: string, remoteId?: string) => {
                if (remoteId) deletedItems.push({rel, remoteId: String(remoteId)});
            },
        });
        await flushDeletions();
        const paused = !!report.cancelled && active.intent === "pause";
        const cancelled = !!report.cancelled;
        const incomplete = !!report.incomplete && !preview && !cancelled;
        state = {
            ...state,
            phase: paused ? "paused" : cancelled ? "cancelled" : "done",
            message: paused
                ? "同步已暂停,可继续"
                : cancelled
                    ? "同步已取消(已完成部分保留)"
                    : incomplete
                        ? "同步完成,部分下载已保留断点,正在续传…"
                        : (preview ? "预览完成" : "同步完成"),
            finishedAt: Date.now(),
            cancelled: cancelled || undefined,
            paused: paused || undefined,
            networkError: undefined,
            summary: {
                pushed: report.pushed.length,
                pulled: report.pulled.length,
                deletedRemote: report.deletedRemote.length,
                deletedLocal: report.deletedLocal.length,
                remoteDeleted: report.remoteDeleted.length,
                conflicts: report.conflicts.length + report.conflictCopies.length,
                autoMerged: report.autoMerged?.length || 0,
                skipped: report.skipped.length,
            },
        };
        try {
            await recordOdSyncRun(plugin, task, {
                startedAt,
                preview,
                report,
                phase: paused ? "paused" : cancelled ? "cancelled" : "done",
                message: state.message,
                partial: onlyPaths.length > 0,
            });
        } catch {
            // 诊断记录失败不影响同步结果
        }
        publishOdState(state, true);
        if (incomplete) {
            scheduleOdNetworkRetry(plugin, task.id);
        } else if (!cancelled) {
            clearOdNetworkRetry(task.id);
        }
        return report;
    } catch (e) {
        await flushDeletions();
        const msg = String((e as Error)?.message || e);
        const transient = isTransientSyncError(e);
        const userCancelled = controller.signal.aborted;
        state = {
            ...state,
            phase: "error",
            message: msg,
            error: msg,
            finishedAt: Date.now(),
            networkError: transient && !userCancelled || undefined,
        };
        try {
            await recordOdSyncRun(plugin, task, {
                startedAt,
                preview,
                phase: "error",
                message: msg,
                error: msg,
            });
        } catch {
            // 诊断记录失败不覆盖原始同步错误
        }
        publishOdState(state, true);
        if (transient && !userCancelled && !preview) {
            scheduleOdNetworkRetry(plugin, task.id);
        } else {
            clearOdNetworkRetry(task.id);
        }
        throw e;
    } finally {
        clearInterval(heartbeatTimer);
        releaseAwake();
        detachExternal?.();
        if (controlStorageHandler && typeof window !== "undefined") {
            window.removeEventListener("storage", controlStorageHandler);
        }
        if (activeRuns.get(task.id) === active) activeRuns.delete(task.id);
        runningTasks.delete(task.id);
    }
}

export async function previewOdSyncTask(plugin: PluginWithConfig, task: OdSyncTask, onProgress?: LanSyncProgress, signal?: AbortSignal): Promise<LanSyncReport> {
    return await runOdSyncTask(plugin, task, true, onProgress, {signal});
}

// ===== 自动同步(按任务的 autoMinutes 轮询;插件卸载时停表) =====

let autoTimer: ReturnType<typeof setInterval> | null = null;
const autoLastTry = new Map<string, number>();

// 跨窗口租约:思源多窗口各有独立 JS 上下文,同一任务的自动同步只让一个窗口跑
const AUTO_LOCK_PREFIX = "syfe-od-autosync-lock:";
const AUTO_LOCK_TTL = 15 * 60_000;

function acquireAutoLock(taskId: string): string | null {
    const key = AUTO_LOCK_PREFIX + taskId;
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                const held = JSON.parse(raw);
                if (Number(held?.until) > Date.now()) return null;
            } catch {
                // 坏值按过期处理
            }
        }
        localStorage.setItem(key, JSON.stringify({token, until: Date.now() + AUTO_LOCK_TTL}));
        return token;
    } catch {
        return token; // localStorage 不可用:退化为单窗口语义
    }
}

function releaseAutoLock(taskId: string, token: string): void {
    const key = AUTO_LOCK_PREFIX + taskId;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const held = JSON.parse(raw);
        if (held?.token === token) localStorage.removeItem(key);
    } catch {
        // ignore
    }
}

export function startOdAutoSync(plugin: PluginWithConfig): void {
    stopOdAutoSync();
    networkRetryPlugin = plugin;
    if (typeof window !== "undefined") {
        window.addEventListener("online", handleOdOnline);
    }
    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", handleOdVisibility);
    }
    // 独立启动同步开关:关闭时不跑启动后 20s 的首轮检查,把自动同步的首次
    // 触发时间推到任务自己的间隔之后;开着才在启动高峰过后立即检查一次。
    const startupSync = plugin.config?.odSyncOnStartup === true;
    if (!startupSync) {
        const now = Date.now();
        for (const task of parseOdSyncTasks(plugin.config?.odSyncTasks)) {
            autoLastTry.set(task.id, now);
        }
    } else {
        setTimeout(() => void odAutoTick(plugin), 20_000);
    }
    autoTimer = setInterval(() => void odAutoTick(plugin), 60_000);
    startOdLiveSync(plugin);
    // 上次网络失败/应用被杀留下的可重试状态:启动后尽快接上,不要等 30 分钟自动间隔。
    setTimeout(() => {
        if (networkRetryPlugin !== plugin) return;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        const tasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
        for (const [taskId, st] of Object.entries(getOdSyncStates())) {
            if (st.phase !== "error" || !st.networkError) continue;
            if (st.preview) continue;
            // 只在开启了自动同步的任务上恢复;手动任务(autoMinutes=0)必须由用户点「开始」。
            // 否则一次崩溃留下的 error 状态会在每次启动时自动重跑,形成白屏死循环。
            const task = tasks.find(t => t.id === taskId);
            if (!task || (Number(task.autoMinutes) || 0) <= 0) continue;
            if (runningTasks.has(taskId) || networkRetryTimers.has(taskId)) continue;
            networkRetryAttempts.delete(taskId);
            scheduleOdNetworkRetry(plugin, taskId);
        }
    }, 5_000);
}

export function stopOdAutoSync(): void {
    if (autoTimer) {
        clearInterval(autoTimer);
        autoTimer = null;
    }
    if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOdOnline);
    }
    if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleOdVisibility);
    }
    clearAllOdNetworkRetries();
    networkRetryPlugin = null;
    stopOdLiveSync();
}

async function odAutoTick(plugin: PluginWithConfig): Promise<void> {
    reapStaleOdRuns();
    if (!isOneDriveConfigured()) return;
    // 授权失效时自动同步整体暂停:refresh token 已死,每轮都只会拿到同一批 401
    if (odAuthNeedsReauth()) return;
    const tasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
    if (tasks.length === 0) return;
    const now = Date.now();
    for (const task of tasks) {
        const minutes = Number(task.autoMinutes) || 0;
        if (minutes <= 0) continue;
        if (runningTasks.has(task.id)) continue;
        // 用户手动暂停后,自动同步不再自动恢复;必须手动「继续同步」。
        if (getOdSyncState(task.id)?.phase === "paused") continue;
        const last = Math.max(Number(task.lastSyncTs) || 0, autoLastTry.get(task.id) || 0);
        if (now - last < minutes * 60_000) continue;
        autoLastTry.set(task.id, now);
        const lock = acquireAutoLock(task.id);
        if (!lock) continue;
        try {
            // 首轮强制计划:自动同步绝不能在没有基线时直接大范围写文件。
            // 用户必须先点「计划同步」预览并执行一次,或手动「立即同步」。
            if (!(await hasSyncBaseline(plugin, task.id, deviceLocalRoot(task), normOdRoot(task.remotePath)))) {
                publishOdState({
                    taskId: task.id,
                    phase: "done",
                    message: "首轮同步需先生成计划(自动同步未修改文件)",
                    startedAt: now,
                    finishedAt: Date.now(),
                    preview: true,
                    summary: {pushed: 0, pulled: 0, deletedRemote: 0, deletedLocal: 0, remoteDeleted: 0, conflicts: 0, skipped: 0},
                }, true);
                continue;
            }
            const report = await runOdSyncTask(plugin, task, false);
            // 回写 lastSyncTs:重新读配置,避免覆盖对话框里未保存的编辑。
            // 暂停/取消不是完整同步,不能更新「上次同步」时间。
            if (!report.cancelled) {
                const fresh = parseOdSyncTasks(plugin.config?.odSyncTasks);
                const hit = fresh.find(t => t.id === task.id);
                if (hit) {
                    hit.lastSyncTs = Date.now();
                    await saveOdSyncTasks(plugin, fresh);
                }
            }
            console.log("[siyuan-file-editor] OneDrive 自动同步完成:", formatLanSyncReport(report));
        } catch (e) {
            console.error("[siyuan-file-editor] OneDrive 自动同步失败:", task.name || task.id, e);
        } finally {
            releaseAutoLock(task.id, lock);
        }
    }
}

// ===== 实时同步(桌面端 fs.watch;本地改动防抖后触发一次增量同步) =====
//
// 只负责「本机改动 → 尽快推一轮」;远端改动仍由 autoMinutes 轮询负责。
// 同步自身写回本地文件也会触发 watch,因此每轮完成后静默 5 秒,避免自激循环。

interface LiveWatch {
    watcher: any;
    timer: ReturnType<typeof setTimeout> | null;
    suppressUntil: number;
}

const liveWatches = new Map<string, LiveWatch>();
let livePlugin: PluginWithConfig | null = null;

function liveRootOf(task: OdSyncTask): string {
    try {
        const root = deviceLocalRoot(task);
        return toSystemPath(root, getWorkspacePath()) || root;
    } catch {
        return deviceLocalRoot(task);
    }
}

function shouldIgnoreLivePath(filename: string | Buffer | null): boolean {
    const text = String(filename || "").replace(/\\/g, "/");
    if (!text) return false;
    return /(^|\/)(\.git|node_modules|\.siyuan|\.tmp|trash)(\/|$)/i.test(text);
}

export function stopOdLiveSync(): void {
    for (const live of liveWatches.values()) {
        if (live.timer) clearTimeout(live.timer);
        try {
            live.watcher?.close?.();
        } catch {
            // 忽略
        }
    }
    liveWatches.clear();
    livePlugin = null;
}

export function startOdLiveSync(plugin: PluginWithConfig): void {
    stopOdLiveSync();
    livePlugin = plugin;
    if (!plugin || isMobileFrontend() || !isOneDriveConfigured()) return;
    // 授权失效时不装 watch:改了文件也推不上去,等重新授权后再起
    if (odAuthNeedsReauth()) return;
    const req = getNativeRequire();
    if (!req) return;
    let fs: any;
    try {
        fs = req("fs");
    } catch {
        return;
    }
    if (!fs?.watch) return;
    const tasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
    for (const task of tasks) {
        if (!task.liveSync || task.direction === "pull") continue;
        const root = liveRootOf(task);
        if (!root) continue;
        try {
            if (!fs.statSync(root).isDirectory()) continue;
        } catch {
            continue;
        }
        const live: LiveWatch = {watcher: null, timer: null, suppressUntil: 0};
        const schedule = (filename: string | Buffer | null): void => {
            if (Date.now() < live.suppressUntil || shouldIgnoreLivePath(filename)) return;
            if (live.timer) clearTimeout(live.timer);
            live.timer = setTimeout(() => {
                live.timer = null;
                void runLiveSync(task.id);
            }, 3500);
        };
        try {
            // Windows/macOS 支持 recursive;Linux 退化为根目录监听(改动仍会触发,子目录受限)
            const platform = (window as any).process?.platform || "";
            live.watcher = fs.watch(root, {recursive: platform === "win32" || platform === "darwin"}, (_event: string, filename: string | Buffer | null) => schedule(filename));
            liveWatches.set(task.id, live);
            console.log("[siyuan-file-editor] OneDrive 实时同步监听:", task.name || task.id, root);
        } catch (e) {
            console.warn("[siyuan-file-editor] OneDrive 实时同步无法监听:", task.name || task.id, e);
        }
    }
}

async function runLiveSync(taskId: string): Promise<void> {
    const plugin = livePlugin;
    if (!plugin || !isOneDriveConfigured()) return;
    if (odAuthNeedsReauth()) return;
    const task = parseOdSyncTasks(plugin.config?.odSyncTasks).find(t => t.id === taskId);
    const live = liveWatches.get(taskId);
    if (!task?.liveSync || !live || Date.now() < live.suppressUntil) return;
    if (runningTasks.has(task.id)) return;
    if (getOdSyncState(task.id)?.phase === "paused") return;
    const lock = acquireAutoLock(task.id);
    if (!lock) return;
    try {
        if (!(await hasSyncBaseline(plugin, task.id, deviceLocalRoot(task), normOdRoot(task.remotePath)))) {
            console.log("[siyuan-file-editor] OneDrive 实时同步跳过:首轮需先生成计划", task.name || task.id);
            return;
        }
        const report = await runOdSyncTask(plugin, task, false);
        live.suppressUntil = Date.now() + 5000;
        if (!report.cancelled) {
            const fresh = parseOdSyncTasks(plugin.config?.odSyncTasks);
            const hit = fresh.find(t => t.id === task.id);
            if (hit) {
                hit.lastSyncTs = Date.now();
                await saveOdSyncTasks(plugin, fresh);
            }
        }
        console.log("[siyuan-file-editor] OneDrive 实时同步完成:", formatLanSyncReport(report));
    } catch (e) {
        console.error("[siyuan-file-editor] OneDrive 实时同步失败:", task.name || task.id, e);
    } finally {
        releaseAutoLock(task.id, lock);
    }
}
