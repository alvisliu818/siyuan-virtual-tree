// 局域网同步的「连接方式」模型。
//
// 背景:一对设备之间可以有多条物理链路 —— 手机热点、家里 Wi-Fi、USB(adb reverse)、
// 办公室网段 —— 它们的地址/令牌各不相同,原来只能把值写死在设置里,换环境要手改。
// 这里把每条链路做成一条可命名、可切换、可增删的记录:
//
//  - role = server:本机当服务端(桌面端),记录监听端口与令牌
//  - role = agent :本机当接入端(手机/另一台桌面),记录对端地址与令牌
//  - pairId      :同一条链路在两端各存一份,共用这个 id —— 两端名字自动成组
//
// 名字默认自动生成(`电脑端 · 192.168.86.58:39199` / `手机端 · 192.168.86.58:39199`),
// 改成手动命名后就固定,不再跟随地址变化。
import {getNativeRequire} from "./native-require";
import {isMobileFrontend} from "./platform";

export type LanLinkRole = "server" | "agent";

export interface LanLink {
    /** 本端唯一 id */
    id: string;
    /** 两端配对 id:同一组链路在两端共用 */
    pairId: string;
    role: LanLinkRole;
    /** 显示名;autoName=true 时跟随地址自动生成 */
    name: string;
    autoName: boolean;
    /** server: 本机可被访问的地址(可空,空则只按端口);agent: 对端地址 */
    url: string;
    token: string;
    /** server 侧监听端口 */
    port?: number;
    /** agent 侧对端显示名与本机设备 id */
    deviceName?: string;
    deviceId?: string;
    /** 最近一次连通时间(用于「自动选最近可用的」) */
    lastOkAt?: number;
    createdAt: number;
}

export interface LanLinksStore {
    activeId: string;
    links: LanLink[];
}

const ROLE_LABEL: Record<LanLinkRole, string> = {server: "电脑端", agent: "手机端"};

