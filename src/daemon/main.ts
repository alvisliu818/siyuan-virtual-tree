// 后台守护进程（daemon.js）。
//
// 为什么要有它：属性扫描（几千篇 frontmatter）、OCR（拉 Python 引擎）、整库级的长任务
// 都是「重活」，放在渲染进程里会跟编辑器抢主线程；进程一重启缓存也全丢。
// 这里用思源自带的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 拉起一个纯 Node 进程：
//
//   - 只监听 127.0.0.1 的随机端口，请求必须带一次性 token（每次启动重新生成）；
//   - 把端口/token/pid 写进插件数据目录的 daemon.json，前端读它来发现；
//   - 空闲 N 分钟自动退出（托盘常驻时 N=0，不退出）；
//   - 给了 --kernel-port 就跟随思源内核：内核退出后约 12 秒内自行退出，不留孤儿；
//   - OCR 用**常驻 Python worker**（stdin/stdout JSON 行），引擎只加载一次；
//   - 属性扫描直接走 fs（比内核 readDir 快一到两个数量级），按 mtime+size 增量，
//     缓存落盘，重启后第一次扫描也只读变化的文件。
//
// 该进程是独立产物 daemon.js，不影响「一个插件」的结构：plugin.json 仍只有一份，
// daemon.js 只是插件目录里的一个附属脚本（同 kernel.js / pty-helper.js 的做法）。
//
// 【必须第一条】浏览器全局垫片：局域网同步引擎按渲染进程写，靠这层垫片才能在
// 纯 Node 进程里原样跑（window/localStorage/fetch 相对路径）。import 顺序=求值顺序。
import "./lan-shim";
import {setLanHost} from "./lan-shim";
import * as http from "http";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {spawn, type ChildProcess} from "child_process";
import {compileFilter, isPathIndexable, type IndexFilter} from "../utils/index-filter";
import {parsePropertyNote, type PropertyNote} from "../utils/property-parse";
import {cleanOcrEnv, ocrEngineRoot, ocrVenvPython, resolveUvPath, toOcrLines} from "../utils/ocr-node";
import {OCR_ONE_SHOT_SOURCE, OCR_WORKER_SOURCE} from "../utils/ocr-scripts";
import {getLanSyncState, isLanTaskRunning, markLanSyncEngineInDaemon, runLanSync} from "../api/lan-sync-runtime";
import {countLanSyncReportFailures, type LanSyncTask} from "../api/lan-sync";
import {configureLanSyncAudit, resetLanSyncVerboseLog, createLanDaemonLogWriter, LAN_DAEMON_LOG_CHUNK_BYTES, LAN_DAEMON_LOG_KEEP_BYTES, LAN_DAEMON_LOG_MAX_BYTES} from "../api/lan-sync-events";
import {clearDetailLogAsync, detailEntries, seedDetailLogFromFileAsync} from "../utils/lan-detail-log";
import {lanHistoryFileName, type LanHistoryDoc} from "../utils/lan-history";
import {configureExternalStorage, lanSyncDataFolderPath} from "../utils/external-storage";
import {UnifiedIndexService} from "./unified-index";
import {synthesizeEdge} from "./edge-tts";

declare const __SYFE_VERSION__: string | undefined;

type OcrModel = "small" | "medium";

interface Args {
    dataDir: string;
    workspace: string;
    idleMinutes: number;
    tray: boolean;
    /** 思源内核 HTTP 端口；给了就跟随内核退出（内核没了服务也退） */
    kernelPort: number;
}

interface JobInfo {
    id: string;
    kind: string;
    startedAt: number;
    detail: string;
}

const VERSION = typeof __SYFE_VERSION__ === "string" ? __SYFE_VERSION__ : "0.0.0";

// ===== 参数 =====
function parseArgs(argv: string[]): Args {
    const out: Args = {dataDir: "", workspace: "", idleMinutes: 30, tray: false, kernelPort: 0};
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        const val = argv[i + 1];
        if (key === "--data-dir" && val) {
            out.dataDir = val;
            i++;
        } else if (key === "--workspace" && val) {
            out.workspace = val;
            i++;
        } else if (key === "--kernel-port" && val) {
            const n = Number(val);
            out.kernelPort = Number.isFinite(n) && n > 0 && n < 65536 ? Math.round(n) : 0;
            i++;
        } else if (key === "--idle" && val) {
            const n = Number(val);
            out.idleMinutes = Number.isFinite(n) && n >= 0 ? n : 30;
            i++;
        } else if (key === "--tray") {
            out.tray = true;
        }
    }
    if (!out.dataDir) out.dataDir = path.join(os.tmpdir(), "siyuan-virtual-tree-daemon");
    if (!out.workspace) out.workspace = "";
    fs.mkdirSync(out.dataDir, {recursive: true});
    return out;
}

const args = parseArgs(process.argv.slice(2));
const discoveryFile = path.join(args.dataDir, "daemon.json");
const logFile = path.join(args.dataDir, "daemon.log");

// 局域网同步引擎要访问内核 API（读基线/写同步记录都走 /api/file/*），
// 这里把内核地址与 token 垫进全局；内核端口由插件启动 daemon 时传 --kernel-port。
function kernelApiToken(): string {
    try {
        const conf = JSON.parse(fs.readFileSync(path.join(args.workspace, "conf", "conf.json"), "utf8"));
        return String(conf?.api?.token || "");
    } catch {
        return "";
    }
}
setLanHost({
    kernelBase: args.kernelPort ? `http://127.0.0.1:${args.kernelPort}` : "",
    token: kernelApiToken(),
    workspaceDir: args.workspace,
});
// 后台进程重启后把上一段落盘日志回填,否则「同步详细日志」页签会空白,
// 用户会以为日志功能没了。0.6.700：改为异步回填（不阻塞启动，服务就绪前新日志合并保留），
// 日志查询/清空路由等待回填结束后再读取或清空，避免启动竞态。
const detailLogSeed: Promise<number> = seedDetailLogFromFileAsync(args.workspace, {mergeLive: true});
void detailLogSeed.catch(() => undefined);
markLanSyncEngineInDaemon();

// ===== 日志（0.6.698：串行异步队列写入；超过 2MB 时异步按尾部保留最近 1MB 完整行，常量内存分块裁剪，参考 Syncthing Android b29ca0e3） =====
const daemonLogWriter = createLanDaemonLogWriter({
    filePath: logFile,
    maxBytes: LAN_DAEMON_LOG_MAX_BYTES,
    keepBytes: LAN_DAEMON_LOG_KEEP_BYTES,
    chunkBytes: LAN_DAEMON_LOG_CHUNK_BYTES,
    fs,
});
function log(msg: string): void {
    daemonLogWriter.log(`${new Date().toISOString()} ${msg}\n`);
}
/** 退出前等待队列中已排队日志落盘，避免退出/重复实例提示丢失；失败静默。 */
async function flushDaemonLogAndExit(code = 0): Promise<never> {
    try { await daemonLogWriter.flush(); } catch { /* 忽略 */ }
    process.exit(code);
}

log(`daemon start pid=${process.pid} version=${VERSION} workspace=${args.workspace} idle=${args.idleMinutes} tray=${args.tray}`);

// ===== 单实例守卫 =====
// 同一工作空间（同一 dataDir）只允许一个 daemon 存活。否则两个实例会互相覆盖
// daemon.json、各起一个托盘/OCR worker/同步任务，前端也说不清连到了哪一个。
//
// 规则：
// 1) daemon.json 里登记的实例活着且 kernelPort 相同 → 重复启动，本实例直接退出；
// 2) 登记实例活着但 kernelPort 不同（思源重启换了端口）→ 请旧实例退出，等它真正
//    结束后再接管（否则旧实例会一直躲在新实例后面）；
// 3) 并发启动靠 daemon.lock（O_EXCL 原子创建）串行化，只有一个能抢到锁并继续监听；
// 4) 持锁进程已退出或长时间没有健康响应时清理过期锁，避免崩溃/僵尸锁卡死启动。
const lockFile = path.join(args.dataDir, "daemon.lock");

interface DaemonDiscovery {
    pid: number;
    port: number;
    token: string;
    kernelPort: number;
    workspace?: string;
}

