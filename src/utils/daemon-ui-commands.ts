// 后台服务（托盘/内核进程）→ 渲染进程的持久化命令队列。
//
// 为什么用 JSONL 文件：托盘是独立 PowerShell 进程，daemon 也只有 HTTP；
// 而「打开文档链接清单」「打开日志流」必须在思源渲染进程里调用插件 UI。
// 托盘只追加一条命令，渲染进程把已消费字节位置持久化到 ui-commands.cursor.json，
// 启动时从游标继续读：思源没启动/插件未就绪时写入的命令不会丢，也不需要定时重投。
// 弹窗/页签类命令等 onLayoutReady 后再消费，避免启动布局期把刚弹出的窗口清掉。
import {getNativeRequire} from "./native-require";
import {daemonDataDir} from "./daemon-client";
import {openJournals} from "../tabs/journals-tab";
import {openDocLinkPanel} from "../components/doc-link-panel";
import {parseLanSyncTasks} from "../api/lan-sync";

const POLL_MS = 1000;
const CURSOR_VERSION = 1;
/** 命令有效期：避免很久以前遗留的命令在下次启动时突然执行。 */
const COMMAND_TTL_MS = 120_000;
/** 未来时间容差（同机时钟，防少量抖动）。 */
const COMMAND_FUTURE_TOLERANCE_MS = 60_000;
/** 没有游标时最多只回看最近 256KB，避免首次升级把历史命令全量重放。 */
const MAX_MIGRATION_SCAN_BYTES = 256 * 1024;

/** 当前活跃的命令信箱监听；dispose 后置空，允许布局就绪阶段重新挂上。 */
let activeWatcherDispose: (() => void) | null = null;
/** 当前监听的一次立即读取入口，布局就绪时用它刷新积压命令。 */
let activeTick: (() => void) | null = null;
/** 思源布局是否就绪；未就绪时只挂监听，不消费命令。 */
let layoutReady = false;

/** 上一次已执行的「打开文档链接清单」点击 token：同一 token 永不重复弹窗。 */
let lastDocLinkOpenToken = "";

export function daemonUiCommandFile(): string {
    const {path} = (() => {
        const req = getNativeRequire();
        if (!req) throw new Error("当前环境没有 Node 能力");
        return {path: req("path")};
    })();
    return path.join(daemonDataDir(), "ui-commands.jsonl");
}

/** onLayoutReady 时调用：之前积压在队列里的命令此刻才开始消费。 */
export function markDaemonUiCommandsLayoutReady(): void {
    if (layoutReady) return;
    layoutReady = true;
    try {
        activeTick?.();
    } catch {
    }
}

function runCommand(plugin: any, cmd: string, token = ""): void {
    switch (cmd) {
        case "openJournals":
            try {
                openJournals(plugin);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 打开日志流失败:", e);
            }
            break;
        case "openDocLinkPanel":
            // 持久化游标保证一条命令只消费一次；这里再按 token 做一层幂等，
            // 主要兼容旧版本遗留的同 token 重复行。用户关掉弹窗后绝不重开。
            if (token && token === lastDocLinkOpenToken) break;
            try {
                openDocLinkPanel(plugin);
                if (token) lastDocLinkOpenToken = token;
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 打开文档链接清单失败:", e);
            }
            break;
        case "lanSyncStart":
            startLanSyncTasks(plugin, "");
            break;
        default:
            // 带参数形式:lanSyncStart:<任务 id> 只跑指定任务
            if (cmd.startsWith("lanSyncStart:")) {
                startLanSyncTasks(plugin, cmd.slice("lanSyncStart:".length).trim());
            }
            break;
    }
}

/** 开始局域网同步:不带 id 跑全部任务,带 id 只跑一个。托盘/后台服务可用。 */
function startLanSyncTasks(plugin: any, taskId: string): void {
    void (async () => {
        let ids: string[] = [];
        try {
            const tasks = parseLanSyncTasks(plugin?.config?.lanSyncTasks);
            ids = tasks.map((t: any) => String(t.id || "")).filter(Boolean);
        } catch {
            ids = [];
        }
        if (taskId) ids = ids.filter(id => id === taskId);
        if (!ids.length) return;
        for (const id of ids) {
            try {
                await plugin.runLanSyncTaskById(id, false);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 局域网同步失败:", e);
            }
        }
    })();
}

