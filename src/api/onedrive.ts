// OneDrive 网盘接入(微软 Graph API + 设备码授权)。
//
// 架构对齐 api/baidu-pan.ts:
//   - 配置与令牌存插件数据(STORAGE_OD_CONFIG),令牌自动刷新(expiresAt 前 60s / 401 兜底)
//   - 授权:OAuth2 设备码流(无需回调地址;用户在任意设备打开 microsoft.com/devicelogin 输码)
//     需要用户自己的 Azure 应用(Entra 管理中心注册,类型选"个人",重定向 URI 留空,
//     API 权限勾 Files.ReadWrite.All + User.Read + offline_access,并把
//     「允许公共客户端流」设为是)—— 插件无法替用户注册应用,client_id 由用户填入
//     兼容 easy-sync:rootMode=appfolder 时走 /me/drive/special/approot +
//     Files.ReadWrite.AppFolder(只需 Apps/EasySync 子树的权限)
//   - API:Graph v1.0 /me/drive(个人与企业版 OneDrive 通用)
//   - 传输:httpRequest 共享层。Graph 与登录端点都允许 CORS 且 Authorization 是可设头,
//     所以不 forceProxy:直连优先(下载可跟随 CDN 重定向,不受代理 32MB 响应上限约束),
//     直连失败(CORS/网络)回退内核代理(此时上传经代理流式转发,见 http.ts)
//   - 路径:onedrive:///<云端路径> 虚拟路径(见 utils/onedrive-path.ts)
import {DirEntry} from "../types";
import {isOneDrivePath, oneDriveChildVPath, oneDrivePathBody, OD_PREFIX} from "../utils/onedrive-path";
import {basename, dirname} from "../utils/path";
import {httpRequest} from "./http";
import {nodeDownloadToFile} from "./http-download";
import {odBrowserDownloadResumable, OD_BROWSER_CACHE_UNAVAILABLE} from "./onedrive-browser-resume";
import {getNativeRequire} from "../utils/native-require";
import {decodeBase64} from "../utils/base64";
import {STORAGE_OD_CONFIG} from "../constants";

export const GRAPH = "https://graph.microsoft.com/v1.0";

