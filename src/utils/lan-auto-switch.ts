// 局域网同步「换网自动切换」。
//
// 手机切到电脑热点 / 回家换 Wi-Fi / 电脑 DHCP 换了 IP 后,旧地址握手会失败。
// 这里按当前网卡所在 /24 网段并发探测 /api/lan-sync/ping:
//   - 已知地址(含主机名)先直接探
//   - 同网段优先探网关与已知 IP,再扫其余地址
//   - 移动端拿不到系统网卡时退回 WebRTC 内网候选,再退回常见热点网段
// 令牌与共享根校验通过才算命中,避免误连同网段其它服务。
// 参考 obsidian lan-vault-sync 的 auto-network-switch,按本插件 HTTP 协议实现。
import {localHttp} from "../api/search-service";
import {localLanIPv4, parseLanLinks, serializeLanLinks} from "./lan-links";

export interface LanScanRoot {
    id: string;
    name?: string;
    chunked?: boolean;
}

export interface LanAutoSwitchResult {
    /** 规范化的对端地址,如 http://192.168.137.1:39199 */
    url: string;
    /** 命中的 IP(或主机名) */
    ip: string;
    port: number;
    device: string;
    roots: LanScanRoot[];
}

export interface LanScanOptions {
    /** 旧地址 / 候选地址(取其中的 IP、端口与主机名) */
    urls: string[];
    token: string;
    /** 任务期望的对端共享根;桌面共享根要求精确存在,agent: 前缀只要求对端可达 */
    expectedRootId?: string;
    /** 单次探测超时(毫秒) */
    probeTimeoutMs?: number;
    /** 并发探测数 */
    concurrency?: number;
    /** 覆盖本机网卡地址(测试用) */
    localIps?: string[];
    /** 最多扫描多少个地址(防御极大网段/异常网卡) */
    maxCandidates?: number;
}

const IPv4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const FALLBACK_SUBNETS = [
    "192.168.137", // Windows 移动热点(ICS)
    "192.168.43",  // Android 热点
    "192.168.49",  // 常见便携热点
    "192.168.0",
    "192.168.1",
    "172.20.10",   // iOS 热点
    "10.0.0",
];

function isValidIPv4(ip: string): boolean {
    return IPv4_RE.test(String(ip || "").trim());
}

function subnetOf(ip: string): string {
    const parts = String(ip || "").split(".");
    return parts.length === 4 ? parts.slice(0, 3).join(".") : "";
}

function isLoopbackOrLinkLocal(ip: string): boolean {
    return /^127\./.test(ip) || /^169\.254\./.test(ip);
}

function normalizeBaseUrl(raw: string): string {
    let s = String(raw || "").trim().replace(/\/+$/, "");
    if (!s) return "";
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "http://" + s;
    return s;
}

interface ParsedPeer {
    url: string;
    host: string;
    port: number;
}

function parsePeerUrl(raw: string): ParsedPeer | null {
    const normalized = normalizeBaseUrl(raw);
    if (!normalized) return null;
    try {
        const u = new URL(normalized);
        const host = u.hostname.replace(/^\[|\]$/g, "");
        const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
        if (!host || !Number.isFinite(port) || port <= 0) return null;
        return {url: `${u.protocol}//${host}:${port}`, host, port};
    } catch {
        return null;
    }
}

function localIpv4ForScan(explicit?: string[]): Promise<string[]> {
    if (explicit && explicit.length) return Promise.resolve(explicit.filter(Boolean));
    const native = localLanIPv4().filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    if (native.length) return Promise.resolve(native);
    return webrtcLocalIps();
}

/** 移动端拿不到 Node os.networkInterfaces 时,用 WebRTC ICE 候选拿本机内网地址 */
function webrtcLocalIps(timeoutMs = 1400): Promise<string[]> {
    return new Promise((resolve) => {
        try {
            const RTC = (globalThis as any)?.RTCPeerConnection;
            if (!RTC) { resolve([]); return; }
            const pc = new RTC({iceServers: []});
            const ips: string[] = [];
            let done = false;
            const finish = (): void => {
                if (done) return;
                done = true;
                try { pc.onicecandidate = null; pc.close(); } catch { /* 忽略 */ }
                resolve(ips);
            };
            const timer = setTimeout(finish, timeoutMs);
            try { pc.createDataChannel("syfe-lan"); } catch { /* 某些 WebView 需要先建通道 */ }
            pc.onicecandidate = (ev: any): void => {
                const cand = String(ev?.candidate?.candidate || ev?.candidate || "");
                const m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(cand);
                if (m && isValidIPv4(m[1]) && !isLoopbackOrLinkLocal(m[1])) {
                    // mDNS 混淆候选(xxx.local)没有 IPv4,直接忽略
                    if (!ips.includes(m[1])) ips.push(m[1]);
                }
                if (!cand) {
                    clearTimeout(timer);
                    finish();
                }
            };
            void pc.createOffer().then((offer: any) => pc.setLocalDescription(offer)).catch(() => {
                clearTimeout(timer);
                finish();
            });
        } catch {
            resolve([]);
        }
    });
}

