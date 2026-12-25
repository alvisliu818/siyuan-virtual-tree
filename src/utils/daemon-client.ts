// 后台守护进程的渲染侧客户端。
//
// 职责：发现（读 daemon.json）→ 探活（/health）→ 按需拉起（process.execPath +
// ELECTRON_RUN_AS_NODE）→ 发 RPC。所有重活（OCR / 属性索引）优先走这里，
// daemon 不在或调用失败时由调用方回退到进程内实现。
import {getNativeRequire} from "./native-require";

declare const __SYFE_PLUGIN_NAME__: string;
declare const __SYFE_VERSION__: string | undefined;

export interface DaemonInfo {
    pid: number;
    port: number;
    token: string;
    version: string;
    startedAt: number;
    workspace?: string;
    idleMinutes?: number;
    tray?: boolean;
    /** 跟随的思源内核端口（0/undefined = 不跟随内核退出，老版本 daemon 没有这个字段） */
    kernelPort?: number;
}

export interface DaemonHealth extends DaemonInfo {
    ok: boolean;
    uptimeMs: number;
    idleLeftMs: number;
    ocr: {warm: boolean; model: string};
    index: {cached: number};
    jobs: {id: string; kind: string; startedAt: number; detail: string}[];
}

export interface DaemonPrefs {
    autoStart: boolean;
    tray: boolean;
    idleMinutes: number;
    /** 托盘「创建思源文档链接文件」的全局快捷键，如 "Ctrl+Alt+L"；空串 = 关闭 */
    docLinkHotkey: string;
    /** 是否启用上面的全局快捷键（false 时保留组合，但托盘不注册） */
    docLinkHotkeyEnabled: boolean;
    /** 托盘「新建思源文档…」的全局快捷键，如 "Ctrl+Alt+Shift+L"；空串 = 关闭 */
    newDocHotkey: string;
    /** 是否启用新建思源文档全局快捷键（false 时保留组合，但托盘不注册） */
    newDocHotkeyEnabled: boolean;
    /** 托盘「打开日志流」的全局快捷键，如 "Ctrl+Alt+J"；空串 = 关闭 */
    journalsHotkey: string;
    /** 是否启用日志流全局快捷键（false 时保留组合，但托盘不注册） */
    journalsHotkeyEnabled: boolean;
    /** 托盘「停止后台服务」的全局快捷键，如 "Ctrl+Alt+Shift+Q"；空串 = 关闭（字段名沿用旧称，兼容旧配置） */
    stopAllHotkey: string;
    /** 是否启用停止后台服务全局快捷键（false 时保留组合，但托盘不注册） */
    stopAllHotkeyEnabled: boolean;
    /** 后台服务是否跟随思源内核：true = 退出/重启思源时一并结束（默认），false = 常驻到手动停止 */
    followKernel: boolean;
    /** 托盘菜单是否隐藏「退出托盘（后台继续运行）」：true = 隐藏（默认），false = 显示 */
    hideTrayExit: boolean;
    /** 托盘菜单项是否显示快捷键标注（默认 true；关闭只隐藏标注，不影响快捷键本身） */
    showTrayHotkeys: boolean;
    /** 一次性迁移标记：旧版 prefs 未带此标记时，全部快捷键按默认关闭处理，保存后写入 1。 */
    hotkeyDefaultsOffVersion?: number;
}

export const DAEMON_HOTKEY_DEFAULTS_OFF_VERSION = 1;

export const DEFAULT_DAEMON_PREFS: DaemonPrefs = {
    autoStart: true,
    tray: true,
    idleMinutes: 30,
    docLinkHotkey: "Ctrl+Alt+L",
    docLinkHotkeyEnabled: false,
    newDocHotkey: "Ctrl+Alt+Shift+L",
    newDocHotkeyEnabled: false,
    journalsHotkey: "Ctrl+Alt+J",
    journalsHotkeyEnabled: false,
    stopAllHotkey: "Ctrl+Alt+Shift+Q",
    stopAllHotkeyEnabled: false,
    followKernel: true,
    hideTrayExit: true,
    showTrayHotkeys: true,
    hotkeyDefaultsOffVersion: DAEMON_HOTKEY_DEFAULTS_OFF_VERSION,
};

function node(): {fs: any; path: any; cp: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境没有 Node 能力，后台服务只能在桌面端使用");
    return {fs: req("fs"), path: req("path"), cp: req("child_process")};
}