// base64 → bytes:桌面端优先用 Node Buffer(原生解码,内存走外部堆)。
// 不使用 atob:渲染进程对它处理 10MB+ 字符串时会整个进程退出(260817 实测),
// 移动端/无 Buffer 时走纯 JS 查表解码。
export function odBase64ToBytes(b64: string): Uint8Array {
    try {
        const B = (globalThis as any).Buffer || getNativeRequire()?.("buffer")?.Buffer;
        if (B?.from) {
            const buf = B.from(b64, "base64");
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
    } catch {
        // 回退纯 JS
    }
    return decodeBase64(b64);
}
// 设备码授权默认 scope:offline_access(拿 refresh_token)+ 文件读写 + 基本信息
export const OD_SCOPE = "offline_access files.readwrite.all user.read";
// 应用目录(AppFolder)模式:只能读写 OneDrive「应用/EasySync」这一棵子树,
// 对应 easy-sync / OneDrive 官方客户端的最小权限授权。
export const OD_SCOPE_APP = "offline_access Files.ReadWrite.AppFolder Files.Read User.Read";

export type OdRootMode = "drive" | "appfolder";

export interface OneDriveConfig {
    clientId: string;
    authority: string;   // common | consumers | organizations(默认 common,个人+组织均可登录)
    accessToken: string;
    refreshToken: string;
    expiresAt: number;   // access token 过期时间(ms)
    account?: string;    // 登录账号(授权成功后回填,仅展示用)
    rootMode?: OdRootMode; // drive=整个 OneDrive(默认);appfolder=应用目录(兼容 easy-sync)
}

const DEFAULT_OD_CONFIG: OneDriveConfig = {
    clientId: "",
    authority: "common",
    accessToken: "",
    refreshToken: "",
    expiresAt: 0,
    rootMode: "drive",
};

let odConfig: OneDriveConfig = {...DEFAULT_OD_CONFIG};
let odSaver: ((data: string) => Promise<void>) | null = null;

export async function initOneDriveStore(
    plugin: {loadData(key: string): Promise<any>; saveData(key: string, data: any): Promise<void>},
): Promise<void> {
    odSaver = (data: string) => plugin.saveData(STORAGE_OD_CONFIG, data);
    odConfig = {...DEFAULT_OD_CONFIG};
    try {
        const raw = await plugin.loadData(STORAGE_OD_CONFIG);
        if (raw) {
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            odConfig = {...DEFAULT_OD_CONFIG, ...parsed};
        }
    } catch (e) {
        console.error("[siyuan-file-editor] 加载 OneDrive 配置失败:", e);
    }
}

export function saveOneDriveConfig(next: Partial<OneDriveConfig>): Promise<void> {
    const prevMode = odRootMode();
    const prevClientId = odConfig.clientId;
    odConfig = {...odConfig, ...next};
    // 根模式切换后同一路径可能指向不同 driveItem,列目录/ID 缓存必须整体失效
    if (odRootMode() !== prevMode) clearOneDriveListCache();
    // 换 client_id 或拿到新令牌 = 用户已经重新授权,失效标记必须清掉
    if ((next.clientId !== undefined && next.clientId !== prevClientId) || next.refreshToken || next.accessToken) {
        clearOdAuthIssue();
    }
    return odSaver ? odSaver(JSON.stringify(odConfig)) : Promise.resolve();
}

export function getOneDriveConfig(): OneDriveConfig {
    return odConfig;
}

// 当前存储根:整个 OneDrive(需 Files.ReadWrite.All)或应用目录(Apps/EasySync)
export function odRootMode(): OdRootMode {
    return odConfig.rootMode === "appfolder" ? "appfolder" : "drive";
}

// scope 必须随根模式切换:应用目录用 AppFolder,全盘用 ReadWrite.All。
// 刷新令牌时如果 scope 超出当初授权范围,微软会直接 invalid_grant。
export function odScope(): string {
    return odRootMode() === "appfolder" ? OD_SCOPE_APP : OD_SCOPE;
}

// 是否具备可用凭据(有 refresh token 或未过期的 access token)
export function isOneDriveConfigured(): boolean {
    return !!(odConfig.clientId && (odConfig.refreshToken || (odConfig.accessToken && odConfig.expiresAt > Date.now())));
}

// ==== 授权失效状态 ====
//
// refresh token 被微软拒绝(过期/被撤销/密码变更/scope 不匹配)时 access token 再也换不出来,
// 之后每个请求都会 401。这里把"授权已失效"记下来:
//   - 自动同步/实时同步先停掉,避免每分钟对着 Graph 打一轮必败请求;
//   - 侧边栏与对话框直接提示"重新授权",而不是让用户看到一堆 401;
//   - 重新授权成功(或换了 client_id)后自动清除,同步继续。
// 状态同时写 localStorage:思源每个窗口是独立 JS 上下文,任意窗口失败其他窗口也要看到。

export type OdAuthIssueKind = "reauth" | "client" | "unknown";

export interface OdAuthIssue {
    kind: OdAuthIssueKind;
    message: string;
    at: number;
}

export const OD_AUTH_ISSUE_KEY = "syfe-od-auth-issue";
export const OD_AUTH_ISSUE_EVENT = "syfe-od-auth-issue-change";

let odAuthIssue: OdAuthIssue | null = null;
let odAuthLoaded = false;

function readStoredAuthIssue(): OdAuthIssue | null {
    try {
        const raw = localStorage.getItem(OD_AUTH_ISSUE_KEY);
        if (!raw) return null;
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object" || !data.message) return null;
        return {
            kind: data.kind === "client" ? "client" : data.kind === "unknown" ? "unknown" : "reauth",
            message: String(data.message),
            at: Number(data.at) || 0,
        };
    } catch {
        return null;
    }
}

export function getOdAuthIssue(): OdAuthIssue | null {
    if (!odAuthLoaded) {
        odAuthLoaded = true;
        odAuthIssue = readStoredAuthIssue();
    }
    return odAuthIssue;
}

/** 授权是否已失效(失效时同步应暂停,直到重新授权) */
export function odAuthNeedsReauth(): boolean {
    const issue = getOdAuthIssue();
    return !!issue && issue.kind !== "unknown";
}

function publishAuthIssue(issue: OdAuthIssue | null): void {
    odAuthIssue = issue;
    odAuthLoaded = true;
    try {
        if (issue) localStorage.setItem(OD_AUTH_ISSUE_KEY, JSON.stringify(issue));
        else localStorage.removeItem(OD_AUTH_ISSUE_KEY);
    } catch {
        // localStorage 不可用:至少本窗口内存里是准的
    }
    try {
        window.dispatchEvent(new CustomEvent(OD_AUTH_ISSUE_EVENT, {detail: issue}));
    } catch {
        // 非浏览器环境忽略
    }
}

export function clearOdAuthIssue(): void {
    // 本窗口可能还没读过 localStorage;只要任一来源还有失效标记就清掉,
    // 否则另一个窗口写入的标记会在本窗口重新授权后残留。
    if (!getOdAuthIssue() && !readStoredAuthIssue()) return;
    publishAuthIssue(null);
}

/** 其他窗口改过授权状态后重读(本窗口自己写入时内存里已经是最新的) */
export function reloadOdAuthIssue(): OdAuthIssue | null {
    odAuthLoaded = true;
    odAuthIssue = readStoredAuthIssue();
    return odAuthIssue;
}

function setOdAuthIssue(issue: OdAuthIssue): void {
    const prev = getOdAuthIssue();
    // 同一种故障重复刷新不反复冒泡,避免每次自动同步都弹一次提示
    if (prev && prev.kind === issue.kind && prev.message === issue.message) return;
    publishAuthIssue(issue);
}

// 只把"凭据本身有问题"的错误算作授权失效;网络/服务端 5xx 不能误判,
// 否则一次断网就会把自动同步停到用户重新授权为止。
// code 优先:tokenErrorText 会把 invalid_grant 翻成中文,光靠文案匹配会漏掉。
function authIssueOfError(message: string, code?: string): OdAuthIssue | null {
    const text = `${code || ""} ${String(message || "")}`;
    if (/invalid_client|unauthorized_client|AADSTS700016/i.test(text)) {
        return {kind: "client", message: "应用(客户端) ID 无效或与授权不匹配,请检查 OneDrive 设置里的 Client ID", at: Date.now()};
    }
    if (/invalid_grant|invalid_scope|interaction_required|consent_required|authorization_expired|AADSTS\d+/i.test(text)) {
        const scopeHint = /invalid_scope/i.test(text)
            ? "当前「存储根」与授权时的 scope 不一致(整个 OneDrive ↔ 应用目录需要分别授权)。"
            : "";
        return {
            kind: "reauth",
            message: `OneDrive 授权已失效,请重新授权。${scopeHint}`.trim(),
            at: Date.now(),
        };
    }
    return null;
}

/** 带 code 的令牌错误:错误码要留给授权失效判定,不能只留翻译后的文案 */
function tokenError(json: any): Error {
    const err = new Error(tokenErrorText(json));
    (err as any).code = String(json?.error || "");
    return err;
}

// ==== 设备码授权(OAuth2 device flow)====

export interface OdDeviceAuth {
    deviceCode: string;
    userCode: string;
    verificationUrl: string;
    interval: number;
    expiresAt: number;
}

// 发起设备码授权。tenant 为登录端点租户段(common/consumers/organizations/租户 ID)
export async function odStartDeviceAuth(clientId: string, tenant: string): Promise<OdDeviceAuth> {
    const resp = await httpRequest(
        `https://login.microsoftonline.com/${tenant || "common"}/oauth2/v2.0/devicecode`,
        {
            method: "POST",
            headers: {"Content-Type": "application/x-www-form-urlencoded"},
            body: formEncode({client_id: clientId, scope: odScope()}),
            // 登录端点不接受浏览器跨域换取令牌(AADSTS90023)，移动端必须走内核代理；
            // 桌面端有 Node 集成，httpRequest 会优先走 Node，不受此参数影响。
            forceProxy: true,
        },
    );
    const json = decodeJson(resp, "发起设备码授权");
    if (!json.device_code || !json.user_code) {
        throw new Error(`发起设备码授权失败: ${json.error_description || json.error || "响应缺少 device_code"}`);
    }
    return {
        deviceCode: json.device_code,
        userCode: json.user_code,
        verificationUrl: json.verification_uri || "https://microsoft.com/devicelogin",
        interval: Number(json.interval) || 5,
        expiresAt: Date.now() + (Number(json.expires_in) || 900) * 1000,
    };
}

// 轮询授权结果:pending=继续等;slow=请求过快;done=拿到令牌(已写配置)。
// 致命错误(authorization_expired/access_denied 等)直接抛出。
export async function odPollDeviceAuth(auth: OdDeviceAuth): Promise<"pending" | "slow" | "done"> {
    return await tokenRequest(formEncode({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: odConfig.clientId,
        device_code: auth.deviceCode,
    }), async (json) => {
        if (json.error === "authorization_pending") return "pending";
        if (json.error === "slow_down") return "slow";
        throw tokenError(json);
    }, async (tokens) => {
        await saveOneDriveConfig({
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || odConfig.refreshToken,
            expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
        });
        return "done";
    });
}

function tokenErrorText(json: any): string {
    const code = String(json.error || "");
    if (code === "authorization_expired") return "授权码已过期,请重新发起授权";
    if (code === "access_denied") return "你在微软页面拒绝了授权";
    if (code === "invalid_client") return "应用(client) ID 无效,请检查设置";
    if (code === "invalid_grant") return "OneDrive 授权已失效(刷新令牌被微软拒绝:可能长时间未用、密码变更或被撤销),请重新授权";
    if (code === "invalid_scope") return "当前存储根与授权时的权限范围不一致(整个 OneDrive 与应用目录需分别授权),请重新授权";
    return json.error_description || code || "授权失败";
}

function formEncode(fields: Record<string, string>): string {
    const parts: string[] = [];
    for (const k of Object.keys(fields)) {
        parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(fields[k]));
    }
    return parts.join("&");
}

