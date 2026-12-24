// 局域网同步设备发现:UDP 广播本机服务(名称/端口/共享根),对端对话框据此
// 一键填入「地址 + 共享根」,不用再手抄 IP。令牌不广播,只通过设置页的连接串
// 复制(含令牌)传递,避免同一网段的任意设备直接拿到同步权限。
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";
import {parseLanSharedRoots} from "../utils/lan-shared-roots";
import {deviceLocalRoot} from "../utils/sync-root";
import {agentTempReceivers} from "./lan-sync-agent";

const MAGIC = "syfe-lan-sync";
export const DISCOVERY_PORT = 39098;
export const DISCOVERY_PORT_MIN = 1024;
export const DISCOVERY_PORT_MAX = 65535;
export const DISCOVERY_INTERVAL_DEFAULT_SEC = 5;
export const DISCOVERY_INTERVAL_MIN_SEC = 1;
export const DISCOVERY_INTERVAL_MAX_SEC = 300;
const BROADCAST_INTERVAL_MS = DISCOVERY_INTERVAL_DEFAULT_SEC * 1000;
const PEER_TTL_MS = 20000;
const DEVICE_ID_KEY = "syfe-lan-device-id";

export interface LanDiscoverySettings {
    enabled: boolean;
    port: number;
    intervalSec: number;
    intervalMs: number;
}

/** 从 URL / host:port / 裸 IP 中提取主机名（去端口、方括号与 IPv6 zone）。 */
function extractLanHost(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (s.includes("://")) {
        try {
            s = new URL(s).hostname || "";
        } catch {
            return "";
        }
    } else if (s.startsWith("[")) {
        const end = s.indexOf("]");
        s = end > 0 ? s.slice(1, end) : "";
    } else if (s.split(":").length === 2) {
        const m = /^([^:]+):(\d+)$/.exec(s);
        if (m) s = m[1];
    }
    return s.replace(/^\[|\]$/g, "").replace(/%.+$/, "").trim().toLowerCase().replace(/\.$/, "");
}

/**
 * 判断对端地址是否属于局域网/本机（参考 Syncthing connections.isLANHost：
 * 环回、链路本地、私有网段、同网段地址视为 LAN）。用于 LimitBandwidthInLan 关闭时跳过限速。
 */
export function isLanOrLocalHost(rawHostOrUrl: string): boolean {
    const host = extractLanHost(rawHostOrUrl);
    if (!host) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
        const a = Number(v4[1]);
        const b = Number(v4[2]);
        const c = Number(v4[3]);
        const d = Number(v4[4]);
        if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
        if (a === 127 || a === 10) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 169 && b === 254) return true;
        // CGNAT / Tailscale 等 100.64.0.0/10 常见于同一虚拟局域网；Syncthing 会把本机同网段接口地址视为 LAN
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }
    if (host.includes(":")) {
        if (host.startsWith("::ffff:")) return isLanOrLocalHost(host.slice(7));
        if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
        const first = host.split(":")[0] || "";
        if (first.startsWith("fe80") || /^f[cd][0-9a-f]{2}$/.test(first)) return true;
        return false;
    }
    return false;
}

/** 规范化局域网发现端口（参考 Syncthing LocalAnnPort；非法/留空回退默认 39098）。 */
export function normalizeLanDiscoveryPort(raw: unknown): number {
    const n = typeof raw === "string" ? Number(String(raw).trim()) : Number(raw);
    if (!Number.isFinite(n)) return DISCOVERY_PORT;
    const port = Math.trunc(n);
    if (port < DISCOVERY_PORT_MIN || port > DISCOVERY_PORT_MAX) return DISCOVERY_PORT;
    return port;
}

/** 规范化局域网发现广播间隔秒（参考 Syncthing LocalAnnInterval；非法/留空回退默认 5 秒，范围 1~300）。 */
export function normalizeLanDiscoveryIntervalSec(raw: unknown): number {
    const n = typeof raw === "string" ? Number(String(raw).trim()) : Number(raw);
    if (!Number.isFinite(n)) return DISCOVERY_INTERVAL_DEFAULT_SEC;
    return Math.min(DISCOVERY_INTERVAL_MAX_SEC, Math.max(DISCOVERY_INTERVAL_MIN_SEC, Math.round(n)));
}

