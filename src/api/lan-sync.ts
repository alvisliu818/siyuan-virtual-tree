// 局域网同步文件:两台设备各跑一份思源 + 本插件互相同步选定的目录。
// 服务端仅桌面端(需要 Node http);**移动端作为客户端** —— 本地文件走思源内核 API
// (/data/... 内核路径),对端请求走 localHttp(桌面 Node 直连,移动端内核代理)。
//
// 协议(HTTP JSON,鉴权头 x-lansync-token):
//   GET  /api/lan-sync/ping                → {device, roots:[{id,name}]}  roots=本机全部任务的 localRoot
//   GET  /api/lan-sync/list?rootId=...     → {files: {rel: {size, mtimeMs}}}
//   GET  /api/lan-sync/read?rootId=&path=  → {data: base64}
//   POST /api/lan-sync/write               → {rootId, path, data(base64), mtimeMs}
//   POST /api/lan-sync/delete              → {rootId, path}
//
// 同步模型(与 library-sync 一致的三方比对,刻意不对称的安全边界):
//   基线 = 上次同步成功时两侧的 size/mtime 快照
//   本地删除 → 提交对端删除(本端是用户亲手删的)
//   对端删除 → 只报告,不删本地(不可逆操作宁可不自动做)
//   两侧都改 → 冲突,跳过并列出,绝不静默覆盖
//   无基线且两侧都有 → 冲突跳过(猜哪侧对赌注太大)
import type {Plugin} from "siyuan";
import {getNativeRequire} from "../utils/native-require";
import {isNativeFsAvailable} from "./native-fs";
import {toSystemPath, getWorkspacePath} from "../utils/system-path";
import {isDesktopSyncIgnoredPath, DEFAULT_SYNC_IGNORE_PATH} from "../utils/sync-defaults";
import {isKernelPath, joinPath} from "../utils/path";
import {isMobileFrontend} from "../utils/platform";
import {holdScreenAwake} from "../utils/screen-awake";
import {readDir, readBinaryFile, removeFile} from "./file";
import {localHttp} from "./search-service";
import {DirEntry} from "../types";
import {agentRootsAll, findAgentForRoot, forwardToAgent, handleAgentUpgrade} from "./lan-sync-agent";
import {mergeTextThreeWay} from "../utils/version-diff";

// Plugin 泛型上没有 config 字段(插件实例才有),统一收窄
type PluginWithConfig = Plugin & {config: any};

// Node 模块取用(getNativeRequire 可能为 null,统一抛可读错误)
function reqNode(): any {
    const req = getNativeRequire();
    if (!req) throw new Error("Node 集成不可用(需要思源桌面端)");
    return req;
}

// 内核内部目录(回收站/快照等),任何后端都不同步
function isKernelInternalRel(rel: string): boolean {
    return rel.split("/").includes(".siyuan");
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
export function isTransientSyncError(e: unknown): boolean {
    const err = e as any;
    const code = String(err?.code || "");
    if (code === "OD_BROWSER_DOWNLOAD_INCOMPLETE") return true;
    // 主动取消也要从逐文件 catch 里抛出去,交给同步引擎标记 cancelled;
    // 但 runOdSyncTask 的自动重试会检查 signal.aborted,不会重试取消操作。
    if (err?.name === "AbortError") return true;
    const status = Number(err?.status);
    if (status === 429 || (status >= 500 && status <= 599)) return true;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    const msg = String(err?.message || e || "");
    return /(failed to fetch|networkerror|network request failed|fetch failed|load failed|econnreset|econnrefused|etimedout|enetunreach|ehostunreach|epipe|socket hang up|network is unreachable|internet disconnected|err_internet_disconnected|请求超时|下载超时|网络中断|连接被中断|连接超时|请求已取消|network down|offline)/i.test(msg);
}

// 单文件传输上限:超限跳过(局域网 JSON base64 传输,体积敏感)
const MAX_FILE_BYTES = 50 * 1024 * 1024;
// 目录递归扫描的文件数上限(防失控);只统计通过任务规则的条目
const MAX_SCAN_FILES = 50000;

export interface LanSyncTask {
    id: string;             // 本机唯一;服务端把每个任务的 localRoot 作为共享根按 id 暴露
    name: string;
    localRoot: string;      // 本端目录:桌面端可为内核路径 /data/... 或系统绝对路径;移动端**必须**是 /data/...
    remoteUrl: string;      // 对端 http://host:port(服务端 = 对端桌面端)
    remoteRootId: string;   // 对端共享根 id(ping 返回的 roots)
    remoteToken: string;    // 对端令牌(空 = 用本端令牌)
    direction: "both" | "push" | "pull";
    includeRules: string;   // 白名单正则,每行一条(相对路径,/ 分隔;空 = 全部包含)
    excludeRules: string;   // 黑名单正则,每行一条(命中即排除,优先于白名单)
    /** 自动同步间隔(分钟;0/空 = 关闭) */
    autoMinutes?: number;
    /** 本机文件变化后自动同步(桌面端 fs.watch;移动端不生效) */
    liveSync?: boolean;
    /** 本任务单文件上限(空 = 默认:桌面 50MB / 移动端 20MB) */
    maxFileBytes?: number;
    lastSyncTs?: number;
}

export type SyncPlanKind = "push" | "pull" | "deleteRemote" | "remoteDeleted" | "conflict" | "skip";
export type SyncPlanChoice = "keepLocal" | "keepRemote" | "skip" | "deleteLocal";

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

export interface LanSyncReport {
    pushed: string[];
    pulled: string[];
    deletedRemote: string[];
    remoteDeleted: string[];   // 对端已删除但本地保留,仅报告
    deletedLocal: string[];    // 用户确认后删除的本机文件(云端已删)
    conflicts: string[];
    conflictCopies: string[];  // 冲突已留副本("原路径 → 副本路径")
    autoMerged?: string[];     // 非重叠文本自动合并
    skipped: string[];         // 超限/读取失败等
    plan: SyncPlanItem[];
    cancelled?: boolean;
    /** 有文件只下载了一部分(断点仍在),本轮不能算完整同步;调用方应尽快再跑一次续传 */
    incomplete?: boolean;
}

export function emptyLanSyncReport(): LanSyncReport {
    return {pushed: [], pulled: [], deletedRemote: [], remoteDeleted: [], deletedLocal: [], conflicts: [], conflictCopies: [], autoMerged: [], skipped: [], plan: []};
}

// ===== 任务存取(配置里的 lanSyncTasks JSON 串) =====

export function parseLanSyncTasks(raw: string | undefined): LanSyncTask[] {
    if (!raw) return [];
    try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) return [];
        return data.filter((t: any) => t && typeof t.id === "string" && typeof t.localRoot === "string") as LanSyncTask[];
    } catch {
        return [];
    }
}

export function serializeLanSyncTasks(tasks: LanSyncTask[]): string {
    return JSON.stringify(tasks);
}

export async function saveLanSyncTasks(plugin: PluginWithConfig, tasks: LanSyncTask[]): Promise<void> {
    plugin.config.lanSyncTasks = serializeLanSyncTasks(tasks);
    const {saveConfig} = await import("../utils/config");
    await saveConfig(plugin, plugin.config);
}

// ===== 规则匹配(白/黑名单正则,每行一条,匹配相对路径) =====

function compileRules(text: string): RegExp[] {
    const out: RegExp[] = [];
    for (const line of String(text || "").split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try {
            out.push(new RegExp(t));
        } catch {
            // 无效正则忽略(设置面板保存时会校验并提示)
        }
    }
    return out;
}