function workspaceDir(): string {
    return String((window as any).siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
}

/** 内核 HTTP 端口：渲染进程本身就挂在内核端口上，直接取 location.port。 */
function kernelApiPort(): number {
    const p = Number(window.location.port);
    return Number.isFinite(p) && p > 0 && p < 65536 ? Math.round(p) : 0;
}

/** 插件数据目录（petal）：daemon.json / index-cache.json / prefs 都放这里。 */
export function daemonDataDir(): string {
    const {path} = node();
    return path.join(workspaceDir(), "data", "storage", "petal", __SYFE_PLUGIN_NAME__);
}

function pluginDir(): string {
    const {path} = node();
    return path.join(workspaceDir(), "data", "plugins", __SYFE_PLUGIN_NAME__);
}

function infoFile(): string {
    const {path} = node();
    return path.join(daemonDataDir(), "daemon.json");
}

export function readDaemonInfo(): DaemonInfo | null {
    try {
        const {fs} = node();
        const file = infoFile();
        if (!fs.existsSync(file)) return null;
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!raw?.port || !raw?.token) return null;
        return {
            pid: Number(raw.pid) || 0,
            port: Number(raw.port),
            token: String(raw.token),
            version: String(raw.version || ""),
            startedAt: Number(raw.startedAt) || 0,
            workspace: raw.workspace ? String(raw.workspace) : undefined,
            idleMinutes: Number(raw.idleMinutes) || 0,
            tray: !!raw.tray,
            kernelPort: Number(raw.kernelPort) || 0,
        };
    } catch {
        return null;
    }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<any> {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {...init, signal: ctrl.signal});
        const text = await res.text();
        let body: any = null;
        try {
            body = text ? JSON.parse(text) : null;
        } catch {
            body = {ok: false, error: text.slice(0, 200)};
        }
        if (!res.ok) {
            throw new Error(body?.error || `HTTP ${res.status}`);
        }
        return body;
    } finally {
        window.clearTimeout(timer);
    }
}

/** 探活：能拿到 /health 才算真的活着（daemon.json 可能是上次崩溃留下的）。 */
export async function pingDaemon(info = readDaemonInfo(), timeoutMs = 1500): Promise<DaemonHealth | null> {
    if (!info) return null;
    try {
        const health = await fetchJson(`http://127.0.0.1:${info.port}/health`, {
            method: "GET",
            headers: {"x-syfe-token": info.token},
        }, timeoutMs);
        if (!health?.ok) return null;
        return {...info, ...health};
    } catch {
        return null;
    }
}

export function loadDaemonPrefs(): DaemonPrefs {
    try {
        const {fs} = node();
        const {path} = node();
        const file = path.join(daemonDataDir(), "daemon-prefs.json");
        if (!fs.existsSync(file)) return {...DEFAULT_DAEMON_PREFS};
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        // 旧版 prefs 未带迁移标记时，全部快捷键按默认关闭处理（避免旧默认 true 继续注册全局热键）；
        // 用户在后台服务面板明确勾选启用并保存后会写入标记，之后按保存值生效。
        const migrated = raw?.hotkeyDefaultsOffVersion === DAEMON_HOTKEY_DEFAULTS_OFF_VERSION;
        return {
            autoStart: raw?.autoStart !== false,
            tray: raw?.tray !== false,
            idleMinutes: Number.isFinite(Number(raw?.idleMinutes)) ? Math.max(0, Number(raw.idleMinutes)) : 30,
            docLinkHotkey: typeof raw?.docLinkHotkey === "string" ? raw.docLinkHotkey : DEFAULT_DAEMON_PREFS.docLinkHotkey,
            docLinkHotkeyEnabled: migrated && raw?.docLinkHotkeyEnabled === true,
            newDocHotkey: typeof raw?.newDocHotkey === "string" ? raw.newDocHotkey : DEFAULT_DAEMON_PREFS.newDocHotkey,
            newDocHotkeyEnabled: migrated && raw?.newDocHotkeyEnabled === true,
            journalsHotkey: typeof raw?.journalsHotkey === "string" ? raw.journalsHotkey : DEFAULT_DAEMON_PREFS.journalsHotkey,
            journalsHotkeyEnabled: migrated && raw?.journalsHotkeyEnabled === true,
            stopAllHotkey: typeof raw?.stopAllHotkey === "string" ? raw.stopAllHotkey : DEFAULT_DAEMON_PREFS.stopAllHotkey,
            stopAllHotkeyEnabled: migrated && raw?.stopAllHotkeyEnabled === true,
            followKernel: raw?.followKernel !== false,
            hideTrayExit: raw?.hideTrayExit !== false,
            showTrayHotkeys: raw?.showTrayHotkeys !== false,
            hotkeyDefaultsOffVersion: DAEMON_HOTKEY_DEFAULTS_OFF_VERSION,
        };
    } catch {
        return {...DEFAULT_DAEMON_PREFS};
    }
}