export function resolveLanDiscoverySettings(config: any): LanDiscoverySettings {
    const cfg = config && typeof config === "object" ? config : {};
    const port = normalizeLanDiscoveryPort(cfg.lanDiscoveryPort);
    const intervalSec = normalizeLanDiscoveryIntervalSec(cfg.lanDiscoveryIntervalSec);
    return {
        enabled: cfg.lanDiscoveryEnabled !== false,
        port,
        intervalSec,
        intervalMs: intervalSec * 1000,
    };
}

/** 当前插件配置下实际生效的设备发现参数（设置页/设备面板/同步对话框共用）。 */
export function getLanDiscoverySettings(plugin?: any): LanDiscoverySettings {
    return resolveLanDiscoverySettings(plugin?.config ?? pluginRef?.config ?? {});
}

export function lanDiscoveryPort(plugin?: any): number {
    return getLanDiscoverySettings(plugin).port;
}

export interface LanPeerRoot {
    id: string;
    name: string;
    chunked?: boolean;
}

export interface LanPeer {
    deviceId: string;
    name: string;
    address: string;
    port: number;
    roots: LanPeerRoot[];
    lastSeen: number;
    /** 是否开启局域网临时文件接收 */
    tempEnabled?: boolean;
    /** 临时传送专用令牌（仅对端开启接收时随 UDP 广播，与服务端同步令牌隔离） */
    tempToken?: string;
    /** 移动端临时接收经电脑端服务端转发（地址是本机电脑 IP:端口） */
    viaAgent?: boolean;
}

interface DiscoveryPacket {
    magic?: string;
    v?: number;
    id?: string;
    name?: string;
    port?: number;
    roots?: LanPeerRoot[];
    temp?: {enabled?: boolean; token?: string};
    agents?: Array<{deviceId?: string; name?: string; tempToken?: string}>;
    ts?: number;
}

let socket: any = null;
let broadcastTimer: ReturnType<typeof setInterval> | null = null;
let pluginRef: any = null;
let advertisePort = 0;
let boundPort = DISCOVERY_PORT;
let boundIntervalMs = BROADCAST_INTERVAL_MS;
let started = false;
let starting = false;
const peers = new Map<string, LanPeer>();
const reportedErrors = new Set<string>();

function ipv4Entries(): Array<{name: string; address: string; mac: string}> {
    try {
        const req = getNativeRequire();
        if (!req) return [];
        const os = req("os");
        const nets = os.networkInterfaces?.() || {};
        const out: Array<{name: string; address: string; mac: string}> = [];
        for (const [name, list] of Object.entries(nets) as Array<[string, any[]]>) {
            for (const item of list || []) {
                if (!item || item.internal || item.family !== "IPv4") continue;
                const address = String(item.address || "");
                if (!address || address.startsWith("169.254.") || address.startsWith("127.")) continue;
                out.push({name, address, mac: String(item.mac || "").toLowerCase()});
            }
        }
        return out;
    } catch {
        return [];
    }
}

// 虚拟网卡(VirtualBox/VMware/Hyper-V/WSL/Docker)地址在「扫描设备」里只会干扰选择,
// 不参与广播,也不列进连接信息;真机 Wi-Fi/热点/网线保留。
// Windows 的 VirtualBox 常显示成「以太网 3」,只能靠 MAC 前缀识别。
function isVirtualInterface(name: string, mac: string): boolean {
    if (/virtualbox|vmware|vethernet|hyper-v|wsl|docker|loopback|tailscale/i.test(String(name || ""))) return true;
    const normalized = String(mac || "").replace(/-/g, ":").toLowerCase();
    return /^(0a:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d|00:16:3e|02:42):/.test(normalized);
}

function localIPv4(): string[] {
    return ipv4Entries()
        .filter(item => !isVirtualInterface(item.name, item.mac))
        .map(item => item.address)
        .filter((address, index, all) => all.indexOf(address) === index);
}

