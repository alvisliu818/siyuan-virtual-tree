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
import pluginMeta from "../../plugin.json";

/**
 * 局域网同步与临时传送共用的文件大小展示：十进制单位（1 KB = 1000 B、1 MB = 1000 KB、1 GB = 1000 MB），
 * KB/MB/GB 固定一位小数，非法或负值按 0 B。参考 LocalSend fdec9196（asReadableFileSize）。
 */
export function formatLanFileSize(bytes: number): string {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1000) return `${Math.floor(n)} B`;
    if (n < 1000 * 1000) return `${(n / 1000).toFixed(1)} KB`;
    if (n < 1000 * 1000 * 1000) return `${(n / 1000 / 1000).toFixed(1)} MB`;
    return `${(n / 1000 / 1000 / 1000).toFixed(1)} GB`;
}

/** 0.6.630 自检：十进制文件大小换算（参考 LocalSend fdec9196）。 */
export function lanFileSizeDecimal0630ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, actual: string, expected: string): void => {
        checks.push({name, pass: actual === expected, detail: {actual, expected}});
    };
    add("zero_bytes", formatLanFileSize(0), "0 B");
    add("under_1kb_bytes", formatLanFileSize(999), "999 B");
    add("kilobyte_boundary", formatLanFileSize(1000), "1.0 KB");
    add("kilobyte_decimal", formatLanFileSize(1500), "1.5 KB");
    add("megabyte_boundary_decimal", formatLanFileSize(1000000), "1.0 MB");
    add("megabyte_decimal", formatLanFileSize(1500000), "1.5 MB");
    add("gigabyte_boundary", formatLanFileSize(1000000000), "1.0 GB");
    add("gigabyte_decimal", formatLanFileSize(1500000000), "1.5 GB");
    add("binary_mebibyte_is_decimal_mb", formatLanFileSize(1048576), "1.0 MB");
    add("negative_sanitized", formatLanFileSize(-100), "0 B");
    add("nan_sanitized", formatLanFileSize(Number.NaN), "0 B");
    return {ok: checks.every(c => c.pass), checks};
}

/** 外发 HTTP 请求的 User-Agent（参考 Syncthing Device ID 之外的客户端身份标识：所有出站请求统一带产品/版本号）。 */
export function lanOutgoingUserAgent(version?: string): string {
    let v = String(version || "").trim();
    if (!v) {
        try {
            const plugin = (globalThis as any)?.syfePlugin;
            const manifest = plugin?.manifest
                || plugin?.app?.plugins?.find?.((item: any) => item?.name === (pluginMeta as any)?.name || item?.manifest?.name === (pluginMeta as any)?.name)?.manifest;
            v = String(plugin?.version || manifest?.version || (pluginMeta as any)?.version || "").trim();
        } catch {
            v = "";
        }
    }
    return v ? `SiYuanVirtualTree/${v}` : "SiYuanVirtualTree";
}

/** 给局域网同步/临时互传的出站请求补充 User-Agent 与（Node 端）Connection: close，避免复用失效的 keep-alive 套接字。 */
export function withLanOutgoingHeaders(
    headers: Record<string, string> = {},
    opts: {close?: boolean; version?: string} = {},
): Record<string, string> {
    const out: Record<string, string> = {...headers};
    const names = Object.keys(out).map(k => k.toLowerCase());
    if (!names.includes("user-agent")) out["User-Agent"] = lanOutgoingUserAgent(opts.version);
    if (opts.close && !names.includes("connection")) out["Connection"] = "close";
    return out;
}

export type LanLinkRole = "server" | "agent";

/**
 * 设备级自定义同步条件（参考 Syncthing Android PREF_OBJECT_PREFIX_DEVICE 的
 * sc_device_<id>_custom_sync_conditions 系列偏好）：只约束引用该链路的任务自动/实时触发，
 * 手动「立即同步」仍可运行；字段语义与任务级同步条件保持一致。
 */
export interface LanLinkConditions {
    enabled?: boolean;
    syncWifiOnly?: boolean;
    syncAllowMobileData?: boolean;
    syncAllowMeteredWifi?: boolean;
    syncAllowRoaming?: boolean;
    syncWifiWhitelist?: string;
    powerSource?: "any" | "charger" | "battery";
    minBatteryPct?: number;
}

/** 连接方式（设备）级收发限速：参考 Syncthing DeviceConfiguration.MaxSendKbps/MaxRecvKbps；空/0 = 不限，单位 KB/s */
export function normalizeLanLinkRateLimit(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.min(1000000, Math.max(1, Math.floor(n)));
}

/** 设备级入站请求预算默认值（参考 Syncthing defaultPullerPendingKiB = 2 * MaxBlockSize = 32768 KiB） */
export const LAN_LINK_REQUEST_DEFAULT_KIB = 32768;

/** 设备级最大并发入站请求预算 KiB（参考 Syncthing DeviceConfiguration.MaxRequestKiB；空/0=默认 32768 KiB，-1=不限） */
export function normalizeLanLinkRequestLimitKiB(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n === 0) return undefined;
    if (n < 0) return -1;
    return Math.min(1048576, Math.max(1, Math.floor(n)));
}

/**
 * 对端网页互传端口（参考 Syncthing DeviceConfiguration.RemoteGUIPort）：
 * 本端保存的对端浏览器访问端口；空/0/非法 = 未设置，正数取整并限制在 1~65535。
 */
export function normalizeLanLinkRemoteGuiPort(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    return Math.min(65535, Math.max(1, Math.floor(n)));
}

/**
 * 参考 Syncthing DeviceConfiguration.RemoteGUIPort 构造对端网页互传页地址：
 * 以连接方式 URL 的主机（保留 http/https 协议）替换为 remoteGuiPort，路径归一为网页互传根 `/`。
 * URL 缺失/非法、非 http(s) 或未设置端口时返回空串，调用方隐藏打开入口。
 */
export function buildLanLinkRemoteGuiUrl(link: Pick<LanLink, "url" | "remoteGuiPort"> | null | undefined): string {
    if (!link) return "";
    const port = normalizeLanLinkRemoteGuiPort(link.remoteGuiPort);
    if (!port) return "";
    const raw = String(link.url || "").trim();
    if (!raw) return "";
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        const u = new URL(withScheme);
        if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        if (!u.hostname) return "";
        const host = u.hostname.replace(/^\[|\]$/g, "");
        if (!host) return "";
        return `${u.protocol}//${host.includes(":") ? `[${host}]` : host}:${port}/`;
    } catch {
        return "";
    }
}

/** 解析连接方式（设备）级入站请求预算字节数；仅当本端存在同配对 server 链路时生效，无链路返回 0（不额外限制） */
export function resolveLanLinkRequestLimitBytes(config: any, pairId: string): number {
    const id = String(pairId || "").trim();
    if (!id) return 0;
    const store = parseLanLinks(config?.lanLinks);
    const links = store.links.filter(l => l.role === "server" && l.pairId === id);
    if (!links.length) return 0;
    let bestKib = Number.POSITIVE_INFINITY;
    for (const link of links) {
        if (link.maxRequestKiB === -1) continue;
        const kib = link.maxRequestKiB && link.maxRequestKiB > 0 ? link.maxRequestKiB : LAN_LINK_REQUEST_DEFAULT_KIB;
        if (kib < bestKib) bestKib = kib;
    }
    return Number.isFinite(bestKib) ? bestKib * 1024 : 0;
}