function readDiscoveryFile(): DaemonDiscovery | null {
    try {
        const raw = JSON.parse(fs.readFileSync(discoveryFile, "utf8"));
        if (!raw?.port || !raw?.token) return null;
        return {
            pid: Number(raw.pid) || 0,
            port: Number(raw.port),
            token: String(raw.token),
            kernelPort: Number(raw.kernelPort) || 0,
            workspace: raw.workspace ? String(raw.workspace) : undefined,
        };
    } catch {
        return null;
    }
}

function isPidAlive(pid: number): boolean {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: any) {
        return e?.code === "EPERM";
    }
}

function fetchDaemonHealth(info: {port: number; token: string}, timeoutMs = 1000): Promise<any | null> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: any) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const req = http.request({
            host: "127.0.0.1",
            port: info.port,
            path: "/health",
            method: "GET",
            headers: {"x-syfe-token": info.token},
            timeout: timeoutMs,
        }, (res) => {
            let data = "";
            res.setEncoding("utf8");
            res.on("data", (chunk) => { data += chunk; });
            res.on("end", () => {
                try {
                    const body = JSON.parse(data);
                    finish(res.statusCode === 200 && body?.ok ? body : null);
                } catch {
                    finish(null);
                }
            });
        });
        req.on("timeout", () => { req.destroy(); finish(null); });
        req.on("error", () => finish(null));
        req.end();
    });
}

function requestDaemonShutdown(info: {port: number; token: string}): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        const req = http.request({
            host: "127.0.0.1",
            port: info.port,
            path: "/shutdown",
            method: "POST",
            headers: {"x-syfe-token": info.token, "Content-Length": 0},
            timeout: 2000,
        }, (res) => {
            res.resume();
            res.on("end", finish);
        });
        req.on("timeout", () => { req.destroy(); finish(); });
        req.on("error", finish);
        req.end();
    });
}

async function waitDaemonGone(info: {pid: number; port: number; token: string}, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isPidAlive(info.pid)) return true;
        if (!(await fetchDaemonHealth(info, 600))) return true;
        await sleep(150);
    }
    return !isPidAlive(info.pid) || !(await fetchDaemonHealth(info, 600));
}

interface DaemonLockInfo {
    pid: number;
    token: string;
}

function readLockFile(): DaemonLockInfo | null {
    try {
        const raw = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        return {pid: Number(raw?.pid) || 0, token: String(raw?.token || "")};
    } catch {
        return null;
    }
}

function releaseOwnLock(): void {
    try {
        const cur = readLockFile();
        if (cur && cur.pid === process.pid && cur.token === token) fs.unlinkSync(lockFile);
    } catch {
        // ignore
    }
}

function sameWorkspacePath(a: string, b: string): boolean {
    const norm = (p: string) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return norm(a) === norm(b);
}

async function waitForHealthOfPid(pid: number, timeoutMs: number): Promise<{info: DaemonDiscovery; health: any} | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isPidAlive(pid)) return null;
        const disc = readDiscoveryFile();
        if (disc && disc.pid === pid) {
            const health = await fetchDaemonHealth(disc, 800);
            if (health) return {info: disc, health};
        }
        await sleep(200);
    }
    return null;
}

/** 已有健康实例时：同 kernelPort 判定重复；不同则请旧实例退出并等它真正结束。 */
async function resolveExistingDaemon(existing: {info: DaemonDiscovery; health: any}): Promise<"duplicate" | "takeover"> {
    const existingKernelPort = Number(existing.health?.kernelPort) || 0;
    if (existingKernelPort === args.kernelPort) {
        log(`已有后台服务在运行 pid=${existing.info.pid} port=${existing.info.port} kernelPort=${existingKernelPort}，本实例退出`);
        return "duplicate";
    }
    log(`检测到旧内核端口的后台服务 pid=${existing.info.pid} kernelPort=${existingKernelPort}（当前 ${args.kernelPort}），请求其退出后接管`);
    await requestDaemonShutdown(existing.info);
    const gone = await waitDaemonGone(existing.info, 5000);
    if (!gone) {
        log(`旧后台服务 pid=${existing.info.pid} 未在 5 秒内退出，本实例退出避免重复`);
        return "duplicate";
    }
    return "takeover";
}

async function acquireSingleton(): Promise<boolean> {
    // 1) 先看 daemon.json 里登记的实例是否健康（也覆盖升级前没有 daemon.lock 的旧版本）
    const disc = readDiscoveryFile();
    if (disc && disc.pid !== process.pid) {
        const sameWs = !disc.workspace || !args.workspace || sameWorkspacePath(disc.workspace, args.workspace);
        if (sameWs && isPidAlive(disc.pid)) {
            const health = await fetchDaemonHealth(disc, 1200);
            if (health) {
                const verdict = await resolveExistingDaemon({info: disc, health});
                if (verdict === "duplicate") return false;
            }
        }
    }

    // 2) 原子抢锁；并发启动时只有一个能拿到，其余等持锁方监听成功或退出后再决定
    const claimDeadline = Date.now() + 15000;
    for (;;) {
        let fd: number | null = null;
        try {
            fd = fs.openSync(lockFile, "wx");
            fs.writeSync(fd, JSON.stringify({
                pid: process.pid,
                token,
                startedAt: Date.now(),
                workspace: args.workspace,
                kernelPort: args.kernelPort,
            }));
            fs.closeSync(fd);
            fd = null;

            // 抢到锁后再复核一次 daemon.json：可能刚好有其它实例（含旧版本）先一步监听成功
            const after = readDiscoveryFile();
            if (after && after.pid !== process.pid) {
                const sameWs = !after.workspace || !args.workspace || sameWorkspacePath(after.workspace, args.workspace);
                if (sameWs && isPidAlive(after.pid)) {
                    const afterHealth = await fetchDaemonHealth(after, 1000);
                    if (afterHealth) {
                        const verdict = await resolveExistingDaemon({info: after, health: afterHealth});
                        if (verdict === "duplicate") {
                            releaseOwnLock();
                            return false;
                        }
                    }
                }
            }
            return true;
        } catch (e: any) {
            if (fd !== null) {
                try {
                    fs.closeSync(fd);
                } catch {
                    // ignore
                }
            }
            if (e?.code !== "EEXIST") {
                log(`获取后台服务单实例锁失败：${e?.message || e}`);
                return false;
            }
        }

        // 锁已存在：持锁实例活着就等它监听/恢复响应；已死或长时间无响应则当过期锁清理
        const lock = readLockFile();
        if (lock && lock.pid && lock.pid !== process.pid && isPidAlive(lock.pid)) {
            const ready = await waitForHealthOfPid(lock.pid, 6000);
            if (ready) {
                const verdict = await resolveExistingDaemon(ready);
                if (verdict === "duplicate") return false;
                // 旧实例已退出，下一轮重新抢锁
                continue;
            }
            if (isPidAlive(lock.pid)) {
                log(`持锁进程 pid=${lock.pid} 长时间无健康响应，清理过期锁并接管`);
            }
        }
        try {
            const cur = readLockFile();
            if (!cur || cur.pid === lock?.pid) fs.unlinkSync(lockFile);
        } catch {
            // 可能已被其它并发实例清理，忽略后重试
        }
        if (Date.now() >= claimDeadline) {
            log("获取后台服务单实例锁超时，本实例退出");
            return false;
        }
        await sleep(80);
    }
}

/** 监听成功后盯住 daemon.json：若已被更新的实例接管，本实例自行退出，避免残留多个后台服务。 */
function startOwnershipWatch(): void {
    const timer = setInterval(() => {
        if (shuttingDown) return;
        try {
            const cur = readDiscoveryFile();
            if (cur && cur.pid && cur.pid !== process.pid && cur.token !== token) {
                log(`daemon.json 已被其它后台服务接管 pid=${cur.pid}，本实例退出`);
                shutdown("superseded");
            }
        } catch {
            // ignore
        }
    }, 4000);
    timer.unref?.();
}

// ===== 状态 =====
const startedAt = Date.now();
const token = crypto.randomBytes(24).toString("hex");
let lastActivity = Date.now();
let port = 0;
const jobs = new Map<string, JobInfo>();
let shuttingDown = false;
const unifiedIndex = new UnifiedIndexService(args.workspace, (msg) => log(msg));