function broadcastAddresses(): string[] {
    const out = ["255.255.255.255"];
    for (const item of ipv4Entries()) {
        if (isVirtualInterface(item.name, item.mac)) continue;
        // 同网段广播用 x.x.x.255 覆盖常见 /24 热点/路由器,limited broadcast 处理其余情况。
        const parts = item.address.split(".");
        if (parts.length === 4) out.push(`${parts[0]}.${parts[1]}.${parts[2]}.255`);
    }
    return Array.from(new Set(out));
}

function deviceId(): string {
    try {
        let id = localStorage.getItem(DEVICE_ID_KEY) || "";
        if (!id) {
            id = "dev" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
            localStorage.setItem(DEVICE_ID_KEY, id);
        }
        return id;
    } catch {
        return "dev" + Math.random().toString(36).slice(2, 10);
    }
}

function deviceName(): string {
    const configured = String(pluginRef?.config?.lanSyncDeviceName || "").trim();
    if (configured) return configured;
    try {
        const req = getNativeRequire();
        if (req) {
            const os = req("os");
            const host = String(os.hostname?.() || "").trim();
            if (host) return `${host} · SiYuan`;
        }
    } catch {
        // 忽略
    }
    return "SiYuan 桌面端";
}

function sharedRoots(): LanPeerRoot[] {
    const out: LanPeerRoot[] = [];
    const ids = new Set<string>();
    try {
        const raw = String(pluginRef?.config?.lanSyncTasks || "");
        const tasks = raw ? JSON.parse(raw) : [];
        if (Array.isArray(tasks)) {
            for (const task of tasks) {
                if (!task || !task.id || !deviceLocalRoot(task) || ids.has(String(task.id))) continue;
                ids.add(String(task.id));
                out.push({id: String(task.id), name: String(task.name || task.id), chunked: true});
            }
        }
    } catch {
        // 坏配置忽略,独立共享根仍然可用
    }
    for (const root of parseLanSharedRoots(pluginRef?.config?.lanSyncSharedRoots)) {
        if (ids.has(root.id)) continue;
        ids.add(root.id);
        out.push({id: root.id, name: root.name || root.id, chunked: true});
    }
    return out;
}

function packet(): Uint8Array {
    const tempEnabled = pluginRef?.config?.lanTempReceiveEnabled === true;
    const agents = agentTempReceivers().map(a => ({deviceId: a.deviceId, name: a.name, tempToken: a.tempToken}));
    const payload = JSON.stringify({
        magic: MAGIC,
        v: 1,
        id: deviceId(),
        name: deviceName(),
        port: advertisePort,
        roots: sharedRoots(),
        temp: tempEnabled
            ? {enabled: true, token: String(pluginRef?.config?.lanTempToken || "")}
            : {enabled: false},
        agents,
        ts: Date.now(),
    });
    return new Uint8Array(new TextEncoder().encode(payload));
}

function broadcast(): void {
    if (!socket || advertisePort <= 0) return;
    const data = packet();
    for (const address of broadcastAddresses()) {
        try {
            socket.send(data, 0, data.length, boundPort, address, (err: Error | null) => {
                if (!err) {
                    reportedErrors.delete(address);
                    return;
                }
                // 某个网卡(如 VPN/虚拟网卡)发不出去很常见,每个地址只提示一次。
                if (!reportedErrors.has(address)) {
                    reportedErrors.add(address);
                    console.warn(`[siyuan-file-editor] 局域网发现广播到 ${address} 失败:`, err.message);
                }
            });
        } catch (e) {
            if (!reportedErrors.has(address)) {
                reportedErrors.add(address);
                console.warn(`[siyuan-file-editor] 局域网发现广播到 ${address} 失败:`, (e as Error)?.message || e);
            }
        }
    }
}

function prune(): void {
    const now = Date.now();
    for (const [id, peer] of peers) {
        if (now - peer.lastSeen > PEER_TTL_MS) peers.delete(id);
    }
}

