// 局域网同步「自动连接」。
//
// 目标:思源启动、电脑/手机切换 Wi-Fi 或热点、页面回到前台时,不需要手动点扫描/同步:
//   - 桌面端:按现有配置拉起/保持同步服务端,刷新本机链路 IP 并重播设备发现;
//   - 已配对设备:立即重连设备隧道,同时在后台按同令牌搜索对端并切换到新地址;
//   - 已有同步任务:换网后立刻尝试一轮,不等自动同步间隔计时(仍尊重暂停与 0=关闭)。
//
// 开关:`设置 → 局域网同步 → 自动连接局域网同步`(lanSyncAutoConnect,默认开)。
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, isLanSyncServerRunning, startLanSyncServer, stopLanSyncServer, probeLanSyncServerListener, lanSyncServerPort} from "./lan-sync";
import {kickLanSyncAgentAutoSwitch, lanSyncAgentStatus, startLanSyncAgent} from "./lan-sync-agent";
import {
    getLanSyncState,
    isLanTaskRunning,
    refreshLanSyncTaskAddresses,
    startLanSyncLiveSync,
    triggerLanSyncAutoNow,
} from "./lan-sync-runtime";
import {effectiveAgentConfig, localAgentLink, localLanIPv4, parseLanLinks} from "../utils/lan-links";
import {resetLanAutoSwitchThrottle} from "../utils/lan-auto-switch";
import {isMobileFrontend} from "../utils/platform";
import {refreshLanDiscovery, restartLanDiscovery} from "./lan-sync-discovery";
import {recordLanSyncEvent} from "./lan-sync-events";

type PluginWithConfig = Plugin & {config: any};

export type LanAutoConnectStatus = "off" | "idle" | "connecting" | "connected" | "error";

interface AutoConnectState {
    enabled: boolean;
    status: LanAutoConnectStatus;
    reason: string;
    lastAt: number;
    error: string;
    network: string[];
}

let pluginRef: PluginWithConfig | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let agentKickTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let pendingReason = "";
let lastSignature = "";
let lastPeriodicCheckAt = 0;
let lastNetworkTriggerAt = 0;
let lastServerAttemptAt = 0;
let serverStarting = false;
let serverProbeInFlight = false;
let lastServerProbeAt = 0;
let lastServerProbeResult = "";
let lastServerRecoverAt = 0;
let serverRecoverCount = 0;
let lastServerRecoverReason = "";
let lastAgentReconnectAt = 0;
let eventsBound = false;
let onlineHandler: (() => void) | null = null;
let visibilityHandler: (() => void) | null = null;
let state: AutoConnectState = {
    enabled: false,
    status: "off",
    reason: "",
    lastAt: 0,
    error: "",
    network: [],
};
let testNetworkOverride: string[] | null = null;

/** 测试/诊断:模拟本机网卡 IPv4 列表;传 null 恢复真实网卡。 */
export function setLanSyncAutoConnectNetworkForTest(ips: string[] | null): void {
    testNetworkOverride = ips ? ips.map(ip => String(ip || "").trim()).filter(Boolean) : null;
}

export function isLanSyncAutoConnectEnabled(source: any): boolean {
    const config = source && typeof source.config === "object" ? source.config : source;
    return config?.lanSyncAutoConnect !== false;
}

function readNetwork(): string[] {
    if (testNetworkOverride !== null) return testNetworkOverride.slice().sort();
    if (isMobileFrontend()) return [];
    try {
        return localLanIPv4(true).slice().sort();
    } catch {
        return [];
    }
}

function signatureOf(list: string[]): string {
    return list.join(",");
}

function clearTimers(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
    }
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
    if (agentKickTimer) {
        clearTimeout(agentKickTimer);
        agentKickTimer = null;
    }
}

function bindEvents(): void {
    if (eventsBound || typeof window === "undefined" || typeof document === "undefined") return;
    eventsBound = true;
    onlineHandler = () => {
        const plugin = pluginRef;
        if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        requestNetworkConnect(plugin, "online");
    };
    visibilityHandler = () => {
        if (document.visibilityState !== "visible") return;
        const plugin = pluginRef;
        if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        requestNetworkConnect(plugin, "visibility");
    };
    window.addEventListener("online", onlineHandler);
    document.addEventListener("visibilitychange", visibilityHandler);
}