// ===== 局域网同步任务（引擎在 daemon 里跑，渲染层只下发任务+拉进度） =====
interface LanJob {
    taskId: string;
    controller: AbortController;
    progress: string;
    startedAt: number;
    done: boolean;
    finishedAt?: number;
    preview?: boolean;
    error?: string;
    report?: any;
    /** 本轮日志起点(seq),用来统计「这轮已经同步了哪些文件」 */
    logFrom?: number;
    /** 换网自动切换后的任务地址(由渲染层回写配置并记事件) */
    switchedUrl?: string;
}

// 轻量完成摘要:agent/移动端进度查询带 brief=1 时不能回传几 MB 的 report 明细数组,
// 只回各计数字段,移动端据此显示「同步完成 · 推送/拉取/跳过…」。
function lanReportCompactSummary(report: any): Record<string, any> {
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
const lanJobs = new Map<string, LanJob>();

function lanRunning(): boolean {
    for (const job of lanJobs.values()) if (!job.done) return true;
    return false;
}

function touch(): void {
    lastActivity = Date.now();
}

// ===== OCR 常驻 worker =====
class OcrWorker {
    private child: ChildProcess | null = null;
    private ready = false;
    private seq = 0;
    private waiters = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void; timer: any}>();
    private buffer = "";
    private stderr = "";
    private starting: Promise<void> | null = null;
    modelLoaded = "";

    get alive(): boolean {
        return !!this.child && this.ready;
    }

    async ensure(): Promise<void> {
        if (this.child && this.ready) return;
        if (this.starting) return this.starting;
        this.starting = this.spawnWorker().finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    private async spawnWorker(): Promise<void> {
        const py = await ensureVenv();
        const script = path.join(args.dataDir, "ocr-worker.py");
        fs.writeFileSync(script, "\ufeff" + OCR_WORKER_SOURCE.replace(/\r\n/g, "\n"), {encoding: "utf8"});
        const env = cleanOcrEnv(process.env as Record<string, string | undefined>);
        this.child = spawn(py, [script], {
            cwd: args.dataDir,
            env,
            windowsHide: true,
            stdio: ["pipe", "pipe", "pipe"],
        });
        this.ready = false;
        this.buffer = "";
        this.stderr = "";
        const child = this.child;
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => this.onStdout(chunk));
        child.stderr?.on("data", (chunk: string) => {
            this.stderr = (this.stderr + chunk).slice(-4000);
            log(`[ocr-worker] ${String(chunk).trim()}`);
        });
        child.on("exit", (code) => {
            log(`[ocr-worker] exit code=${code}`);
            this.ready = false;
            for (const [, w] of this.waiters) {
                clearTimeout(w.timer);
                w.reject(new Error(`OCR worker 退出（code=${code}）${this.stderr.slice(-300)}`));
            }
            this.waiters.clear();
            this.child = null;
        });
        await new Promise<void>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error("OCR worker 启动超时（引擎加载可能过慢）")), 120000);
            const check = () => {
                if (this.ready) {
                    clearTimeout(deadline);
                    resolve();
                }
            };
            this.readyWaiters.push(check);
            this.readyDeadline = deadline;
        });
    }

    private readyWaiters: Array<() => void> = [];
    private readyDeadline: any = null;

    private onStdout(chunk: string): void {
        this.buffer += chunk;
        for (;;) {
            const idx = this.buffer.indexOf("\n");
            if (idx < 0) break;
            const line = this.buffer.slice(0, idx).trim();
            this.buffer = this.buffer.slice(idx + 1);
            if (!line) continue;
            if (line === "__SYFE_READY__") {
                this.ready = true;
                log("[ocr-worker] ready");
                for (const fn of this.readyWaiters) fn();
                this.readyWaiters = [];
                if (this.readyDeadline) clearTimeout(this.readyDeadline);
                continue;
            }
            if (!line.startsWith("__SYFE_OCR__")) {
                log(`[ocr-worker] ${line.slice(0, 300)}`);
                continue;
            }
            let payload: any = null;
            try {
                payload = JSON.parse(line.slice("__SYFE_OCR__".length));
            } catch {
                continue;
            }
            const waiter = this.waiters.get(Number(payload?.id));
            if (!waiter) continue;
            this.waiters.delete(Number(payload.id));
            clearTimeout(waiter.timer);
            if (payload.ok) waiter.resolve(payload);
            else waiter.reject(new Error(String(payload.error || "OCR 失败")));
        }
    }

    async run(imagePath: string, model: OcrModel, timeoutMs: number): Promise<{txts: string[]; scores: number[]; ms: number}> {
        await this.ensure();
        if (!this.child?.stdin) throw new Error("OCR worker 不可用");
        const id = ++this.seq;
        const payload = JSON.stringify({id, path: imagePath, model});
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiters.delete(id);
                reject(new Error(`OCR 超时（${Math.round(timeoutMs / 1000)} 秒）`));
            }, timeoutMs);
            this.waiters.set(id, {resolve, reject, timer});
            try {
                this.child!.stdin!.write(payload + "\n");
            } catch (e) {
                clearTimeout(timer);
                this.waiters.delete(id);
                reject(new Error(`OCR 请求发送失败：${(e as Error)?.message || e}`));
            }
        });
    }

    stop(): void {
        try {
            this.child?.stdin?.write(JSON.stringify({op: "quit"}) + "\n");
        } catch {
            // ignore
        }
        setTimeout(() => {
            try {
                this.child?.kill();
            } catch {
                // ignore
            }
        }, 1500);
    }
}

const ocr = new OcrWorker();

async function runProcess(cmd: string, argv: string[], timeoutMs: number): Promise<{code: number; stdout: string; stderr: string}> {
    const env = cleanOcrEnv(process.env as Record<string, string | undefined>);
    return new Promise((resolve, reject) => {
        let child: ChildProcess;
        try {
            child = spawn(cmd, argv, {env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]});
        } catch (e) {
            reject(new Error(`启动进程失败：${(e as Error)?.message || e}`));
            return;
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
                child.kill();
            } catch {
                // ignore
            }
            reject(new Error(`进程超时（${Math.round(timeoutMs / 1000)} 秒）`));
        }, timeoutMs);
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (c: string) => {
            stdout += c;
        });
        child.stderr?.on("data", (c: string) => {
            stderr = (stderr + c).slice(-4000);
        });
        child.on("error", (e: any) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error(`进程启动失败：${e?.message || e}`));
        });
        child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({code: code ?? 0, stdout, stderr});
        });
    });
}

/** 首次调用时建持久 venv 并装依赖；之后直接复用。 */
async function ensureVenv(): Promise<string> {
    const py = ocrVenvPython(process.env as Record<string, string | undefined>, path, os, fs);
    if (fs.existsSync(py)) return py;
    const uv = resolveUvPath(process.env as Record<string, string | undefined>, path, fs);
    const root = ocrEngineRoot(process.env as Record<string, string | undefined>, path, os, fs);
    const venvDir = path.join(root, "ocr-venv");
    log(`首次准备 OCR 环境: ${venvDir}`);
    const venv = await runProcess(uv, ["venv", "--python", "3.13", venvDir], 180000);
    if (venv.code !== 0 || !fs.existsSync(py)) {
        throw new Error(`创建 OCR 环境失败，请确认已安装 uv。${(venv.stderr || venv.stdout).slice(0, 400)}`);
    }
    const install = await runProcess(uv, ["pip", "install", "--python", py, "--quiet", "rapidocr", "onnxruntime"], 600000);
    if (install.code !== 0) {
        throw new Error(`安装 OCR 依赖失败。${(install.stderr || install.stdout).slice(0, 500)}`);
    }
    return py;
}

/** worker 起不来时的兜底：一次性脚本。 */
async function ocrOneShot(imagePath: string, model: OcrModel, timeoutMs: number): Promise<{txts: string[]; scores: number[]; ms: number}> {
    const py = await ensureVenv();
    const dir = path.join(args.dataDir, "ocr-runner");
    fs.mkdirSync(dir, {recursive: true});
    const script = path.join(dir, "ocr-runner.py");
    fs.writeFileSync(script, "\ufeff" + OCR_ONE_SHOT_SOURCE.replace(/\r\n/g, "\n"), {encoding: "utf8"});
    const started = Date.now();
    const res = await runProcess(py, [script, imagePath, model], timeoutMs);
    const marker = res.stdout.split(/\r?\n/).find(line => line.startsWith("__SYOCR__"));
    if (!marker) throw new Error(`OCR 失败（退出码 ${res.code}）${res.stderr.slice(-400)}`);
    const payload = JSON.parse(marker.slice("__SYOCR__".length));
    return {txts: payload.txts || [], scores: payload.scores || [], ms: Date.now() - started};
}

