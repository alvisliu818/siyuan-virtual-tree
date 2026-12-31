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
import {localLanIPv4, parseLanLinks, resolveLanTaskTarget, serializeLanLinks, withLanOutgoingHeaders} from "./lan-links";
import {isNodeModulesAvailable} from "./native-require";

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
    /** 原生 HTTP 桥(测试/诊断用;未指定时在非 Node 环境自动检测 CapacitorHttp) */
    nativeGet?: NativeHttpGet;
    /** 原生热点扫描:子网探测超时(毫秒) */
    nativeSubnetTimeoutMs?: number;
    /** 原生热点扫描:主机扫描超时(毫秒) */
    nativeHostTimeoutMs?: number;
    /** 原生热点扫描:令牌校验超时(毫秒) */
    nativeVerifyTimeoutMs?: number;
    /** 原生热点扫描:并发数 */
    nativeConcurrency?: number;
    /** 0.6.937：调用方取消信号（对话框关闭时立即中止在途网段扫描） */
    signal?: AbortSignal;
}

function isLanScanAborted(signal?: AbortSignal): boolean {
    return !!signal?.aborted;
}

/**
 * 原生 HTTP 桥(手机端 CapacitorHttp)单次 GET 结果。
 * 手机开热点时 WebView 的 WebRTC 只能看到蜂窝默认网络,拿不到热点网段;
 * 原生桥走 App 自己的 socket,Android 连接失败信息会带出实际使用的本机地址
 * (如 `failed to connect to /192.168.165.240 ... from /192.168.165.251`),
 * 借此识别热点所在 /24。
 */
export interface NativeHttpResult {
    status?: number;
    error?: string;
    ms: number;
    data?: unknown;
    headers?: Record<string, string>;
}

export type NativeHttpGet = (
    url: string,
    timeoutMs: number,
    headers?: Record<string, string>,
) => Promise<NativeHttpResult>;

interface CapacitorHttpPlugin {
    get(options: {
        url: string;
        connectTimeout?: number;
        readTimeout?: number;
        headers?: Record<string, string>;
    }): Promise<{status?: number; data?: unknown; headers?: Record<string, string>}>;
}

function loadCapacitorHttp(): CapacitorHttpPlugin | null {
    const capacitor = (globalThis as any)?.Capacitor;
    const plugin = capacitor?.Plugins?.CapacitorHttp as CapacitorHttpPlugin | undefined;
    return plugin && typeof plugin.get === "function" ? plugin : null;
}