function decodeJson(resp: {bytes: ArrayBuffer; status: number}, op: string): any {
    const text = new TextDecoder().decode(new Uint8Array(resp.bytes));
    // 204/空响应(DELETE、部分 PATCH)是成功,不是解析失败
    if (!text.trim()) return null;
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`${op}失败:响应不是 JSON(HTTP ${resp.status})`);
    }
}

// 令牌请求通用形:提交表单 → 错误处理 → 成功回调
async function tokenRequest(
    body: string,
    onResult: (json: any) => Promise<"pending" | "slow" | "done">,
    onSuccess: (tokens: any) => Promise<"pending" | "slow" | "done">,
    signal?: AbortSignal,
): Promise<"pending" | "slow" | "done"> {
    const resp = await httpRequest(
        `https://login.microsoftonline.com/${odConfig.authority || "common"}/oauth2/v2.0/token`,
        {
            method: "POST",
            headers: {"Content-Type": "application/x-www-form-urlencoded"},
            body,
            // 设备码轮询/刷新令牌同理：浏览器直连 token 端点会被微软按
            // AADSTS90023 拒绝(Origin 不在 Native/SPA 白名单)，必须走内核代理。
            forceProxy: true,
            signal,
        },
    );
    const json = decodeJson(resp, "令牌请求");
    if (json.error) return await onResult(json);
    return await onSuccess(json);
}

// 用 refresh token 换新 access token;失败抛错(调用方降级为未登录提示)
async function refreshAccessToken(signal?: AbortSignal): Promise<void> {
    if (!odConfig.refreshToken) {
        const msg = "OneDrive 未授权或凭据已失效,请重新授权";
        setOdAuthIssue({kind: "reauth", message: msg, at: Date.now()});
        throw new Error(msg);
    }
    try {
        await tokenRequest(formEncode({
            grant_type: "refresh_token",
            client_id: odConfig.clientId,
            refresh_token: odConfig.refreshToken,
            scope: odScope(),
        }), async (json) => {
            throw tokenError(json);
        }, async (tokens) => {
            await saveOneDriveConfig({
                accessToken: tokens.access_token,
                refreshToken: tokens.refresh_token || odConfig.refreshToken,
                expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
            });
            return "done";
        }, signal);
    } catch (e) {
        const issue = authIssueOfError(String((e as Error)?.message || e), (e as any)?.code);
        if (issue) setOdAuthIssue(issue);
        throw e;
    }
}

// 确保访问令牌可用(过期前 60s 自动刷新)
async function ensureAccessToken(signal?: AbortSignal): Promise<string> {
    if (!odConfig.accessToken || Date.now() > odConfig.expiresAt - 60_000) {
        await refreshAccessToken(signal);
    }
    return odConfig.accessToken;
}

// ==== Graph API 封装 ====

// Graph 错误转可读信息(带 status/code,同步层据此判断 404/410)
function graphError(json: any, op: string, status: number): Error {
    const code = String(json?.error?.code || "");
    const msg = String(json?.error?.message || "");
    let text = `${op}失败: ${msg || code || "HTTP " + status}`;
    if (status === 401) text = `${op}失败:令牌无效或已过期(401)`;
    else if (status === 404) text = `${op}失败:文件或目录不存在(404)`;
    else if (code === "nameAlreadyExists") text = `${op}失败:同名文件或目录已存在`;
    else if (code === "invalidAuthenticationToken") text = `${op}失败:令牌无效,请重新授权`;
    const err = new Error(text);
    (err as any).status = status;
    (err as any).code = code;
    return err;
}

// 绝对 URL(Graph 分页 nextLink / deltaLink)与相对路径统一
function graphUrl(pathOrUrl: string): string {
    return /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : GRAPH + pathOrUrl;
}

// 429/503/504 退避重试(Graph 大目录/高频同步会撞限流;优先尊重 Retry-After)
const RETRYABLE_STATUS = new Set([429, 503, 504]);
function abortedError(): Error {
    const err = new Error("请求已取消");
    err.name = "AbortError";
    return err;
}
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal?.aborted) {
        reject(abortedError());
        return;
    }
    const onAbort = (): void => {
        clearTimeout(timer);
        reject(abortedError());
    };
    const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, {once: true});
});

async function requestWithRetry(
    url: string,
    init: {method: string; headers: Record<string, string>; body: string | Uint8Array | null},
    signal?: AbortSignal,
): Promise<{status: number; json?: any; bytes: ArrayBuffer; headers: Record<string, string>}> {
    let last: {status: number; bytes: ArrayBuffer; headers: Record<string, string>} | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
        const resp = await httpRequest(url, {...init, signal});
        last = resp;
        if (!RETRYABLE_STATUS.has(resp.status)) return resp;
        const retryAfter = Number(resp.headers?.["retry-after"]);
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 30_000)
            : Math.min(1000 * Math.pow(2, attempt), 16_000);
        console.warn(`[siyuan-file-editor] Graph ${resp.status} 限流,${Math.round(delay / 1000)}s 后重试(${attempt + 1}/5): ${url.slice(0, 160)}`);
        if (signal?.aborted) throw new Error("请求已取消");
        await sleep(delay + Math.floor(Math.random() * 250), signal);
        if (signal?.aborted) throw new Error("请求已取消");
    }
    return last!;
}

// Graph 请求(JSON 响应);401 时刷新令牌重试一次,429/5xx 退避
async function odGraph<T = any>(method: string, graphPath: string, body?: string | Uint8Array, contentType?: string, signal?: AbortSignal): Promise<{status: number; json: T | null; bytes: ArrayBuffer}> {
    const doReq = async (token: string) => await requestWithRetry(graphUrl(graphPath), {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(body !== undefined && contentType ? {"Content-Type": contentType} : {}),
        },
        body: body ?? null,
    }, signal);
    let resp = await doReq(await ensureAccessToken(signal));
    if (resp.status === 401) {
        await refreshAccessToken(signal);
        resp = await doReq(await ensureAccessToken(signal));
    }
    if (resp.status >= 400) {
        throw graphError(decodeJson(resp, "Graph 请求"), "Graph 请求", resp.status);
    }
    const json = decodeJson(resp, "Graph 请求");
    return {status: resp.status, json, bytes: resp.bytes};
}

// Graph 请求(二进制响应,如文件下载)
async function odGraphBytes(method: string, graphPath: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const doReq = async (token: string) => await requestWithRetry(graphUrl(graphPath), {
        method,
        headers: {Authorization: `Bearer ${token}`, Accept: "application/json"},
        body: null,
    }, signal);
    let resp = await doReq(await ensureAccessToken(signal));
    if (resp.status === 401) {
        await refreshAccessToken(signal);
        resp = await doReq(await ensureAccessToken(signal));
    }
    if (resp.status >= 400) {
        throw graphError(decodeJson(resp, "Graph 请求"), "Graph 请求", resp.status);
    }
    return resp.bytes;
}