async function ocrRequest(imagePath: string, model: OcrModel, timeoutMs: number): Promise<any> {
    if (!imagePath || !fs.existsSync(imagePath)) throw new Error(`图片不存在：${imagePath}`);
    const t0 = Date.now();
    let payload: {txts: string[]; scores: number[]; ms: number};
    try {
        payload = await ocr.run(imagePath, model, timeoutMs);
        ocr.modelLoaded = model;
    } catch (e) {
        log(`worker 失败，回退一次性：${(e as Error)?.message || e}`);
        payload = await ocrOneShot(imagePath, model, timeoutMs);
    }
    const lines = toOcrLines(payload.txts, payload.scores);
    return {
        ok: true,
        model,
        lines,
        text: lines.map(l => l.text.trim()).filter(Boolean).join("\n"),
        elapsedMs: Date.now() - t0,
        warm: true,
    };
}

// ===== 属性索引（直接 fs + 增量缓存） =====
interface ScanRoot {
    fs: string;
    virtual: string;
}

interface ScanFile {
    fsPath: string;
    virtual: string;
    mtimeMs: number;
    size: number;
}

interface CacheEntry {
    mtimeMs: number;
    size: number;
    note: PropertyNote | null;
}

const indexCache = new Map<string, CacheEntry>();
const indexCacheFile = path.join(args.dataDir, "index-cache.json");
// 解析口径变了（例如 TASK 开始收录无 frontmatter 笔记）就换个版本号，
// 旧缓存里的 note:null 不能继续当成“无任务”复用。
const INDEX_CACHE_VERSION = 3;
const SKIP_FIELD_KEYS = new Set(["title", "tags", "tag", "cover", "image", "banner", "poster", "thumbnail", "封面", "头图"]);
const MAX_FILES = 20000;
const MAX_BYTES = 1024 * 1024;
const MAX_DIRS = 40000;
const MAX_DEPTH = 24;
// 返回给前端的卡片上限：索引本身可以很大（缓存全量），但一次渲染 1 万张卡会拖垮界面
const MAX_NOTES = 3000;

function loadIndexCache(): void {
    try {
        if (!fs.existsSync(indexCacheFile)) return;
        const raw = JSON.parse(fs.readFileSync(indexCacheFile, "utf8"));
        if (raw?.workspace !== args.workspace) return;
        if (Number(raw?.version) !== INDEX_CACHE_VERSION) {
            log(`index cache version ${raw?.version} -> ${INDEX_CACHE_VERSION}, rebuild`);
            return;
        }
        const entries = raw?.entries || {};
        for (const key of Object.keys(entries)) {
            const [mtimeMs, size, note] = entries[key];
            indexCache.set(key, {mtimeMs: Number(mtimeMs) || 0, size: Number(size) || 0, note: note || null});
        }
        log(`index cache loaded: ${indexCache.size} entries`);
    } catch (e) {
        log(`index cache load failed: ${(e as Error)?.message || e}`);
    }
}

let saveTimer: any = null;
function scheduleIndexSave(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
            const entries: Record<string, [number, number, PropertyNote | null]> = {};
            for (const [k, v] of indexCache) entries[k] = [v.mtimeMs, v.size, v.note];
            const tmp = indexCacheFile + ".tmp";
            fs.writeFileSync(tmp, JSON.stringify({workspace: args.workspace, version: INDEX_CACHE_VERSION, savedAt: Date.now(), entries}), {encoding: "utf8"});
            fs.renameSync(tmp, indexCacheFile);
        } catch (e) {
            log(`index cache save failed: ${(e as Error)?.message || e}`);
        }
    }, 1500);
}

function joinVirtual(base: string, name: string): string {
    if (!base) return "/" + name;
    if (base.endsWith("/")) return base + name;
    return base + "/" + name;
}

// 扫描全程走异步 fs + 并发池：一边扫一边还能响应 /health（托盘靠它判活），
// 不会因为一次大索引把 daemon 的事件循环卡死几十秒。
const WALK_CONCURRENCY = 8;
const READ_CONCURRENCY = 8;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function walkRoots(roots: ScanRoot[], filter: IndexFilter): Promise<{files: ScanFile[]; truncated: boolean; dirs: number}> {
    const files: ScanFile[] = [];
    const seen = new Set<string>();
    const queue: {fs: string; virtual: string; depth: number}[] = roots.map(r => ({fs: r.fs, virtual: r.virtual, depth: 0}));
    let dirs = 0;
    let active = 0;
    let truncated = false;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (truncated) return;
            const job = queue.shift();
            if (!job) {
                if (active === 0) return;
                await sleep(10);
                continue;
            }
            if (job.depth > MAX_DEPTH) continue;
            if (dirs >= MAX_DIRS) {
                truncated = true;
                return;
            }
            if (!isPathIndexable(job.virtual, true, filter)) continue;
            active++;
            dirs++;
            let entries: fs.Dirent[] = [];
            try {
                entries = await fs.promises.readdir(job.fs, {withFileTypes: true});
            } catch {
                active--;
                continue;
            }
            for (const entry of entries) {
                if (entry.name.startsWith(".")) continue;
                const full = path.join(job.fs, entry.name);
                const virt = joinVirtual(job.virtual, entry.name);
                if (entry.isSymbolicLink()) continue;
                if (entry.isDirectory()) {
                    queue.push({fs: full, virtual: virt, depth: job.depth + 1});
                    continue;
                }
                if (!entry.isFile()) continue;
                if (!/\.md$/i.test(entry.name)) continue;
                if (files.length >= MAX_FILES) {
                    truncated = true;
                    break;
                }
                let st: fs.Stats;
                try {
                    st = await fs.promises.stat(full);
                } catch {
                    continue;
                }
                if (st.size > MAX_BYTES) continue;
                if (!isPathIndexable(virt, false, filter)) continue;
                if (seen.has(virt)) continue;
                seen.add(virt);
                files.push({fsPath: full, virtual: virt, mtimeMs: st.mtimeMs, size: st.size});
            }
            active--;
        }
    };

    await Promise.all(Array.from({length: WALK_CONCURRENCY}, () => worker()));
    return {files, truncated, dirs};
}

async function scanIndex(body: any): Promise<any> {
    const rawRoots: ScanRoot[] = Array.isArray(body?.roots) ? body.roots.filter((r: any) => r?.fs && r?.virtual) : [];
    if (!rawRoots.length) throw new Error("没有可扫描的根目录");
    // 去掉被父根覆盖的子根：E:\Code 与 E:\Code\ai 同时挂载时只走一次
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const ordered = [...rawRoots].sort((a, b) => norm(a.fs).length - norm(b.fs).length);
    const roots: ScanRoot[] = [];
    for (const root of ordered) {
        const n = norm(root.fs);
        if (roots.some(k => n === norm(k.fs) || n.startsWith(norm(k.fs) + "/"))) continue;
        roots.push(root);
    }
    const filter = compileFilter(String(body?.filter?.white || ""), String(body?.filter?.black || ""));
    const t0 = Date.now();
    const {files, truncated: walkTruncated, dirs} = await walkRoots(roots, filter);
    log(`scan roots=${roots.map(r => r.virtual).join("|")} files=${files.length} dirs=${dirs} truncated=${walkTruncated}`);
    let reused = 0;
    let parsed = 0;
    let skipped = 0;
    const notes: PropertyNote[] = [];

    for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
        const batch = files.slice(i, i + READ_CONCURRENCY);
        await Promise.all(batch.map(async (file) => {
            const cached = indexCache.get(file.virtual);
            if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
                reused++;
                if (cached.note) notes.push(cached.note);
                else skipped++;
                return;
            }
            let note: PropertyNote | null = null;
            try {
                const text = await fs.promises.readFile(file.fsPath, "utf8");
                note = parsePropertyNote(file.virtual, text, new Date(file.mtimeMs).toISOString());
            } catch {
                note = null;
            }
            indexCache.set(file.virtual, {mtimeMs: file.mtimeMs, size: file.size, note});
            parsed++;
            if (note) notes.push(note);
            else skipped++;
        }));
    }

    // 清掉已经不存在的文件（根被移除/文件被删）
    const alive = new Set(files.map(f => f.virtual));
    for (const key of [...indexCache.keys()]) {
        if (!alive.has(key) && !key.startsWith("@keep")) indexCache.delete(key);
    }
    scheduleIndexSave();

    notes.sort((a, b) => (b.updatedMs || 0) - (a.updatedMs || 0) || a.path.localeCompare(b.path, "zh-CN"));
    const counts = new Map<string, number>();
    for (const note of notes) {
        for (const key of Object.keys(note.fields)) {
            if (SKIP_FIELD_KEYS.has(key)) continue;
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }
    const properties = [...counts.entries()]
        .map(([key, count]) => ({key, count}))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, "zh-CN"));
    const total = notes.length;
    const sliced = total > MAX_NOTES ? notes.slice(0, MAX_NOTES) : notes;
    return {
        ok: true,
        notes: sliced,
        properties,
        scanned: files.length,
        skipped,
        truncated: walkTruncated || total > MAX_NOTES,
        total,
        dirs,
        parsed,
        reused,
        elapsedMs: Date.now() - t0,
    };
}