interface CursorState {
    offset: number;
    lastId: string;
}

function loadCursor(fs: any, cursorFile: string): CursorState | null {
    try {
        if (!fs.existsSync(cursorFile)) return null;
        const raw = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
        const offset = Number(raw?.offset);
        if (!Number.isFinite(offset) || offset < 0) return null;
        return {
            offset: Math.floor(offset),
            lastId: raw?.lastId ? String(raw.lastId) : "",
        };
    } catch {
        return null;
    }
}

function saveCursor(fs: any, cursorFile: string, state: CursorState): void {
    const body = JSON.stringify({
        version: CURSOR_VERSION,
        offset: state.offset,
        lastId: state.lastId,
        updatedAt: new Date().toISOString(),
    });
    const tmp = `${cursorFile}.tmp`;
    try {
        fs.writeFileSync(tmp, body, "utf8");
        fs.renameSync(tmp, cursorFile);
    } catch {
        try {
            fs.writeFileSync(cursorFile, body, "utf8");
        } catch {
        }
    }
}

/** 从指定字节区间读数据（避免每轮把整个历史队列读进内存）。 */
function readRange(fs: any, file: string, from: number, to: number): Buffer {
    const len = Math.max(0, to - from);
    if (!len) return Buffer.alloc(0);
    const fd = fs.openSync(file, "r");
    try {
        const buf = Buffer.alloc(len);
        let pos = 0;
        while (pos < len) {
            const n = fs.readSync(fd, buf, pos, len - pos, from + pos);
            if (!n) break;
            pos += n;
        }
        return pos === len ? buf : buf.subarray(0, pos);
    } finally {
        try {
            fs.closeSync(fd);
        } catch {
        }
    }
}