// ==== 路径与条目 ====

// 云端根端点:全盘 /me/drive/root;应用目录 /me/drive/special/approot
function graphRootPath(): string {
    return odRootMode() === "appfolder" ? "/me/drive/special/approot" : "/me/drive/root";
}

// 云端绝对路径 → Graph 路径段:根返回 "/me/drive/root"(或 approot),其他加 ":/path"
function graphItemPath(cloud: string): string {
    const p = cloud.replace(/\/+$/, "");
    if (!p || p === "/") return graphRootPath();
    return graphRootPath() + ":" + encodeGraphPath(p);
}

// 子项集合:根 "/me/drive/root/children"(或 approot/children),子目录 "/me/drive/root:/path:/children"
// (Graph 的 path 形式在路径后必须再补一个冒号,少了就是 404)
function graphChildrenPath(cloud: string): string {
    const p = cloud.replace(/\/+$/, "");
    if (!p || p === "/") return graphRootPath() + "/children";
    return graphItemPath(cloud) + ":/children";
}

// Graph 的 path: 段里 "/" 合法但其他保留字符需编码;逐段 encodeURIComponent,
// 保留分隔符(空格/井号/百分号/中文都能安全进 URL)
function encodeGraphPath(p: string): string {
    return p.split("/").map(seg => encodeURIComponent(seg)).join("/");
}

// 云端路径 → driveItem id(缓存:列目录与按路径查询都回填)
const idCache = new Map<string, string>();

// ==== 目录列表 ====

// 列目录缓存(cloudDir → entries),TTL 与百度一致
const listCache = new Map<string, {ts: number; entries: DirEntry[]}>();
const LIST_TTL = 30 * 1000;

function cloudDirOf(vPath: string): string {
    return oneDrivePathBody(vPath) || "/";
}

export function clearOneDriveListCache(dir?: string): void {
    if (dir) {
        const cloud = cloudDirOf(dir);
        for (const k of Array.from(listCache.keys())) {
            if (k === cloud || k.startsWith(cloud === "/" ? "/" : cloud + "/")) listCache.delete(k);
        }
        // 子树内的 id 缓存一并失效(删除/改名后可能陈旧)
        for (const k of Array.from(idCache.keys())) {
            if (k === cloud || k.startsWith(cloud === "/" ? "/" : cloud + "/")) idCache.delete(k);
        }
    } else {
        listCache.clear();
        idCache.clear();
    }
}

// 云端内容哈希:个人版/商业版可用字段不同,按 quickXorHash → sha256 → sha1 取第一个。
// 本地算的是 SHA-256,两侧各与自己基线里的哈希比较,不要求跨端同算法。
export function odHashOf(fileFacet: any): string | undefined {
    const h = fileFacet?.hashes;
    const qx = String(h?.quickXorHash || "");
    if (qx) return "qx:" + qx;
    const s256 = String(h?.sha256Hash || "");
    if (s256) return "sha256:" + s256.toLowerCase();
    const sha1 = String(h?.sha1Hash || "");
    if (sha1) return "sha1:" + sha1.toLowerCase();
    return undefined;
}

// 列目录(支持 onedrive:// 虚拟路径;分页拉全,条目 path 为子虚拟路径)
export async function odListDir(vPath: string, signal?: AbortSignal): Promise<DirEntry[]> {
    if (!isOneDrivePath(vPath)) throw new Error(`不是 OneDrive 路径: ${vPath}`);
    const cloud = cloudDirOf(vPath);
    const cached = listCache.get(cloud);
    if (cached && Date.now() - cached.ts < LIST_TTL) return cached.entries;

    const vBase = OD_PREFIX + (cloud === "/" ? "" : cloud);
    const entries: DirEntry[] = [];
    let next: string | null = graphChildrenPath(cloud)
        + "?$top=999&$select=id,name,size,folder,file,lastModifiedDateTime";
    let guard = 0;
    while (next && guard++ < 200) {
        const page: any = await odGraph<any>("GET", next, undefined, undefined, signal);
        const json: any = page.json;
        for (const it of (json?.value || []) as any[]) {
            const name = String(it.name || "");
            if (!name) continue;
            const isDir = !!it.folder;
            const childCloud = (cloud === "/" ? "" : cloud) + "/" + name;
            if (it.id) idCache.set(childCloud, String(it.id));
            entries.push({
                name,
                isDir,
                size: Number(it.size) || 0,
                updated: it.lastModifiedDateTime ? new Date(it.lastModifiedDateTime).toISOString() : "",
                hash: odHashOf(it.file),
                path: vBase + "/" + name,
            });
        }
        next = json?.["@odata.nextLink"] || null;
    }
    if (listCache.size > 300) listCache.clear();
    listCache.set(cloud, {ts: Date.now(), entries});
    return entries;
}

// ==== 云端历史版本浏览(递归列文件元数据)====
// Graph 只有单文件版本接口,没有文件夹/驱动器级版本列表;总历史面板先递归
// 列文件(只取元数据),点开单个文件时再按需请求 versions。
export interface OneDriveHistoryFile {
    /** onedrive:/// 虚拟路径,可直接交给云端历史弹窗 */
    path: string;
    /** 云端路径(/ 分隔,不含 onedrive:// 前缀) */
    cloudPath: string;
    name: string;
    size: number;
    /** ISO 时间;"" = 未知 */
    modified: string;
}

export interface OneDriveHistoryFileList {
    files: OneDriveHistoryFile[];
    truncated: boolean;
}

export async function odListHistoryFiles(
    rootPath: string,
    options: {maxFiles?: number; maxDepth?: number} = {},
): Promise<OneDriveHistoryFileList> {
    if (!isOneDrivePath(rootPath)) throw new Error(`不是 OneDrive 路径: ${rootPath}`);
    const cloudRoot = cloudDirOf(rootPath);
    const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? 1200));
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 12));
    const files: OneDriveHistoryFile[] = [];
    const queue: Array<{cloud: string; depth: number}> = [{cloud: cloudRoot, depth: 0}];
    let truncated = false;

    while (queue.length > 0) {
        const current = queue.shift()!;
        let next: string | null = graphChildrenPath(current.cloud)
            + "?$select=name,id,size,folder,file,lastModifiedDateTime&$top=200";
        let guard = 0;
        while (next && guard++ < 100) {
            const page: any = await odGraph<any>("GET", next);
            const json: any = page.json ?? {};
            for (const it of (json?.value || []) as any[]) {
                const name = String(it?.name || "");
                if (!name) continue;
                const childCloud = (current.cloud === "/" ? "" : current.cloud) + "/" + name;
                if (it?.id) idCache.set(childCloud, String(it.id));
                if (it?.folder) {
                    if (current.depth < maxDepth) {
                        queue.push({cloud: childCloud, depth: current.depth + 1});
                    } else {
                        truncated = true;
                    }
                    continue;
                }
                const vBase = OD_PREFIX + (current.cloud === "/" ? "" : current.cloud);
                files.push({
                    path: oneDriveChildVPath(vBase, name),
                    cloudPath: childCloud,
                    name,
                    size: Number(it?.size) || 0,
                    modified: String(it?.lastModifiedDateTime || ""),
                });
                if (files.length >= maxFiles) {
                    truncated = true;
                    files.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
                    return {files, truncated};
                }
            }
            next = json?.["@odata.nextLink"] || null;
        }
    }

    files.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
    return {files, truncated};
}