// ===== 托盘 =====
let trayChild: ChildProcess | null = null;

function launchTray(): boolean {
    const script = path.join(__dirname, "tray.ps1");
    if (!fs.existsSync(script)) {
        log("tray.ps1 不存在，跳过托盘");
        return false;
    }
    const icon = path.join(__dirname, "icon.png");
    const linkScript = path.join(__dirname, "tray-doc-link.ps1");
    // 快捷键偏好由托盘每 5 秒重读，这里传初始值；全部快捷键默认关闭，
    // 只有旧版迁移标记存在且明确启用时才传初始热键。
    const prefsFile = path.join(args.dataDir, "daemon-prefs.json");
    let hotkey = "";
    try {
        const prefs = JSON.parse(fs.readFileSync(prefsFile, "utf8"));
        if (prefs?.hotkeyDefaultsOffVersion === 1 && prefs?.docLinkHotkeyEnabled === true && typeof prefs?.docLinkHotkey === "string") {
            hotkey = prefs.docLinkHotkey.trim();
        }
    } catch {
        // 没有偏好文件时默认关闭全部快捷键
    }
    const argv = [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
        "-File", script,
        "-Port", String(port),
        "-Token", token,
        "-Icon", icon,
        "-Exe", process.execPath,
        "-Workspace", args.workspace,
        "-DaemonPid", String(process.pid),
        "-KernelPort", String(args.kernelPort || 0),
        "-LinkScript", linkScript,
    ];
    // PowerShell 会丢掉空字符串参数，关闭快捷键时干脆不传 -Hotkey，
    // 由托盘读 -PrefsFile 里的 docLinkHotkeyEnabled=false 决定不注册。
    if (hotkey) argv.push("-Hotkey", hotkey);
    argv.push("-PrefsFile", prefsFile);
    try {
        // 不用 detached：托盘是 daemon 的子进程，daemon 退出时一并结束；
        // 托盘侧也会在连续 3 次探活失败后自行退出（daemon 崩溃的兜底）。
        // 思源启动的 daemon 有时 PATH 里没有 System32，直接 spawn "powershell.exe" 会 ENOENT。
        const psExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        // 托盘及其子进程(如 Start-Process 拉起的 SiYuan.exe)不能继承 daemon 的
        // ELECTRON_RUN_AS_NODE=1：否则 SiYuan.exe 会按纯 Node 模式秒退，托盘里
        // 「打开思源」「文档链接失效」这类唤起窗口的操作会静默失效。
        const trayEnv = {...process.env};
        delete trayEnv.ELECTRON_RUN_AS_NODE;
        trayChild = spawn(fs.existsSync(psExe) ? psExe : "powershell.exe", argv, {
            stdio: "ignore",
            windowsHide: true,
            env: trayEnv,
        });
        trayChild.on("exit", (code) => {
            log(`tray exit code=${code}`);
            trayChild = null;
        });
        log("tray launched");
        return true;
    } catch (e) {
        log(`tray launch failed: ${(e as Error)?.message || e}`);
        return false;
    }
}

// ===== HTTP =====
function readBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
        let data = "";
        let size = 0;
        req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 4 * 1024 * 1024) {
                reject(new Error("请求体过大"));
                req.destroy();
                return;
            }
            data += chunk.toString("utf8");
        });
        req.on("end", () => {
            if (!data.trim()) return resolve({});
            try {
                resolve(JSON.parse(data));
            } catch {
                reject(new Error("请求体不是合法 JSON"));
            }
        });
        req.on("error", reject);
    });
}

function send(res: http.ServerResponse, status: number, payload: any): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"});
    res.end(body);
}

// ===== code-link：项目导入（目录联接/符号链接或复制） =====
const CODE_IMPORT_SKIP = new Set([".git", ".svn", ".hg", "node_modules", ".DS_Store"]);

function cleanCodeImportFolder(raw: unknown): string {
    const value = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!value) return "projects";
    const parts = value.split("/").filter(Boolean);
    if (!parts.length) return "projects";
    if (parts.some(p => p === "." || p === ".." || p.trim() !== p || /[<>:"|?*\u0000-\u001f]/.test(p))) {
        throw new Error("导入目录不合法");
    }
    return parts.join("/");
}

function globToRegExp(glob: string): RegExp {
    let out = "^";
    const src = glob.replace(/\\/g, "/");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (ch === "*") {
            if (src[i + 1] === "*") {
                i++;
                if (src[i + 1] === "/") {
                    i++;
                    out += "(?:.*/)?";
                } else {
                    out += ".*";
                }
            } else {
                out += "[^/]*";
            }
        } else if (ch === "?") {
            out += "[^/]";
        } else if (ch === "[") {
            const end = src.indexOf("]", i + 1);
            if (end > i) {
                out += src.slice(i, end + 1);
                i = end;
            } else {
                out += "\\[";
            }
        } else {
            out += ch.replace(/[.+^${}()|\\]/g, "\\$&");
        }
    }
    out += "$";
    return new RegExp(out);
}

interface GitignoreRule {
    neg: boolean;
    dirOnly: boolean;
    re: RegExp;
}

function parseGitignore(source: string): GitignoreRule[] {
    const out: GitignoreRule[] = [];
    for (const rawLine of source.split(/\r?\n/)) {
        let line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        let neg = false;
        if (line.startsWith("!")) {
            neg = true;
            line = line.slice(1);
        }
        const dirOnly = line.endsWith("/");
        if (dirOnly) line = line.replace(/\/+$/, "");
        line = line.replace(/^\/+/, "");
        if (!line) continue;
        try {
            out.push({neg, dirOnly, re: globToRegExp(line)});
        } catch {
            // 无法解析的单条规则不影响导入
        }
    }
    return out;
}

function matchesGitignore(rel: string, isDir: boolean, rules: GitignoreRule[]): boolean {
    let ignored = false;
    const norm = rel.replace(/\\/g, "/");
    const base = norm.split("/").pop() || "";
    for (const rule of rules) {
        if (rule.dirOnly && !isDir) continue;
        const matched = rule.re.test(norm) || (!rule.re.source.slice(1).includes("/") && rule.re.test(base));
        if (matched) ignored = !rule.neg;
    }
    return ignored;
}