function unbindEvents(): void {
    if (!eventsBound) return;
    eventsBound = false;
    if (onlineHandler) {
        try { window.removeEventListener("online", onlineHandler); } catch { /* 忽略 */ }
        onlineHandler = null;
    }
    if (visibilityHandler) {
        try { document.removeEventListener("visibilitychange", visibilityHandler); } catch { /* 忽略 */ }
        visibilityHandler = null;
    }
}

function requestNetworkConnect(plugin: PluginWithConfig, reason: string): void {
    const now = Date.now();
    if (now - lastNetworkTriggerAt < 1800) return;
    lastNetworkTriggerAt = now;
    // 窗口最小化后重新显示只是恢复可见性,不代表网络变了;
    // 这里只做连接/服务端检查,不能当成网络变化去重启实时监听并立即全量同步。
    const fromVisibility = reason === "visibility";
    void runAutoConnect(plugin, reason, {networkChange: !fromVisibility, syncNow: !fromVisibility});
}

async function ensureServer(plugin: PluginWithConfig, opts: {forceProbe?: boolean} = {}): Promise<void> {
    if (isMobileFrontend()) return;
    const wantServer = plugin.config?.lanSyncEnabled === true || plugin.config?.lanTempReceiveEnabled === true;
    if (!wantServer) return;
    const now = Date.now();
    // 参考 LocalSend 63efbe6b ensureRunning + 89303dcf：监听可能被系统静默回收（server 仍非空但不再接受连接）。
    // 回到前台/手动触发时强制探测，平时最多每 30 秒探测一次；不可达则先停掉旧状态再重建。
    if (isLanSyncServerRunning()) {
        if (serverStarting || serverProbeInFlight) return;
        if (!opts.forceProbe && now - lastServerProbeAt < 30000) return;
        serverProbeInFlight = true;
        lastServerProbeAt = now;
        let alive = false;
        try {
            alive = await probeLanSyncServerListener(2000);
        } catch {
            alive = false;
        } finally {
            serverProbeInFlight = false;
        }
        lastServerProbeResult = alive ? "ok" : "failed";
        if (alive) return;
        if (now - lastServerRecoverAt < 5000) return;
        lastServerRecoverAt = now;
        serverRecoverCount++;
        lastServerRecoverReason = "probe-failed";
        recordLanSyncEvent({
            source: "server",
            kind: "server",
            message: "局域网同步服务监听无响应，自动重启",
            detail: `端口 ${lanSyncServerPort() || "未知"}`,
        });
        try { stopLanSyncServer(); } catch { /* 忽略 */ }
        lastServerAttemptAt = 0;
    }
    if (isLanSyncServerRunning() || serverStarting) return;
    if (!opts.forceProbe && now - lastServerAttemptAt < 15000) return;
    lastServerAttemptAt = now;
    serverStarting = true;
    try {
        await startLanSyncServer(plugin);
        state.error = "";
        lastServerProbeAt = Date.now();
        lastServerProbeResult = "ok";
    } catch (e) {
        const msg = String((e as Error)?.message || e);
        state.error = msg;
        state.status = "error";
        lastServerProbeResult = "failed";
        console.warn("[siyuan-virtual-tree] 自动连接局域网同步:启动服务端失败:", msg);
    } finally {
        serverStarting = false;
    }
}

function scheduleTunnelRetry(plugin: PluginWithConfig, delay: number, attempt = 0): void {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
    if (attempt >= 4) return;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!pluginRef || pluginRef !== plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks)
            .filter(task => String(task.remoteRootId || "").startsWith("agent:"));
        if (!tasks.length) return;
        if (tasks.some(task => isLanTaskRunning(task.id))) {
            scheduleTunnelRetry(plugin, 3500, attempt + 1);
            return;
        }
        const tunnelError = tasks.some(task => {
            const st = getLanSyncState(task.id);
            return st?.phase === "error"
                && /隧道未连接|未连接|agent/i.test(String(st.error || st.message || ""));
        });
        if (!tunnelError) return;
        void triggerLanSyncAutoNow(plugin, {forceLive: true})
            .then(() => scheduleTunnelRetry(plugin, 4500 + attempt * 1500, attempt + 1))
            .catch(() => scheduleTunnelRetry(plugin, 4500 + attempt * 1500, attempt + 1));
    }, delay);
}