function onMessage(msg: Uint8Array, rinfo: {address?: string}): void {
    try {
        const data = JSON.parse(new TextDecoder().decode(msg)) as DiscoveryPacket;
        if (data?.magic !== MAGIC || !data.id || data.id === deviceId()) return;
        const roots = Array.isArray(data.roots)
            ? data.roots
                .filter(root => root && String(root.id || "").trim())
                .map(root => ({
                    id: String(root.id),
                    name: String(root.name || root.id),
                    chunked: root.chunked !== false,
                }))
            : [];
        const tempEnabled = data.temp?.enabled === true && !!String(data.temp?.token || "");
        peers.set(String(data.id), {
            deviceId: String(data.id),
            name: String(data.name || "SiYuan"),
            // 以数据包来源地址为准,比广播里写死的 IP 可靠
            address: String(rinfo?.address || ""),
            port: Math.max(0, Number(data.port) || 0),
            roots,
            lastSeen: Date.now(),
            tempEnabled,
            tempToken: tempEnabled ? String(data.temp?.token || "") : "",
        });
        // 电脑端把已登记临时接收的移动端 agent 一起广播出来:发送端看到的是手机名,
        // 地址/端口指向电脑端服务端(由服务端按临时令牌转发给手机 agent)。
        const agentList = Array.isArray(data.agents) ? data.agents : [];
        for (const agent of agentList) {
            const agentId = String(agent?.deviceId || "").trim();
            const agentToken = String(agent?.tempToken || "").trim();
            if (!agentId || !agentToken) continue;
            const key = `${data.id}:${agentId}`;
            const alive = peers.get(key);
            peers.set(key, {
                deviceId: key,
                name: String(agent?.name || "移动端"),
                address: String(rinfo?.address || ""),
                port: Math.max(0, Number(data.port) || 0),
                roots: alive?.roots || [],
                lastSeen: Date.now(),
                tempEnabled: true,
                tempToken: agentToken,
                viaAgent: true,
            });
        }
    } catch {
        // 非本协议的 UDP 包直接忽略
    }
}

/** 启动 UDP 监听。幂等;移动端没有 Node dgram,直接返回 false。
 *  设备发现开关/端口/广播间隔从插件配置读取（参考 Syncthing LocalAnnPort/LocalAnnInterval）；
 *  配置变化后调用 restartLanDiscovery 重新绑定端口。 */
export function startLanDiscovery(plugin: any): boolean {
    pluginRef = plugin;
    const settings = getLanDiscoverySettings(plugin);
    if (!settings.enabled) {
        if (started || starting || socket) stopLanDiscovery();
        peers.clear();
        return false;
    }
    if ((started || starting) && boundPort === settings.port && boundIntervalMs === settings.intervalMs) return true;
    if (started || starting || socket) {
        stopLanDiscovery();
        pluginRef = plugin;
    }
    if (isMobileFrontend()) return false;
    const req = getNativeRequire();
    if (!req) return false;
    starting = true;
    boundPort = settings.port;
    boundIntervalMs = settings.intervalMs;
    try {
        const dgram = req("dgram");
        const sock = dgram.createSocket({type: "udp4", reuseAddr: true});
        sock.on("error", (err: Error) => {
            if (!started) {
                starting = false;
                try {
                    sock.close();
                } catch {
                    // 忽略
                }
                if (socket === sock) socket = null;
            }
            console.warn("[siyuan-file-editor] 局域网发现 UDP 错误:", err?.message || err);
        });
        sock.on("message", (msg: Uint8Array, rinfo: {address?: string}) => onMessage(msg, rinfo));
        sock.bind(settings.port, () => {
            starting = false;
            started = true;
            try {
                sock.setBroadcast(true);
            } catch {
                // 个别网卡不支持广播,仍保留监听
            }
            socket = sock;
            broadcastTimer = setInterval(() => {
                prune();
                broadcast();
            }, boundIntervalMs);
            broadcast();
        });
        // 保存 socket 以便 stop 时即使 bind 尚未完成也能关闭
        socket = sock;
        return true;
    } catch (e) {
        starting = false;
        console.warn("[siyuan-file-editor] 局域网发现启动失败:", (e as Error)?.message || e);
        return false;
    }
}

/** 设备发现配置变更后重新读取配置并重启 UDP 监听（关闭时停掉监听与广播）。 */
export function restartLanDiscovery(plugin: any): boolean {
    stopLanDiscovery();
    return startLanDiscovery(plugin);
}

export function getLanDiscoveryDebug(): Record<string, any> {
    const settings = getLanDiscoverySettings();
    return {
        enabled: settings.enabled,
        port: settings.port,
        intervalSec: settings.intervalSec,
        supported: lanDiscoverySupported(),
        active: started,
        starting,
        boundPort,
        boundIntervalMs,
        peerCount: peers.size,
    };
}