function randomId(prefix: string): string {
    return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** 由令牌派生稳定配对 id:两端填同一个令牌就能自动配上同一组 */
function pairIdOf(token: string): string {
    const text = String(token || "").trim();
    if (!text) return randomId("pair");
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    return `pair-${hash.toString(36)}`;
}

function stripScheme(url: string): string {
    return String(url || "").replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
}

/** 自动命名:角色 · 地址(或端口) */
export function autoLinkName(link: LanLink): string {
    const role = ROLE_LABEL[link.role] || "设备";
    if (link.role === "server") {
        const where = link.url ? stripScheme(link.url) : `端口 ${link.port || 39099}`;
        return `${role} · ${where}`;
    }
    const where = link.url ? stripScheme(link.url) : "未填地址";
    const device = String(link.deviceName || "").trim();
    return device ? `${role}(${device}) · ${where}` : `${role} · ${where}`;
}

/** 把自动命名的条目名字刷新一遍(手动命名的保持不动) */
export function refreshAutoNames(store: LanLinksStore): void {
    // 服务端链路的「地址」就是本机对外的局域网地址:换网络后自动跟随,
    // 这样名字始终能看出当前走的是哪条网(热点 192.168.86.58 / 办公室 10.x 等)。
    let ips: string[] = [];
    try {
        ips = localLanIPv4();
    } catch {
        ips = [];
    }
    for (const link of store.links) {
        if (link.role === "server" && link.autoName && ips.length && Number(link.port) > 0) {
            link.url = `http://${ips[0]}:${link.port}`;
        }
        if (link.autoName) link.name = autoLinkName(link);
    }
}

export function parseLanLinks(raw: string | undefined | null): LanLinksStore {
    const empty: LanLinksStore = {activeId: "", links: []};
    if (!raw) return empty;
    try {
        const data = JSON.parse(String(raw));
        if (!data || typeof data !== "object") return empty;
        const links: LanLink[] = Array.isArray(data.links) ? data.links.filter((l: any) => l && l.id).map((l: any) => ({
            id: String(l.id),
            pairId: String(l.pairId || ""),
            role: l.role === "agent" ? "agent" as const : "server" as const,
            name: String(l.name || ""),
            autoName: l.autoName !== false,
            url: String(l.url || ""),
            token: String(l.token || ""),
            port: Number(l.port) > 0 ? Number(l.port) : undefined,
            deviceName: l.deviceName ? String(l.deviceName) : undefined,
            deviceId: l.deviceId ? String(l.deviceId) : undefined,
            lastOkAt: Number(l.lastOkAt) > 0 ? Number(l.lastOkAt) : undefined,
            createdAt: Number(l.createdAt) || Date.now(),
        })) : [];
        const store: LanLinksStore = {activeId: String(data.activeId || ""), links};
        refreshAutoNames(store);
        if (!store.links.find(l => l.id === store.activeId)) store.activeId = store.links[0]?.id || "";
        return store;
    } catch {
        return empty;
    }
}

export function serializeLanLinks(store: LanLinksStore): string {
    refreshAutoNames(store);
    return JSON.stringify({activeId: store.activeId, links: store.links});
}

export function activeLink(store: LanLinksStore, role?: LanLinkRole): LanLink | undefined {
    const hit = store.links.find(l => l.id === store.activeId);
    if (hit && (!role || hit.role === role)) return hit;
    return role ? store.links.find(l => l.role === role) : hit;
}

export function addLink(store: LanLinksStore, role: LanLinkRole, init: Partial<LanLink>): LanLink {
    const token = String(init.token || "").trim();
    const link: LanLink = {
        id: randomId("link"),
        pairId: String(init.pairId || "").trim() || pairIdOf(token),
        role,
        name: String(init.name || "").trim(),
        autoName: init.autoName !== false,
        url: String(init.url || "").trim(),
        token,
        port: Number(init.port) > 0 ? Number(init.port) : (role === "server" ? 39199 : undefined),
        deviceName: init.deviceName ? String(init.deviceName).trim() : undefined,
        deviceId: init.deviceId ? String(init.deviceId).trim() : undefined,
        createdAt: Date.now(),
    };
    if (!link.name || link.autoName) link.name = autoLinkName(link);
    store.links.push(link);
    if (!store.activeId) store.activeId = link.id;
    return link;
}

export function removeLink(store: LanLinksStore, id: string): void {
    store.links = store.links.filter(l => l.id !== id);
    if (store.activeId === id) store.activeId = store.links[0]?.id || "";
}

export function touchLinkOk(store: LanLinksStore, id: string): void {
    const hit = store.links.find(l => l.id === id);
    if (hit) hit.lastOkAt = Date.now();
}

/** 迁移:旧配置里只有单套 port/token 与 agent,首次启动实例化出一条链路 */
export function migrateLanLinks(config: any): LanLinksStore {
    const store = parseLanLinks(config?.lanLinks);
    if (store.links.length) return store;
    const port = Number(config?.lanSyncPort) || 39199;
    const token = String(config?.lanSyncToken || "").trim();
    let agent: any = null;
    try {
        agent = config?.lanSyncAgent ? JSON.parse(config.lanSyncAgent) : null;
    } catch {
        agent = null;
    }
    const now = Date.now();
    const links: LanLink[] = [];
    if (port || token) {
        const server: LanLink = {
            id: randomId("link"), pairId: pairIdOf(token), role: "server",
            name: "", autoName: true, url: "", token, port, createdAt: now,
        };
        server.name = autoLinkName(server);
        links.push(server);
    }
    if (agent && (agent.serverUrl || agent.enabled)) {
        const agentLink: LanLink = {
            id: randomId("link"), pairId: pairIdOf(String(agent.token || token)), role: "agent",
            name: "", autoName: true, url: String(agent.serverUrl || ""),
            token: String(agent.token || token), deviceName: String(agent.device || ""),
            deviceId: String(agent.deviceId || ""), createdAt: now,
        };
        agentLink.name = autoLinkName(agentLink);
        links.push(agentLink);
    }
    return {activeId: links[0]?.id || "", links};
}

/** 生成连接串:对端粘贴即可得到同一组配对(含 pid,自动同组) */
export function buildLinkTicket(link: LanLink): string {
    return JSON.stringify({
        syfe: "lan-link",
        v: 1,
        pid: link.pairId,
        url: link.url,
        port: link.port,
        token: link.token,
        device: link.deviceName || "",
        role: link.role,
    });
}

/** 解析连接串;失败返回 null */
export function parseLinkTicket(text: string): Partial<LanLink> | null {
    const raw = String(text || "").trim();
    if (!raw.startsWith("{")) return null;
    try {
        const data = JSON.parse(raw);
        if (!data || data.syfe !== "lan-link") return null;
        return {
            pairId: String(data.pid || ""),
            url: String(data.url || ""),
            port: Number(data.port) > 0 ? Number(data.port) : undefined,
            token: String(data.token || ""),
            deviceName: String(data.device || ""),
        };
    } catch {
        return null;
    }
}

/**
 * 当前设备应使用的 agent 链路。
 * 桌面端只认「真正被选中的 agent 链路」——不能因为配对记录里还留着手机端链路
 * （例如旧的 127.0.0.1:40000）就在桌面端反向发起隧道连接，导致反复 WebSocket 失败。
 * 移动端不能当服务端，历史迁移残留的 activeId=server 时仍回退到本机 agent 链路。
 */
export function localAgentLink(store: LanLinksStore): LanLink | undefined {
    const active = store.links.find(l => l.id === store.activeId);
    if (active?.role === "agent") return active;
    if (isMobileFrontend()) return store.links.find(l => l.role === "agent");
    return undefined;
}

/** agent 运行时配置:优先取当前激活/本机角色的接入链路,没有链路时退回旧的 lanSyncAgent */
export function effectiveAgentConfig(config: any, store: LanLinksStore): {
    enabled: boolean; serverUrl: string; token: string; device: string; deviceId: string
} {
    let legacy: any = {};
    try {
        legacy = config?.lanSyncAgent ? JSON.parse(config.lanSyncAgent) : {};
    } catch {
        legacy = {};
    }
    if (store.links.length) {
        const link = localAgentLink(store);
        if (!link) {
            // 桌面端当前激活的是 server 链路：禁用反向 agent 隧道，避免连向失效地址刷错误
            return {
                enabled: false,
                serverUrl: "",
                token: "",
                device: String(legacy?.device || ""),
                deviceId: String(legacy?.deviceId || ""),
            };
        }
        return {
            enabled: true,
            serverUrl: link.url,
            token: link.token,
            device: link.deviceName || String(legacy?.device || ""),
            deviceId: link.deviceId || String(legacy?.deviceId || ""),
        };
    }
    return {
        enabled: legacy?.enabled === true,
        serverUrl: String(legacy?.serverUrl || ""),
        token: String(legacy?.token || ""),
        device: String(legacy?.device || ""),
        deviceId: String(legacy?.deviceId || ""),
    };
}

/**
 * 把激活链路回写到旧字段,让「监听端口 / 同步令牌 / 隧道地址」这些既有逻辑不用改。
 * 服务端:lanSyncPort/lanSyncToken 跟随激活的 server 链路;
 * 接入端:lanSyncAgent 跟随激活的 agent 链路。
 */
export function applyLinksToConfig(config: any, store: LanLinksStore): void {
    const server = activeLink(store, "server");
    if (server) {
        if (Number(server.port) > 0) config.lanSyncPort = Number(server.port);
        if (server.token) config.lanSyncToken = server.token;
    }
    const agent = localAgentLink(store);
    if (agent) {
        config.lanSyncAgent = JSON.stringify({
            enabled: true,
            serverUrl: agent.url,
            token: agent.token,
            device: agent.deviceName || "",
            deviceId: agent.deviceId || "",
        });
    } else if (!isMobileFrontend()) {
        // 桌面端切回 server 链路后同步关闭遗留的 agent 字段，防止旧代码/设置页面误启动隧道
        try {
            const prev = config.lanSyncAgent ? JSON.parse(config.lanSyncAgent) : {};
            config.lanSyncAgent = JSON.stringify({...prev, enabled: false});
        } catch {
            config.lanSyncAgent = JSON.stringify({enabled: false, serverUrl: "", token: "", device: "", deviceId: ""});
        }
    }
    config.lanLinks = serializeLanLinks(store);
}

/** 保存链路配置(同时回写旧字段并落盘) */
export async function saveLanLinks(plugin: any, store: LanLinksStore): Promise<void> {
    applyLinksToConfig(plugin.config, store);
    const {saveConfig} = await import("./config");
    await saveConfig(plugin, plugin.config);
}

/** 本机可被对端访问的 IPv4(排除回环/虚拟网卡),用于给 server 链路候选地址 */
let ipCache: {at: number; list: string[]} | null = null;

export function localLanIPv4(): string[] {
    const now = Date.now();
    if (ipCache && now - ipCache.at < 5000) return ipCache.list;
    try {
        const req = getNativeRequire();
        const os = req?.("os");
        if (!os?.networkInterfaces) return [];
        const rows: {name: string; address: string}[] = [];
        const nets = os.networkInterfaces();
        for (const name of Object.keys(nets)) {
            for (const net of nets[name] || []) {
                if (net.family !== "IPv4" || net.internal) continue;
                if (/^(169\.254\.|127\.)/.test(net.address)) continue;
                rows.push({name: String(name), address: String(net.address)});
            }
        }
        // 物理网卡(热点/Wi-Fi/网线)排前面,虚拟机与 VPN 网卡排后面:
        // 自动命名取第一条,否则很容易把名字写成 VMware 的 192.168.56.1
        const virtual = /vmware|virtualbox|vethernet|hyper-v|loopback|tap|tun|docker|wsl|zerotier|tailscale|radmin|meta/i;
        const score = (r: {name: string; address: string}): number => {
            let s = virtual.test(r.name) ? 10 : 0;
            // 已知的虚拟网卡网段:VirtualBox Host-Only 固定 192.168.56.x,
            // docker/wsl 常见 192.168.99.x / 192.168.65.x / 172.17.x。
            // 这些必须排到最后,否则「本机地址」会显示成 192.168.56.1 —— 手机根本连不上。
            if (/^192\.168\.(56|99|65)\./.test(r.address) || /^172\.(1[7-9]|2\d|3[01])\./.test(r.address)) s += 8;
            // Windows 移动热点(ICS)固定把热点网卡设成 192.168.137.1,手机通常连的就是它
            if (/^192\.168\.137\./.test(r.address)) s -= 3;
            if (/^192\.168\./.test(r.address)) s += 0;
            else if (/^10\./.test(r.address)) s += 1;
            else if (/^172\.(1[6-9]|2\d|3[01])\./.test(r.address)) s += 2;
            else s += 3;
            return s;
        };
        rows.sort((a, b) => score(a) - score(b));
        const list = rows.map(r => r.address);
        ipCache = {at: now, list};
        return list;
    } catch {
        return [];
    }
}