// ==== 配额(验证凭据用)====

export async function odQuota(): Promise<{quota: number; used: number}> {
    const {json} = await odGraph<any>("GET", "/me/drive?$select=quota");
    const q = json?.quota || {};
    return {quota: Number(q.total) || 0, used: Number(q.used) || 0};
}

// ==== 增量变更(Graph delta)====

// delta 要的字段:文件/文件夹判定、父目录 id(路径迁移)、服务端 mtime、删除标记
const DELTA_SELECT = "id,name,size,file,folder,parentReference,lastModifiedDateTime,deleted";

export interface OdDeltaItem {
    id: string;
    name?: string;
    size?: number;
    file?: any;
    folder?: any;
    deleted?: any;
    parentReference?: {id?: string};
    lastModifiedDateTime?: string;
}

// 目录条目 id(同步根解析用;不存在时抛 404)
export async function odItemId(vPath: string, signal?: AbortSignal): Promise<string> {
    if (!isOneDrivePath(vPath)) throw new Error(`不是 OneDrive 路径: ${vPath}`);
    const cloud = cloudDirOf(vPath);
    const {json} = await odGraph<any>("GET", graphItemPath(cloud) + "?$select=id", undefined, undefined, signal);
    const id = String(json?.id || "");
    if (!id) throw new Error("无法解析 OneDrive 条目 ID");
    return id;
}

// 查询目录的 delta:首次(无 deltaLink)返回该目录下全量条目,末尾给 deltaLink;
// 之后带 deltaLink 只返回变更(含 deleted 墓碑)。分页 nextLink 按服务端原样请求。
export async function odDelta(vPath: string, deltaLink?: string, signal?: AbortSignal): Promise<{items: OdDeltaItem[]; deltaLink: string}> {
    if (!isOneDrivePath(vPath)) throw new Error(`不是 OneDrive 路径: ${vPath}`);
    const cloud = cloudDirOf(vPath);
    // 只信任 Graph 自己的续页/增量链接,避免把令牌发给任意主机
    const trusted = deltaLink && /^https:\/\/graph\.microsoft\.com\//i.test(deltaLink) ? deltaLink : "";
    const initial = graphItemPath(cloud) + (cloud === "/" ? "/delta" : ":/delta")
        + `?$top=999&$select=${DELTA_SELECT}`;
    let next: string | null = trusted || initial;
    const items: OdDeltaItem[] = [];
    let link = "";
    let guard = 0;
    let totalBytes = 0;
    console.log("[od-delta] start", cloud, trusted ? "cursor" : "initial");
    while (next && guard++ < 200) {
        const resp = await odGraph<any>("GET", next, undefined, undefined, signal);
        const json: any = resp.json;
        totalBytes += resp.bytes?.byteLength || 0;
        const count = Array.isArray(json?.value) ? json.value.length : 0;
        console.log("[od-delta] page", guard, "items", count, "bytes", totalBytes, "next", !!json?.["@odata.nextLink"]);
        // 防御:Graph 异常重复返回同一页/超大响应时,不能把渲染进程撑到 OOM。
        if (items.length > 200_000 || totalBytes > 96 * 1024 * 1024) {
            throw new Error(`OneDrive 增量清单异常(已取 ${items.length} 条/${Math.round(totalBytes / 1048576)}MB),已中止`);
        }
        for (const it of (json?.value || []) as OdDeltaItem[]) {
            if (it && it.id) items.push(it);
        }
        link = String(json?.["@odata.deltaLink"] || link || "");
        next = json?.["@odata.nextLink"] || null;
    }
    console.log("[od-delta] done", items.length, "pages", guard, "bytes", totalBytes);
    if (!link) throw new Error("Graph delta 未返回 deltaLink(无法建立增量游标)");
    return {items, deltaLink: link};
}

// ==== 下载 ====

interface OdDownloadMeta {
    /** 用于 If-Range 的强校验值(优先 ETag,其次 Last-Modified) */
    validator?: string;
    /** 完整文件大小;只用来判断临时文件是否已经下完 */
    total?: number;
    updatedAt?: number;
}

interface OdDownloadCache {
    fs: any;
    dir: string;
    partPath: string;
    metaPath: string;
}

// 断点缓存放系统临时目录(不能在插件数据目录:同步 data/storage 时会把 .part 一起上传)。
// key 里带上任务 id/账号/根模式,避免两个任务或换账号后同路径互相覆盖。
function odDownloadCacheFor(cloud: string, scope?: string): OdDownloadCache | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const fs = req("fs");
        const os = req("os");
        const path = req("path");
        const crypto = req("crypto");
        if (!fs?.promises || !os?.tmpdir || !path?.join || !crypto?.createHash) return null;
        const dir = path.join(os.tmpdir(), "siyuan-virtual-tree", "onedrive-download");
        const key = crypto.createHash("sha256")
            .update(`${scope || ""}|${odConfig.account || ""}|${odRootMode()}|${cloud}`)
            .digest("hex");
        return {
            fs,
            dir,
            partPath: path.join(dir, key + ".part"),
            metaPath: path.join(dir, key + ".json"),
        };
    } catch {
        return null;
    }
}

async function odReadDownloadMeta(cache: OdDownloadCache): Promise<OdDownloadMeta | null> {
    try {
        const raw = await cache.fs.promises.readFile(cache.metaPath, "utf8");
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object") return null;
        const total = Number(data.total);
        return {
            validator: typeof data.validator === "string" && data.validator ? data.validator : undefined,
            total: Number.isFinite(total) && total >= 0 ? total : undefined,
            updatedAt: Number(data.updatedAt) || 0,
        };
    } catch {
        return null;
    }
}

async function odWriteDownloadMeta(cache: OdDownloadCache, meta: OdDownloadMeta): Promise<void> {
    await cache.fs.promises.writeFile(cache.metaPath, JSON.stringify(meta), "utf8");
}

async function odDownloadPartSize(cache: OdDownloadCache): Promise<number> {
    try {
        const st = await cache.fs.promises.stat(cache.partPath);
        return st && st.isFile() ? Number(st.size) || 0 : 0;
    } catch {
        return 0;
    }
}

async function odDiscardDownload(cache: OdDownloadCache): Promise<void> {
    try {
        await cache.fs.promises.rm(cache.partPath, {force: true});
    } catch {
        // 临时文件清理失败不影响重下
    }
    try {
        await cache.fs.promises.rm(cache.metaPath, {force: true});
    } catch {
        // 同上
    }
}