function buildCandidateHosts(peers: ParsedPeer[], localIps: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (host: string): void => {
        const h = String(host || "").trim();
        if (!h || seen.has(h)) return;
        seen.add(h);
        out.push(h);
    };

    // 1) 已知地址原样优先(含 localhost / 主机名 / 上一次成功的 IP)
    for (const p of peers) add(p.host);

    const subnets: string[] = [];
    const addSubnet = (prefix: string): void => {
        if (!prefix || subnets.includes(prefix)) return;
        subnets.push(prefix);
    };
    const localSubnets: string[] = [];
    const addLocalSubnet = (prefix: string): void => {
        if (!prefix || localSubnets.includes(prefix)) return;
        localSubnets.push(prefix);
        addSubnet(prefix);
    };
    for (const ip of localIps) {
        if (isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip)) addLocalSubnet(subnetOf(ip));
    }
    const knownIps = peers.map(p => p.host).filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    for (const ip of knownIps) addSubnet(subnetOf(ip));

    // 2) 当前网段热候选:已知 IP 优先,其次网关/热点常见主机位
    const knownSet = new Set(knownIps);
    for (const prefix of localSubnets) {
        for (const ip of knownIps.filter(x => subnetOf(x) === prefix)) add(ip);
        for (const last of [1, 254, 2]) add(`${prefix}.${last}`);
    }
    // 3) 已知但非当前网段:先热候选,后面再整段扫
    for (const prefix of subnets) {
        if (localSubnets.includes(prefix)) continue;
        for (const ip of knownIps.filter(x => subnetOf(x) === prefix)) add(ip);
        for (const last of [1, 254, 2]) add(`${prefix}.${last}`);
    }

    // 4) 拿不到本机网卡(移动 WebView 禁了 WebRTC 等)时,先试常见热点/家用网段网关
    const fallbackSubnets: string[] = [];
    if (localSubnets.length === 0) {
        for (const prefix of FALLBACK_SUBNETS) {
            fallbackSubnets.push(prefix);
            for (const last of [1, 254, 2]) add(`${prefix}.${last}`);
        }
    }

    // 5) 剩下的地址整段扫
    const scanSubnets = subnets.length ? subnets : fallbackSubnets;
    for (const prefix of scanSubnets) {
        for (let last = 1; last <= 254; last++) {
            const ip = `${prefix}.${last}`;
            if (knownSet.has(ip) && localSubnets.includes(prefix)) continue;
            add(ip);
        }
    }
    return out;
}

function buildPorts(peers: ParsedPeer[]): number[] {
    const ports: number[] = [];
    for (const p of peers) {
        if (!ports.includes(p.port)) ports.push(p.port);
    }
    // 老配置偶尔只有地址没写端口;补默认端口碰碰运气
    if (!ports.length) ports.push(39199);
    return ports;
}

interface ProbeCandidate {
    host: string;
    port: number;
    url: string;
}

function buildCandidates(peers: ParsedPeer[], localIps: string[]): ProbeCandidate[] {
    const hosts = buildCandidateHosts(peers, localIps);
    const ports = buildPorts(peers);
    const out: ProbeCandidate[] = [];
    const seen = new Set<string>();
    const add = (host: string, port: number): void => {
        const key = `${host}:${port}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({host, port, url: `http://${host}:${port}`});
    };
    // 原地址(含路径/主机名)对应的 host:port 排最前
    for (const p of peers) for (const port of ports) add(p.host, port);
    for (const host of hosts) for (const port of ports) add(host, port);
    return out;
}

async function probeLanSyncServer(
    host: string,
    port: number,
    token: string,
    timeoutMs: number,
): Promise<LanAutoSwitchResult | null> {
    try {
        const resp = await localHttp(
            `http://${host}:${port}/api/lan-sync/ping`,
            "GET",
            {"x-lansync-token": token},
            null,
            timeoutMs,
        );
        if (resp.status !== 200) return null;
        const text = new TextDecoder("utf-8").decode(new Uint8Array(resp.bytes as ArrayBuffer));
        const data = JSON.parse(text);
        const device = String(data?.device || "").trim();
        const roots = Array.isArray(data?.roots) ? data.roots : null;
        if (!device || !roots) return null;
        return {
            url: `http://${host}:${port}`,
            ip: host,
            port,
            device,
            roots: roots.map((r: any) => ({
                id: String(r?.id || ""),
                name: r?.name ? String(r.name) : undefined,
                chunked: r?.chunked === true,
            })).filter((r: LanScanRoot) => !!r.id),
        };
    } catch {
        return null;
    }
}

function matchesExpectedRoot(res: LanAutoSwitchResult, expectedRootId?: string): boolean {
    const want = String(expectedRootId || "").trim();
    if (!want) return true;
    // 设备隧道根(agent:...)在本机未连上时不会出现在对端 roots 里;只要对端可达且令牌匹配即可切地址,
    // 之后对端若仍未连上会给出明确的「设备隧道未连接」提示。
    if (want.startsWith("agent:")) return true;
    return res.roots.some(r => r.id === want);
}