async function runAutoConnect(
    plugin: PluginWithConfig,
    reason: string,
    opts: {networkChange?: boolean; syncNow?: boolean; startup?: boolean} = {},
): Promise<void> {
    if (!isLanSyncAutoConnectEnabled(plugin)) return;
    if (running) {
        pendingReason = reason;
        return;
    }
    running = true;
    const isNetworkEvent = opts.networkChange === true || reason === "online" || reason === "network-change";
    state = {
        ...state,
        enabled: true,
        status: "connecting",
        reason,
        lastAt: Date.now(),
        error: "",
    };
    if (isNetworkEvent) resetLanAutoSwitchThrottle();
    try {
        const network = readNetwork();
        if (!isMobileFrontend()) {
            lastSignature = signatureOf(network);
            state.network = network;
        }
        try {
            await refreshLanSyncTaskAddresses(plugin);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 自动连接局域网同步:刷新任务地址失败:", e);
        }
        await ensureServer(plugin, {forceProbe: reason === "visibility" || reason === "manual"});
        if (!isMobileFrontend()) {
            try {
                // 参考 LocalSend 63efbe6b：回到前台时组播/广播 socket 可能已被系统静默回收，直接重新绑定发现服务。
                if (reason === "visibility") restartLanDiscovery(plugin);
                else refreshLanDiscovery();
            } catch {
                // 发现广播失败不影响连接
            }
        }
        const store = parseLanLinks(plugin.config?.lanLinks);
        const agentCfg = effectiveAgentConfig(plugin.config, store);
        const wantAgent = !!localAgentLink(store) || agentCfg.enabled;
        if (wantAgent) {
            const agentNow = lanSyncAgentStatus().state;
            const forceReconnect = isNetworkEvent || reason === "manual"
                || (reason === "visibility" && isMobileFrontend())
                || agentNow === "off" || agentNow === "error";
            if (forceReconnect) {
                lastAgentReconnectAt = Date.now();
                try {
                    startLanSyncAgent(plugin);
                } catch (e) {
                    console.warn("[siyuan-virtual-tree] 自动连接局域网同步:重连设备隧道失败:", e);
                }
            }
            // 旧地址不可达时后台立刻扫同令牌服务端,不用等候选地址逐个超时后再触发。
            if (agentKickTimer) clearTimeout(agentKickTimer);
            agentKickTimer = setTimeout(() => {
                agentKickTimer = null;
                if (!pluginRef || pluginRef !== plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
                if (lanSyncAgentStatus().state === "connected") return;
                try {
                    kickLanSyncAgentAutoSwitch(plugin);
                } catch {
                    // 扫描失败不影响 agent 自身重连
                }
            }, isNetworkEvent || reason === "manual" ? 300 : 1800);
        }
        if (isNetworkEvent) {
            try {
                startLanSyncLiveSync(plugin);
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 自动连接局域网同步:重启实时监听失败:", e);
            }
        }
        if (opts.syncNow) {
            await triggerLanSyncAutoNow(plugin);
            scheduleTunnelRetry(plugin, 4500, 0);
        }
        if (isNetworkEvent) {
            recordLanSyncEvent({
                source: "client",
                kind: "ws",
                message: `检测到网络变化，已自动连接局域网同步${network.length ? `（${network.join("、")}）` : ""}`,
                detail: reason,
            });
        }
        const serverUp = !isMobileFrontend() && isLanSyncServerRunning();
        const agentUp = wantAgent && lanSyncAgentStatus().state === "connected";
        state.status = serverUp || agentUp ? "connected" : "idle";
    } catch (e) {
        const msg = String((e as Error)?.message || e);
        state.status = "error";
        state.error = msg;
        console.warn("[siyuan-virtual-tree] 自动连接局域网同步失败:", e);
    } finally {
        running = false;
        if (pendingReason) {
            const next = pendingReason;
            pendingReason = "";
            void runAutoConnect(plugin, next, {
                networkChange: next !== "visibility" && next !== "startup",
                syncNow: next !== "startup" && next !== "visibility",
            });
        }
    }
}

async function tick(plugin: PluginWithConfig): Promise<void> {
    if (!pluginRef || pluginRef !== plugin) return;
    if (!isLanSyncAutoConnectEnabled(plugin)) {
        stopLanSyncAutoConnect();
        return;
    }
    if (!isMobileFrontend()) {
        const network = readNetwork();
        const sig = signatureOf(network);
        state.network = network;
        if (sig !== lastSignature) {
            const previous = lastSignature;
            lastSignature = sig;
            // 断网只更新快照;重新拿到地址(连上热点/Wi-Fi)时自动连接。
            if (sig && sig !== previous) {
                requestNetworkConnect(plugin, "network-change");
                return;
            }
        }
    }
    const now = Date.now();
    if (now - lastPeriodicCheckAt >= 10000) {
        lastPeriodicCheckAt = now;
        await ensureServer(plugin);
        if (isMobileFrontend()) {
            const store = parseLanLinks(plugin.config?.lanLinks);
            const agentCfg = effectiveAgentConfig(plugin.config, store);
            const wantAgent = !!localAgentLink(store) || agentCfg.enabled;
            const agentState = lanSyncAgentStatus().state;
            if (wantAgent && agentState !== "connected" && agentState !== "connecting"
                && now - lastAgentReconnectAt > 12000) {
                lastAgentReconnectAt = now;
                try {
                    startLanSyncAgent(plugin);
                    kickLanSyncAgentAutoSwitch(plugin);
                } catch {
                    // 保持后台重试节奏
                }
            }
        }
    }
}

/** 启动自动连接监控(设置开关默认开;重载/再次调用会先停掉旧定时器)。 */
export function startLanSyncAutoConnect(plugin: PluginWithConfig): void {
    stopLanSyncAutoConnect();
    if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) {
        state = {enabled: false, status: "off", reason: "", lastAt: 0, error: "", network: []};
        return;
    }
    pluginRef = plugin;
    const network = readNetwork();
    lastSignature = signatureOf(network);
    state = {
        enabled: true,
        status: "idle",
        reason: "startup",
        lastAt: 0,
        error: "",
        network,
    };
    bindEvents();
    startupTimer = setTimeout(() => {
        startupTimer = null;
        if (!pluginRef || pluginRef !== plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
        void runAutoConnect(plugin, "startup", {startup: true});
    }, 1200);
    timer = setInterval(() => void tick(plugin), 2500);
}

export function stopLanSyncAutoConnect(): void {
    clearTimers();
    unbindEvents();
    pluginRef = null;
    running = false;
    pendingReason = "";
    state = {enabled: false, status: "off", reason: "", lastAt: 0, error: "", network: []};
}

/** 立即执行一次自动连接(设置保存/手动诊断/网络事件共用)。 */
export async function triggerLanSyncAutoConnectNow(plugin: PluginWithConfig, reason = "manual"): Promise<void> {
    if (!plugin || !isLanSyncAutoConnectEnabled(plugin)) return;
    if (!timer) startLanSyncAutoConnect(plugin);
    if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
    }
    if (reason === "network-change") resetLanAutoSwitchThrottle();
    await runAutoConnect(plugin, reason, {
        networkChange: reason === "network-change",
        syncNow: reason === "manual" || reason === "network-change",
    });
}

/** 调试/诊断状态(不包含令牌等敏感信息)。 */
export function getLanSyncAutoConnectDebug(): Record<string, unknown> {
    return {
        ...state,
        timerActive: !!timer,
        running,
        networkSignature: lastSignature,
        serverRunning: !isMobileFrontend() && isLanSyncServerRunning(),
        serverProbeInFlight,
        lastServerProbeAt,
        lastServerProbeResult,
        serverRecoverCount,
        lastServerRecoverReason,
        agentState: lanSyncAgentStatus().state,
        agentError: lanSyncAgentStatus().error,
    };
}