async function odFinishDownload(cache: OdDownloadCache): Promise<ArrayBuffer> {
    const buf = await cache.fs.promises.readFile(cache.partPath);
    await odDiscardDownload(cache);
    const out = new Uint8Array(buf.length);
    out.set(buf);
    return out.buffer as ArrayBuffer;
}

// 与移动端分片下载使用同一个错误码:同步引擎看到它就不会推进基线,
// 下一轮会继续使用保留的临时文件/分片。
function odIncompleteDownload(message: string): Error {
    const err = new Error(message);
    (err as any).code = "OD_BROWSER_DOWNLOAD_INCOMPLETE";
    return err;
}

function odParseContentRange(value: string | undefined): {start: number; total?: number} | null {
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(value || ""));
    if (!m) return null;
    const start = Number(m[1]);
    const total = m[3] === "*" ? undefined : Number(m[3]);
    if (!Number.isFinite(start) || start < 0) return null;
    if (total !== undefined && (!Number.isFinite(total) || total < 0)) return null;
    return {start, total};
}

function odDownloadTotal(status: number, headers: Record<string, string>, meta: OdDownloadMeta | null): number | undefined {
    if (status === 206) {
        const cr = odParseContentRange(headers["content-range"]);
        if (cr?.total !== undefined) return cr.total;
        return meta?.total;
    }
    const length = Number(headers["content-length"]);
    return Number.isFinite(length) && length >= 0 ? length : undefined;
}

function odDownloadValidator(headers: Record<string, string>): string | undefined {
    const etag = String(headers.etag || "").trim();
    if (etag) return etag;
    const lastModified = String(headers["last-modified"] || "").trim();
    return lastModified || undefined;
}

// 桌面端:流式写临时文件 + Range/If-Range 续传。
// 进程退出时未完成的 .part 会留在系统临时目录,下一次同步从已有字节继续;
// 云端文件变化(If-Range 不匹配)时服务端返回 200,自动从头覆盖,避免拼出坏文件。
async function odDownloadResumable(cloud: string, cache: OdDownloadCache, signal?: AbortSignal): Promise<ArrayBuffer> {
    await cache.fs.promises.mkdir(cache.dir, {recursive: true});
    let meta = await odReadDownloadMeta(cache);
    let size = await odDownloadPartSize(cache);

    // 已经完整落盘但还没来得及返回给同步引擎(上次退出在最后一步):直接读回
    if (meta?.total !== undefined && size > meta.total) {
        await odDiscardDownload(cache);
        meta = null;
        size = 0;
    } else if (meta?.total !== undefined && size === meta.total) {
        if (meta.validator || meta.total === 0) {
            return await odFinishDownload(cache);
        }
        await odDiscardDownload(cache);
        meta = null;
        size = 0;
    }

    // 没有校验值就无法安全判断"旧前半段"是否仍属于当前云端版本,宁可重下
    if (size > 0 && (!meta || !meta.validator || meta.total === undefined)) {
        await odDiscardDownload(cache);
        meta = null;
        size = 0;
    }

    let offset = size;

    for (let attempt = 0; attempt < 6; attempt++) {
        if (signal?.aborted) throw new Error("请求已取消");
        const token = await ensureAccessToken(signal);
        const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
        };
        if (offset > 0 && meta?.validator) {
            headers.Range = `bytes=${offset}-`;
            headers["If-Range"] = meta.validator;
        }
        const res = await nodeDownloadToFile(graphUrl(graphItemPath(cloud) + ":/content"), {
            headers,
            filePath: cache.partPath,
            append: offset > 0,
            // 响应头一到就把总大小/ETag 落盘:进程在这之后退出,.part 仍然可续传。
            // 200 表示从头覆盖,先把旧半段清空,避免旧前缀和新内容拼在一起。
            onResponse: async (status, responseHeaders) => {
                if (status !== 200 && status !== 206) return;
                if (status === 200 && offset > 0) {
                    await cache.fs.promises.writeFile(cache.partPath, "");
                }
                const total = odDownloadTotal(status, responseHeaders, meta);
                const nextMeta: OdDownloadMeta = {
                    validator: odDownloadValidator(responseHeaders) || meta?.validator,
                    total: total !== undefined ? total : 0,
                    updatedAt: Date.now(),
                };
                await odWriteDownloadMeta(cache, nextMeta);
                meta = nextMeta;
            },
        });

        if (res.status === 401) {
            // 令牌失效:刷新后从同一 offset 继续,不丢已下载字节
            await refreshAccessToken(signal);
            continue;
        }
        if (res.status === 416) {
            // 本地 offset 已经超过云端文件大小(云端变小):丢掉旧缓存重下
            console.warn("[siyuan-file-editor] OneDrive 续传区间无效,重新下载:", cloud);
            await odDiscardDownload(cache);
            meta = null;
            offset = 0;
            continue;
        }
        if (RETRYABLE_STATUS.has(res.status)) {
            const retryAfter = Number(res.headers?.["retry-after"]);
            const delay = Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(retryAfter * 1000, 30_000)
                : Math.min(1000 * Math.pow(2, attempt), 16_000);
            console.warn(`[siyuan-file-editor] OneDrive 下载 ${res.status} 限流,${Math.round(delay / 1000)}s 后重试(${attempt + 1}/6)`);
            await sleep(delay + Math.floor(Math.random() * 250), signal);
            continue;
        }
        if (res.status >= 400) {
            let body: any = null;
            try {
                body = res.bodyText ? JSON.parse(res.bodyText) : null;
            } catch {
                body = {error: {message: res.bodyText.slice(0, 200)}};
            }
            throw graphError(body, "下载", res.status);
        }

        const cr = odParseContentRange(res.headers["content-range"]);
        // 206 的起点必须等于本地已有字节;不一致说明服务端返回了错误区间
        if (res.status === 206 && (!cr || cr.start !== offset)) {
            console.warn("[siyuan-file-editor] OneDrive 续传响应区间不匹配,重新下载:", cloud, `${cr?.start} != ${offset}`);
            await odDiscardDownload(cache);
            meta = null;
            offset = 0;
            continue;
        }
        // 续传时云端总大小变化 = 文件已被替换,旧前半段作废
        if (offset > 0 && res.status === 206 && meta?.total !== undefined
            && cr?.total !== undefined && meta.total !== cr.total) {
            console.warn("[siyuan-file-editor] OneDrive 云端文件大小变化,重新下载:", cloud, `${meta.total} -> ${cr.total}`);
            await odDiscardDownload(cache);
            meta = null;
            offset = 0;
            continue;
        }
        if (offset > 0 && res.status === 200) {
            console.warn("[siyuan-file-editor] OneDrive 云端文件已变化或不支持 Range,从头下载:", cloud);
        }

        const total = odDownloadTotal(res.status, res.headers, meta);
        const actual = await odDownloadPartSize(cache);
        const nextMeta: OdDownloadMeta = {
            validator: odDownloadValidator(res.headers) || meta?.validator,
            total: total !== undefined ? total : actual,
            updatedAt: Date.now(),
        };
        await odWriteDownloadMeta(cache, nextMeta);

        // 连接正常结束但字节数不足(CDN 提前断开):保留 .part 与 meta,下一轮续传
        if (total !== undefined && actual !== total) {
            throw odIncompleteDownload(`OneDrive 下载未完成(已保存 ${actual} / ${total} 字节),下次同步将从断点继续`);
        }
        return await odFinishDownload(cache);
    }
    throw odIncompleteDownload("OneDrive 下载重试次数过多,已保留断点,请稍后再试");
}