/** 创建原生 HTTP GET;桌面端(WebSocket/内核网卡扫描已足够快)无此桥时返回 null。 */
export function createNativeHttpGet(): NativeHttpGet | null {
    const http = loadCapacitorHttp();
    if (!http) return null;
    return async (url, timeoutMs, headers) => {
        const started = Date.now();
        try {
            const response = await http.get({
                url,
                connectTimeout: timeoutMs,
                readTimeout: timeoutMs,
                ...(headers ? {headers} : {}),
            });
            return {
                status: typeof response?.status === "number" ? response.status : 0,
                data: response?.data,
                headers: response?.headers,
                ms: Date.now() - started,
            };
        } catch (error) {
            return {
                error: error instanceof Error
                    ? error.message
                    : typeof (error as any)?.message === "string"
                        ? String((error as any).message)
                        : String(error),
                ms: Date.now() - started,
            };
        }
    };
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

/** 取 IPv4 的 /24 前缀;非法地址返回 null。 */
export function subnetOf(ip: string): string | null {
    const parts = String(ip || "").trim().split(".");
    if (parts.length !== 4) return null;
    if (parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
    return parts.slice(0, 3).join(".");
}

const ERROR_SOURCE_RE = /from\s+\/(\d{1,3}(?:\.\d{1,3}){3})/i;

/** 解析 Android 原生连接错误里引用的本机地址(如 `... from /192.168.165.251`)。 */
export function parseNativeErrorSource(message: string | undefined | null): string | null {
    if (!message) return null;
    const match = ERROR_SOURCE_RE.exec(message);
    if (!match) return null;
    return isValidIPv4(match[1]) ? match[1] : null;
}

/**
 * 每 192.168.X.0/24 取一个很少被 DHCP 占用的 .250 与 .251 探针地址,
 * 再补常见直连热点网段。哪个探针通过热点接口发出,原生错误或响应就会暴露该网段。
 * Android 热点本机地址常见 .251(部分机型随机主机位);探到本机自己的 IP 时
 * 连接会立即被拒绝、不依赖错误信息里的 from 字段,所以 .251 放在前面。
 */
export function buildSubnetProbeAddresses(octetList?: number[]): string[] {
    const octets = octetList ?? Array.from({length: 256}, (_, index) => index);
    const addresses: string[] = [];
    for (const octet of octets) {
        addresses.push(`192.168.${octet}.251`);
        addresses.push(`192.168.${octet}.250`);
    }
    for (const prefix of ["10.0.0", "10.1.1", "10.42.0", "172.20.10", "172.16.0"]) {
        addresses.push(`${prefix}.251`);
        addresses.push(`${prefix}.250`);
    }
    return addresses;
}

/**
 * 通过原生 HTTP 桥探测本机真正连着的 /24:
 *  - 有主机应答(status 为数字) → 该前缀可达;
 *  - 连接失败信息里引用的本机地址与探针同 /24 → 该前缀就是热点/局域网网段;
 *  - 极快拒绝(热点自身地址) → 也归入该前缀。
 */
export async function discoverNativeLocalSubnets(
    get: NativeHttpGet,
    port: number,
    options: {
        timeoutMs?: number;
        concurrency?: number;
        addresses?: string[];
        fallbackAddresses?: string[];
        signal?: AbortSignal;
    } = {},
): Promise<string[]> {
    const timeoutMs = options.timeoutMs ?? 500;
    const concurrency = Math.max(1, options.concurrency ?? 128);
    const prefixes = new Set<string>();
    const signal = options.signal;
    if (isLanScanAborted(signal)) return [];
    const runWave = async (addresses: string[], waveTimeoutMs = timeoutMs): Promise<void> => {
        for (let index = 0; index < addresses.length; index += concurrency) {
            if (isLanScanAborted(signal)) return;
            const batch = addresses.slice(index, index + concurrency);
            const results = await Promise.all(batch.map(async (address) => {
                const prefix = subnetOf(address);
                if (isLanScanAborted(signal)) return {prefix, result: null};
                const result = await get(`http://${address}:${port}/`, waveTimeoutMs);
                return {prefix, result};
            }));
            if (isLanScanAborted(signal)) return;
            for (const {prefix, result} of results) {
                if (!prefix || !result) continue;
                if (typeof result.status === "number") {
                    prefixes.add(prefix);
                    continue;
                }
                const source = parseNativeErrorSource(result.error);
                if (source) {
                    if (subnetOf(source) === prefix) prefixes.add(prefix);
                    continue;
                }
                // AP 自身地址会立即拒绝,且错误里不带 from 地址
                if (result.ms <= Math.min(150, waveTimeoutMs / 3)) prefixes.add(prefix);
            }
        }
    };
    // 先探常见热点/家用网段的网关(.1):手机开热点时本机就是该网段 .1,
    // 同网段请求会立即拒绝或直接路由到热点接口,不必盲扫 256 个 .250 等超时。
    await runWave(
        FALLBACK_SUBNETS.map(prefix => `${prefix}.1`),
        Math.min(timeoutMs, 350),
    );
    if (isLanScanAborted(signal)) return [...prefixes];
    if (prefixes.size === 0) {
        await runWave(options.addresses ?? buildSubnetProbeAddresses());
    }
    if (isLanScanAborted(signal)) return [...prefixes];
    if (prefixes.size === 0) {
        await runWave(
            options.fallbackAddresses ??
            buildSubnetProbeAddresses().map(address => address.replace(/\.250$/, ".1")),
        );
    }
    return [...prefixes];
}

/** 在已发现的前缀内扫描应答 HTTP 的主机;同步服务(426/200)排前。 */
export async function scanNativeSubnetForServers(
    get: NativeHttpGet,
    prefix: string,
    port: number,
    options: {timeoutMs?: number; concurrency?: number; signal?: AbortSignal} = {},
): Promise<Array<{ip: string; status: number}>> {
    const timeoutMs = options.timeoutMs ?? 500;
    const concurrency = Math.max(1, options.concurrency ?? 128);
    const signal = options.signal;
    const addresses: string[] = [];
    for (let last = 1; last <= 254; last++) addresses.push(`${prefix}.${last}`);
    const alive: Array<{ip: string; status: number}> = [];
    for (let index = 0; index < addresses.length; index += concurrency) {
        if (isLanScanAborted(signal)) break;
        const batch = addresses.slice(index, index + concurrency);
        const results = await Promise.all(batch.map(async (ip) => ({
            ip,
            result: isLanScanAborted(signal) ? null : await get(`http://${ip}:${port}/`, timeoutMs),
        })));
        if (isLanScanAborted(signal)) break;
        for (const {ip, result} of results) {
            if (result && typeof result.status === "number") alive.push({ip, status: result.status});
        }
    }
    const rank = (status: number): number => status === 426 || status === 200 ? 0 : 1;
    return alive.sort((a, b) => rank(a.status) - rank(b.status));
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

/**
 * 移动端没有 Node 网卡接口:从思源内核配置里的 serverAddrs 取本机地址。
 * 手机开热点时 WebRTC 只能拿到蜂窝默认网络(如 10.233.x.x),但内核会列出
 * 热点网卡地址(如 192.168.165.251),据此才能定位同热点下的桌面端。
 */
async function fetchKernelServerAddrsIps(timeoutMs = 1500): Promise<string[]> {
    if (isNodeModulesAvailable() || typeof fetch !== "function") return [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
        const resp = await fetch("/api/system/getConf", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: "{}",
            cache: "no-store",
            ...(controller ? {signal: controller.signal} : {}),
        });
        if (!resp || !resp.ok) return [];
        const data: any = await resp.json();
        const addrs = Array.isArray(data?.data?.conf?.serverAddrs) ? data.data.conf.serverAddrs : [];
        const out: string[] = [];
        for (const raw of addrs) {
            try {
                const host = new URL(String(raw || "")).hostname.replace(/^\[|\]$/g, "");
                if (isValidIPv4(host) && !isLoopbackOrLinkLocal(host) && !out.includes(host)) out.push(host);
            } catch {
                // 忽略非 URL 项
            }
        }
        return out;
    } catch {
        return [];
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function localIpv4ForScan(explicit?: string[]): Promise<string[]> {
    if (explicit && explicit.length) return explicit.filter(Boolean);
    // 移动端优先用内核确认的本机网段(热点/当前 Wi-Fi),拿不到再退回 WebRTC 候选。
    const kernelIps = await fetchKernelServerAddrsIps();
    const kernelValid = kernelIps.filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    if (kernelValid.length) return kernelValid;
    const native = localLanIPv4().filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    if (native.length) return native;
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
        if (isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip)) addLocalSubnet(subnetOf(ip) || "");
    }
    const knownIps = peers.map(p => p.host).filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    for (const ip of knownIps) addSubnet(subnetOf(ip) || "");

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

const DEFAULT_LAN_SYNC_PORT = 39199;

function buildPorts(peers: ParsedPeer[]): number[] {
    const ports: number[] = [];
    for (const p of peers) {
        if (!ports.includes(p.port)) ports.push(p.port);
    }
    // 手机经 USB(adb reverse 127.0.0.1:40000)接入时,链路里只有转发端口 40000;
    // 切到热点后服务端实际监听默认端口 39199,自动切换/扫描必须同时带上默认端口,
    // 否则整段扫描只扫 40000 永远找不到桌面端。
    if (!ports.includes(DEFAULT_LAN_SYNC_PORT)) ports.push(DEFAULT_LAN_SYNC_PORT);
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
    signal?: AbortSignal,
): Promise<LanAutoSwitchResult | null> {
    if (isLanScanAborted(signal)) return null;
    try {
        const resp = await localHttp(
            `http://${host}:${port}/api/lan-sync/ping`,
            "GET",
            withLanOutgoingHeaders({"x-lansync-token": token}, {close: isNodeModulesAvailable()}),
            null,
            timeoutMs,
            signal ? {signal} : undefined,
        );
        if (isLanScanAborted(signal) || resp.status !== 200) return null;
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

/**
 * 移动端 WebView 直连探测 /api/lan-sync/ping。
 * 手机热点下本机内核代理会多绕一圈且受浏览器每源连接数限制;直接 fetch 能并发出网,
 * 同一热点内桌面端通常几十毫秒内响应。
 */
async function probeLanSyncServerDirect(
    host: string,
    port: number,
    token: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<LanAutoSwitchResult | null> {
    if (typeof fetch !== "function" || isLanScanAborted(signal)) return null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = typeof AbortController !== "undefined" ? new AbortController() : null;
    const onExternalAbort = (): void => {
        try { controller?.abort(); } catch { /* 忽略 */ }
    };
    if (controller) timer = setTimeout(() => controller?.abort(), Math.max(300, timeoutMs));
    if (signal) {
        if (signal.aborted) onExternalAbort();
        else signal.addEventListener("abort", onExternalAbort, {once: true});
    }
    try {
        const resp = await fetch(`http://${host}:${port}/api/lan-sync/ping`, {
            method: "GET",
            headers: {"x-lansync-token": token},
            cache: "no-store",
            ...(controller ? {signal: controller.signal} : {}),
        });
        if (isLanScanAborted(signal) || resp.status !== 200) return null;
        const data: any = await resp.json();
        if (isLanScanAborted(signal)) return null;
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
    } finally {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onExternalAbort);
    }
}

/**
 * 移动端直连扫描候选:
 *  - 已保存的环回/同网段 IP 先试,主机名(WebView 无 mDNS)与旧网段跳过;
 *  - 没有可用本机网段时只探常见热点网关,不做整段盲扫;
 *  - 只扫描当前本机 /24,不再把旧热点网段整段扫一遍。
 */
function buildMobileDirectCandidates(peers: ParsedPeer[], localIps: string[]): ProbeCandidate[] {
    const ports = buildPorts(peers);
    const localSubnets: string[] = [];
    for (const ip of localIps) {
        if (!isValidIPv4(ip) || isLoopbackOrLinkLocal(ip)) continue;
        const prefix = subnetOf(ip);
        if (prefix && !localSubnets.includes(prefix)) localSubnets.push(prefix);
    }
    const out: ProbeCandidate[] = [];
    const seen = new Set<string>();
    const add = (host: string, port: number): void => {
        const key = `${host}:${port}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({host, port, url: `http://${host}:${port}`});
    };
    for (const p of peers) {
        const host = p.host;
        if (host === "127.0.0.1" || host.toLowerCase() === "localhost") {
            for (const port of ports) add(host, port);
            continue;
        }
        if (!isValidIPv4(host)) continue;
        const prefix = subnetOf(host) || "";
        if (localSubnets.length === 0 || localSubnets.includes(prefix)) {
            for (const port of ports) add(host, port);
        }
    }
    if (localSubnets.length === 0) {
        for (const prefix of FALLBACK_SUBNETS) {
            for (const last of [1, 254, 2]) for (const port of ports) add(`${prefix}.${last}`, port);
        }
        return out;
    }
    for (const prefix of localSubnets) {
        for (const last of [1, 254, 2]) for (const port of ports) add(`${prefix}.${last}`, port);
    }
    for (const prefix of localSubnets) {
        for (let last = 1; last <= 254; last++) {
            for (const port of ports) add(`${prefix}.${last}`, port);
        }
    }
    return out;
}

/**
 * 移动端直连扫描:命中即返回,未完成的并发探测在后台自然超时/关闭,不阻塞重连。
 * 不使用极小 Abort 超时批量冲刷连接池,避免 Android 邻居表/WebView 连接池被拖慢。
 */
async function scanLanSyncServerDirect(
    peers: ParsedPeer[],
    opts: LanScanOptions,
    localIps: string[],
): Promise<LanAutoSwitchResult | null> {
    const token = String(opts?.token || "").trim();
    const signal = opts?.signal;
    if (!token || isLanScanAborted(signal)) return null;
    let candidates = buildMobileDirectCandidates(peers, localIps);
    const max = Math.max(1, Number(opts.maxCandidates) || 4500);
    if (candidates.length > max) candidates = candidates.slice(0, max);
    if (!candidates.length) return null;
    const concurrency = Math.max(1, Math.min(32, Number(opts.concurrency) || 32));
    const timeoutMs = Math.max(3500, Number(opts.probeTimeoutMs) || 5200);
    return await new Promise<LanAutoSwitchResult | null>((resolve) => {
        let settled = false;
        let cursor = 0;
        const onAbort = (): void => finish(null);
        const finish = (res: LanAutoSwitchResult | null): void => {
            if (settled) return;
            settled = true;
            if (signal) signal.removeEventListener("abort", onAbort);
            resolve(res);
        };
        if (signal) signal.addEventListener("abort", onAbort, {once: true});
        const worker = async (): Promise<void> => {
            while (!settled && !isLanScanAborted(signal)) {
                const idx = cursor++;
                if (idx >= candidates.length) return;
                const c = candidates[idx];
                const res = await probeLanSyncServerDirect(c.host, c.port, token, timeoutMs, signal);
                if (settled || isLanScanAborted(signal)) return;
                if (res && matchesExpectedRoot(res, opts.expectedRootId)) {
                    finish(res);
                    return;
                }
            }
        };
        const workers = Array.from({length: Math.min(concurrency, candidates.length)}, () => worker());
        void Promise.all(workers).then(() => finish(null)).catch(() => finish(null));
    });
}

function matchesExpectedRoot(res: LanAutoSwitchResult, expectedRootId?: string): boolean {
    const want = String(expectedRootId || "").trim();
    if (!want) return true;
    // 设备隧道根(agent:...)在本机未连上时不会出现在对端 roots 里;只要对端可达且令牌匹配即可切地址,
    // 之后对端若仍未连上会给出明确的「设备隧道未连接」提示。
    if (want.startsWith("agent:")) return true;
    return res.roots.some(r => r.id === want);
}

function parseNativePingData(data: unknown): any {
    if (typeof data === "string") {
        try {
            return JSON.parse(data);
        } catch {
            return null;
        }
    }
    return data && typeof data === "object" ? data : null;
}

async function probeLanSyncServerNative(
    get: NativeHttpGet,
    host: string,
    port: number,
    token: string,
    timeoutMs: number,
): Promise<LanAutoSwitchResult | null> {
    try {
        const resp = await get(
            `http://${host}:${port}/api/lan-sync/ping`,
            timeoutMs,
            {"x-lansync-token": token},
        );
        if (resp.status !== 200) return null;
        const data = parseNativePingData(resp.data);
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

/**
 * 手机热点场景的原生扫描:发现真实热点 /24 → 扫该网段 HTTP 存活主机 →
 * 用 /api/lan-sync/ping 校验令牌与共享根 → 再补试之前保存过的旧 IP。
 */
export async function nativeScanLanSyncServer(
    opts: LanScanOptions,
    get: NativeHttpGet,
): Promise<LanAutoSwitchResult | null> {
    const token = String(opts?.token || "").trim();
    const signal = opts?.signal;
    if (!token || isLanScanAborted(signal)) return null;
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
    const ports = buildPorts(peers);
    const knownPeerIps = peers.map(p => p.host)
        .filter(ip => isValidIPv4(ip) && !isLoopbackOrLinkLocal(ip));
    const concurrency = Math.max(1, Math.min(256, Number(opts.nativeConcurrency) || 128));
    const subnets = await discoverNativeLocalSubnets(get, ports[0], {
        timeoutMs: Math.max(50, Number(opts.nativeSubnetTimeoutMs) || 500),
        concurrency,
        signal,
    });
    if (isLanScanAborted(signal)) return null;
    const verifyTimeoutMs = Math.max(100, Number(opts.nativeVerifyTimeoutMs) || 5000);
    const quickVerifyMs = Math.min(verifyTimeoutMs, 1500);
    const tryPingCandidates = async (
        list: Array<{host: string; port: number}>,
        timeoutMs: number,
    ): Promise<LanAutoSwitchResult | null> => {
        for (const candidate of list) {
            if (isLanScanAborted(signal)) return null;
            const res = await probeLanSyncServerNative(get, candidate.host, candidate.port, token, timeoutMs);
            if (isLanScanAborted(signal)) return null;
            if (res && matchesExpectedRoot(res, opts.expectedRootId)) return res;
        }
        return null;
    };
    // 以前连通过/保存的旧地址先快试一次:仍有效就秒连,失败再扫网段。
    const knownCandidates: Array<{host: string; port: number}> = [];
    for (const ip of knownPeerIps) for (const port of ports) knownCandidates.push({host: ip, port});
    const knownHit = await tryPingCandidates(knownCandidates, quickVerifyMs);
    if (knownHit) return knownHit;

    const scannedPrefixes = new Set<string>();
    const scanPrefix = async (prefix: string): Promise<LanAutoSwitchResult | null> => {
        if (!prefix || scannedPrefixes.has(prefix) || isLanScanAborted(signal)) return null;
        scannedPrefixes.add(prefix);
        for (const port of ports) {
            if (isLanScanAborted(signal)) return null;
            const alive = await scanNativeSubnetForServers(get, prefix, port, {
                timeoutMs: Math.max(50, Number(opts.nativeHostTimeoutMs) || 500),
                concurrency,
                signal,
            });
            if (isLanScanAborted(signal)) return null;
            // 扫描结果已按 426/200 优先排过序,先验 HTTP 像同步服务的,再验其余存活主机;
            // 子网内设备很多时最多尝前 32 个,避免极端网络里逐个 1.5 秒拖很久。
            for (const host of alive.slice(0, 32)) {
                if (isLanScanAborted(signal)) return null;
                const res = await probeLanSyncServerNative(get, host.ip, port, token, quickVerifyMs);
                if (isLanScanAborted(signal)) return null;
                if (res && matchesExpectedRoot(res, opts.expectedRootId)) return res;
            }
        }
        return null;
    };
    for (const prefix of subnets) {
        if (isLanScanAborted(signal)) return null;
        const hit = await scanPrefix(prefix);
        if (hit) return hit;
    }
    // 手机热点 AP 模式下原生探针可能被蜂窝默认网络干扰(误命中蜂窝网段或拿不到本机源地址),
    // 已发现网段没找到时再扫常见热点/家用网段兜底,并把已知旧 IP 用正常超时再试一次。
    for (const prefix of FALLBACK_SUBNETS) {
        if (isLanScanAborted(signal)) return null;
        const hit = await scanPrefix(prefix);
        if (hit) return hit;
    }
    return await tryPingCandidates(knownCandidates, verifyTimeoutMs);
}

/**
 * 在当前网段搜索同一令牌的局域网同步服务。
 * @returns 第一个通过令牌/共享根校验的对端;找不到返回 null
 */
export async function scanLanSyncServer(opts: LanScanOptions): Promise<LanAutoSwitchResult | null> {
    const token = String(opts?.token || "").trim();
    const signal = opts?.signal;
    if (!token || isLanScanAborted(signal)) return null;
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
    // 手机开热点时 WebRTC 只能看到蜂窝默认网络，普通扫描发现不了热点网段；
    // 非桌面端优先用原生 HTTP 桥按连接错误里的本机地址识别真实 /24 并校验同步服务。
    const nativeGet = opts.nativeGet || (!isNodeModulesAvailable() ? createNativeHttpGet() : null);
    if (nativeGet) {
        const nativeRes = await nativeScanLanSyncServer(opts, nativeGet);
        if (isLanScanAborted(signal)) return null;
        if (nativeRes) return nativeRes;
    }
    if (isLanScanAborted(signal)) return null;
    const localIps = await localIpv4ForScan(opts.localIps);
    if (isLanScanAborted(signal)) return null;
    // 移动端(无 CapacitorHttp 桥):用内核 serverAddrs 拿到真实热点/局域网网段,
    // 再由 WebView 直连探测同网段主机;避免走内核代理被每源连接数限制和旧网段拖慢。
    if (!isNodeModulesAvailable()) {
        return await scanLanSyncServerDirect(peers, opts, localIps);
    }
    let candidates = buildCandidates(peers, localIps);
    const max = Math.max(1, Number(opts.maxCandidates) || 4500);
    if (candidates.length > max) candidates = candidates.slice(0, max);
    const concurrency = Math.max(1, Math.min(96, Number(opts.concurrency) || 48));
    const timeoutMs = Math.max(150, Number(opts.probeTimeoutMs) || 700);

    let cursor = 0;
    let found: LanAutoSwitchResult | null = null;
    const worker = async (): Promise<void> => {
        while (!found && !isLanScanAborted(signal)) {
            const idx = cursor++;
            if (idx >= candidates.length) return;
            const c = candidates[idx];
            const res = await probeLanSyncServer(c.host, c.port, token, timeoutMs, signal);
            if (isLanScanAborted(signal)) return;
            if (res && matchesExpectedRoot(res, opts.expectedRootId)) {
                found = res;
                return;
            }
        }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, candidates.length)}, () => worker()));
    return isLanScanAborted(signal) ? null : found;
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
    // 移动端任务地址可能被当前连接方式(lanLinks)解析成另一个地址;
    // 切换成功后两条旧地址都要同步改掉,否则解析层仍会把新地址覆盖回旧地址。
    const resolvedUrl = String(resolveLanTaskTarget(cfg, task).remoteUrl || "").trim().replace(/\/+$/, "");
    const oldTaskUrl = String(task?.remoteUrl || "").trim().replace(/\/+$/, "");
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
    if (res) {
        applySwitchedAddressToLinks(cfg, oldTaskUrl, res.url);
        if (resolvedUrl && resolvedUrl !== oldTaskUrl) applySwitchedAddressToLinks(cfg, resolvedUrl, res.url);
    }
    return res;
}

/** 设备接入(agent)候选地址全部失败后的自动扫描(按候选地址的端口与配对令牌) */
export async function autoSwitchLanSyncAgent(
    plugin: any,
    urls: string[],
    agentToken: string,
    signal?: AbortSignal,
): Promise<LanAutoSwitchResult | null> {
    const cfg = plugin?.config || {};
    if (cfg.lanSyncAutoSwitch === false) return null;
    const token = String(agentToken || "").trim();
    const cleanUrls = (urls || []).filter(Boolean);
    if (!token || !cleanUrls.length) return null;
    if (signal?.aborted) return null;
    const now = Date.now();
    const last = scanThrottle.get("agent") || 0;
    if (now - last < 20000) return null;
    scanThrottle.set("agent", now);
    return await scanLanSyncServer({urls: cleanUrls, token, ...(signal ? {signal} : {})});
}

export function resetLanAutoSwitchThrottle(): void {
    scanThrottle.clear();
}

/** 0.6.937 自检：同网段扫描支持外部取消信号，预取消与中途取消都停止后续探测。 */
export async function lanScanAbort0937ChecksForTest(): Promise<Array<{name: string; pass: boolean; detail?: any}>> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    try {
        const c1 = new AbortController();
        c1.abort();
        let calls1 = 0;
        const res1 = await scanLanSyncServer({
            urls: ["http://192.168.1.10:39199"],
            token: "t",
            localIps: ["192.168.1.5"],
            nativeGet: async () => { calls1 += 1; return {status: 200, ms: 1}; },
            signal: c1.signal,
        });
        add("preaborted_scan_returns_null_without_native_get", res1 === null && calls1 === 0, {calls1});

        const c2 = new AbortController();
        c2.abort();
        let calls2 = 0;
        const res2 = await nativeScanLanSyncServer({
            urls: ["http://192.168.1.10:39199"],
            token: "t",
            signal: c2.signal,
        }, async () => { calls2 += 1; return {status: 200, ms: 1}; });
        add("preaborted_native_scan_returns_null_without_probe", res2 === null && calls2 === 0, {calls2});

        const c3 = new AbortController();
        c3.abort();
        let calls3 = 0;
        const res3 = await discoverNativeLocalSubnets(async () => { calls3 += 1; return {status: 200, ms: 1}; }, 39199, {
            concurrency: 1,
            addresses: ["192.168.1.1", "192.168.1.2"],
            signal: c3.signal,
        });
        add("preaborted_subnet_discovery_returns_empty_without_probe", Array.isArray(res3) && res3.length === 0 && calls3 === 0, {calls3, res3});

        const c4 = new AbortController();
        let calls4 = 0;
        await discoverNativeLocalSubnets(async () => {
            calls4 += 1;
            if (calls4 === 1) c4.abort();
            return {status: 200, ms: 1};
        }, 39199, {
            concurrency: 1,
            addresses: ["192.168.1.1", "192.168.1.2"],
            signal: c4.signal,
        });
        add("abort_during_discovery_stops_following_probes", calls4 === 1 && c4.signal.aborted === true, {calls4});

        const c5 = new AbortController();
        let calls5 = 0;
        await scanNativeSubnetForServers(async () => {
            calls5 += 1;
            if (calls5 === 1) c5.abort();
            return {status: 426, ms: 1};
        }, "192.168.1", 39199, {concurrency: 1, signal: c5.signal});
        add("abort_during_subnet_scan_stops_following_batches", calls5 === 1 && c5.signal.aborted === true, {calls5});

        const c6 = new AbortController();
        let calls6 = 0;
        const res6 = await nativeScanLanSyncServer({
            urls: ["http://192.168.1.10:39199"],
            token: "t",
            signal: c6.signal,
            nativeConcurrency: 1,
            nativeSubnetTimeoutMs: 50,
            nativeHostTimeoutMs: 50,
            nativeVerifyTimeoutMs: 100,
        }, async () => {
            calls6 += 1;
            if (calls6 === 1) c6.abort();
            return {status: 200, ms: 1};
        });
        add("abort_during_native_scan_stops_scan", res6 === null && calls6 === 1 && c6.signal.aborted === true, {calls6});
    } catch (e: any) {
        add("unexpected_error", false, String(e?.stack || e));
    }
    return checks;
}