function normalizeLinkConditions(raw: any): LanLinkConditions | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const power = raw.powerSource === "charger" || raw.powerSource === "battery" ? raw.powerSource : "any";
    const minPctRaw = Number(raw.minBatteryPct);
    const minBatteryPct = Number.isFinite(minPctRaw) && minPctRaw > 0
        ? Math.min(100, Math.max(0, Math.floor(minPctRaw)))
        : undefined;
    const out: LanLinkConditions = {
        enabled: raw.enabled === true,
        syncWifiOnly: raw.syncWifiOnly === true ? true : undefined,
        syncAllowMobileData: raw.syncAllowMobileData === false ? false : undefined,
        syncAllowMeteredWifi: raw.syncAllowMeteredWifi === false ? false : undefined,
        syncAllowRoaming: raw.syncAllowRoaming === false ? false : undefined,
        syncWifiWhitelist: String(raw.syncWifiWhitelist || "").trim() || undefined,
        powerSource: power,
        minBatteryPct,
    };
    return out;
}

/** 设备级传输压缩（参考 Syncthing DeviceConfiguration.Compression）：never / metadata / always。 */
export type LanCompressionMode = "never" | "metadata" | "always";

/** 规范化压缩模式：兼容 Syncthing 旧值 false→never、true→metadata；空/非法返回 undefined（未配置）。 */
export function normalizeLanCompression(raw: unknown): LanCompressionMode | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (raw === true) return "metadata";
    if (raw === false) return "never";
    const text = String(raw).trim().toLowerCase();
    if (!text) return undefined;
    if (text === "never" || text === "off" || text === "none" || text === "false" || text === "0") return "never";
    if (text === "metadata" || text === "meta" || text === "true" || text === "1") return "metadata";
    if (text === "always" || text === "all" || text === "on" || text === "2") return "always";
    return undefined;
}

/** 压缩模式的中文说明（界面与诊断共用）。 */
export function lanCompressionLabel(mode: unknown): string {
    const m = normalizeLanCompression(mode) || "never";
    if (m === "metadata") return "仅元数据（metadata）";
    if (m === "always") return "全部数据（always）";
    return "关闭（never）";
}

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
    /** 设备/连接方式暂停（参考 Syncthing DeviceConfiguration.Paused）：只约束自动/实时同步，手动同步仍可运行 */
    paused?: boolean;
    /** 设备分组标签（参考 Syncthing DeviceConfiguration.Group / FolderConfiguration.Group） */
    group?: string;
    /** 设备/连接方式级发送限速 KB/s（参考 Syncthing DeviceConfiguration.MaxSendKbps；空/0 = 不限） */
    maxSendKbps?: number;
    /** 设备/连接方式级接收限速 KB/s（参考 Syncthing DeviceConfiguration.MaxRecvKbps；空/0 = 不限） */
    maxRecvKbps?: number;
    /** 设备/连接方式级最大并发入站请求预算 KiB（参考 Syncthing DeviceConfiguration.MaxRequestKiB；空/0=默认 32768，-1=不限，正数自定义） */
    maxRequestKiB?: number;
    /** 对端网页互传端口（参考 Syncthing DeviceConfiguration.RemoteGUIPort）：用本连接方式 URL 主机 + 该端口打开对端网页互传页；空/0=未设置 */
    remoteGuiPort?: number;
    /** 设备级发送压缩（参考 Syncthing DeviceConfiguration.Compression）：never=关闭，metadata=仅元数据，always=全部数据（含文件内容与响应）；未设置跟随默认关闭 */
    compression?: LanCompressionMode;
    /** 设备级自定义同步条件（参考 Syncthing Android PREF_OBJECT_PREFIX_DEVICE；仅 agent 链路生效） */
    conditions?: LanLinkConditions;
    /** 不受信任设备（参考 Syncthing DeviceConfiguration.Untrusted）：匹配任务必须为接收端加密目录，或仅推送并填写加密密码 */
    untrusted?: boolean;
    /** 设备级允许网络规则（参考 Syncthing DeviceConfiguration.AllowedNetworks）：CIDR 允许列表，! 开头为拒绝，按顺序首个命中生效；空 = 不限制 */
    allowedNetworks?: string[];
    /** 设备级自动接受共享目录（参考 Syncthing DeviceConfiguration.AutoAcceptFolders）：已认证对端请求未知 rootId 时自动在默认接收目录建立共享根并接受访问；不受信任设备不可开启 */
    autoAcceptFolders?: boolean;
    /** 设备级忽略共享目录 rootId 列表（参考 Syncthing DeviceConfiguration.IgnoredFolders）：入站请求这些目录时不自动接受、也不记入待确认 */
    ignoredFolders?: string[];
    /** 引入者设备（参考 Syncthing DeviceConfiguration.Introducer）：已认证对端同步 ping 时返回本机其他电脑端链路，由对端自动引入/更新/移除；不受信任设备不可设为引入者 */
    introducer?: boolean;
    /** 保留引入设备（参考 Syncthing DeviceConfiguration.SkipIntroductionRemovals）：引入者返回清单不再包含某设备时保留其自动引入的链路 */
    skipIntroductionRemovals?: boolean;
    /** 由哪个本地连接方式自动引入（参考 Syncthing DeviceConfiguration.IntroducedBy）：值为引入者连接的本地 id */
    introducedBy?: string;
    /** 引入者侧源链路 id：用于引入清单更新/移除时匹配同一条已引入链路 */
    introducedFromId?: string;
    /** server 链路地址被本机网卡刷新为最新 IP 的时间(随配置同步给接入端,用于判断是否需要跟随换网) */
    urlUpdatedAt?: number;
    createdAt: number;
}

export interface LanLinksStore {
    activeId: string;
    links: LanLink[];
}

const ROLE_LABEL: Record<LanLinkRole, string> = {server: "电脑端", agent: "手机端"};

/** 连接方式/同步任务的分组名：去首尾空白、压缩空白、最长 40 字；空 = 不分组 */
export function normalizeLanGroupName(raw: unknown): string | undefined {
    const text = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!text) return undefined;
    return Array.from(text).slice(0, 40).join("");
}