/**
 * 在当前网段搜索同一令牌的局域网同步服务。
 * @returns 第一个通过令牌/共享根校验的对端;找不到返回 null
 */
export async function scanLanSyncServer(opts: LanScanOptions): Promise<LanAutoSwitchResult | null> {
    const token = String(opts?.token || "").trim();
    if (!token) return null;
    const peers: ParsedPeer[] = [];
    const seenPeer = new Set<string>();
    for (const raw of opts.urls || []) {
        const p = parsePeerUrl(raw);
        if (!p) continue;
        const key = `${p.host}:${p.port}`;
        if (seenPeer.has(key)) continue;
        seenPeer.add(key);
        peers.push(p);
    }
    if (!peers.length) return null;
    const localIps = await localIpv4ForScan(opts.localIps);
    let candidates = buildCandidates(peers, localIps);
    const max = Math.max(1, Number(opts.maxCandidates) || 4500);
    if (candidates.length > max) candidates = candidates.slice(0, max);
    const concurrency = Math.max(1, Math.min(96, Number(opts.concurrency) || 48));
    const timeoutMs = Math.max(150, Number(opts.probeTimeoutMs) || 700);

    let cursor = 0;
    let found: LanAutoSwitchResult | null = null;
    const worker = async (): Promise<void> => {
        while (!found) {
            const idx = cursor++;
            if (idx >= candidates.length) return;
            const c = candidates[idx];
            const res = await probeLanSyncServer(c.host, c.port, token, timeoutMs);
            if (res && matchesExpectedRoot(res, opts.expectedRootId)) {
                found = res;
                return;
            }
        }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, candidates.length)}, () => worker()));
    return found;
}

/**
 * 把切换后的地址同步到连接方式(lanLinks)里地址仍等于旧地址的链路。
 * 返回是否有改动;不落盘,由调用方统一 saveConfig。
 */
export function applySwitchedAddressToLinks(config: any, oldUrl: string, newUrl: string): boolean {
    const oldNorm = normalizeBaseUrl(oldUrl);
    const newNorm = normalizeBaseUrl(newUrl);
    if (!config || !oldNorm || !newNorm || oldNorm === newNorm) return false;
    const store = parseLanLinks(config.lanLinks);
    let changed = false;
    for (const link of store.links) {
        if (normalizeBaseUrl(link.url) === oldNorm) {
            link.url = newNorm;
            link.lastOkAt = Date.now();
            changed = true;
            // 自动命名在 serialize 时刷新
        }
    }
    if (changed) config.lanLinks = serializeLanLinks(store);
    return changed;
}

// 同一目标短时间只扫一次,避免自动同步每轮失败都全网段扫
const scanThrottle = new Map<string, number>();

/**
 * 自动同步/设备接入失败后的地址自愈入口。
 * 默认受设置 lanSyncAutoSwitch 控制；force=true 用于「测试连接/手动搜索」。
 */
export async function autoSwitchLanSyncTask(
    plugin: any,
    task: {id?: string; remoteUrl?: string; remoteToken?: string; remoteRootId?: string},
    opts?: {force?: boolean; localIps?: string[]; probeTimeoutMs?: number; concurrency?: number},
): Promise<LanAutoSwitchResult | null> {
    const cfg = plugin?.config || {};
    if (!opts?.force && cfg.lanSyncAutoSwitch === false) return null;
    const token = String(task?.remoteToken || cfg.lanSyncToken || "").trim();
    const urls = [task?.remoteUrl || ""].filter(Boolean);
    if (!token || !urls.length) return null;
    const key = `task:${task.id || task.remoteUrl}`;
    const now = Date.now();
    if (!opts?.force) {
        const last = scanThrottle.get(key) || 0;
        if (now - last < 20000) return null;
        scanThrottle.set(key, now);
    }
    const res = await scanLanSyncServer({
        urls,
        token,
        expectedRootId: task?.remoteRootId,
        localIps: opts?.localIps,
        probeTimeoutMs: opts?.probeTimeoutMs,
        concurrency: opts?.concurrency,
    });
    if (res) applySwitchedAddressToLinks(cfg, task.remoteUrl || "", res.url);
    return res;
}

/** 设备接入(agent)候选地址全部失败后的自动扫描(按候选地址的端口与配对令牌) */
export async function autoSwitchLanSyncAgent(
    plugin: any,
    urls: string[],
    agentToken: string,
): Promise<LanAutoSwitchResult | null> {
    const cfg = plugin?.config || {};
    if (cfg.lanSyncAutoSwitch === false) return null;
    const token = String(agentToken || "").trim();
    const cleanUrls = (urls || []).filter(Boolean);
    if (!token || !cleanUrls.length) return null;
    const now = Date.now();
    const last = scanThrottle.get("agent") || 0;
    if (now - last < 20000) return null;
    scanThrottle.set("agent", now);
    return await scanLanSyncServer({urls: cleanUrls, token});
}

export function resetLanAutoSwitchThrottle(): void {
    scanThrottle.clear();
}