/** 启动命令信箱轮询；返回停止函数。非桌面端/无 Node/工作区尚未就绪时返回 null，调用方可重试。 */
export function startDaemonUiCommandWatcher(plugin: any): (() => void) | null {
    let fs: any;
    let path: any;
    let file = "";
    try {
        // 直接优先用 window.require：插件加载器注入的 __non_webpack_require__ 在部分
        // 冷启动时序下会返回一个不跟随磁盘更新的 fs 影子对象，轮询永远读到旧 size。
        const winReq = (window as any).require;
        const req = typeof winReq === "function" ? winReq : getNativeRequire();
        if (!req) return null;
        // onload 很早时 window.siyuan.config.system.workspaceDir 可能还没赋值；
        // 此时 path.join 会算出一个相对路径，监听不到真正的信箱文件。交给调用方重试。
        if (!String((window as any).siyuan?.config?.system?.workspaceDir || "").trim()) return null;
        fs = req("fs");
        path = req("path");
        file = daemonUiCommandFile();
    } catch {
        return null;
    }
    // 同一轮里重复调用（早期 + onLayoutReady）直接复用，不要叠加定时器。
    if (activeWatcherDispose) return activeWatcherDispose;

    const cursorFile = path.join(path.dirname(file), "ui-commands.cursor.json");
    const savedCursor = loadCursor(fs, cursorFile);
    let cursorKnown = !!savedCursor;
    let offset = savedCursor ? savedCursor.offset : 0;
    let lastId = savedCursor?.lastId || "";
    const debug: any = {
        file,
        cursorFile,
        offset,
        layoutReady,
        ticks: 0,
        size: 0,
        reads: 0,
        skipped: 0,
        lastCmd: "",
        lastError: "",
    };
    (window as any).__syfeUiCmdDebug = debug;

    /** 没有游标时跳过队列前半段，只从最近 256KB 的完整行开始回放。 */
    const alignStart = (size: number, start: number): number => {
        if (start <= 0) return 0;
        const probeEnd = Math.min(size, start + 4096);
        const probe = readRange(fs, file, start, probeEnd);
        const nl = probe.indexOf(0x0a);
        return nl >= 0 ? start + nl + 1 : start;
    };

    const readNewCommands = (): void => {
        let size = 0;
        try {
            if (!fs.existsSync(file)) {
                debug.size = 0;
                return;
            }
            size = Number(fs.statSync(file).size) || 0;
        } catch (e: any) {
            debug.lastError = String(e?.message || e);
            return;
        }
        debug.size = size;

        // 文件被清空/轮转：从新文件开头继续按 TTL 读，不把旧位置当有效游标。
        if (size < offset) {
            offset = 0;
            cursorKnown = true;
        }
        if (!cursorKnown) {
            offset = alignStart(size, Math.max(0, size - MAX_MIGRATION_SCAN_BYTES));
            cursorKnown = true;
        }
        if (size <= offset) return;

        let buf: Buffer;
        try {
            buf = readRange(fs, file, offset, size);
        } catch (e: any) {
            debug.lastError = String(e?.message || e);
            return;
        }
        const end = buf.lastIndexOf(0x0a);
        if (end < 0) return; // 只写了一半，等下一轮补齐换行

        const chunk = buf.subarray(0, end + 1).toString("utf8");
        offset += end + 1;
        debug.reads++;
        const now = Date.now();
        for (const raw of chunk.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                const cmd = String(msg?.cmd || "");
                if (!cmd) continue;
                const token = msg?.token ? String(msg.token) : "";
                const id = msg?.id ? String(msg.id) : token;
                const ts = Date.parse(String(msg?.ts || ""));
                if (
                    !Number.isFinite(ts)
                    || now - ts > COMMAND_TTL_MS
                    || ts - now > COMMAND_FUTURE_TOLERANCE_MS
                ) {
                    debug.skipped++;
                    continue;
                }
                if (id && id === lastId) {
                    debug.skipped++;
                    continue;
                }
                debug.lastCmd = cmd;
                runCommand(plugin, cmd, token);
                if (id) lastId = id;
            } catch (e: any) {
                debug.lastError = String(e?.message || e);
                // 非法行跳过，不让坏行阻塞后续命令
            }
        }
        saveCursor(fs, cursorFile, {offset, lastId});
        debug.offset = offset;
        debug.lastId = lastId;
    };

    const tick = (): void => {
        debug.layoutReady = layoutReady;
        debug.ticks++;
        if (!layoutReady) return;
        try {
            readNewCommands();
        } catch (e: any) {
            debug.lastError = String(e?.message || e);
            console.warn("[siyuan-virtual-tree] 读取后台服务命令失败:", e);
        }
    };

    // 文件监听减少响应延迟；1 秒轮询作为兜底（目录尚未创建/某些文件系统不通知）。
    let fileWatcher: any = null;
    try {
        const dir = path.dirname(file);
        if (fs.existsSync(dir)) {
            fileWatcher = fs.watch(dir, {persistent: false}, (_event: string, filename: any) => {
                const changed = filename ? String(filename) : "";
                if (changed && changed !== "ui-commands.jsonl") return;
                if (!layoutReady) return;
                window.setTimeout(tick, 30);
            });
            if (fileWatcher && typeof fileWatcher.on === "function") {
                fileWatcher.on("error", () => {
                    try {
                        fileWatcher.close();
                    } catch {
                    }
                    fileWatcher = null;
                });
            }
        }
    } catch {
        fileWatcher = null;
    }

    const timer = window.setInterval(tick, POLL_MS);
    activeTick = tick;
    if (layoutReady) tick();

    const dispose = () => {
        window.clearInterval(timer);
        try {
            fileWatcher?.close();
        } catch {
        }
        if (activeWatcherDispose === dispose) activeWatcherDispose = null;
        if (activeTick === tick) activeTick = null;
    };
    activeWatcherDispose = dispose;
    return dispose;
}