/** 规范化设备级允许网络规则（参考 Syncthing DeviceConfiguration.AllowedNetworks）：支持逗号/空白分隔与 ! 拒绝前缀，去重保序 */
export function normalizeLanLinkAllowedNetworks(raw: unknown): string[] | undefined {
    const list: string[] = Array.isArray(raw)
        ? raw.map(v => String(v ?? ""))
        : String(raw ?? "").split(/[\s,;，；]+/);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        let text = String(item ?? "").trim().toLowerCase();
        if (!text) continue;
        let deny = false;
        if (text.startsWith("!")) {
            deny = true;
            text = text.slice(1).trim();
        }
        if (!text || text.length > 80 || /[\s,;，；]/.test(text)) continue;
        text = text.replace(/^\[([^\]]+)\](?=\/|$)/, "$1");
        const key = `${deny ? "!" : ""}${text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(key);
        if (out.length >= 128) break;
    }
    return out.length ? out : undefined;
}

/** 规范化设备级忽略共享目录列表（参考 Syncthing DeviceConfiguration.IgnoredFolders）：支持逗号/空白分隔，去重保序，最多 128 条 */
export function normalizeLanLinkIgnoredFolders(raw: unknown): string[] | undefined {
    const list: string[] = Array.isArray(raw)
        ? raw.map(v => String(v ?? ""))
        : String(raw ?? "").split(/[\s,;，；]+/);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const text = String(item ?? "").trim();
        if (!text || text === "." || text === "..") continue;
        if (text.length > 128 || /[\u0000-\u001f\u007f]/.test(text) || /[\\/]/.test(text)) continue;
        if (seen.has(text)) continue;
        seen.add(text);
        out.push(text);
        if (out.length >= 128) break;
    }
    return out.length ? out : undefined;
}

/** 规范化连接方式关联 id（引入者 id / 引入来源 id）：去空白，最长 128 字符，空为 undefined */
export function normalizeLanLinkRefId(raw: unknown): string | undefined {
    const text = String(raw ?? "").trim();
    if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) return undefined;
    return text;
}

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

function urlPort(url: string): number {
    const raw = String(url || "").trim();
    if (!raw) return 0;
    try {
        const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
        return Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    } catch {
        return 0;
    }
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
        // 服务端链路的地址是本机当前对外地址:即使已手动改名(autoName=false),
        // 换网后也必须继续跟随新 IP,否则连接串/自动同步会一直用旧地址。
        if (link.role === "server" && ips.length && Number(link.port) > 0) {
            const nextUrl = `http://${ips[0]}:${link.port}`;
            if (link.url !== nextUrl) {
                link.url = nextUrl;
                link.urlUpdatedAt = Date.now();
            }
        }
        if (link.autoName) link.name = autoLinkName(link);
    }
    // 移动端与桌面端配置经云同步共用:桌面端会把 server 链路地址刷新成最新局域网 IP,
    // 同一配对/令牌且同端口的接入链路自动跟随,换网后手机端无需手工改旧地址。
    // (USB/ADB 端口不同,不会被这条规则误覆盖)
    // 注意:接入端自己通过自动切网/扫描学到的可用地址(lastOkAt)不能被旧的 server 链路地址覆盖,
    // 否则每次 parse/serialize 都会把刚记住的新地址改回旧 IP,自动切网永远连不上。
    // 只有 server 链路在那次成功连接之后又被刷新过(桌面换网、配置同步过来)才跟随。
    if (isMobileFrontend()) {
        const servers = store.links.filter(l => l.role === "server" && l.url);
        for (const link of store.links) {
            if (link.role !== "agent" || !link.url) continue;
            const agentPort = urlPort(link.url);
            const matched = servers.find(s => {
                const sameGroup = (!!s.pairId && s.pairId === link.pairId)
                    || (!!s.token && s.token === link.token);
                if (!sameGroup) return false;
                const serverPort = Number(s.port) > 0 ? Number(s.port) : urlPort(s.url);
                return serverPort > 0 && serverPort === agentPort;
            });
            if (!matched) continue;
            const agentOkAt = Number(link.lastOkAt) || 0;
            const serverUpdatedAt = Number(matched.urlUpdatedAt) || 0;
            if (agentOkAt > 0 && agentOkAt >= serverUpdatedAt) continue;
            link.url = matched.url;
            if (link.autoName) link.name = autoLinkName(link);
        }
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
            ...(l.paused === true ? {paused: true} : {}),
            group: normalizeLanGroupName(l.group),
            maxSendKbps: normalizeLanLinkRateLimit(l.maxSendKbps),
            maxRecvKbps: normalizeLanLinkRateLimit(l.maxRecvKbps),
            maxRequestKiB: normalizeLanLinkRequestLimitKiB(l.maxRequestKiB),
            remoteGuiPort: normalizeLanLinkRemoteGuiPort(l.remoteGuiPort),
            compression: normalizeLanCompression(l.compression),
            ...(l.untrusted === true ? {untrusted: true} : {}),
            allowedNetworks: normalizeLanLinkAllowedNetworks(l.allowedNetworks),
            ...(l.autoAcceptFolders === true && l.untrusted !== true ? {autoAcceptFolders: true} : {}),
            ignoredFolders: normalizeLanLinkIgnoredFolders(l.ignoredFolders),
            ...(l.introducer === true && l.untrusted !== true ? {introducer: true} : {}),
            ...(l.skipIntroductionRemovals === true && l.untrusted !== true ? {skipIntroductionRemovals: true} : {}),
            introducedBy: normalizeLanLinkRefId(l.introducedBy),
            introducedFromId: normalizeLanLinkRefId(l.introducedFromId),
            urlUpdatedAt: Number(l.urlUpdatedAt) > 0 ? Number(l.urlUpdatedAt) : undefined,
            conditions: normalizeLinkConditions(l.conditions),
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

function pausedDialTargetKey(url: string): string {
    const raw = String(url || "").trim();
    if (!raw) return "";
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    try {
        const u = new URL(withScheme);
        if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "ws:" || u.protocol === "wss:") {
            return `${u.protocol}//${u.host}`;
        }
        return withScheme;
    } catch {
        return raw;
    }
}

/**
 * 参考 Syncthing GUI 暂停设备隐藏拨号错误（421505891）：
 * 已暂停连接的失败拨号不再作为“最近连接”错误展示，其他连接与成功记录不受影响。
 */