/** 服务端启动/停止时更新广播端口:0 表示本机未开同步服务,只监听不广播。 */
export function setLanDiscoveryAdvertise(port: number): void {
    advertisePort = Math.max(0, Number(port) || 0);
    if (advertisePort > 0) broadcast();
}

export function stopLanDiscovery(): void {
    if (broadcastTimer) {
        clearInterval(broadcastTimer);
        broadcastTimer = null;
    }
    if (socket) {
        try {
            socket.close();
        } catch {
            // 忽略
        }
        socket = null;
    }
    started = false;
    starting = false;
    boundPort = DISCOVERY_PORT;
    boundIntervalMs = BROADCAST_INTERVAL_MS;
    advertisePort = 0;
    peers.clear();
    reportedErrors.clear();
    pluginRef = null;
}

/** 本机服务端当前已接入的移动端临时接收者：本机 UDP 广播不会回环给自己，直接合成进附近设备。 */
function localAgentPeers(): LanPeer[] {
    if (isMobileFrontend() || advertisePort <= 0) return [];
    const ips = localIPv4();
    const host = ips.find(ip => ip.startsWith("192.168.137.")) || ips[0] || "127.0.0.1";
    const now = Date.now();
    return agentTempReceivers().map(a => ({
        deviceId: `localagent:${a.deviceId}`,
        name: a.name || "移动端",
        address: host,
        port: advertisePort,
        roots: [],
        lastSeen: now,
        tempEnabled: true,
        tempToken: a.tempToken,
        viaAgent: true,
    }));
}

/** 当前在线的同网段设备(20 秒内收到过广播)，以及经本机服务端接入的移动端。 */
export function listLanPeers(): LanPeer[] {
    prune();
    return [...Array.from(peers.values()), ...localAgentPeers()].sort((a, b) => b.lastSeen - a.lastSeen);
}

export function clearLanPeers(): void {
    peers.clear();
}

export function lanDiscoverySupported(): boolean {
    return !isMobileFrontend() && !!getNativeRequire();
}

export function lanLocalIPv4(): string[] {
    return localIPv4();
}

/** 当前设备展示名（局域网发现与临时传送共用）。 */
export function lanDeviceDisplayName(_plugin?: any): string {
    return deviceName();
}

/** 当前设备在局域网发现中使用的稳定 ID。 */
export function lanLocalDeviceId(): string {
    return deviceId();
}

/** 临时接收开关/名称变更后立即重播一次 UDP 广播，无需等下一个 5 秒周期。 */
export function refreshLanDiscovery(): void {
    broadcast();
}

/**
 * 连接串:syfe-lan://IP:端口?token=...
 * 只在本机设置页生成,复制到另一台设备后由对话框解析;令牌不参与 UDP 广播。
 */
export function buildLanConnectionString(port: number, token: string, ip?: string): string {
    const host = String(ip || localIPv4()[0] || "").trim();
    if (!host || !port) return "";
    return `syfe-lan://${host}:${Number(port)}?token=${encodeURIComponent(String(token || ""))}`;
}

export interface ParsedLanConnection {
    url: string;
    token: string;
    rootId?: string;
}

/** 接受 syfe-lan://、http(s):// 或裸 IP:端口;返回可直接写入任务表单的字段。 */
export function parseLanConnectionString(text: string): ParsedLanConnection | null {
    let value = String(text || "").trim();
    if (!value) return null;
    if (/^syfe-lan:\/\//i.test(value)) value = value.replace(/^syfe-lan:\/\//i, "http://");
    if (!/^https?:\/\//i.test(value)) {
        // 允许直接粘贴 192.168.1.5:39099
        if (!/^[^\s/]+:\d+/.test(value)) return null;
        value = "http://" + value;
    }
    try {
        const url = new URL(value);
        const host = url.hostname;
        const port = url.port || "39099";
        if (!host) return null;
        const token = url.searchParams.get("token") || "";
        const rootId = url.searchParams.get("root") || undefined;
        return {url: `http://${host}:${port}`, token, rootId};
    } catch {
        return null;
    }
}