/** 相对路径是否通过任务的规则(黑名单优先;白名单空 = 全部包含)。 */
export function relPathAllowed(task: {includeRules: string; excludeRules: string; localRoot?: string}, rel: string): boolean {
    const norm = rel.replace(/\\/g, "/");
    // 内核内部目录(.siyuan:回收站/快照/索引)绝不同步 —— 远端列表若含它们,
    // 不拦会把内核内部文件当"对端新文件"拉到本地 .siyuan,污染内核数据
    if (isKernelInternalRel(norm)) return false;
    // 固定默认排除工作空间 data/external:移动端 OneDrive 外部资料暂存目录。
    // 路径来自设置(默认 data/external,留空关闭),与任务黑名单无关;移动端任务不受影响。
    if (task.localRoot) {
        const cfg = (window as any)?.syfePlugin?.config;
        const ignorePath = typeof cfg?.syncIgnorePath === "string" ? cfg.syncIgnorePath : DEFAULT_SYNC_IGNORE_PATH;
        if (isDesktopSyncIgnoredPath(task.localRoot, norm, getWorkspacePath(), isMobileFrontend(), ignorePath)) {
            return false;
        }
    }
    for (const re of compileRules(task.excludeRules)) {
        if (re.test(norm)) return false;
    }
    const includes = compileRules(task.includeRules);
    if (includes.length === 0) return true;
    return includes.some(re => re.test(norm));
}

// ===== 服务端 =====

let server: any = null;
let serverPort = 0;
let serverToken = "";

export function lanSyncServerPort(): number {
    return serverPort;
}

// 内核路径(/data/...)转系统绝对路径;已是绝对路径原样返回
function resolveRootAbs(localRoot: string): string {
    return toSystemPath(localRoot, getWorkspacePath()) || localRoot;
}

// 本机共享根:全部任务的 localRoot(id → 系统绝对路径)。
function serverRoots(): Array<{id: string; name: string; abs: string}> {
    const plugin = (window as any).syfePlugin;
    if (!plugin) return [];
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    return tasks.map(t => ({
        id: t.id,
        name: t.name || t.id,
        abs: resolveRootAbs(t.localRoot),
    }));
}

function json(res: any, code: number, data: any): void {
    const body = JSON.stringify(data);
    res.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, x-lansync-token",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    });
    res.end(body);
}

function readBody(req: any): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_FILE_BYTES * 4 / 3 + 1024 * 1024) {
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

// 递归收集 {rel: {size, mtimeMs}};跳过符号链接;上限 MAX_SCAN_FILES。
// allow 在遍历期生效:被黑名单排除的大目录(.obsidian 等)整棵跳过,
// 否则扫描上限会被排除内容吃光,真正的同步文件一个都进不来。
function walkFiles(
    f: any,
    pathMod: any,
    abs: string,
    rel: string,
    out: Record<string, {size: number; mtimeMs: number; ctimeMs?: number}>,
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
        const childAbs = pathMod.join(abs, e.name);
        const childRel = rel ? rel + "/" + e.name : e.name;
        if (allow && !allow(e.isDirectory() ? childRel + "/" : childRel)) continue;
        if (e.isDirectory()) {
            walkFiles(f, pathMod, childAbs, childRel, out, allow);
            if (Object.keys(out).length >= MAX_SCAN_FILES) return;
        } else if (e.isFile()) {
            try {
                const st = f.statSync(childAbs);
                out[childRel] = {size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs};
            } catch { /* 单文件失败忽略 */ }
        }
    }
}

function ensureParentDirs(f: any, pathMod: any, absFile: string): void {
    const dir = pathMod.dirname(absFile);
    f.mkdirSync(dir, {recursive: true});
}

async function handleRequest(plugin: Plugin, req: any, res: any): Promise<void> {
    const url = String(req.url || "");
    const pathname = url.split("?")[0];
    const query = new URLSearchParams(url.split("?")[1] || "");
    const token = String(req.headers["x-lansync-token"] || "");
    if (!serverToken || token !== serverToken) {
        json(res, 401, {error: "令牌不匹配"});
        return;
    }
    const roots = serverRoots();
    const findRoot = (id: string) => {
        const t = roots.find(r => r.id === id);
        return t ? t.abs : null;
    };

    // 设备隧道:rootId 命中某个 agent 注册的根时,请求整条转发给该 agent 执行
    // (移动端没有 Node,用内核 API 在隧道另一端执行,结果形状与本地实现一致)
    const tryAgentRoute = async (op: string, rootId: string, args: Record<string, unknown>): Promise<boolean> => {
        const agent = findAgentForRoot(rootId);
        if (!agent) return false;
        try {
            const result = await forwardToAgent(agent, {op, rootId, ...args});
            json(res, 200, result);
        } catch (e) {
            json(res, 502, {error: `设备隧道失败: ${(e as Error)?.message || e}`});
        }
        return true;
    };

    if (req.method === "OPTIONS") {
        json(res, 200, {ok: true});
        return;
    }

    if (pathname === "/api/lan-sync/ping" && req.method === "GET") {
        json(res, 200, {
            device: "SiYuan",
            // 本地任务根 + 各 agent 设备上报的根(移动端经隧道接入)
            roots: [...roots.map(r => ({id: r.id, name: r.name})), ...agentRootsAll()],
        });
        return;
    }
    if (pathname === "/api/lan-sync/list" && req.method === "GET") {
        if (await tryAgentRoute("list", query.get("rootId") || "", {})) return;
        const abs = findRoot(query.get("rootId") || "");
        if (!abs) {
            json(res, 404, {error: "共享根不存在(对端可能没有同名任务)"});
            return;
        }
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const files: Record<string, {size: number; mtimeMs: number}> = {};
        walkFiles(f, pathMod, abs, "", files);
        json(res, 200, {files});
        return;
    }
    if (pathname === "/api/lan-sync/read" && req.method === "GET") {
        if (await tryAgentRoute("read", query.get("rootId") || "", {rel: query.get("path") || ""})) return;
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
            const st = f.statSync(full);
            if (st.size > MAX_FILE_BYTES) {
                json(res, 413, {error: `文件超过 ${MAX_FILE_BYTES} 字节上限`});
                return;
            }
            const data = f.readFileSync(full);
            const st2 = f.statSync(full);
            json(res, 200, {data: data.toString("base64"), mtimeMs: st2.mtimeMs, size: st2.size});
        } catch (e) {
            json(res, 500, {error: String((e as Error)?.message || e)});
        }
        return;
    }
    if (pathname === "/api/lan-sync/write" && req.method === "POST") {
        try {
            const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
            if (await tryAgentRoute("write", String(body.rootId || ""), {
                rel: String(body.path || ""),
                dataBase64: String(body.data || ""),
                mtimeMs: Number(body.mtimeMs) || 0,
            })) return;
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
            ensureParentDirs(f, pathMod, full);
            const buf = Buffer.from(String(body.data || ""), "base64");
            f.writeFileSync(full, buf);
            // 对齐对端的 mtime,后续三方比对的基线才有稳定参照
            const mtimeMs = Number(body.mtimeMs);
            if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
                try {
                    f.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
                } catch { /* utimes 失败不影响写入 */ }
            }
            const st = f.statSync(full);
            json(res, 200, {ok: true, size: st.size, mtimeMs: st.mtimeMs});
        } catch (e) {
            json(res, 500, {error: String((e as Error)?.message || e)});
        }
        return;
    }
    if (pathname === "/api/lan-sync/delete" && req.method === "POST") {
        try {
            const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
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
            f.unlinkSync(full);
            json(res, 200, {ok: true});
        } catch (e) {
            json(res, 500, {error: String((e as Error)?.message || e)});
        }
        return;
    }
    json(res, 404, {error: "未知端点"});
}