export function filterPausedLanDialStatuses<T extends {target: string; ok: boolean}>(entries: T[], rawLinks?: string | LanLinksStore | null): T[] {
    if (!Array.isArray(entries) || entries.length === 0) return Array.isArray(entries) ? entries : [];
    const store = typeof rawLinks === "string"
        ? parseLanLinks(rawLinks)
        : (rawLinks && Array.isArray((rawLinks as LanLinksStore).links) ? rawLinks as LanLinksStore : null);
    if (!store || store.links.length === 0) return entries;
    const pausedTargets = new Set<string>();
    for (const link of store.links) {
        if (link.paused !== true) continue;
        const key = pausedDialTargetKey(String(link.url || ""));
        if (key) pausedTargets.add(key);
    }
    if (pausedTargets.size === 0) return entries;
    return entries.filter(entry => {
        if (entry && entry.ok === true) return true;
        const key = pausedDialTargetKey(String(entry?.target || ""));
        return !key || !pausedTargets.has(key);
    });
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
        ...(init.paused === true ? {paused: true} : {}),
        group: normalizeLanGroupName(init.group),
        maxSendKbps: normalizeLanLinkRateLimit(init.maxSendKbps),
        maxRecvKbps: normalizeLanLinkRateLimit(init.maxRecvKbps),
        maxRequestKiB: normalizeLanLinkRequestLimitKiB(init.maxRequestKiB),
        remoteGuiPort: normalizeLanLinkRemoteGuiPort(init.remoteGuiPort),
        compression: normalizeLanCompression(init.compression),
        ...(init.untrusted === true ? {untrusted: true} : {}),
        allowedNetworks: normalizeLanLinkAllowedNetworks(init.allowedNetworks),
        ...(init.autoAcceptFolders === true && init.untrusted !== true ? {autoAcceptFolders: true} : {}),
        ignoredFolders: normalizeLanLinkIgnoredFolders(init.ignoredFolders),
        ...(init.introducer === true && init.untrusted !== true ? {introducer: true} : {}),
        ...(init.skipIntroductionRemovals === true && init.untrusted !== true ? {skipIntroductionRemovals: true} : {}),
        introducedBy: normalizeLanLinkRefId(init.introducedBy),
        introducedFromId: normalizeLanLinkRefId(init.introducedFromId),
        conditions: normalizeLinkConditions(init.conditions),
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

/**
 * 远端设备连接后更新已保存的设备显示名（参考 Syncthing OverwriteRemoteDeviceNamesOnConnect）：
 * 设备名为空时总会补全；开启 lanSyncOverwriteRemoteDevNames 后用对端上报名称覆盖。
 * 只更新接入链路（role=agent）且不改手动命名（autoName=false）的显示名。
 */
export function applyRemoteDeviceNameToLinks(
    plugin: {config?: any} | null | undefined,
    remote: {deviceName?: string; deviceId?: string; token?: string},
): boolean {
    const config = plugin?.config;
    const name = String(remote?.deviceName || "").trim();
    if (!config || !name) return false;
    const overwrite = config.lanSyncOverwriteRemoteDevNames === true;
    const deviceId = String(remote?.deviceId || "").trim();
    const token = String(remote?.token || config.lanSyncToken || "").trim();
    const store = parseLanLinks(config.lanLinks);
    let changed = false;
    for (const link of store.links) {
        if (link.role !== "agent") continue;
        const matchById = !!deviceId && !!link.deviceId && link.deviceId === deviceId;
        const matchLegacy = !!deviceId && !link.deviceId && !!token && link.token === token;
        if (!matchById && !matchLegacy) continue;
        const nextName = !link.deviceName || overwrite ? name : link.deviceName;
        const nextId = link.deviceId || deviceId;
        if (link.deviceName === nextName && link.deviceId === nextId) continue;
        link.deviceName = nextName;
        if (nextId) link.deviceId = nextId;
        if (link.autoName) link.name = autoLinkName(link);
        changed = true;
    }
    if (changed) config.lanLinks = serializeLanLinks(store);
    return changed;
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

export interface LanTaskAddressInput {
    remoteUrl?: string;
    remoteToken?: string;
    remoteRootId?: string;
}

function normalizeLanBaseUrl(url: string): string {
    return String(url || "").trim().replace(/\/+$/, "");
}

function isLoopbackHost(host: string): boolean {
    const h = String(host || "").toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function parseRemoteHostPort(url: string): {host: string; port: number} | null {
    const raw = normalizeLanBaseUrl(url);
    if (!raw) return null;
    try {
        const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`);
        return {
            host: u.hostname.replace(/^\[|\]$/g, "").toLowerCase(),
            port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
        };
    } catch {
        return null;
    }
}

/**
 * 计算任务当前应使用的对端地址。
 * - 设备隧道任务(agent:...)由桌面端经本机服务端转发,端口跟随当前 server 链路,始终走回环;
 * - 直接同步任务在「当前激活的是接入链路」时跟随该链路地址和令牌;
 * - 指向本机局域网服务的任务(旧 IP/旧端口)自动改回本机回环地址,换网后仍可用;
 * - 其他手动填写的远程地址保持不变;force=true 用于切换连接方式时强制跟随。
 */
export function resolveLanTaskTarget(config: any, task: LanTaskAddressInput, force = false): {remoteUrl: string; remoteToken: string} {
    const curUrl = normalizeLanBaseUrl(String(task.remoteUrl || ""));
    const curToken = String(task.remoteToken || "");
    const store = parseLanLinks(config?.lanLinks);
    if (!store.links.length) return {remoteUrl: curUrl, remoteToken: curToken};
    const rootId = String(task.remoteRootId || "");

    // 移动端任务对端只能是桌面端局域网服务:配置经云同步共用时,桌面端任务里的
    // 对端地址可能是 127.0.0.1 或旧热点 IP,在手机上会直连自己/不可达(内核代理报 502)。
    // 因此移动端统一改用当前已连通的 agent 链路地址(桌面端真实局域网地址)。
    if (isMobileFrontend()) {
        const mobileAgent = localAgentLink(store);
        const mobileUrl = normalizeLanBaseUrl(mobileAgent?.url || "");
        if (mobileUrl) {
            return {remoteUrl: mobileUrl, remoteToken: String(mobileAgent?.token || curToken)};
        }
    }

    if (rootId.startsWith("agent:")) {
        const server = activeLink(store, "server");
        const port = Number(server?.port) || 0;
        if (port > 0) {
            return {remoteUrl: `http://127.0.0.1:${port}`, remoteToken: String(server?.token || curToken)};
        }
        return {remoteUrl: curUrl, remoteToken: curToken};
    }

    // 桌面端指向本机服务的任务:本机 IP/端口变化后统一走回环,避免继续连旧网卡地址
    if (!isMobileFrontend()) {
        const server = activeLink(store, "server");
        const serverPort = Number(server?.port) || 0;
        const parsed = parseRemoteHostPort(curUrl);
        if (serverPort > 0 && parsed) {
            let localIps: string[] = [];
            try { localIps = localLanIPv4(); } catch { localIps = []; }
            if (isLoopbackHost(parsed.host) || localIps.includes(parsed.host)) {
                return {remoteUrl: `http://127.0.0.1:${serverPort}`, remoteToken: String(server?.token || curToken)};
            }
        }
    }

    const agent = localAgentLink(store);
    const agentUrl = normalizeLanBaseUrl(agent?.url || "");
    if (agentUrl) {
        const agentToken = String(agent?.token || curToken);
        if (force || !curUrl) return {remoteUrl: agentUrl, remoteToken: agentToken};
        const knownUrls = new Set(store.links.filter(l => l.role === "agent").map(l => normalizeLanBaseUrl(l.url)).filter(Boolean));
        const knownTokens = new Set(store.links.filter(l => l.role === "agent").map(l => String(l.token || "")).filter(Boolean));
        const activeIsAgent = store.links.some(l => l.id === store.activeId && l.role === "agent");
        if (knownUrls.has(curUrl) || (curToken && knownTokens.has(curToken)) || (isMobileFrontend() && activeIsAgent)) {
            return {remoteUrl: agentUrl, remoteToken: agentToken};
        }
    }
    return {remoteUrl: curUrl, remoteToken: curToken};
}

/** 把当前连接方式/网络对应的地址回写到任务（返回是否有改动） */
export function applyLanLinkAddressToTasks(config: any, tasks: LanTaskAddressInput[], force = false): boolean {
    let changed = false;
    for (const task of tasks) {
        const target = resolveLanTaskTarget(config, task, force);
        const oldUrl = normalizeLanBaseUrl(String(task.remoteUrl || ""));
        if (target.remoteUrl && target.remoteUrl !== oldUrl) {
            task.remoteUrl = target.remoteUrl;
            changed = true;
        }
        if (target.remoteToken && target.remoteToken !== String(task.remoteToken || "")) {
            task.remoteToken = target.remoteToken;
            changed = true;
        }
    }
    return changed;
}

function peerEndpointKey(url: string): string {
    const raw = normalizeLanBaseUrl(url);
    if (!raw) return "";
    const parsed = parseRemoteHostPort(raw);
    return parsed ? `${parsed.host}:${parsed.port}` : raw.toLowerCase();
}

/**
 * 找出当前任务命中的连接方式。
 * 默认返回启用了设备级自定义同步条件的 agent 链路（参考 Syncthing Android 按设备 ID 配置的
 * PREF_OBJECT_PREFIX_DEVICE 条件）：按任务当前/解析后的对端地址匹配 agent 链路；
 * 设备隧道任务（agent: 共享根）匹配当前激活/唯一的 agent 链路。
 * includeUnconditioned=true 时返回所有与任务关联的连接方式（含未启用条件、server/agent
 * 以及同一 pairId 配对组内的条目），用于「连接方式暂停」（Syncthing DeviceConfiguration.Paused）
 * 判断——同一配对组任意一端暂停都视为设备暂停。
 */
export function matchingLanLinksForTask(config: any, task: LanTaskAddressInput, includeUnconditioned = false): LanLink[] {
    const store = parseLanLinks(config?.lanLinks);
    if (!store.links.length) return [];
    const candidates = store.links.filter(l => includeUnconditioned || (l.role === "agent" && l.conditions?.enabled === true));
    if (!candidates.length) return [];
    const resolved = resolveLanTaskTarget(config, task);
    const keys = new Set([peerEndpointKey(String(task.remoteUrl || "")), peerEndpointKey(resolved.remoteUrl)].filter(Boolean));
    const matched: LanLink[] = candidates.filter(l => keys.has(peerEndpointKey(l.url)));
    const rootId = String(task.remoteRootId || "");
    if (rootId.startsWith("agent:")) {
        const active = localAgentLink(store);
        if (active && candidates.includes(active)) matched.push(active);
        if (includeUnconditioned) {
            const activeServer = store.links.find(l => l.id === store.activeId && l.role === "server");
            if (activeServer) matched.push(activeServer);
        }
        if (!matched.length && candidates.length === 1) matched.push(candidates[0]);
    } else if (includeUnconditioned) {
        // 直接同步本机局域网服务的任务：任务地址常被解析成回环 127.0.0.1:port，和 server 链路保存的本机网卡地址不同，
        // 按端口补匹配，这样暂停本机服务端链路也能阻止使用该端口的任务自动同步。
        const rp = parseRemoteHostPort(resolved.remoteUrl);
        if (rp && isLoopbackHost(rp.host)) {
            for (const l of store.links) {
                if (l.role !== "server") continue;
                const lp = Number(l.port) > 0 ? Number(l.port) : (parseRemoteHostPort(l.url)?.port ?? 0);
                if (lp > 0 && lp === rp.port) matched.push(l);
            }
        }
    }
    if (!matched.length) return [];
    const seen = new Set<string>();
    const out: LanLink[] = [];
    const add = (l: LanLink): void => {
        if (seen.has(l.id)) return;
        seen.add(l.id);
        out.push(l);
    };
    for (const l of matched) add(l);
    if (includeUnconditioned) {
        const pairIds = new Set(matched.map(l => l.pairId).filter(Boolean));
        for (const l of store.links) {
            if (l.pairId && pairIds.has(l.pairId)) add(l);
        }
    }
    return out;
}

/** 返回导致该任务被暂停的连接方式（参考 Syncthing DeviceConfiguration.Paused）；未暂停返回 undefined。 */
export function pausedLanLinkForTask(config: any, task: LanTaskAddressInput): LanLink | undefined {
    return matchingLanLinksForTask(config, task, true).find(l => l.paused === true);
}

/**
 * 任务命中的设备级允许网络规则组（参考 Syncthing DeviceConfiguration.AllowedNetworks）：
 * 含同 pairId 配对组内配置了 allowedNetworks 的连接方式；每组独立按「首个命中生效」判断，组间取交集。
 * 空数组表示未配置设备级允许网络。
 */
export function lanLinkAllowedNetworkRuleSetsForTask(config: any, task: LanTaskAddressInput): string[][] {
    const out: string[][] = [];
    for (const link of matchingLanLinksForTask(config, task, true)) {
        const rules = normalizeLanLinkAllowedNetworks(link.allowedNetworks);
        if (rules && rules.length) out.push(rules);
    }
    return out;
}

/** 按配对 id/令牌找出入站请求命中的连接方式的设备级允许网络规则组。 */
export function lanLinkAllowedNetworkRuleSetsForIncoming(config: any, pairId: string, token?: string): string[][] {
    const store = parseLanLinks(config?.lanLinks);
    if (!store.links.length) return [];
    const pid = String(pairId || "").trim();
    let matched = pid ? store.links.filter(l => !!l.pairId && l.pairId === pid) : [];
    if (!matched.length) {
        const tok = String(token || "").trim();
        if (tok) matched = store.links.filter(l => !!l.token && l.token === tok);
    }
    const out: string[][] = [];
    for (const link of matched) {
        const rules = normalizeLanLinkAllowedNetworks(link.allowedNetworks);
        if (rules && rules.length) out.push(rules);
    }
    return out;
}

/** 入站请求命中的首个连接方式（按配对 id 优先，缺失时回退令牌）。 */
export function lanLinkMatchedForIncoming(config: any, pairId: string, token?: string): LanLink | undefined {
    return matchedLanLinksForIncoming(config, pairId, token)[0];
}

/** 引入清单条目（参考 Syncthing DeviceConfiguration.Introducer：介绍者对端可引入的其他电脑端连接方式）。 */
export interface LanLinkIntroduction {
    id: string;
    name?: string;
    url: string;
    token: string;
    pairId?: string;
    group?: string;
    compression?: LanCompressionMode;
    allowedNetworks?: string[];
    autoAcceptFolders?: boolean;
    ignoredFolders?: string[];
    /** 仅用于兼容解析旧版对端可能发来的不受信任条目；0.6.648 起导出不再携带，导入时直接跳过 */
    untrusted?: boolean;
    maxSendKbps?: number;
    maxRecvKbps?: number;
    maxRequestKiB?: number;
    remoteGuiPort?: number;
}

function normalizeIntroducerUrl(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
        if (u.protocol !== "http:" && u.protocol !== "https:") return "";
        if (!u.hostname) return "";
        return text.replace(/\/+$/, "");
    } catch {
        return "";
    }
}

function linkFnvHash(text: string): string {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
}

/**
 * 引入者导出清单：仅当指定连接方式开启 introducer 且非不受信任时，返回其可向已认证对端介绍的其他电脑端链路。
 * 排除自己、同令牌/同配对别名、无效 URL 或缺少令牌的条目；
 * 不向其他设备宣告不受信任设备（参考 Syncthing 932b4ce9b：不受信任设备不是普通对端，避免引入者功能对其生效）。
 */
export function lanIntroductionsForLink(config: any, linkId: string): LanLinkIntroduction[] {
    const store = parseLanLinks(config?.lanLinks);
    const self = store.links.find(l => l.id === linkId);
    if (!self || self.introducer !== true || self.untrusted === true) return [];
    const out: LanLinkIntroduction[] = [];
    for (const l of store.links) {
        if (l.id === self.id || l.role !== "server" || l.untrusted === true) continue;
        if ((self.pairId && l.pairId === self.pairId) || (self.token && l.token === self.token)) continue;
        const url = normalizeIntroducerUrl(l.url);
        const token = String(l.token || "").trim();
        if (!url || !token) continue;
        out.push({
            id: l.id,
            name: String(l.name || "").trim().slice(0, 100) || autoLinkName(l),
            url,
            token,
            pairId: String(l.pairId || "").trim() || undefined,
            group: normalizeLanGroupName(l.group),
            compression: normalizeLanCompression(l.compression),
            allowedNetworks: normalizeLanLinkAllowedNetworks(l.allowedNetworks),
            autoAcceptFolders: l.autoAcceptFolders === true ? true : undefined,
            ignoredFolders: normalizeLanLinkIgnoredFolders(l.ignoredFolders),
            maxSendKbps: normalizeLanLinkRateLimit(l.maxSendKbps),
            maxRecvKbps: normalizeLanLinkRateLimit(l.maxRecvKbps),
            maxRequestKiB: normalizeLanLinkRequestLimitKiB(l.maxRequestKiB),
            remoteGuiPort: normalizeLanLinkRemoteGuiPort(l.remoteGuiPort),
        });
    }
    return out;
}

export interface LanIntroductionApplyResult {
    added: number;
    updated: number;
    removed: number;
    skipped: number;
    changed: boolean;
    matchedFromIds: string[];
}

/**
 * 应用引入清单（参考 Syncthing Introducer / SkipIntroductionRemovals / IntroducedBy）：
 * - 校验并规范化清单条目，拒绝无效/自引入条目，并跳过不受信任设备条目（参考 Syncthing 932b4ce9b）；
 * - 对 introducer 连接方式名下已引入链路按 introducedFromId 更新，缺失时新增（role=server、port 留空避免服务器地址自动刷新）；
 * - 清单中不再出现且未设置 skipIntroductionRemovals 的旧自动引入链路被移除；与手动已有链路同配对/同令牌/同端点时跳过新增避免重复。
 */
export function applyLanLinkIntroductions(
    store: LanLinksStore,
    introducerId: string,
    rawIntroductions: unknown,
    now = Date.now(),
): LanIntroductionApplyResult {
    const result: LanIntroductionApplyResult = {added: 0, updated: 0, removed: 0, skipped: 0, changed: false, matchedFromIds: []};
    const introducer = store.links.find(l => l.id === introducerId);
    if (!introducer || introducer.introducer !== true || introducer.untrusted === true) return result;
    if (!Array.isArray(rawIntroductions)) return result;
    const normalizedSelfUrl = normalizeIntroducerUrl(introducer.url);
    const incoming = new Map<string, Required<Pick<LanLinkIntroduction, "id" | "url" | "token">> & LanLinkIntroduction>();
    for (const raw of rawIntroductions) {
        if (!raw || typeof raw !== "object") { result.skipped++; continue; }
        const src = raw as any;
        const id = normalizeLanLinkRefId(src.id);
        const url = normalizeIntroducerUrl(src.url);
        const token = String(src.token || "").trim();
        if (!id || !url || !token || token.length > 256) { result.skipped++; continue; }
        if (src.untrusted === true) { result.skipped++; continue; }
        if (id === introducer.id || token === introducer.token || (introducer.pairId && String(src.pairId || "").trim() === introducer.pairId)
            || (normalizedSelfUrl && url === normalizedSelfUrl)) {
            result.skipped++;
            continue;
        }
        incoming.set(id, {
            id,
            name: String(src.name || "").trim().slice(0, 100) || `引入电脑 · ${stripScheme(url)}`,
            url,
            token,
            pairId: String(src.pairId || "").trim() || undefined,
            group: normalizeLanGroupName(src.group),
            compression: normalizeLanCompression(src.compression),
            allowedNetworks: normalizeLanLinkAllowedNetworks(src.allowedNetworks),
            autoAcceptFolders: src.autoAcceptFolders === true ? true : undefined,
            ignoredFolders: normalizeLanLinkIgnoredFolders(src.ignoredFolders),
            maxSendKbps: normalizeLanLinkRateLimit(src.maxSendKbps),
            maxRecvKbps: normalizeLanLinkRateLimit(src.maxRecvKbps),
            maxRequestKiB: normalizeLanLinkRequestLimitKiB(src.maxRequestKiB),
            remoteGuiPort: normalizeLanLinkRemoteGuiPort(src.remoteGuiPort),
        });
    }
    const existingIntroduced = store.links.filter(l => l.introducedBy === introducerId);
    const looksLikeSameEndpoint = (l: LanLink, inc: LanLinkIntroduction): boolean => {
        if (inc.pairId && l.pairId && l.pairId === inc.pairId) return true;
        if (l.token && l.token === inc.token) return true;
        return peerEndpointKey(l.url) === peerEndpointKey(inc.url);
    };
    for (const inc of incoming.values()) {
        result.matchedFromIds.push(inc.id);
        const existing = existingIntroduced.find(l => l.introducedFromId === inc.id);
        if (existing) {
            const before = JSON.stringify([existing.name, existing.url, existing.token, existing.pairId, existing.group, existing.compression,
                existing.allowedNetworks, existing.autoAcceptFolders, existing.ignoredFolders, existing.untrusted,
                existing.maxSendKbps, existing.maxRecvKbps, existing.maxRequestKiB, existing.remoteGuiPort]);
            const endpointChanged = existing.url !== inc.url || existing.token !== inc.token || existing.pairId !== (inc.pairId || pairIdOf(inc.token));
            existing.role = "server";
            existing.name = inc.name || existing.name;
            existing.autoName = false;
            existing.url = inc.url;
            existing.token = inc.token;
            existing.pairId = inc.pairId || pairIdOf(inc.token);
            existing.port = undefined;
            existing.group = inc.group;
            existing.compression = inc.compression;
            existing.allowedNetworks = inc.allowedNetworks;
            existing.autoAcceptFolders = existing.untrusted === true ? undefined : inc.autoAcceptFolders;
            existing.ignoredFolders = inc.ignoredFolders;
            existing.maxSendKbps = inc.maxSendKbps;
            existing.maxRecvKbps = inc.maxRecvKbps;
            existing.maxRequestKiB = inc.maxRequestKiB;
            existing.remoteGuiPort = inc.remoteGuiPort;
            existing.introducer = undefined;
            existing.skipIntroductionRemovals = undefined;
            existing.introducedBy = introducerId;
            existing.introducedFromId = inc.id;
            if (endpointChanged) existing.lastOkAt = undefined;
            const after = JSON.stringify([existing.name, existing.url, existing.token, existing.pairId, existing.group, existing.compression,
                existing.allowedNetworks, existing.autoAcceptFolders, existing.ignoredFolders, existing.untrusted,
                existing.maxSendKbps, existing.maxRecvKbps, existing.maxRequestKiB, existing.remoteGuiPort]);
            if (before !== after) { result.updated++; result.changed = true; }
            continue;
        }
        const duplicate = store.links.find(l => l.id !== introducerId && looksLikeSameEndpoint(l, inc));
        if (duplicate) { result.skipped++; continue; }
        let newId = `intro-${linkFnvHash(`${introducerId}:${inc.id}`)}`;
        let suffix = 2;
        while (store.links.some(l => l.id === newId)) newId = `intro-${linkFnvHash(`${introducerId}:${inc.id}`)}-${suffix++}`;
        const introducedLink: LanLink = {
            id: newId,
            pairId: inc.pairId || pairIdOf(inc.token),
            role: "server",
            name: inc.name || `引入电脑 · ${stripScheme(inc.url)}`,
            autoName: false,
            url: inc.url,
            token: inc.token,
            port: undefined,
            group: inc.group,
            maxSendKbps: inc.maxSendKbps,
            maxRecvKbps: inc.maxRecvKbps,
            maxRequestKiB: inc.maxRequestKiB,
            remoteGuiPort: inc.remoteGuiPort,
            compression: inc.compression,
            allowedNetworks: inc.allowedNetworks,
            ...(inc.autoAcceptFolders === true ? {autoAcceptFolders: true} : {}),
            ignoredFolders: inc.ignoredFolders,
            introducedBy: introducerId,
            introducedFromId: inc.id,
            createdAt: now,
        };
        store.links.push(introducedLink);
        result.added++;
        result.changed = true;
    }
    const keepIds = new Set(result.matchedFromIds);
    const removeIds: string[] = [];
    for (const l of store.links) {
        if (l.introducedBy !== introducerId) continue;
        if (l.introducedFromId && keepIds.has(l.introducedFromId)) continue;
        if (introducer.skipIntroductionRemovals === true) { result.skipped++; continue; }
        removeIds.push(l.id);
    }
    if (removeIds.length) {
        const removeSet = new Set(removeIds);
        store.links = store.links.filter(l => !removeSet.has(l.id));
        result.removed += removeIds.length;
        result.changed = true;
        if (!store.links.find(l => l.id === store.activeId)) store.activeId = store.links[0]?.id || "";
    }
    return result;
}

function matchedLanLinksForIncoming(config: any, pairId: string, token?: string): LanLink[] {
    const store = parseLanLinks(config?.lanLinks);
    if (!store.links.length) return [];
    const pid = String(pairId || "").trim();
    let matched = pid ? store.links.filter(l => !!l.pairId && l.pairId === pid) : [];
    if (!matched.length) {
        const tok = String(token || "").trim();
        if (tok) matched = store.links.filter(l => !!l.token && l.token === tok);
    }
    return matched;
}

/** 入站未知共享目录的处理动作（参考 Syncthing DeviceConfiguration.AutoAcceptFolders / IgnoredFolders）：ignore 优先于 auto-accept。 */
export function lanIncomingUnknownFolderAction(config: any, pairId: string, token: string | undefined, rootId: string): "auto-accept" | "ignore" | "pending" {
    const rid = String(rootId || "").trim();
    if (!rid) return "pending";
    const matched = matchedLanLinksForIncoming(config, pairId, token);
    for (const link of matched) {
        const ignored = normalizeLanLinkIgnoredFolders(link.ignoredFolders);
        if (ignored && ignored.includes(rid)) return "ignore";
    }
    for (const link of matched) {
        if (link.autoAcceptFolders === true && link.untrusted !== true) return "auto-accept";
    }
    return "pending";
}

/** 设备级自动接受共享目录：用 rootId 生成安全目录段（过滤非法字符并附稳定哈希防碰撞）。 */
export function lanAutoAcceptFolderSegment(rootId: string): string {
    const raw = String(rootId || "").trim();
    const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(0, 64) || "root";
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${cleaned}-${(hash >>> 0).toString(36)}`;
}

export interface LanUntrustedTaskInput extends LanTaskAddressInput {
    id?: string;
    name?: string;
    direction?: string;
    folderEncryptionPassword?: string;
    receiveEncrypted?: boolean;
}

/**
 * 不受信任设备（参考 Syncthing DeviceConfiguration.Untrusted）下允许的任务：
 * - 本端为「接收端加密目录」（FolderTypeReceiveEncrypted）：只接收受信任端推送的密文；
 * - 或本端为受信任端「加密发送」：仅推送方向且已填写加密密码（folderEncryptionPassword，对应 FolderDevice.EncryptionPassword）。
 */
export function lanTaskAllowedForUntrustedLink(task: LanUntrustedTaskInput | null | undefined): boolean {
    if (!task) return false;
    if (task.receiveEncrypted === true) return true;
    return task.direction === "push" && !!String(task.folderEncryptionPassword || "").trim();
}

/** 找出任务命中的不受信任设备连接方式（含同 pairId 配对组）。 */
export function untrustedLanLinkForTask(config: any, task: LanUntrustedTaskInput): LanLink | undefined {
    return matchingLanLinksForTask(config, task, true).find(l => l.untrusted === true);
}

/** 任务未满足不受信任设备约束时返回中文错误说明；满足或未命中不受信任设备返回空串。 */
export function lanUntrustedLinkConflictForTask(config: any, task: LanUntrustedTaskInput): string {
    const link = untrustedLanLinkForTask(config, task);
    if (!link || lanTaskAllowedForUntrustedLink(task)) return "";
    const linkName = link.name || link.id;
    const taskName = task.name || task.id || "(未命名任务)";
    return `连接方式「${linkName}」已标记为不受信任设备（参考 Syncthing DeviceConfiguration.Untrusted）：任务「${taskName}」必须勾选「接收端加密目录」，或填写加密密码并选择「仅推送」`;
}

/**
 * 批量检查任务与指定连接方式列表的冲突（供连接方式对话框保存前校验）：
 * 返回不满足不受信任设备约束的任务与对应链路名。
 */
export function lanUntrustedLinkViolations(
    config: any,
    store: LanLinksStore,
    tasks: LanUntrustedTaskInput[],
): Array<{taskId: string; taskName: string; linkName: string}> {
    if (!Array.isArray(tasks) || tasks.length === 0) return [];
    const tmpConfig = {...(config || {}), lanLinks: JSON.stringify({activeId: store.activeId, links: store.links})};
    const out: Array<{taskId: string; taskName: string; linkName: string}> = [];
    for (const task of tasks) {
        const link = untrustedLanLinkForTask(tmpConfig, task);
        if (!link || lanTaskAllowedForUntrustedLink(task)) continue;
        out.push({
            taskId: String(task.id || ""),
            taskName: String(task.name || task.id || "(未命名任务)"),
            linkName: String(link.name || link.id),
        });
    }
    return out;
}

/**
 * 任务命中的连接方式（设备）级限速（参考 Syncthing DeviceConfiguration.MaxSendKbps/MaxRecvKbps）：
 * 同设备多条配对链路取最严格的限制；未配置/0 返回 0（不限）。
 */
export function resolveLanLinkRateLimitForTask(config: any, task: LanTaskAddressInput, kind: "send" | "recv"): number {
    if (!config) return 0;
    let limit = 0;
    for (const link of matchingLanLinksForTask(config, task, true)) {
        const raw = kind === "send" ? link.maxSendKbps : link.maxRecvKbps;
        const v = normalizeLanLinkRateLimit(raw);
        if (v && (!limit || v < limit)) limit = v;
    }
    return limit;
}

/** 把设备级限速与任务/全局限速叠加：两者都有时取更严格的（正数）；任一为 0 视为该层不限。 */
export function minLanRateLimit(a: number, b: number): number {
    const aa = Math.max(0, Math.floor(Number(a) || 0));
    const bb = Math.max(0, Math.floor(Number(b) || 0));
    if (aa > 0 && bb > 0) return Math.min(aa, bb);
    return aa > 0 ? aa : bb;
}

/** 保存链路配置(同时回写旧字段并落盘) */
export async function saveLanLinks(plugin: any, store: LanLinksStore): Promise<void> {
    applyLinksToConfig(plugin.config, store);
    const {saveConfig} = await import("./config");
    await saveConfig(plugin, plugin.config);
}

/** 本机可被对端访问的 IPv4(排除回环/虚拟网卡),用于给 server 链路候选地址 */
let ipCache: {at: number; list: string[]} | null = null;

export function localLanIPv4(fresh = false): string[] {
    const now = Date.now();
    if (!fresh && ipCache && now - ipCache.at < 5000) return ipCache.list;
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

/**
 * 0.6.653 自检（参考 Syncthing DeviceConfiguration.RemoteGUIPort / Syncthing Android 5eefac14）：
 * 连接方式对端网页互传端口的规范化、URL 构造、持久化往返与引入者清单传递。
 */
export function lanSyncRemoteGui0653ForTest(): any {
    const checks: Array<{name: string; pass: boolean; detail?: string}> = [];
    const record = (name: string, pass: boolean, detail = ""): void => {
        checks.push({name, pass: !!pass, ...(detail ? {detail} : {})});
    };
    try {
        record("normalize_remote_gui_port", (() => {
            return normalizeLanLinkRemoteGuiPort("39199") === 39199
                && normalizeLanLinkRemoteGuiPort(" 8080 ") === 8080
                && normalizeLanLinkRemoteGuiPort(12.9) === 12
                && normalizeLanLinkRemoteGuiPort(70000) === 65535
                && normalizeLanLinkRemoteGuiPort(0) === undefined
                && normalizeLanLinkRemoteGuiPort(-1) === undefined
                && normalizeLanLinkRemoteGuiPort("abc") === undefined
                && normalizeLanLinkRemoteGuiPort("") === undefined
                && normalizeLanLinkRemoteGuiPort(undefined) === undefined;
        })(), "端口 1~65535 取整限幅，空/0/负数/非法回退未设置");
        record("build_remote_gui_url", (() => {
            const cases = {
                bareHost: buildLanLinkRemoteGuiUrl({url: "192.168.1.5:39199", remoteGuiPort: 39200}),
                httpPath: buildLanLinkRemoteGuiUrl({url: "http://192.168.1.5:39199/some/path?x=1", remoteGuiPort: 39201}),
                httpsPort: buildLanLinkRemoteGuiUrl({url: "https://example.com:8443", remoteGuiPort: 443}),
                ipv6: buildLanLinkRemoteGuiUrl({url: "http://[fe80::1]:39199", remoteGuiPort: 39202}),
                noUrl: buildLanLinkRemoteGuiUrl({url: "", remoteGuiPort: 39199}),
                noPort: buildLanLinkRemoteGuiUrl({url: "http://host:39199", remoteGuiPort: 0}),
                badScheme: buildLanLinkRemoteGuiUrl({url: "ftp://host", remoteGuiPort: 21}),
            };
            return cases.bareHost === "http://192.168.1.5:39200/"
                && cases.httpPath === "http://192.168.1.5:39201/"
                && cases.httpsPort === "https://example.com:443/"
                && cases.ipv6 === "http://[fe80::1]:39202/"
                && cases.noUrl === "" && cases.noPort === "" && cases.badScheme === "";
        })(), "按连接方式 URL 主机与 remoteGuiPort 构造 http/https 网页互传根地址，缺失/非法返回空串");
        record("parse_serialize_add_link_roundtrip", (() => {
            const store = parseLanLinks(JSON.stringify({
                activeId: "l1",
                links: [
                    {id: "l1", pairId: "p1", role: "server", name: "电脑", url: "http://192.168.1.5:39199", token: "tok-0653-one", remoteGuiPort: "39201"},
                    {id: "l2", pairId: "p2", role: "agent", name: "手机", url: "http://192.168.1.6:39199", token: "tok-0653-two", remoteGuiPort: 0},
                ],
            }));
            const serialized = serializeLanLinks(store);
            const reparsed = parseLanLinks(serialized);
            const addedStore: LanLinksStore = {activeId: "", links: []};
            const a = addLink(addedStore, "agent", {url: "192.168.1.7:39199", token: "tok-0653-add", remoteGuiPort: 39300});
            const b = addLink(addedStore, "agent", {url: "192.168.1.8:39199", token: "tok-0653-bad", remoteGuiPort: "abc" as any});
            return store.links[0]?.remoteGuiPort === 39201 && store.links[1]?.remoteGuiPort === undefined
                && serialized.includes("\"remoteGuiPort\":39201") && reparsed.links[0]?.remoteGuiPort === 39201
                && a.remoteGuiPort === 39300 && b.remoteGuiPort === undefined;
        })(), "配置解析、序列化与 addLink 均保留/规范化 remoteGuiPort，空值不落冗余字段");
        record("introduction_carries_remote_gui_port", (() => {
            const hostStore: LanLinksStore = {activeId: "", links: []};
            const host = addLink(hostStore, "server", {
                name: "引入者电脑", url: "http://192.168.1.9:39199", token: "tok-0653-host", introducer: true,
            });
            addLink(hostStore, "server", {
                name: "被介绍电脑", url: "http://192.168.1.10:39199", token: "tok-0653-host-target", remoteGuiPort: 39199,
            });
            const intros = lanIntroductionsForLink({lanLinks: serializeLanLinks(hostStore)}, host.id);
            const destStore: LanLinksStore = {activeId: "", links: []};
            const introducer = addLink(destStore, "agent", {
                name: "引入者", url: "http://192.168.1.20:39199", token: "tok-0653-peer",
            });
            introducer.introducer = true;
            const applied = applyLanLinkIntroductions(destStore, introducer.id, intros);
            const introLink = destStore.links.find(l => l.introducedBy === introducer.id);
            return intros.length === 1 && intros[0].remoteGuiPort === 39199
                && applied.added === 1 && introLink?.remoteGuiPort === 39199;
        })(), "引入者导出/应用清单携带 remoteGuiPort，自动引入链路保留对端网页互传端口");
    } catch (e: any) {
        record("remote_gui_port_test_exception", false, String(e?.stack || e));
    }
    return {checks, ok: checks.every(c => c.pass)};
}