function copyProjectTree(srcRoot: string, destRoot: string, respectGitignore: boolean): number {
    let rules: GitignoreRule[] = [];
    if (respectGitignore) {
        try {
            const gi = path.join(srcRoot, ".gitignore");
            if (fs.existsSync(gi)) rules = parseGitignore(fs.readFileSync(gi, "utf8"));
        } catch {
            rules = [];
        }
    }
    let files = 0;
    const walk = (srcDir: string, destDir: string, depth: number) => {
        if (depth > 64) return;
        fs.mkdirSync(destDir, {recursive: true});
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(srcDir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const entry of entries) {
            if (CODE_IMPORT_SKIP.has(entry.name)) continue;
            const full = path.join(srcDir, entry.name);
            const rel = path.relative(srcRoot, full).replace(/\\/g, "/");
            let isDir = entry.isDirectory();
            let isFile = entry.isFile();
            if (entry.isSymbolicLink()) {
                try {
                    const st = fs.statSync(full);
                    isDir = st.isDirectory();
                    isFile = st.isFile();
                } catch {
                    continue;
                }
                if (isDir) continue; // 避免符号链接目录成环
            }
            if (respectGitignore && matchesGitignore(rel, isDir, rules)) continue;
            if (isDir) {
                walk(full, path.join(destDir, entry.name), depth + 1);
            } else if (isFile) {
                if (files >= 200000) throw new Error("项目文件过多（超过 200000 个），已中止导入");
                fs.mkdirSync(destDir, {recursive: true});
                fs.copyFileSync(full, path.join(destDir, entry.name));
                files++;
            }
        }
    };
    walk(srcRoot, destRoot, 0);
    return files;
}

function importCodeProject(body: any): any {
    if (!args.workspace) throw new Error("守护进程未提供工作区路径");
    const sourceRaw = String(body?.source || "").trim();
    if (!sourceRaw) throw new Error("缺少项目目录");
    if (!path.isAbsolute(sourceRaw)) throw new Error("项目目录必须是绝对路径");
    const source = path.resolve(sourceRaw);
    let st: fs.Stats;
    try {
        st = fs.statSync(source);
    } catch {
        throw new Error(`项目目录不存在：${source}`);
    }
    if (!st.isDirectory()) throw new Error("所选路径不是目录");
    const folder = cleanCodeImportFolder(body?.importFolder);
    const root = path.resolve(args.workspace, "data");
    const projectName = path.basename(source);
    if (!projectName || projectName === "." || projectName === "..") throw new Error("无法获取项目名称");
    const dest = path.resolve(root, folder, projectName);
    const relToRoot = path.relative(root, dest);
    if (!relToRoot || relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
        throw new Error("导入目标不在工作区 data 目录内");
    }
    if (fs.existsSync(dest)) {
        throw new Error(`项目已存在：/data/${folder}/${projectName}`);
    }
    fs.mkdirSync(path.dirname(dest), {recursive: true});
    const mode = body?.mode === "copy" ? "copy" : "link";
    let usedMode: "link" | "copy" = mode;
    let files: number | null = null;
    let fallback = false;
    if (mode === "link") {
        try {
            fs.symlinkSync(source, dest, process.platform === "win32" ? "junction" : "dir");
        } catch (e) {
            // Windows 无权限或跨盘等场景回退复制，保证功能可用
            usedMode = "copy";
            fallback = true;
            files = copyProjectTree(source, dest, body?.respectGitignore !== false);
        }
    } else {
        files = copyProjectTree(source, dest, body?.respectGitignore !== false);
    }
    return {
        ok: true,
        path: `/data/${folder}/${projectName}`,
        dataPath: dest,
        source,
        mode: usedMode,
        fallback,
        files,
    };
}

interface DaemonPriorityState {
    lowPriority: boolean;
    priority: number;
    ok: boolean;
    error?: string;
}

let daemonBasePriority = 0;
try {
    daemonBasePriority = os.getPriority(0);
} catch {
    daemonBasePriority = 0;
}
let daemonPriorityState: DaemonPriorityState = {lowPriority: false, priority: daemonBasePriority, ok: true};

/**
 * 后台同步低优先级（参考 Syncthing OptionsConfiguration.SetLowPriority）：
 * 开启时把后台同步服务进程降到最低优先级（nice 19 / Windows 最低），同步吃满带宽时不卡编辑器；
 * 关闭时恢复到进程启动时的优先级。
 */
function applyDaemonLowPriority(lowPriority: boolean): DaemonPriorityState {
    const target = lowPriority ? 19 : daemonBasePriority;
    try {
        os.setPriority(0, target);
        const actual = os.getPriority(0);
        daemonPriorityState = {
            lowPriority: lowPriority === true,
            priority: actual,
            ok: lowPriority ? actual >= 10 : actual <= daemonBasePriority + 1,
        };
    } catch (e) {
        let actual = daemonBasePriority;
        try { actual = os.getPriority(0); } catch { /* 忽略 */ }
        daemonPriorityState = {
            lowPriority: lowPriority === true,
            priority: actual,
            ok: false,
            error: String((e as Error)?.message || e),
        };
    }
    return daemonPriorityState;
}