export function saveDaemonPrefs(prefs: DaemonPrefs): void {
    const {fs, path} = node();
    const dir = daemonDataDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    const payload = {...prefs, hotkeyDefaultsOffVersion: DAEMON_HOTKEY_DEFAULTS_OFF_VERSION};
    fs.writeFileSync(path.join(dir, "daemon-prefs.json"), JSON.stringify(payload, null, 2), {encoding: "utf8"});
}

let starting: Promise<DaemonInfo> | null = null;

function sleep(ms: number): Promise<void> {
    return new Promise(r => window.setTimeout(r, ms));
}

/** 轮询到 daemon 健康检查失败（进程退出/端口关闭）或超时。 */
async function waitDaemonExit(info: DaemonInfo, timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!(await pingDaemon(info, 600))) return true;
        await sleep(150);
    }
    return !(await pingDaemon(info, 600));
}

/** 让指定 daemon 自行退出，并等它真正退出（避免新旧实例重叠）。 */
async function askDaemonExit(info: DaemonInfo, waitMs = 5000): Promise<boolean> {
    try {
        await fetchJson(`http://127.0.0.1:${info.port}/shutdown`, {
            method: "POST",
            headers: {"x-syfe-token": info.token},
        }, 3000);
    } catch {
        // 已经没了也算达到目的
    }
    return waitDaemonExit(info, waitMs);
}

/**
 * 跨渲染进程（多窗口）的启动锁：同一工作空间的多个窗口会同时自动拉起后台服务，
 * 只让一个窗口真正 spawn，其余窗口等它把 daemon.json 写好。
 * 锁文件带时间戳，持锁窗口崩溃/被关时超过 15 秒自动视为过期。
 */
async function acquireSpawnLock(deadline: number): Promise<(() => void) | null> {
    const {fs, path} = node();
    const file = path.join(daemonDataDir(), "daemon-spawn.lock");
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    for (;;) {
        try {
            const fd = fs.openSync(file, "wx");
            try {
                fs.writeSync(fd, JSON.stringify({
                    ts: Date.now(),
                    pid: Number((window as any).process?.pid) || 0,
                    token,
                }));
            } finally {
                fs.closeSync(fd);
            }
            return () => {
                try {
                    const cur = JSON.parse(fs.readFileSync(file, "utf8"));
                    if (cur?.token === token) fs.unlinkSync(file);
                } catch {
                    // ignore
                }
            };
        } catch {
            try {
                const st = fs.statSync(file);
                if (Date.now() - st.mtimeMs > 15000) {
                    fs.unlinkSync(file);
                    continue;
                }
            } catch {
                continue;
            }
        }
        if (Date.now() >= deadline) return null;
        await sleep(250);
    }
}