// 启动服务端(幂等:已运行先停再起)。失败抛错(端口占用等),调用方提示。
export async function startLanSyncServer(plugin: PluginWithConfig): Promise<void> {
    if (!isNativeFsAvailable()) {
        throw new Error("局域网同步需要思源桌面端");
    }
    stopLanSyncServer();
    const nreq = reqNode();
    const http = nreq("http");
    const port = Number(plugin.config?.lanSyncPort) || 39099;
    // 令牌:空则自动生成一次并落盘
    let token = String(plugin.config?.lanSyncToken || "");
    if (!token) {
        token = "lst" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
        plugin.config.lanSyncToken = token;
        const {saveConfig} = await import("../utils/config");
        await saveConfig(plugin, plugin.config);
    }
    serverToken = token;
    server = http.createServer((req: any, res: any) => {
        void handleRequest(plugin, req, res).catch(e => {
            try {
                json(res, 500, {error: String((e as Error)?.message || e)});
            } catch { /* 响应已发出 */ }
        });
    });
    // 设备隧道:agent(移动端等跑不了服务端的端)经 WebSocket 升级接入
    server.on("upgrade", (req: any, socket: any) => {
        handleAgentUpgrade(req, socket, serverToken);
    });
    await new Promise<void>((resolve, reject) => {
        server.once("error", (e: any) => reject(new Error(`端口 ${port} 监听失败: ${e?.message || e}`)));
        server.listen(port, "0.0.0.0", () => resolve());
    });
    serverPort = port;
}

export function stopLanSyncServer(): void {
    if (server) {
        try {
            server.close();
        } catch { /* 忽略 */ }
        server = null;
    }
    serverPort = 0;
    serverToken = "";
}

export function isLanSyncServerRunning(): boolean {
    return server !== null && serverPort > 0;
}

// ===== 客户端(对端 HTTP 调用) =====

function remoteHeaders(task: LanSyncTask): Record<string, string> {
    return {"x-lansync-token": task.remoteToken || (window as any).syfePlugin?.config?.lanSyncToken || ""};
}

function remoteUrl(task: LanSyncTask, pathQuery: string): string {
    const base = (task.remoteUrl || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) return "http://" + base + pathQuery;
    return base + pathQuery;
}

// 客户端请求走 localHttp:桌面端 Node http 直连;移动端/浏览器端经思源内核代理
// (/api/network/proxy 或旧版 /api/fetch/proxy),绕过跨域与 mixed-content 限制。
// 大文件同步耗时,超时放宽到 120s。
async function remoteJson(task: LanSyncTask, pathQuery: string, method: "GET" | "POST", body?: string): Promise<any> {
    const headers = remoteHeaders(task);
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const resp = await localHttp(remoteUrl(task, pathQuery), method, headers, body ?? null, 120000);
    const text = new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes));
    let data: any = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        // 非 JSON 响应按空处理,下面的 status 检查给出错误
    }
    if (resp.status < 200 || resp.status >= 300) {
        throw new Error(data?.error || `请求失败: HTTP ${resp.status}`);
    }
    return data;
}

export interface LanPingResult {
    device: string;
    roots: Array<{id: string; name: string}>;
}

export async function lanPing(task: LanSyncTask): Promise<LanPingResult> {
    return await remoteJson(task, "/api/lan-sync/ping", "GET") as LanPingResult;
}

async function lanList(task: LanSyncTask): Promise<Record<string, {size: number; mtimeMs: number}>> {
    const data = await remoteJson(task, `/api/lan-sync/list?rootId=${encodeURIComponent(task.remoteRootId)}`, "GET");
    return data?.files || {};
}

async function lanRead(task: LanSyncTask, rel: string): Promise<{data: string; mtimeMs: number; size: number}> {
    return await remoteJson(task, `/api/lan-sync/read?rootId=${encodeURIComponent(task.remoteRootId)}&path=${encodeURIComponent(rel)}`, "GET");
}

async function lanWrite(task: LanSyncTask, rel: string, dataBase64: string, mtimeMs: number): Promise<{size: number; mtimeMs: number}> {
    const body = await remoteJson(task, "/api/lan-sync/write", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel, data: dataBase64, mtimeMs}));
    // 服务端 utimes 后回读的真实值;agent 隧道同形状
    return {size: Number(body?.size) || 0, mtimeMs: Number(body?.mtimeMs) || 0};
}

async function lanDelete(task: LanSyncTask, rel: string): Promise<void> {
    await remoteJson(task, "/api/lan-sync/delete", "POST", JSON.stringify({rootId: task.remoteRootId, path: rel}));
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
}

/** 上一轮基线里可用于“跳过重复哈希”的本端状态 */
interface ScanHint {
    size: number;
    mtimeMs: number;
    hash?: string;
}

interface SyncFs {
    /** 递归清单;allow 用于遍历期整棵跳过被规则排除的目录(目录传 "rel/") */
    scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>): Promise<Record<string, FileMeta>>;
    read(root: string, rel: string): Promise<{dataBase64: string; size: number}>;
    write(root: string, rel: string, dataBase64: string, mtimeMs: number): Promise<void>;
    /** 单文件状态(pull 后取真实 mtime 记基线;拿不到返回 null) */
    stat(root: string, rel: string): Promise<FileMeta | null>;
    /** 删除单个本机文件(仅在用户确认“云端已删 → 删除本机”时调用) */
    remove?(root: string, rel: string): Promise<void>;
}

function metaOf(rel: string, e: {size: number; mtimeMs: number}): FileMeta | null {
    if (isKernelInternalRel(rel)) return null; // 内核内部目录不同步
    return e;
}

const nativeSyncFs: SyncFs = {
    async scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>): Promise<Record<string, FileMeta>> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const crypto = nreq("crypto");
        let rootStat: any;
        try {
            rootStat = f.statSync(root);
        } catch {
            throw new Error(`本地同步目录不存在或无法读取：「${root}」`);
        }
        if (!rootStat.isDirectory()) throw new Error(`本地同步目录不是文件夹：「${root}」`);
        const files: Record<string, {size: number; mtimeMs: number; ctimeMs?: number}> = {};
        walkFiles(f, pathMod, root, "", files, allow);
        const out: Record<string, FileMeta> = {};
        for (const [rel, meta] of Object.entries(files)) {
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
                        const buf = f.readFileSync(pathMod.join(root, rel));
                        if (buf.length === m.size) {
                            hash = rememberHash(key, "sha256:" + crypto.createHash("sha256").update(buf).digest("hex"));
                        }
                    } catch { /* 单文件读失败:回退 size+mtime */ }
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
    async read(root: string, rel: string): Promise<{dataBase64: string; size: number}> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = pathMod.join(root, rel);
        const st = f.statSync(full);
        const buf = f.readFileSync(full);
        return {dataBase64: buf.toString("base64"), size: st.size};
    },
    async write(root: string, rel: string, dataBase64: string, mtimeMs: number): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        const full = pathMod.join(root, rel);
        ensureParentDirs(f, pathMod, full);
        f.writeFileSync(full, Buffer.from(dataBase64, "base64"));
        if (Number.isFinite(mtimeMs) && mtimeMs > 0) {
            try {
                f.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
            } catch { /* 忽略 */ }
        }
    },
    async stat(root: string, rel: string): Promise<FileMeta | null> {
        try {
            const nreq = reqNode();
            const f = nreq("fs");
            const pathMod = nreq("path");
            const st = f.statSync(pathMod.join(root, rel));
            return {size: st.size, mtimeMs: st.mtimeMs};
        } catch {
            return null;
        }
    },
    async remove(root: string, rel: string): Promise<void> {
        const nreq = reqNode();
        const f = nreq("fs");
        const pathMod = nreq("path");
        f.unlinkSync(pathMod.join(root, rel));
    },
};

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
    const bin = atob(b64);
    // 显式以 ArrayBuffer 为底(TS 5.7 的 BlobPart 类型要求,见 api/file.ts writeBinaryFile 同款处理)
    const buf = new ArrayBuffer(bin.length);
    const out = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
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
        const actual = await sha256Hex(bytes);
        return !!actual && actual.toLowerCase() === h.slice("sha256:".length);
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