function health(): any {
    return {
        ok: true,
        pid: process.pid,
        port,
        version: VERSION,
        priority: daemonPriorityState,
        uptimeMs: Date.now() - startedAt,
        idleMinutes: args.idleMinutes,
        idleLeftMs: args.idleMinutes > 0 ? Math.max(0, args.idleMinutes * 60000 - (Date.now() - lastActivity)) : -1,
        workspace: args.workspace,
        tray: args.tray,
        kernelPort: args.kernelPort,
        ocr: {warm: ocr.alive, model: ocr.modelLoaded},
        index: {cached: indexCache.size},
        unifiedIndex: unifiedIndex.status(),
        jobs: [...jobs.values()],
    };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const route = url.pathname;
    if (route === "/health" && req.method === "GET") {
        // health 也校验 token：避免同机其它程序探测
        if (req.headers["x-syfe-token"] !== token) return send(res, 401, {ok: false, error: "bad token"});
        touch();
        return send(res, 200, health());
    }
    if (req.headers["x-syfe-token"] !== token) return send(res, 401, {ok: false, error: "bad token"});
    touch();
    try {
        if (route === "/shutdown" && req.method === "POST") {
            send(res, 200, {ok: true});
            shutdown("api");
            return;
        }
        if (route === "/lan-sync/priority" && req.method === "POST") {
            const body = await readBody(req);
            const state = applyDaemonLowPriority(body?.lowPriority === true);
            return send(res, 200, {ok: true, priority: state});
        }
        if (route === "/ocr" && req.method === "POST") {
            const body = await readBody(req);
            const model: OcrModel = body?.model === "medium" ? "medium" : "small";
            const timeout = Number(body?.timeoutMs) || 300000;
            const job: JobInfo = {id: crypto.randomUUID(), kind: "ocr", startedAt: Date.now(), detail: path.basename(String(body?.path || ""))};
            jobs.set(job.id, job);
            try {
                const result = await ocrRequest(String(body?.path || ""), model, timeout);
                return send(res, 200, result);
            } finally {
                jobs.delete(job.id);
            }
        }
        if (route === "/scan" && req.method === "POST") {
            const body = await readBody(req);
            const job: JobInfo = {id: crypto.randomUUID(), kind: "scan", startedAt: Date.now(), detail: "属性索引"};
            jobs.set(job.id, job);
            try {
                return send(res, 200, await scanIndex(body));
            } finally {
                jobs.delete(job.id);
            }
        }
        if (route === "/warm" && req.method === "POST") {
            const body = await readBody(req);
            const model: OcrModel = body?.model === "medium" ? "medium" : "small";
            const job: JobInfo = {id: crypto.randomUUID(), kind: "warm", startedAt: Date.now(), detail: model};
            jobs.set(job.id, job);
            try {
                await ocr.ensure();
                return send(res, 200, {ok: true, model});
            } finally {
                jobs.delete(job.id);
            }
        }
        if (route === "/unified-index/query" && req.method === "POST") {
            const body = await readBody(req);
            return send(res, 200, await unifiedIndex.query(body));
        }
        if (route === "/tts/edge" && req.method === "POST") {
            const body = await readBody(req);
            const text = String(body?.text || "").trim();
            if (!text) return send(res, 400, {ok: false, error: "missing text"});
            if (text.length > 6000) return send(res, 400, {ok: false, error: "text too long (max 6000 chars per request)"});
            const voice = String(body?.voice || "zh-CN-XiaoxiaoNeural");
            const rate = Math.max(-50, Math.min(100, Number(body?.rate) || 0));
            const pitch = Math.max(-50, Math.min(50, Number(body?.pitch) || 0));
            const audio = await synthesizeEdge(text, {voice, rate, pitch});
            return send(res, 200, {ok: true, audioBase64: audio.toString("base64"), mime: "audio/mpeg", bytes: audio.length});
        }
        if (route === "/unified-index/rebuild" && req.method === "POST") {
            const body = await readBody(req);
            return send(res, 200, await unifiedIndex.rebuild(body));
        }
        if (route === "/unified-index/status" && req.method === "POST") {
            const body = await readBody(req);
            return send(res, 200, await unifiedIndex.inspect(body));
        }
        if (route === "/unified-index/sync" && req.method === "POST") {
            const body = await readBody(req);
            return send(res, 200, await unifiedIndex.syncAll(body));
        }
        if (route === "/unified-index/index-paths" && req.method === "POST") {
            const body = await readBody(req);
            return send(res, 200, await unifiedIndex.indexPaths(body));
        }
        if (route === "/code-link/import" && req.method === "POST") {
            const body = await readBody(req);
            try {
                return send(res, 200, importCodeProject(body));
            } catch (e) {
                return send(res, 400, {ok: false, error: (e as Error)?.message || String(e)});
            }
        }
        if (route === "/lan-sync/run" && req.method === "POST") {
            const body = await readBody(req);
            const task = body?.task as LanSyncTask | undefined;
            if (!task?.id) return send(res, 400, {ok: false, error: "missing task"});
            applyDaemonLowPriority(body?.lanSyncLowPriority === true);
            const existed = lanJobs.get(task.id);
            // 同一任务已在运行:返回 200 + alreadyRunning(幂等),让调用方直接轮询当前进度。
            // 以前返回 409 会在渲染进程控制台留下 "Failed to load resource: 409 (Conflict)"。
            if (existed && !existed.done) {
                return send(res, 200, {ok: true, alreadyRunning: true, startedAt: existed.startedAt, pid: process.pid});
            }
            // 引擎内部(时间片续跑)可能还在跑同一个任务,这时不能再起一份,
            // 否则两份会同时写基线/写文件。
            if (isLanTaskRunning(task.id)) {
                return send(res, 200, {ok: true, alreadyRunning: true, startedAt: Date.now(), pid: process.pid});
            }
            if (body?.kernelBase || body?.token) {
                setLanHost({
                    kernelBase: String(body.kernelBase || ""),
                    token: String(body.token || ""),
                    workspaceDir: args.workspace,
                });
            }
            configureExternalStorage({
                externalStorageRoot: String(body?.externalStorageRoot || ""),
                lanSyncDataDir: String(body?.lanSyncDataDir || ""),
            });
            const job: LanJob = {
                taskId: task.id,
                controller: new AbortController(),
                progress: "",
                startedAt: Date.now(),
                done: false,
                preview: body?.preview === true,
                logFrom: detailEntries({taskId: task.id, limit: 1}).lastSeq,
            };
            lanJobs.set(task.id, job);
            jobs.set(`lan:${task.id}`, {
                id: `lan:${task.id}`,
                kind: "lan-sync",
                startedAt: job.startedAt,
                detail: task.name || task.id,
            });
            // 假插件:引擎只用到 config(任务清单)与 loadData/saveData(旧数据迁移兜底)
            const plugin: any = {
                config: {
                    lanSyncTasks: JSON.stringify([task]),
                    lanSyncToken: String(body?.lanSyncToken || ""),
                    lanSyncAutoSwitch: body?.lanSyncAutoSwitch !== false,
                    lanSyncMaxFolderConcurrency: body?.lanSyncMaxFolderConcurrency,
                    lanSyncProgressIntervalSec: body?.lanSyncProgressIntervalSec,
                    lanSyncMaxSendKbps: body?.lanSyncMaxSendKbps,
                    lanSyncMaxRecvKbps: body?.lanSyncMaxRecvKbps,
                    lanSyncLimitBandwidthInLan: body?.lanSyncLimitBandwidthInLan !== false,
                    lanSyncAlwaysLocalNets: String(body?.lanSyncAlwaysLocalNets || ""),
                    lanSyncMinHomeDiskFree: String(body?.lanSyncMinHomeDiskFree || ""),
                    lanSyncAuditEnabled: body?.lanSyncAuditEnabled === true,
                    lanSyncAuditFile: String(body?.lanSyncAuditFile || ""),
                    lanSyncVerboseLog: body?.lanSyncVerboseLog === true,
                    lanSyncDebugFacilities: String(body?.lanSyncDebugFacilities || ""),
                    lanSyncLowPriority: body?.lanSyncLowPriority === true,
                    lanLinks: String(body?.lanLinks || ""),
                    externalStorageRoot: String(body?.externalStorageRoot || ""),
                    lanSyncDataDir: String(body?.lanSyncDataDir || ""),
                },
                loadData: async () => null,
                saveData: async () => undefined,
            };
            configureLanSyncAudit({
                enabled: body?.lanSyncAuditEnabled === true,
                file: String(body?.lanSyncAuditFile || ""),
                workspaceDir: args.workspace,
                externalStorageRoot: String(body?.externalStorageRoot || ""),
                lanSyncDataDir: String(body?.lanSyncDataDir || ""),
            });
            resetLanSyncVerboseLog(body?.lanSyncVerboseLog === true, body?.lanSyncDebugFacilities);
            const originalRemoteUrl = String(task.remoteUrl || "").trim().replace(/\/+$/, "");
            const historyRunId = String(body?.historyRunId || "");
            void (async () => {
                try {
                    const report = await runLanSync(plugin, task, body?.preview === true, (msg: string) => {
                        job.progress = msg;
                    }, {
                        choices: body?.choices,
                        conflictStrategy: body?.conflictStrategy,
                        onlyPaths: Array.isArray(body?.onlyPaths) ? body.onlyPaths : undefined,
                        forcePaths: Array.isArray(body?.forcePaths) ? body.forcePaths : undefined,
                        allowBulkDeletes: body?.allowBulkDeletes === true,
                        receiveOnlyRevert: body?.receiveOnlyRevert === true,
                        overrideRemote: body?.overrideRemote === true,
                        // 后台进程跑完整任务:显式保留 0(不分段),不能回退成引擎的 8 分钟默认预算
                        budgetMs: Number(body?.budgetMs) > 0 ? Number(body.budgetMs) : 0,
                        trigger: body?.trigger,
                        historyRunId: historyRunId || undefined,
                        onHistoryDoc: async (doc: LanHistoryDoc) => {
                            if (body?.preview === true) return;
                            const dir = lanSyncDataFolderPath(String(body?.externalStorageRoot || ""), String(body?.lanSyncDataDir || ""), args.workspace);
                            await fs.promises.mkdir(dir, {recursive: true});
                            await fs.promises.writeFile(path.join(dir, lanHistoryFileName(doc.runId)), JSON.stringify(doc), "utf8");
                        },
                        signal: job.controller.signal,
                    });
                    job.report = report;
                } catch (e) {
                    job.error = String((e as Error)?.message || e);
                } finally {
                    const finalRemoteUrl = String(task.remoteUrl || "").trim().replace(/\/+$/, "");
                    if (finalRemoteUrl && finalRemoteUrl !== originalRemoteUrl) job.switchedUrl = finalRemoteUrl;
                    job.finishedAt = Date.now();
                    job.done = true;
                    jobs.delete(`lan:${task.id}`);
                    log(`lan-sync ${task.id} ${job.error ? "error: " + job.error : "done"} in ${Date.now() - job.startedAt}ms`);
                }
            })();
            return send(res, 200, {ok: true, startedAt: job.startedAt, pid: process.pid});
        }
        if (route === "/lan-sync/state" && req.method === "GET") {
            const taskId = url.searchParams.get("taskId") || "";
            // 进度桥只要进度/完成态,不需要 6000 条明细;带上 brief=1 时省掉明细和 state 的构造与传输
            const brief = url.searchParams.get("brief") === "1";
            const job = lanJobs.get(taskId);
            const state = taskId ? getLanSyncState(taskId) : undefined;
            // 面板要能"边跑边看":把后台详细日志里已完成的条目压成一份清单,
            // 一次轮询就能拿到,不用页面再去翻日志。
            let items: Array<{kind: string; label: string; rel: string; size: number; reason?: string}> = [];
            if (!brief && job && !job.done) {
                const seen = new Map<string, number>();
                const entries = detailEntries({taskId, since: job.logFrom || 0, limit: 6000}).entries as any[];
                for (const e of entries) {
                    const kind = String(e?.event || "");
                    const label = kind === "push:done" ? "push"
                        : kind === "pull:done" ? "pull"
                            : kind === "skip" || kind === "plan:skip" ? "skip"
                                : kind === "conflict" ? "conflict"
                                    : kind === "verify:ok" ? "verify"
                                        : kind === "verify:fail" ? "verify-fail"
                                            : kind === "run-error" ? "error" : "";
                    if (!label || !e?.rel) continue;
                    const key = `${label}|${e.rel}`;
                    // 跳过/校验失败要把原因带出去:面板行里直接显示「原因:…」,
                    // 不用再让用户自己翻详细日志猜为什么没同步。
                    const reason = label === "skip" || label === "verify-fail"
                        ? String(e?.message || e?.data?.原因 || "")
                        : "";
                    const existing = seen.get(key);
                    if (existing !== undefined) {
                        // 计划阶段先来一条 plan:skip，执行阶段才拿到真正的失败原因；
                        // 同一文件两阶段都记时，用后面的真实原因覆盖，不然面板会显示
                        // 「计划跳过」这种没信息量的旧原因。
                        const prev = items[existing];
                        if (reason && (kind !== "plan:skip" || !prev.reason)) prev.reason = reason;
                        continue;
                    }
                    seen.set(key, items.length);
                    items.push({
                        kind: label, label, rel: String(e.rel),
                        size: Number(e?.data?.字节 || e?.data?.总 || 0) || 0,
                        ...(reason ? {reason} : {}),
                    });
                }
            }
            return send(res, 200, {
                ok: true,
                job: job
                    ? {
                        progress: job.progress,
                        done: job.done,
                        error: job.error,
                        startedAt: job.startedAt,
                        finishedAt: job.finishedAt || job.startedAt,
                        preview: job.preview === true,
                        switchedUrl: job.switchedUrl,
                        ...(brief ? {summary: job.report ? lanReportCompactSummary(job.report) : undefined} : {report: job.report, items}),
                    }
                    : null,
                state: brief ? null : state || null,
            });
        }
        if (route === "/lan-sync/stop" && req.method === "POST") {
            const body = await readBody(req);
            const job = lanJobs.get(String(body?.taskId || ""));
            try { job?.controller.abort(); } catch { /* 忽略 */ }
            return send(res, 200, {ok: true});
        }
        // 详细日志:引擎跑在 daemon 里,页面拿不到它的内存,只能从这里增量拉
        if (route === "/lan-sync/log" && req.method === "GET") {
            try { await detailLogSeed; } catch { /* 回填失败不影响现有内存日志 */ }
            const taskId = url.searchParams.get("taskId") || "";
            const since = Number(url.searchParams.get("since")) || 0;
            const limit = Number(url.searchParams.get("limit")) || 5000;
            const levels = (url.searchParams.get("levels") || "").split(",").filter(Boolean) as any[];
            return send(res, 200, {ok: true, ...detailEntries({taskId, since, limit, levels})});
        }
        if (route === "/lan-sync/log/clear" && req.method === "POST") {
            try { await detailLogSeed; } catch { /* 先等启动回填结束，避免回填把刚清空的日志又写回内存 */ }
            await clearDetailLogAsync({workspaceDir: args.workspace});
            return send(res, 200, {ok: true});
        }
        send(res, 404, {ok: false, error: `unknown route ${route}`});
    } catch (e) {
        log(`error ${route}: ${(e as Error)?.stack || e}`);
        send(res, 500, {ok: false, error: String((e as Error)?.message || e)});
    }
}