export async function odDownloadFile(vPath: string, cacheScope?: string, signal?: AbortSignal): Promise<ArrayBuffer> {
    const cloud = cloudDirOf(vPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录不是文件");
    const cache = odDownloadCacheFor(cloud, cacheScope);
    // 桌面端/Node 集成:流式写系统临时文件 + Range 续传
    if (cache) return await odDownloadResumable(cloud, cache, signal);
    // 移动端/浏览器:按 4MB 分片写入工作空间 /temp,再用 Range 续传。
    // 内核临时目录不可用时回退原来的整包下载(仍然不能续传,但不影响同步本身)。
    try {
        return await odBrowserDownloadResumable({
            cloud,
            cacheScope: `${cacheScope || ""}|${odConfig.account || ""}|${odRootMode()}`,
            contentUrl: graphUrl(graphItemPath(cloud) + ":/content"),
            getToken: () => ensureAccessToken(signal),
            refreshToken: () => refreshAccessToken(signal),
            makeError: (status, bodyText) => {
                let body: any = null;
                try {
                    body = bodyText ? JSON.parse(bodyText) : null;
                } catch {
                    body = {error: {message: bodyText.slice(0, 200)}};
                }
                return graphError(body, "下载", status);
            },
            signal,
        });
    } catch (e) {
        if ((e as any)?.code === OD_BROWSER_CACHE_UNAVAILABLE) {
            console.warn("[siyuan-file-editor] OneDrive 移动端断点续传不可用,回退整包下载:", (e as Error)?.message || e);
            return await odGraphBytes("GET", graphItemPath(cloud) + ":/content", signal);
        }
        throw e;
    }
}

// ==== 上传(≤4MB 简单 PUT;更大走上传会话分片)====

// Graph 的 PUT /content 现已支持最大 250MB:同步任务默认单文件上限 20MB,
// 直接一次 PUT 传完,省掉 createUploadSession + 多次分片的往返(每程 2-5s)。
const SIMPLE_PUT_LIMIT = 20 * 1024 * 1024;
// 超过 20MB 才走分片;10MB 是 320KiB 的整数倍,单请求 60s 超时内更稳。
const UPLOAD_CHUNK = 10 * 1024 * 1024;

// 创建上传会话并逐片 PUT;返回末片响应里的 driveItem(拿服务端 size/mtime/hashes)
async function odUploadSession(cloud: string, data: Uint8Array, signal?: AbortSignal): Promise<any> {
    const {json: session} = await odGraph<any>(
        "POST",
        graphItemPath(cloud) + ":/createUploadSession",
        JSON.stringify({item: {"@microsoft.graph.conflictBehavior": "replace"}}),
        "application/json",
        signal,
    );
    const uploadUrl = String(session?.uploadUrl || "");
    if (!/^https:\/\//i.test(uploadUrl)) throw new Error("OneDrive 上传会话未返回有效的 uploadUrl");
    const total = data.length;
    let item: any = null;
    for (let start = 0; start < total; start += UPLOAD_CHUNK) {
        const end = Math.min(total, start + UPLOAD_CHUNK) - 1;
        const resp = await requestWithRetry(uploadUrl, {
            method: "PUT",
            headers: {
                "Content-Type": "application/octet-stream",
                "Content-Range": `bytes ${start}-${end}/${total}`,
            },
            body: data.subarray(start, end + 1),
        }, signal);
        if (resp.status >= 400) {
            throw graphError(decodeJson(resp, "分片上传"), "分片上传", resp.status);
        }
        // 202 = 已收下,继续下一片;200/201 = 完成,响应体是 driveItem
        if (resp.status === 200 || resp.status === 201) {
            item = decodeJson(resp, "分片上传");
            break;
        }
    }
    if (!item) {
        // 末片响应被代理吞掉时回查元数据(上传本身已成功)
        const {json} = await odGraph<any>("GET", graphItemPath(cloud) + "?$select=id,size,lastModifiedDateTime,file", undefined, undefined, signal);
        item = json;
    }
    return item;
}

// 上传并返回服务端元数据(size + lastModifiedDateTime + 内容哈希)—— 同步引擎记基线用
export async function odUploadFileMeta(vPath: string, data: Uint8Array, signal?: AbortSignal): Promise<{size: number; mtimeMs: number; hash?: string}> {
    const cloud = cloudDirOf(vPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录不可作为文件写入");
    if (data.length > 2 * 1024 * 1024 * 1024) {
        throw new Error("OneDrive 单文件超过 2GB,请使用官方客户端");
    }
    // 小文件简单 PUT;大文件上传会话分片(桌面/浏览器都走 httpRequest,内核代理可转发二进制)
    const json = data.length <= SIMPLE_PUT_LIMIT
        ? (await odGraph<any>("PUT", graphItemPath(cloud) + ":/content", data, "application/octet-stream", signal)).json
        : await odUploadSession(cloud, data, signal);
    clearOneDriveListCache(dirname(vPath));
    const mtime = json?.lastModifiedDateTime ? new Date(json.lastModifiedDateTime).getTime() : NaN;
    return {
        size: Number(json?.size) || data.length,
        mtimeMs: Number.isFinite(mtime) && mtime > 0 ? mtime : Date.now(),
        hash: odHashOf(json?.file),
    };
}

export async function odUploadFile(vPath: string, data: Uint8Array): Promise<void> {
    await odUploadFileMeta(vPath, data);
}

// ==== 新建目录 ====

export async function odCreateDir(vPath: string, signal?: AbortSignal): Promise<void> {
    const cloud = cloudDirOf(vPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录无需创建");
    const parent = dirname(cloud) || "/";
    const name = basename(cloud);
    await odGraph<any>("POST", graphChildrenPath(parent), JSON.stringify({name, folder: {}}), "application/json", signal);
    clearOneDriveListCache(dirname(vPath));
}

// ==== 删除 / 改名(经 driveItem id)====

async function resolveItemId(cloud: string, signal?: AbortSignal): Promise<string> {
    const hit = idCache.get(cloud);
    if (hit) return hit;
    const {json} = await odGraph<any>("GET", graphItemPath(cloud) + "?$select=id", undefined, undefined, signal);
    const id = String(json?.id || "");
    if (!id) throw new Error("无法解析 OneDrive 条目 ID");
    idCache.set(cloud, id);
    return id;
}

export async function odRemove(vPath: string, signal?: AbortSignal): Promise<void> {
    await odRemoveWithId(vPath, signal);
}

// 删除并返回被删 driveItem 的 id:回收站恢复唯一可用的入口(见 api/od-recovery.ts)。
export async function odRemoveWithId(vPath: string, signal?: AbortSignal): Promise<string> {
    const cloud = cloudDirOf(vPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录不可删除");
    const id = await resolveItemId(cloud, signal);
    await odGraph<any>("DELETE", `/me/drive/items/${id}`, undefined, undefined, signal);
    clearOneDriveListCache(dirname(vPath));
    return id;
}

// ==== 历史版本 ====

export interface OdDriveVersion {
    id: string;
    lastModifiedDateTime: string;
    size?: number;
    /** 预授权下载地址:带它时不要附加 Bearer(否则下载主机会拒绝) */
    downloadUrl?: string;
}

// 列某个 driveItem 保留的历史版本。个人账号也可能返回空数组,空列表不算错误。
export async function odListVersions(itemId: string): Promise<OdDriveVersion[]> {
    if (!itemId) return [];
    try {
        const out: OdDriveVersion[] = [];
        let next: string | null = `/me/drive/items/${itemId}/versions`;
        let guard = 0;
        while (next && guard++ < 20) {
            const page: any = await odGraph<any>("GET", next);
            const json: any = page.json;
            const list = Array.isArray(json?.value) ? json.value : [];
            for (const it of list) {
                const id = String(it?.id || "");
                if (!id) continue;
                out.push({
                    id,
                    lastModifiedDateTime: String(it?.lastModifiedDateTime || ""),
                    size: Number(it?.size) || undefined,
                    downloadUrl: String(it?.["@microsoft.graph.downloadUrl"] || "") || undefined,
                });
            }
            next = json?.["@odata.nextLink"] || null;
        }
        return out.sort((a, b) => (
            a.lastModifiedDateTime < b.lastModifiedDateTime ? 1
                : a.lastModifiedDateTime > b.lastModifiedDateTime ? -1 : 0
        ));
    } catch (e) {
        if ((e as any)?.status === 404) return [];
        throw e;
    }
}

// 下载某个历史版本的内容。优先用列表里的预授权 downloadUrl;没有才走
// /versions/{id}/content(会 302 到下载主机,不能把 Bearer 带过去)。
export async function odDownloadVersionContent(itemId: string, versionId: string, downloadUrl?: string): Promise<ArrayBuffer> {
    if (!itemId || !versionId) throw new Error("缺少历史版本 id");
    if (downloadUrl) {
        try {
            const resp = await httpRequest(downloadUrl, {method: "GET"});
            if (resp.status < 400) return resp.bytes;
        } catch {
            // 预授权地址过期/被代理拦截时回退到 Graph content 端点
        }
    }
    const url = graphUrl(`/me/drive/items/${itemId}/versions/${encodeURIComponent(versionId)}/content`);
    const doReq = async (token: string) => await httpRequest(url, {
        method: "GET",
        headers: {Authorization: `Bearer ${token}`, Accept: "application/octet-stream"},
    });
    let resp = await doReq(await ensureAccessToken());
    if (resp.status === 401) {
        await refreshAccessToken();
        resp = await doReq(await ensureAccessToken());
    }
    if (resp.status >= 400) {
        throw graphError(decodeJson(resp, "历史版本"), "下载历史版本", resp.status);
    }
    return resp.bytes;
}

// 恢复云端历史版本:下载所选版本后覆盖回原路径(不走 Graph restore 端点,
// 个人版不保证支持;覆盖后 Graph 会生成一个新版本)。
export async function odRestoreVersion(vPath: string, versionId: string): Promise<void> {
    if (!isOneDrivePath(vPath)) throw new Error(`不是 OneDrive 路径: ${vPath}`);
    const cloud = cloudDirOf(vPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录没有历史版本");
    if (!versionId) throw new Error("缺少历史版本 id");
    const itemId = await odItemId(vPath);
    const bytes = new Uint8Array(await odDownloadVersionContent(itemId, versionId));
    await odUploadFileMeta(vPath, bytes);
}

// 从 OneDrive 回收站恢复(个人账号端点,仅认 driveItem id)。
// 恢复没有幂等保证:这里刻意不用 requestWithRetry,失败只重试一次 401 换令牌,
// 避免「已恢复成功但响应丢失」后的重发被当成第二次 404。
export async function odRestoreItem(id: string): Promise<void> {
    if (!id) throw new Error("缺少 OneDrive driveItem id,无法恢复");
    const url = graphUrl(`/me/drive/items/${encodeURIComponent(id)}/restore`);
    const doReq = async (token: string) => await httpRequest(url, {
        method: "POST",
        headers: {Authorization: `Bearer ${token}`, Accept: "application/json"},
        body: null,
    });
    let resp = await doReq(await ensureAccessToken());
    if (resp.status === 401) {
        await refreshAccessToken();
        resp = await doReq(await ensureAccessToken());
    }
    if (resp.status >= 400) {
        throw graphError(decodeJson(resp, "恢复"), "从 OneDrive 回收站恢复", resp.status);
    }
    clearOneDriveListCache();
}

// 改名/移动(Graph 的 move 就是 PATCH /items/{id}:同目录只改 name,
// 跨目录再加 parentReference.id。文件与文件夹同一接口,文件夹会连内容一起搬)
export async function odMove(vPath: string, newVPath: string): Promise<void> {
    if (!isOneDrivePath(vPath) || !isOneDrivePath(newVPath)) {
        throw new Error("OneDrive 移动要求源和目标都是 onedrive:// 路径");
    }
    const cloud = cloudDirOf(vPath);
    const newCloud = cloudDirOf(newVPath);
    if (!cloud || cloud === "/") throw new Error("OneDrive 根目录不可移动");
    if (!newCloud || newCloud === cloud) return;
    if (newCloud.startsWith(cloud + "/")) throw new Error("不能把文件夹移动到它自己的子目录");
    const oldDir = dirname(cloud) || "/";
    const destDir = dirname(newCloud) || "/";
    // 源/目标 id 都取新鲜的:目录可能刚在别处建好或刚被移动,旧缓存会 404
    idCache.delete(cloud);
    const id = await resolveItemId(cloud);
    const payload: any = {name: basename(newCloud)};
    if (destDir !== oldDir) {
        // 目标目录必须已存在(移动不负责建目录;避免把文件搬进一个拼错的路径)
        idCache.delete(destDir);
        payload.parentReference = {id: await resolveItemId(destDir)};
    }
    await odGraph<any>("PATCH", `/me/drive/items/${id}`, JSON.stringify(payload), "application/json");
    clearOneDriveListCache(dirname(vPath));
    clearOneDriveListCache(dirname(newVPath));
}

// 兼容旧调用名:同目录/跨目录都走 odMove
export async function odRename(vPath: string, newVPath: string): Promise<void> {
    return odMove(vPath, newVPath);
}