// 内核路径 → 移动端安全写:逐级建父目录(putFile isDir 幂等,已存在报错也忽略)
async function kernelEnsureDirs(root: string, rel: string): Promise<void> {
    const segs = rel.split("/").slice(0, -1).filter(Boolean);
    let cur = root.replace(/\/+$/, "");
    for (const seg of segs) {
        cur = cur + "/" + seg;
        try {
            const fd = new FormData();
            fd.append("path", cur);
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
    }
}

// agent 设备隧道执行器:把隧道请求落到本机内核 API。rootId 形如 "agent:<deviceId>:<taskId>",
// 去前缀后按本机任务解析(本机任务通过 agent 注册为共享根)。结果形状与 server 各端点一致,
// 对发起同步的客户端透明。
export async function executeAgentOp(op: string, rootId: string, args: any): Promise<any> {
    const plugin = (window as any).syfePlugin;
    const taskId = String(rootId).replace(/^agent:[^:]*:/, "");
    const task = parseLanSyncTasks(plugin?.config?.lanSyncTasks).find(t => t.id === taskId);
    if (!task) throw new Error(`本机没有可共享的任务「${taskId}」(agent 只暴露本机同步任务)`);
    if (op === "list") {
        return {files: await kernelSyncFs.scan(task.localRoot, rel => relPathAllowed(task, rel))};
    }
    const rel = String(args?.rel || "");
    if (!rel || rel.includes("..")) throw new Error("参数无效");
    if (op === "read") {
        const buf = await kernelSyncFs.read(task.localRoot, rel);
        const st = await kernelSyncFs.stat(task.localRoot, rel);
        return {data: buf.dataBase64, size: buf.size, mtimeMs: st?.mtimeMs || 0};
    }
    if (op === "write") {
        await kernelSyncFs.write(task.localRoot, rel, String(args.dataBase64 || ""), Number(args.mtimeMs) || 0);
        const st = await kernelSyncFs.stat(task.localRoot, rel);
        return {ok: true, size: st?.size || 0, mtimeMs: st?.mtimeMs || 0};
    }
    if (op === "delete") {
        await removeFile(joinPath(task.localRoot, rel));
        return {ok: true};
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

const kernelSyncFs: SyncFs = {
    async scan(root: string, allow?: (rel: string) => boolean, hints?: Record<string, ScanHint>): Promise<Record<string, FileMeta>> {
        try {
            await readDir(root);
        } catch {
            throw new Error(`本地同步目录不存在或无法读取：「${root}」（移动端请确认 /data/... 路径）`);
        }
        const out: Record<string, FileMeta> = {};
        let count = 0;
        // 本地目录读取限并发:移动端内核 API 每次都要走一次 HTTP,
        // 串行递归在几千个目录上会非常慢;4 路并发足以掩盖往返延迟。
        const DIR_CONCURRENCY = 4;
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
            if (count >= MAX_SCAN_FILES) return;
            let entries: DirEntry[];
            try {
                entries = (await withDirSlot(() => readDir(dir))) as DirEntry[];
            } catch {
                return;
            }
            const childDirs: Promise<void>[] = [];
            for (const e of entries || []) {
                if ((e as any).isSymlink) continue;
                const childRel = rel ? rel + "/" + e.name : e.name;
                if (isKernelInternalRel(childRel)) continue;
                if (allow && !allow(e.isDir ? childRel + "/" : childRel)) continue;
                if (e.isDir) {
                    childDirs.push(walk(joinPath(dir, e.name), childRel));
                    continue;
                }
                count++;
                const updated = Number((e as any).updated);
                let meta: FileMeta = {
                    size: Number(e.size) || 0,
                    mtimeMs: Number.isFinite(updated) && updated > 0 ? updated * 1000 : 0,
                };
                // 移动端 putFile 后 readDir 可能短暂返回 0 字节(目录缓存未刷新)。
                // 这种文件如果按 0 字节参与比对,会被误判成"本机改坏了"甚至重下;
                // 用 readBinaryFile 回读真实长度修正一次。基线明确记录它本来就是
                // 0 字节且 mtime 未变时,不必每轮都回读。
                const hint = hints?.[childRel];
                const knownEmpty = !!hint && hint.size === 0 && hint.mtimeMs > 0 && hint.mtimeMs === meta.mtimeMs;
                if (meta.size === 0 && !knownEmpty) {
                    try {
                        const probed = new Uint8Array(await readBinaryFile(joinPath(root, childRel)));
                        meta = {...meta, size: probed.length};
                    } catch { /* 真 0 字节或读失败,保持原值 */ }
                }
                out[childRel] = meta;
            }
            if (childDirs.length > 0) await Promise.all(childDirs);
        };
        await walk(root, "");

        // 扫描阶段不再无差别读取每个小文件:只有“基线里有哈希、但当前
        // size/mtime 变了”的文件才需要重算哈希确认内容是否真的变了。
        // 首轮同步(没有基线)和未变文件因此完全不读文件内容。
        const hashJobs = Object.entries(out).filter(([rel, m]) => {
            if (m.size > HASH_MAX_BYTES) return false;
            if (!hints) return true;
            const hint = hints[rel];
            if (!hint || !hint.hash) return false;
            return !(hint.size === m.size && hint.mtimeMs > 0 && hint.mtimeMs === m.mtimeMs);
        });
        let hashCursor = 0;
        const hashWorkers = Array.from({length: Math.min(4, hashJobs.length)}, async () => {
            while (true) {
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
    async write(root: string, rel: string, dataBase64: string, mtimeMs: number): Promise<void> {
        await kernelEnsureDirs(root, rel);
        const fd = new FormData();
        fd.append("path", joinPath(root, rel));
        fd.append("modTime", String(Math.round(Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : Date.now())));
        fd.append("file", new Blob([base64ToBytes(dataBase64)]), "file");
        const w = window as any;
        const token = w?.siyuan?.config?.api?.token || w?.siyuan?.config?.system?.conf?.api?.token;
        const resp = await fetch("/api/file/putFile", {
            method: "POST",
            headers: token ? {Authorization: `Token ${token}`} : {}, // 不设 Content-Type,让浏览器自动加 boundary
            body: fd,
        });
        if (!resp.ok) throw new Error(`写入文件失败: ${rel} (HTTP ${resp.status})`);
        const json = await resp.json();
        if (json.code !== 0) throw new Error(json.msg || `写入文件失败: ${rel}`);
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
        await removeFile(joinPath(root, rel));
    },
};

// 选后端:桌面端优先原生(任意路径);移动端强制内核后端且要求 /data/... 内核路径
// (OneDrive 同步等外部引擎复用)
export function pickSyncFs(task: {localRoot: string}): {fs: SyncFs; root: string} {
    if (isNativeFsAvailable() && !isMobileFrontend()) {
        return {fs: nativeSyncFs, root: resolveRootAbs(task.localRoot)};
    }
    if (isKernelPath(task.localRoot)) {
        return {fs: kernelSyncFs, root: task.localRoot};
    }
    throw new Error("移动端同步目录必须是工作空间内的内核路径(以 /data/ 开头)");
}

// ===== 基线快照(跨窗口共享,存插件存储) =====
//
// 逐文件 checkpoint:每处理完一个条目就更新内存基线并节流落盘(800ms),
// 而不是整轮结束才写。中途崩溃/关窗时,已推送成功的文件不会在下一轮被
// 误判成"两侧都改"而反复冲突。

interface BaselineEntry {
    size: number;
    localMtime: number;
    remoteSize: number;
    remoteMtime: number;
    /** 上次同步时两侧各自的内容哈希(缺失=该侧回退 size+mtime 判定) */
    localHash?: string;
    remoteHash?: string;
}

type BaselineStore = Record<string, Record<string, BaselineEntry>>; // taskId → rel → entry
const BASELINE_KEY = "lan-sync-baseline.json";
const BASELINE_SCOPE_KEY = "lan-sync-baseline-scope.json";

let baselineCache: BaselineStore | null = null;
let baselineScopeCache: Record<string, {localRoot: string; remoteIdentity: string}> | null = null;

function normBaselineScope(value: string): string {
    return String(value || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

async function loadBaselineScopes(plugin: Plugin): Promise<Record<string, {localRoot: string; remoteIdentity: string}>> {
    const cache = baselineScopeCache;
    if (cache) return cache;
    try {
        const data = await plugin.loadData(BASELINE_SCOPE_KEY);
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
        await plugin.saveData(BASELINE_SCOPE_KEY, JSON.parse(JSON.stringify(baselineScopeCache)));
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
let baselineWriteChain: Promise<void> = Promise.resolve();
let baselineFlushTimer: ReturnType<typeof setTimeout> | null = null;

async function loadBaseline(plugin: Plugin): Promise<BaselineStore> {
    if (baselineCache) return baselineCache;
    try {
        const data = await plugin.loadData(BASELINE_KEY);
        baselineCache = data && typeof data === "object" ? data as BaselineStore : {};
    } catch {
        baselineCache = {};
    }
    return baselineCache;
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
            if (remoteIdentity && scope.remoteIdentity !== normBaselineScope(remoteIdentity)) return false;
        }
    }
    return true;
}

function scheduleBaselineSave(plugin: Plugin): void {
    if (baselineFlushTimer) return;
    baselineFlushTimer = setTimeout(() => {
        baselineFlushTimer = null;
        void flushBaseline(plugin);
    }, 800);
}

async function flushBaseline(plugin: Plugin): Promise<void> {
    if (baselineFlushTimer) {
        clearTimeout(baselineFlushTimer);
        baselineFlushTimer = null;
    }
    if (!baselineCache) return;
    // 冻结快照,避免异步写盘期间基线继续变化
    const snapshot = JSON.parse(JSON.stringify(baselineCache)) as BaselineStore;
    baselineWriteChain = baselineWriteChain.then(async () => {
        try {
            await plugin.saveData(BASELINE_KEY, snapshot);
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
    /** 递归文件清单 {rel: {size, mtimeMs}} */
    list(): Promise<Record<string, FileMeta>>;
    read(rel: string): Promise<{dataBase64: string; size: number; mtimeMs: number}>;
    /** 写入;返回远端**真实** size/mtime(OneDrive 是服务端时间,LAN 是 utimes 后的值)与内容哈希 */
    write(rel: string, dataBase64: string, mtimeMs: number): Promise<{size: number; mtimeMs: number; hash?: string}>;
    /** 删除远端文件;返回远端对象 id(若后端提供),供回收站记录恢复线索 */
    remove(rel: string): Promise<string | void>;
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
        onMerged?: (rel: string, text: string) => void | Promise<void>;
    };
    /** 成功推送/拉取后,记录这一版的同步内容 */
    onSyncedVersion?: (rel: string, dataBase64: string, size: number) => void | Promise<void>;
    /** 冲突保留云端/只拉取时,被舍弃的本机内容 */
    onDiscardedLocal?: (rel: string, dataBase64: string, size: number, note?: string) => void | Promise<void>;
    /** 用户确认删除本机前,留一份可恢复内容 */
    onLocalDelete?: (rel: string, dataBase64: string, size: number) => void | Promise<void>;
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
    rules: {includeRules: string; excludeRules: string; localRoot?: string};
    preview?: boolean;
    onProgress?: LanSyncProgress;
    /** 覆盖单文件上限(OneDrive 分片上传后可放宽;LAN 仍用默认 50MB/20MB) */
    maxFileBytes?: number;
    /** 计划预览后用户对冲突/云端已删除文件的逐项选择(path → choice) */
    choices?: Record<string, SyncPlanChoice>;
    /** 取消信号:每个条目开始前检查,已开始的单个文件传输会跑完 */
    signal?: AbortSignal;
    /** 云端删除成功后回调(rel, 远端对象 id):OneDrive 用来记录回收站恢复线索 */
    onRemoteDeleted?: (rel: string, remoteId?: string) => void | Promise<void>;
    /** 任务级额外的路径过滤(同步范围开关);在任务白/黑名单之后再叠加 */
    pathFilter?: (rel: string) => boolean;
    contentHooks?: SyncContentHooks;
}

// 单文件传输上限:桌面 50MB / 移动端 20MB(移动端 base64 中转的内存峰值约 3×文件大小)
export function syncMaxFileBytes(): number {
    return isMobileFrontend() ? 20 * 1024 * 1024 : MAX_FILE_BYTES;
}

// 删除语义(EasySync automatic-handling-policy 对齐,刻意不对称的安全边界):
//   本地已删、远端还在(基线证明上次两侧都有) → 提交远端删除(用户亲手删的,可传播)
//   远端已删、本地还在 → **绝不自动删本地**;只报告保留观察;若本地相对基线已改
//     (用户在远端删除后继续编辑了本地)→ 推送本地新版本重建远端,否则本地编辑永远出不去
//   无基线一侧独有 → 当作该侧新文件(首次同步语义)
export async function runThreeWaySync(plugin: PluginWithConfig, opts: ThreeWaySyncOptions): Promise<LanSyncReport> {
    const report = emptyLanSyncReport();
    const {taskId, localRoot, localFs, remote, direction, rules, preview = false, onProgress, choices, signal, onRemoteDeleted, order = "push-first", pathFilter, contentHooks, remoteIdentity} = opts;
    const cap = opts.maxFileBytes && opts.maxFileBytes > 0 ? opts.maxFileBytes : syncMaxFileBytes();
    const pushable = direction !== "pull";
    const pullable = direction !== "push";
    // 让远端后端把取消信号带到正在等待的 HTTP 请求上,而不是等当前文件跑完。
    remote.setSignal?.(signal);
    const plan = (rel: string, kind: SyncPlanKind, l?: FileMeta, r?: FileMeta, reason?: string): void => {
        report.plan.push({path: rel, kind, size: l?.size, remoteSize: r?.size, ...(reason ? {reason} : {}), ...(choices?.[rel] ? {choice: choices[rel]} : {})});
    };
    const aborted = (): boolean => !!signal?.aborted;
    const checkAbort = (): boolean => {
        if (!aborted()) return false;
        report.cancelled = true;
        return true;
    };

    // 取消可能发生在扫描/远端 list 的 await 中:网络请求被 Abort 打断后
    // 会抛 ECONNRESET 等错误,不能把它当同步失败——只要 signal 已 abort,
    // 就把已完成的报告标记为 cancelled 返回,由调用方展示「已取消/暂停」。
    try {
    onProgress?.("扫描本地与远端...");
    const allowPath = (rel: string): boolean => relPathAllowed(rules, rel) && (!pathFilter || pathFilter(rel));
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
    // 本地读目录和云端 delta 互不依赖:并行跑,移动端总耗时接近两者较大值,
    // 而不是本地扫完再等一轮 Graph 请求。
    const [allLocal, allRemote] = await Promise.all([
        localFs.scan(localRoot, allowPath, scanHints),
        remote.list(),
    ]);
    if (checkAbort()) return report;
    // 任务规则只作用于**同步范围**(双方都按同一套规则过滤,范围不一致的一侧条目按"另一侧不存在"处理)
    const local: Record<string, FileMeta> = {};
    for (const [rel, st] of Object.entries(allLocal)) {
        if (allowPath(rel)) local[rel] = st;
    }
    const remoteMap: Record<string, FileMeta> = {};
    for (const [rel, st] of Object.entries(allRemote)) {
        if (allowPath(rel)) remoteMap[rel] = st;
    }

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
    if (prevScope && (prevScope.localRoot !== scope.localRoot
        || (remoteIdentity && prevScope.remoteIdentity !== scope.remoteIdentity))) {
        baselineAll[taskId] = {};
        baseline = {};
        scopes[taskId] = scope;
        await flushBaseline(plugin);
        await saveBaselineScopes(plugin);
        onProgress?.("本端/远端目录已变更，已重置同步基线");
    } else if (!prevScope) {
        scopes[taskId] = scope;
        await saveBaselineScopes(plugin);
    }
    // 安全阀：本地扫描为空/只剩极少数文件但基线仍有一大批条目，最可能是
    // 移动端路径错、目录未就绪，或任务换过本端根。若继续按三方比对，会把
    // 每一个远端文件判成「本机已删除」并清空云端。
    const localCount = Object.keys(local).length;
    const scopedBaselineCount = Object.keys(baseline).filter(allowPath).length;
    const remoteMissingLocal = Object.keys(baseline)
        .filter(rel => allowPath(rel) && !local[rel] && remoteMap[rel]).length;
    const massRemoteDeletion = remoteMissingLocal >= 20
        && scopedBaselineCount > 0
        && localCount <= scopedBaselineCount * 0.25
        && remoteMissingLocal >= scopedBaselineCount * 0.5;
    if (pushable && scopedBaselineCount > 0 && (localCount === 0 || massRemoteDeletion)) {
        throw new Error(
            `本地同步目录「${localRoot}」只扫描到 ${localCount} 个文件，但同步基线里有 ${scopedBaselineCount} 项，` +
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
            scheduleBaselineSave(plugin);
        }
    };
    // 同侧前后比较:有哈希用哈希,任何一侧缺哈希就回退 size+mtime
    const localChangedOf = (l: FileMeta, b: BaselineEntry): boolean =>
        l.hash && b.localHash ? l.hash !== b.localHash : l.size !== b.size || l.mtimeMs !== b.localMtime;
    const remoteChangedOf = (r: FileMeta, b: BaselineEntry): boolean =>
        r.hash && b.remoteHash ? r.hash !== b.remoteHash : r.size !== b.remoteSize || r.mtimeMs !== b.remoteMtime;
    // 未改动/跳过时顺手把补算出来的哈希写进基线(旧基线升级后下一轮即可走哈希)
    const refresh = (b: BaselineEntry, l?: FileMeta, r?: FileMeta): BaselineEntry => ({
        ...b,
        ...(l?.hash ? {localHash: l.hash} : {}),
        ...(r?.hash ? {remoteHash: r.hash} : {}),
    });
    const rels = Array.from(new Set([...Object.keys(local), ...Object.keys(remoteMap), ...Object.keys(baseline)]));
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

    // 推送(本地读→远端写→按远端真实 mtime/size/hash 记基线)
    const doPush = async (rel: string, meta: FileMeta): Promise<void> => {
        if (choices?.[rel] === "skip") {
            report.skipped.push(`${rel}(用户跳过)`);
            return;
        }
        const buf = await localFs.read(localRoot, rel);
        const wr = await remote.write(rel, buf.dataBase64, meta.mtimeMs);
        report.pushed.push(rel);
        let localHash = meta.hash;
        if (!localHash && meta.size <= HASH_MAX_BYTES) {
            localHash = await sha256Hex(base64ToBytes(buf.dataBase64));
        }
        commit(rel, {
            size: meta.size,
            localMtime: meta.mtimeMs,
            remoteSize: wr?.size && wr.size > 0 ? wr.size : meta.size,
            remoteMtime: wr?.mtimeMs && wr.mtimeMs > 0 ? wr.mtimeMs : meta.mtimeMs,
            ...(localHash ? {localHash} : {}),
            ...(wr?.hash ? {remoteHash: wr.hash} : {}),
        });
        // 每个文件完成后立即落盘基线:批量同步中途退出时,
        // 已完成的文件必须被下一次扫描识别为"已同步",不能重新下载/上传。
        if (!preview) await flushBaseline(plugin);
        if (!preview && contentHooks?.onSyncedVersion) {
            try {
                await contentHooks.onSyncedVersion(rel, buf.dataBase64, meta.size);
            } catch (e) {
                console.warn("[siyuan-file-editor] 记录同步版本失败:", rel, e);
            }
        }
    };
    // 拉取(远端读→本地写 modTime 对齐→**stat 回读校验落地**,size 不符视为失败不记基线)
    const doPull = async (rel: string, rmeta: FileMeta): Promise<void> => {
        if (choices?.[rel] === "skip") {
            report.skipped.push(`${rel}(用户跳过)`);
            return;
        }
        const buf = await remote.read(rel);
        const downloaded = base64ToBytes(buf.dataBase64);
        if (rmeta.hash && !(await verifyRemoteContentHash(downloaded, rmeta.hash))) {
            throw new Error("下载内容哈希与云端记录不一致,已拒绝写入");
        }
        await localFs.write(localRoot, rel, buf.dataBase64, buf.mtimeMs || rmeta.mtimeMs);
        const st = await localFs.stat(localRoot, rel);
        if (!st || (rmeta.size > 0 && st.size !== rmeta.size)) {
            throw new Error(`写入后校验失败(期望 ${rmeta.size} 字节,实际 ${st ? st.size : "无"})`);
        }
        report.pulled.push(rel);
        // 数据已在手,顺手算本地哈希(>8MB 不算,与 scan 口径一致)
        let localHash: string | undefined;
        if (rmeta.size <= HASH_MAX_BYTES) {
            localHash = await sha256Hex(downloaded);
        }
        commit(rel, {
            size: rmeta.size,
            localMtime: st.mtimeMs,
            remoteSize: rmeta.size,
            remoteMtime: rmeta.mtimeMs,
            ...(localHash ? {localHash} : {}),
            ...(rmeta.hash ? {remoteHash: rmeta.hash} : {}),
        });
        // 文件已经真正写回本端(stat 校验通过)才提交;提交后立刻持久化,
        // 保证用户中途退出/刷新后,下一轮扫描不会把该文件当成"远端新增"重下。
        if (!preview) await flushBaseline(plugin);
        if (!preview && contentHooks?.onSyncedVersion) {
            try {
                await contentHooks.onSyncedVersion(rel, buf.dataBase64, rmeta.size);
            } catch (e) {
                console.warn("[siyuan-file-editor] 记录同步版本失败:", rel, e);
            }
        }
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
        const max = Math.max(64 * 1024, Math.min(hook.maxBytes || 2 * 1024 * 1024, cap, 8 * 1024 * 1024));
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
        const merged = mergeTextThreeWay(baseText, localText, remoteText);
        if (!merged.ok || merged.text === undefined) return false;
        const bytes = new TextEncoder().encode(merged.text);
        await localFs.write(localRoot, rel, bytesToBase64(bytes), Date.now());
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
    const resolveConflict = async (rel: string, l: FileMeta, r: FileMeta): Promise<void> => {
        if (l.size > cap || r.size > cap) {
            throw new Error(`超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB`);
        }
        if (pullable && !pushable) {
            // 仅拉取:远端胜。本地旧版留本地副本,再拉远端覆盖原路径。
            const localBuf = await localFs.read(localRoot, rel);
            const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
            await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs);
            reserved.add(copyRel);
            report.conflictCopies.push(`${rel} → ${copyRel}`);
            await rememberDiscarded(rel, localBuf.dataBase64, l.size, `仅拉取冲突,本机版本另存为 ${copyRel}`);
            await doPull(rel, r);
            return;
        }
        // 双向/仅推送:本地胜。远端旧版留远端副本,再推本地覆盖原路径。
        const remoteBuf = await remote.read(rel);
        const copyRel = conflictCopyRel(rel, r.mtimeMs, meta => sameCopySize(meta, r));
        await remote.write(copyRel, remoteBuf.dataBase64, remoteBuf.mtimeMs || r.mtimeMs);
        reserved.add(copyRel);
        report.conflictCopies.push(`${rel} → ${copyRel}`);
        await doPush(rel, l);
    };

    for (let index = 0; index < rels.length; index++) {
        const rel = rels[index];
        if (index === 0 || index % 20 === 0 || index === rels.length - 1) {
            onProgress?.(`同步中 ${index + 1}/${rels.length}：${rel}`);
        }
        if (checkAbort()) break;
        const l = local[rel];
        const r = remoteMap[rel];
        const b = baseline[rel];
        if (!l && !r) {
            // 两侧都已删除(或规则把两侧都排除了):基线退役,别让它永远挂着
            commit(rel, null);
            continue;
        }
        if (l && !r) {
            if (b) {
                const everRemote = b.remoteSize > 0 || b.remoteMtime > 0;
                // 远端已删、本地还在:本地已改 → 推送重建远端;未改 → 只报告保留基线
                const localChanged = localChangedOf(l, b);
                const choice = choices?.[rel];
                if (localChanged && pushable) {
                    if (l.size > cap) {
                        report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                        plan(rel, "skip", l, undefined, "超过单文件上限");
                        commit(rel, refresh(b, l));
                        continue;
                    }
                    plan(rel, "push", l);
                    if (!preview) {
                        try {
                            await doPush(rel, l);
                        } catch (e) {
                            if (isTransientSyncError(e)) throw e;
                            report.skipped.push(`${rel}(推送失败: ${(e as Error)?.message || e})`);
                            commit(rel, refresh(b, l));
                        }
                    } else {
                        report.pushed.push(rel);
                        commit(rel, refresh(b, l));
                    }
                } else if (!everRemote) {
                    // 从未上过云的本端文件(典型:pull-only 多出来的旧副本):静默保留
                    commit(rel, refresh(b, l));
                } else {
                    // 云端已删、本机还在:默认保留本机;用户可确认删除本机,或保留并重新上传
                    plan(rel, "remoteDeleted", l, undefined, "云端已删除");
                    if (choice === "deleteLocal" && !preview) {
                        if (!localFs.remove) {
                            report.skipped.push(`${rel}(当前文件后端不支持删除本机文件)`);
                            commit(rel, refresh(b, l));
                        } else {
                            try {
                                if (!preview && contentHooks?.onLocalDelete) {
                                    try {
                                        const localBuf = await localFs.read(localRoot, rel);
                                        await contentHooks.onLocalDelete(rel, localBuf.dataBase64, l.size);
                                    } catch (e) {
                                        console.warn("[siyuan-file-editor] 记录待删本机版本失败:", rel, e);
                                    }
                                }
                                await localFs.remove(localRoot, rel);
                                report.deletedLocal.push(rel);
                                commit(rel, null);
                            } catch (e) {
                                report.skipped.push(`${rel}(删除本机失败: ${(e as Error)?.message || e})`);
                                commit(rel, refresh(b, l));
                            }
                        }
                    } else if (choice === "keepLocal" && pushable) {
                        if (l.size > cap) {
                            report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                            commit(rel, refresh(b, l));
                        } else if (!preview) {
                            try {
                                await doPush(rel, l);
                            } catch (e) {
                                if (isTransientSyncError(e)) throw e;
                                report.skipped.push(`${rel}(重新上传失败: ${(e as Error)?.message || e})`);
                                commit(rel, refresh(b, l));
                            }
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
                if (l.size > cap) {
                    report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                    plan(rel, "skip", l, undefined, "超过单文件上限");
                    continue;
                }
                plan(rel, "push", l);
                if (!preview) {
                    try {
                        await doPush(rel, l);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        report.skipped.push(`${rel}(推送失败: ${(e as Error)?.message || e})`);
                    }
                } else {
                    report.pushed.push(rel);
                }
            } else {
                // pull-only:本地多出来的文件不动,保持现状
                plan(rel, "skip", l, undefined, "仅拉取模式,本机文件不上传");
                commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: 0, remoteMtime: 0, ...(l.hash ? {localHash: l.hash} : {})});
            }
            continue;
        }
        if (!l && r) {
            if (b) {
                // 本地已删、远端还在 → 提交远端删除(基线不再保留该条目,删除定案)
                const choice = choices?.[rel];
                if (choice === "skip" && pushable) {
                    plan(rel, "deleteRemote", undefined, r, "用户跳过");
                    report.skipped.push(`${rel}(用户跳过)`);
                    commit(rel, refresh(b));
                    continue;
                }
                if (pushable) {
                    plan(rel, "deleteRemote", undefined, r, "本机已删除");
                    if (!preview) {
                        try {
                            const remoteId = await remote.remove(rel);
                            report.deletedRemote.push(rel);
                            commit(rel, null);
                            if (remoteId) await onRemoteDeleted?.(rel, String(remoteId));
                        } catch (e) {
                            if (isTransientSyncError(e)) throw e;
                            report.skipped.push(`${rel}(删除远端失败: ${(e as Error)?.message || e})`);
                            commit(rel, refresh(b));
                        }
                    } else {
                        report.deletedRemote.push(rel);
                        commit(rel, null);
                    }
                } else {
                    // pull-only 不允许传播删除:报告方向限制,保留基线
                    report.skipped.push(`${rel}(本地已删除,但方向为仅拉取,无法提交远端删除)`);
                    plan(rel, "skip", undefined, r, "仅拉取模式不传播删除");
                    commit(rel, refresh(b));
                }
            } else if (pullable) {
                // 远端新文件 → 拉取
                if (r.size > cap) {
                    report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                    plan(rel, "skip", undefined, r, "超过单文件上限");
                    continue;
                }
                plan(rel, "pull", undefined, r);
                if (!preview) {
                    try {
                        await doPull(rel, r);
                    } catch (e) {
                        if (isIncompleteDownload(e)) {
                            report.skipped.push(`${rel}(拉取未完成,断点已保留)`);
                            report.incomplete = true;
                        } else if (isTransientSyncError(e)) {
                            throw e;
                        } else {
                            report.skipped.push(`${rel}(拉取失败: ${(e as Error)?.message || e})`);
                        }
                    }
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
        if (localChanged && !remoteChanged && pushable) {
            if (l.size > cap) {
                report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                plan(rel, "skip", l, r, "超过单文件上限");
                continue;
            }
            plan(rel, "push", l, r, "本机已修改");
            if (!preview) {
                try {
                    await doPush(rel, l);
                } catch (e) {
                    if (isTransientSyncError(e)) throw e;
                    report.skipped.push(`${rel}(推送失败: ${(e as Error)?.message || e})`);
                    commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
                }
            } else {
                report.pushed.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        if (!localChanged && remoteChanged && pullable) {
            if (r.size > cap) {
                report.skipped.push(`${rel}(超过上限 ${(cap / 1024 / 1024).toFixed(0)}MB)`);
                plan(rel, "skip", l, r, "超过单文件上限");
                continue;
            }
            plan(rel, "pull", l, r, "云端已修改");
            if (!preview) {
                try {
                    await doPull(rel, r);
                } catch (e) {
                    if (isIncompleteDownload(e)) {
                        // 下载分片还在,只是本轮没下完:不推进基线,但可以先把
                        // 其余文件跑完;报告标记 incomplete,调用方马上再续传。
                        report.skipped.push(`${rel}(拉取未完成,断点已保留)`);
                        report.incomplete = true;
                        continue;
                    }
                    if (isTransientSyncError(e)) throw e;
                    report.skipped.push(`${rel}(拉取失败: ${(e as Error)?.message || e})`);
                    commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
                }
            } else {
                report.pulled.push(rel);
                commit(rel, refresh(b || {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs}, l, r));
            }
            continue;
        }
        // 两侧都改(或改的一侧不允许该方向)
        const conflictChoice = choices?.[rel];
        if (!b) {
            // 首次同步两侧都有且内容不同:不猜哪侧对。用户明确选择时才动文件,
            // 否则保留原样,基线记当前状态(下次不再反复报同一冲突)。
            if (conflictChoice === "keepLocal" && pushable) {
                plan(rel, "conflict", l, r, "首次同步:保留本机");
                if (!preview) {
                    try {
                        await resolveConflict(rel, l, r);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        report.skipped.push(`${rel}(保留本机失败: ${(e as Error)?.message || e})`);
                        commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                    }
                } else {
                    report.conflicts.push(rel);
                    commit(rel, {size: l.size, localMtime: l.mtimeMs, remoteSize: r.size, remoteMtime: r.mtimeMs});
                }
                continue;
            }
            if (conflictChoice === "keepRemote" && pullable) {
                plan(rel, "conflict", l, r, "首次同步:保留云端");
                if (!preview) {
                    try {
                        const localBuf = await localFs.read(localRoot, rel);
                        const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                        await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs);
                        reserved.add(copyRel);
                        report.conflictCopies.push(`${rel} → ${copyRel}`);
                        await rememberDiscarded(rel, localBuf.dataBase64, l.size, `首次同步保留云端,本机版本另存为 ${copyRel}`);
                        await doPull(rel, r);
                    } catch (e) {
                        if (isTransientSyncError(e)) throw e;
                        report.conflicts.push(rel);
                        report.skipped.push(`${rel}(保留云端失败: ${(e as Error)?.message || e})`);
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
        // 两侧都改:先尝试非重叠文本自动合并;失败再走人工冲突。
        if (!conflictChoice) {
            try {
                if (await tryAutoMerge(rel, l, r)) continue;
            } catch (e) {
                if (isTransientSyncError(e)) throw e;
                report.skipped.push(`${rel}(自动合并失败,转人工冲突: ${(e as Error)?.message || e})`);
            }
        }
        if (preview) {
            report.conflicts.push(rel);
            plan(rel, "conflict", l, r, "两侧都已修改");
            commit(rel, refresh(b, l, r));
            continue;
        }
        plan(rel, "conflict", l, r, conflictChoice === "skip" ? "用户选择跳过" : "两侧都已修改");
        if (conflictChoice === "skip") {
            report.conflicts.push(rel);
            commit(rel, refresh(b, l, r));
            continue;
        }
        if (conflictChoice === "keepRemote" && pullable) {
            try {
                // 保留云端:先把被舍弃的本机版本留一份副本,再拉云端覆盖原路径
                const localBuf = await localFs.read(localRoot, rel);
                const copyRel = conflictCopyRel(rel, l.mtimeMs, meta => sameCopy(meta, l));
                await localFs.write(localRoot, copyRel, localBuf.dataBase64, l.mtimeMs);
                reserved.add(copyRel);
                report.conflictCopies.push(`${rel} → ${copyRel}`);
                await rememberDiscarded(rel, localBuf.dataBase64, l.size, `保留云端,本机版本另存为 ${copyRel}`);
                await doPull(rel, r);
            } catch (e) {
                if (isTransientSyncError(e)) throw e;
                report.conflicts.push(rel);
                report.skipped.push(`${rel}(保留云端失败: ${(e as Error)?.message || e})`);
                commit(rel, refresh(b, l, r));
            }
            continue;
        }
        if (conflictChoice === "keepLocal" && !pushable) {
            // 仅拉取模式无法上传本机版本:保留本机原样,等用户改方向
            report.conflicts.push(rel);
            report.skipped.push(`${rel}(仅拉取模式无法保留本机版本到云端)`);
            commit(rel, refresh(b, l, r));
            continue;
        }
        try {
            await resolveConflict(rel, l, r);
        } catch (e) {
            if (isTransientSyncError(e)) throw e;
            report.conflicts.push(rel);
            report.skipped.push(`${rel}(冲突留副本失败: ${(e as Error)?.message || e})`);
            commit(rel, refresh(b, l, r));
        }
    }

    if (!preview) {
        baselineAll[taskId] = next;
        await flushBaseline(plugin);
    }
    return report;
    } catch (e) {
        // 取消/中断/异常也要把已经提交的文件基线落盘,
        // 否则下一次同步会按旧基线重新下载这些"已完成"的文件。
        if (!preview) await flushBaseline(plugin);
        if (aborted()) {
            report.cancelled = true;
            return report;
        }
        throw e;
    }
}

// LAN 远端实现:HTTP 对端直连/内核代理/agent 隧道请求(写入返回远端 utimes 后的真实值)
function lanRemoteFs(task: LanSyncTask): RemoteFs {
    return {
        list: () => lanList(task),
        read: async (rel) => {
            const rd = await lanRead(task, rel);
            return {dataBase64: rd.data, size: rd.size, mtimeMs: rd.mtimeMs};
        },
        write: async (rel, dataBase64, mtimeMs) => await lanWrite(task, rel, dataBase64, mtimeMs),
        remove: (rel) => lanDelete(task, rel),
    };
}

export interface LanSyncRunOptions {
    choices?: Record<string, SyncPlanChoice>;
    signal?: AbortSignal;
}

export async function runLanSyncTask(
    plugin: PluginWithConfig,
    task: LanSyncTask,
    preview = false,
    onProgress?: LanSyncProgress,
    options?: LanSyncRunOptions,
): Promise<LanSyncReport> {
    const {fs: localFs, root: localRoot} = pickSyncFs(task);
    const releaseAwake = holdScreenAwake();

    try {
        onProgress?.("连接对端...");
        const ping = await lanPing(task);
        if (!ping.roots.some(r => r.id === task.remoteRootId)) {
            throw new Error(`对端没有共享根「${task.remoteRootId}」(对端需建同名 id 的任务)`);
        }

        return await runThreeWaySync(plugin, {
            taskId: task.id,
            localRoot,
            localFs,
            remote: lanRemoteFs(task),
            remoteIdentity: `${(task.remoteUrl || "").trim().replace(/\/+$/, "")}|${task.remoteRootId}`,
            direction: task.direction,
            rules: task,
            preview,
            onProgress,
            maxFileBytes: task.maxFileBytes && task.maxFileBytes > 0
                ? Math.min(task.maxFileBytes, syncMaxFileBytes())
                : syncMaxFileBytes(),
            choices: options?.choices,
            signal: options?.signal,
        });
    } finally {
        releaseAwake();
    }
}

// 报告 → 可展示文本(空类别不显示)
export function formatLanSyncReport(report: LanSyncReport): string {
    const lines: string[] = [];
    const push = (label: string, list: string[]) => {
        if (list.length === 0) return;
        lines.push(`${label}(${list.length}):`);
        for (const it of list.slice(0, 50)) lines.push("  " + it);
        if (list.length > 50) lines.push(`  … 共 ${list.length} 条`);
    };
    push("推送远端", report.pushed);
    push("拉取本地", report.pulled);
    push("已提交远端删除", report.deletedRemote);
    push("远端已删除(本地保留)", report.remoteDeleted);
    push("已删除本机文件(远端已删)", report.deletedLocal);
    push("冲突已留副本", report.conflictCopies);
    if (report.autoMerged?.length) push("自动合并", report.autoMerged);
    push("冲突跳过", report.conflicts);
    push("其他跳过", report.skipped);
    if (lines.length === 0) lines.push("两侧已一致,无需同步");
    return lines.join("\n");
}