function shutdown(reason: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutdown (${reason})`);
    releaseOwnLock();
    try {
        unifiedIndex.shutdown();
    } catch {
        // ignore
    }
    try {
        ocr.stop();
    } catch {
        // ignore
    }
    try {
        trayChild?.kill();
    } catch {
        // ignore
    }
    try {
        if (fs.existsSync(discoveryFile)) {
            const cur = JSON.parse(fs.readFileSync(discoveryFile, "utf8"));
            if (Number(cur?.pid) === process.pid) fs.unlinkSync(discoveryFile);
        }
    } catch {
        // ignore
    }
    server.close(() => { void flushDaemonLogAndExit(0); });
    // keep-alive 连接会让 server.close 等不到回调（只能靠下面 3 秒兜底强退）；
    // 稍等 shutdown 响应刷出后主动断开连接，切换/停止实例能立刻完成。
    setTimeout(() => {
        try {
            (server as any).closeAllConnections?.();
        } catch {
            // ignore
        }
    }, 100);
    setTimeout(() => { void flushDaemonLogAndExit(0); }, 3000);
}

// ===== 跟随思源内核退出 =====
// 用户要求：退出思源时后台服务一并退出，不再留托盘孤儿。
// 判活只探内核 HTTP 端口：任意响应（含 401）都说明内核在；连接被拒/超时才计失败，
// 连续 3 次（约 12 秒）才退，避免内核卡顿或重启的瞬间把服务带走。
const KERNEL_WATCH_INTERVAL_MS = 4000;
const KERNEL_WATCH_STRIKES = 3;

function pingKernel(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        let timer: any = null;
        const finish = (alive: boolean) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(alive);
        };
        const req = http.request({
            host: "127.0.0.1",
            port,
            path: "/api/system/version",
            method: "GET",
            timeout: 2500,
        }, (res) => {
            res.resume();
            finish(true);
        });
        timer = setTimeout(() => {
            req.destroy();
            finish(false);
        }, 3000);
        req.on("timeout", () => {
            req.destroy();
            finish(false);
        });
        req.on("error", () => finish(false));
        req.end();
    });
}

function startKernelWatchdog(): void {
    if (!args.kernelPort) {
        log("未提供 --kernel-port，退出思源时不跟随退出");
        return;
    }
    let strikes = 0;
    log(`kernel watchdog: 127.0.0.1:${args.kernelPort}`);
    setInterval(() => {
        if (shuttingDown) return;
        void pingKernel(args.kernelPort).then((alive) => {
            if (shuttingDown) return;
            if (alive) {
                if (strikes) log("kernel watchdog: 内核恢复响应，重新计数");
                strikes = 0;
                return;
            }
            strikes++;
            log(`kernel watchdog: 内核无响应 ${strikes}/${KERNEL_WATCH_STRIKES}`);
            if (strikes >= KERNEL_WATCH_STRIKES) shutdown("kernel-exit");
        });
    }, KERNEL_WATCH_INTERVAL_MS).unref();
}

const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
        log(`unhandled: ${(e as Error)?.stack || e}`);
        try {
            send(res, 500, {ok: false, error: String((e as Error)?.message || e)});
        } catch {
            // ignore
        }
    });
});

// 空闲退出：托盘常驻（idle=0）时永不退出
if (args.idleMinutes > 0) {
    setInterval(() => {
        if (lanRunning()) return; // 同步任务在跑时不因空闲退出
        if (Date.now() - lastActivity > args.idleMinutes * 60000) shutdown("idle");
    }, 30000).unref();
}

async function startDaemon(): Promise<void> {
    let ok = true;
    try {
        ok = await acquireSingleton();
    } catch (e) {
        // 守卫自身出错时不要卡死启动：记录后继续（极端情况才会走到）
        log(`单实例检查失败，继续启动：${(e as Error)?.message || e}`);
    }
    if (!ok) {
        log("同一工作空间已有后台服务，本实例退出");
        await flushDaemonLogAndExit(0);
    }
    loadIndexCache();
    startKernelWatchdog();
    server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        port = typeof addr === "object" && addr ? addr.port : 0;
        const info = {
            pid: process.pid,
            port,
            token,
            version: VERSION,
            startedAt,
            workspace: args.workspace,
            idleMinutes: args.idleMinutes,
            tray: args.tray,
            kernelPort: args.kernelPort,
        };
        const tmp = discoveryFile + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(info, null, 2), {encoding: "utf8"});
        fs.renameSync(tmp, discoveryFile);
        log(`listening 127.0.0.1:${port}`);
        startOwnershipWatch();
        if (args.tray) {
            // 托盘起来之前先给一个很小的延迟，保证端口信息已落盘
            setTimeout(() => launchTray(), 300);
        }
    });
}

void startDaemon();

process.on("SIGTERM", () => shutdown("sigterm"));
process.on("SIGINT", () => shutdown("sigint"));
process.on("uncaughtException", (e) => {
    log(`uncaught: ${e?.stack || e}`);
});
