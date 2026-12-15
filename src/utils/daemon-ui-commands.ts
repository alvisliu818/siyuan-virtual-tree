// 后台服务（托盘/内核进程）→ 渲染进程的单向小命令通道。
//
// 为什么不用 IPC：托盘是独立 PowerShell 进程，daemon 也只有 HTTP；而「打开日志流」
// 必须在思源渲染进程里调用插件页签。这里用一个小 JSONL 文件做信箱：
//   tray 热键收到 WM_HOTKEY → 追加 {"cmd":"openJournals"}；
//   插件每 1 秒看一次文件末尾，有新增就执行。
//
// 启动时把读游标移到文件末尾：思源没开时留下的旧命令不会在启动后突然弹页签。
import {getNativeRequire} from "./native-require";
import {daemonDataDir} from "./daemon-client";
import {openJournals} from "../tabs/journals-tab";
import {openDocLinkPanel} from "../components/doc-link-panel";
import {parseLanSyncTasks} from "../api/lan-sync";

const POLL_MS = 1000;

export function daemonUiCommandFile(): string {
    const {path} = (() => {
        const req = getNativeRequire();
        if (!req) throw new Error("当前环境没有 Node 能力");
        return {path: req("path")};
    })();
    return path.join(daemonDataDir(), "ui-commands.jsonl");
}

/** 上一次已执行的「打开文档链接清单」点击 token：补投同 token 不再重复弹窗。 */
let lastDocLinkOpenToken = "";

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
            // 冷启动/窗口隐藏时托盘会在一分钟内反复补投同一条命令。
            // 同一次点击(token 相同)只执行第一次，用户关掉清单弹窗后不会被补投再弹出来。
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

/** 启动命令信箱轮询；返回停止函数。非桌面端/无 Node 时什么都不做。 */
export function startDaemonUiCommandWatcher(plugin: any): () => void {
    let fs: any;
    let file = "";
    try {
        const req = getNativeRequire();
        if (!req) return () => undefined;
        fs = req("fs");
        file = daemonUiCommandFile();
    } catch {
        return () => undefined;
    }
    let offset = 0;
    try {
        offset = fs.existsSync(file) ? Number(fs.statSync(file).size) || 0 : 0;
    } catch {
        offset = 0;
    }
    // 冷启动竞态兜底:思源刚退出时点托盘「文档链接失效」项，旧托盘的补投定时器
    // 只来得及写一条命令就随旧 daemon 退出；新实例启动游标若直接跳到末尾会把它
    // 当成旧命令丢掉。这里回放最近 90 秒内带 token 的 openDocLinkPanel（取最新
    // 一次点击），配合 lastDocLinkOpenToken 去重只弹一次。
    const replayTimer = window.setTimeout(() => {
        try {
            if (!offset || !fs.existsSync(file)) return;
            const buf: Buffer = fs.readFileSync(file);
            const now = Date.now();
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (let i = lines.length - 1; i >= 0; i--) {
                const raw = lines[i].trim();
                if (!raw) continue;
                let msg: any;
                try {
                    msg = JSON.parse(raw);
                } catch {
                    continue;
                }
                if (msg?.cmd !== "openDocLinkPanel" || !msg?.token) continue;
                const ts = Date.parse(String(msg.ts || ""));
                if (!Number.isFinite(ts) || Math.abs(now - ts) > 90000) continue;
                runCommand(plugin, "openDocLinkPanel", String(msg.token));
                break;
            }
        } catch {
            // 回放失败不影响正常轮询
        }
    }, 300);
    const timer = window.setInterval(() => {
        try {
            if (!fs.existsSync(file)) {
                offset = 0;
                return;
            }
            const size = Number(fs.statSync(file).size) || 0;
            // 被清空/轮转：不要把旧内容当新命令重放
            if (size < offset) {
                offset = size;
                return;
            }
            if (size === offset) return;
            const buf: Buffer = fs.readFileSync(file);
            const end = buf.lastIndexOf(0x0a, size - 1);
            if (end < offset) return; // 只写了一半，等下一轮
            const chunk = buf.slice(offset, end + 1).toString("utf8");
            offset = end + 1;
            for (const line of chunk.split(/\r?\n/)) {
                const raw = line.trim();
                if (!raw) continue;
                try {
                    const msg = JSON.parse(raw);
                    if (msg?.cmd) runCommand(plugin, String(msg.cmd), msg?.token ? String(msg.token) : "");
                } catch {
                    // 非法行跳过，不让坏行阻塞后续命令
                }
            }
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 读取后台服务命令失败:", e);
        }
    }, POLL_MS);
    return () => {
        window.clearTimeout(replayTimer);
        window.clearInterval(timer);
    };
}