/** 确保 daemon 在跑：探活 → 失败则拉起 → 轮询到就绪。 */
export async function ensureDaemon(
    prefs: DaemonPrefs = loadDaemonPrefs(),
    onStatus?: (text: string) => void,
): Promise<DaemonInfo> {
    // followKernel=false 时不传内核端口，后台服务不跟随思源退出（常驻到手动停止）
    const followKernel = prefs.followKernel !== false;
    const kernelPort = followKernel ? kernelApiPort() : 0;
    const currentVersion = typeof __SYFE_VERSION__ === "string" ? __SYFE_VERSION__ : "";
    // 升级插件后旧 daemon 进程仍可能活着(仍是老代码,例如 /lan-sync/state brief 不带 summary);
    // 版本不一致时也走重启流程,保证后台服务始终运行与当前插件一致的构建。
    const versionMatches = (health: DaemonInfo | DaemonHealth | null): boolean => {
        if (!health) return false;
        const v = String((health as any).version || "");
        if (!currentVersion || !v || v === "0.0.0") return true;
        return v === currentVersion;
    };
    const matches = (health: DaemonInfo | DaemonHealth | null): boolean =>
        !!health && (!kernelPort || Number(health.kernelPort) === kernelPort) && versionMatches(health);

    let alive = await pingDaemon();
    if (matches(alive)) return alive!;
    if (!alive) {
        // daemon 忙时 /health 可能短暂超时，再探一次，避免无谓地重复拉起
        await sleep(350);
        alive = await pingDaemon(readDaemonInfo(), 2200);
        if (matches(alive)) return alive!;
    }
    // 老版本 daemon 没跟随内核（kernelPort 缺失/不一致）：先请它退出并等它真正结束，
    // 再按新参数拉起，否则新旧两个实例会同时存在。
    if (alive) {
        await askDaemonExit(alive);
    }
    if (starting) return starting;
    starting = (async () => {
        const {fs, path, cp} = node();
        const ws = workspaceDir();
        if (!ws) throw new Error("拿不到工作空间路径，无法启动后台服务");
        const js = path.join(pluginDir(), "daemon.js");
        if (!fs.existsSync(js)) throw new Error("后台服务脚本不存在（daemon.js），请重新构建插件");
        const dir = daemonDataDir();
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
        const execPath = (window as any).process?.execPath;
        if (!execPath) throw new Error("拿不到 Electron 可执行文件路径");
        const deadline = Date.now() + 30000;

        const release = await acquireSpawnLock(deadline);
        if (!release) {
            const cur = await pingDaemon(readDaemonInfo(), 1500);
            if (cur) return cur;
            throw new Error("后台服务启动超时（30 秒）");
        }
        try {
            // 排队期间别的窗口可能已经把服务拉起来了，拿到锁后再确认一次
            const existing = await pingDaemon(readDaemonInfo(), 1500);
            if (matches(existing)) return existing!;
            if (existing) await askDaemonExit(existing);

            const idle = prefs.tray ? 0 : Math.max(0, Math.round(prefs.idleMinutes));
            const argv = [js, "--data-dir", dir, "--workspace", ws, "--idle", String(idle)];
            if (kernelPort) argv.push("--kernel-port", String(kernelPort));
            if (prefs.tray) argv.push("--tray");
            onStatus?.("正在启动后台服务…");
            const child = cp.spawn(execPath, argv, {
                detached: true,
                windowsHide: true,
                stdio: "ignore",
                env: {...(window as any).process?.env, ELECTRON_RUN_AS_NODE: "1"},
            });
            child.unref?.();
            while (Date.now() < deadline) {
                await sleep(400);
                const info = readDaemonInfo();
                const health = await pingDaemon(info, 1200);
                if (matches(health)) return health!;
            }
            // 超时前最后再探一次：若已有能响应健康检查的后台服务，也先返回它
            const fallback = await pingDaemon(readDaemonInfo(), 1200);
            if (fallback) return fallback;
            throw new Error("后台服务启动超时（30 秒）");
        } finally {
            release();
        }
    })().finally(() => {
        starting = null;
    });
    return starting;
}

/** RPC：自动确保 daemon 在跑；失败抛出可读错误，由调用方决定是否回退。 */
export async function daemonRpc<T = any>(
    route: string,
    body: Record<string, unknown> = {},
    opts: {timeoutMs?: number; onStatus?: (text: string) => void; prefs?: DaemonPrefs} = {},
): Promise<T> {
    const info = await ensureDaemon(opts.prefs || loadDaemonPrefs(), opts.onStatus);
    if (opts.onStatus) opts.onStatus(route === "/scan" ? "后台扫描中…" : "后台识别中…");
    return fetchJson(`http://127.0.0.1:${info.port}${route}`, {
        method: "POST",
        headers: {"Content-Type": "application/json", "x-syfe-token": info.token},
        body: JSON.stringify(body),
    }, opts.timeoutMs ?? 300000) as Promise<T>;
}

export async function daemonStatus(): Promise<DaemonHealth | null> {
    return pingDaemon(readDaemonInfo(), 2000);
}

export async function stopDaemon(): Promise<void> {
    const info = readDaemonInfo();
    if (!info) return;
    let gone = await askDaemonExit(info, 6000);
    if (!gone) {
        // 卡死/不响应 shutdown：兜底按 pid 结束，再等一次；避免「停掉又起来」时新旧重叠
        try {
            const req = getNativeRequire();
            const proc = req ? req("process") : (window as any).process;
            proc?.kill?.(info.pid);
        } catch {
            // ignore
        }
        gone = await waitDaemonExit(info, 1500);
    }
    try {
        const {fs, path} = node();
        const cur = readDaemonInfo();
        // 仅当发现文件仍是我们要停的那个实例时清理；避免误删新启动实例的注册信息
        if (!cur || (cur.pid === info.pid && cur.token === info.token)) {
            if (fs.existsSync(infoFile())) fs.unlinkSync(infoFile());
        }
        if (gone) {
            const lockFile = path.join(daemonDataDir(), "daemon.lock");
            try {
                if (fs.existsSync(lockFile)) {
                    const raw = JSON.parse(fs.readFileSync(lockFile, "utf8"));
                    if (Number(raw?.pid) === info.pid) fs.unlinkSync(lockFile);
                }
            } catch {
                // ignore
            }
        }
    } catch {
        // ignore
    }
}

/** 轻量判断：本地 OCR/扫描要不要走 daemon（避免每次调用都等 1.5 秒超时）。 */
export async function isDaemonReachable(timeoutMs = 800): Promise<boolean> {
    return !!(await pingDaemon(readDaemonInfo(), timeoutMs));
}
