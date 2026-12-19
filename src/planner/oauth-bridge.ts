import {Dialog, showMessage} from "siyuan";
import {updatePlannerSettings} from "./store";
import type {IPlannerPlugin} from "./store";
import {
    parseGdriveSyncTasks,
    saveGdriveSyncTasks,
    serializeGdriveSyncTasks,
    type GdriveSyncTask,
} from "../api/gdrive-sync";

// Momentum Google OAuth 桥接（PKCE）
// 支持两种模式：
//  1) 官方 broker（与 Momentum 参考实现同端点：momentumlife-auth / momentumlife-drive），
//     授权码在 Worker 侧用 code_verifier 交换，插件不接触 client secret；
//  2) 直连模式：用户自填 client_id/secret/token 端点与 redirect_uri，适用于企业/自建网关。
// 回调可通过「粘贴回调 URL 或 code」完成，也可由外部深链桥调用 handleOAuthCallbackUrl。

export type OAuthProvider = "tasks" | "drive";

const BROKER_BASES: Record<OAuthProvider, string> = {
    tasks: "https://momentumlife-auth.jnagase.com",
    drive: "https://momentumlife-drive.jnagase.com",
};
const SCOPES: Record<OAuthProvider, string> = {
    tasks: "https://www.googleapis.com/auth/tasks",
    drive: "https://www.googleapis.com/auth/drive",
};
const PROVIDER_LABEL: Record<OAuthProvider, string> = {tasks: "Google Tasks", drive: "Google Drive"};
const PENDING_KEY = "syfe-oauth-pending-v1";

export interface OAuthTokenSet {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    scope: string;
}

interface PendingOAuth {
    provider: OAuthProvider;
    mode: "broker" | "direct";
    brokerBase: string;
    verifier: string;
    state: string;
    clientId: string;
    clientSecret: string;
    tokenUrl: string;
    redirectUri: string;
    taskId: string;
    createdAt: number;
}

function base64URL(bytes: Uint8Array): string {
    let str = "";
    bytes.forEach(b => { str += String.fromCharCode(b); });
    return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomToken(bytesLen = 32): string {
    const arr = new Uint8Array(bytesLen);
    crypto.getRandomValues(arr);
    return base64URL(arr);
}

async function pkcePair(): Promise<{verifier: string; challenge: string; method: "S256" | "plain"}> {
    const verifier = randomToken(32);
    try {
        if (crypto?.subtle) {
            const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
            return {verifier, challenge: base64URL(new Uint8Array(hash)), method: "S256"};
        }
    } catch {
        // 某些非安全上下文没有 subtle，退回 plain
    }
    return {verifier, challenge: verifier, method: "plain"};
}

function authUrlFor(pending: PendingOAuth, challenge: string, method: string): string {
    if (pending.mode === "broker") {
        return `${pending.brokerBase.replace(/\/+$/, "")}/auth?code_challenge=${encodeURIComponent(challenge)}&state=${encodeURIComponent(pending.state)}`;
    }
    const params = new URLSearchParams({
        client_id: pending.clientId,
        redirect_uri: pending.redirectUri,
        response_type: "code",
        scope: SCOPES[pending.provider],
        state: pending.state,
        code_challenge: challenge,
        code_challenge_method: method,
        access_type: "offline",
        prompt: "consent",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

function parseCallbackInput(raw: string): {code: string; state: string; error: string} {
    const input = String(raw || "").trim();
    if (!input) return {code: "", state: "", error: ""};
    try {
        let urlText = input;
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
            // 自定义协议 obsidian://momentum-google?code=... 也可以直接解析
            urlText = input.replace(/^([a-z][a-z0-9+.-]*):\/\//i, "https://$1.local/");
            const u = new URL(urlText);
            const q = u.searchParams;
            return {code: q.get("code") || "", state: q.get("state") || "", error: q.get("error") || q.get("error_description") || ""};
        }
        if (input.startsWith("?") || input.includes("code=")) {
            const q = new URLSearchParams(input.replace(/^\?/, ""));
            return {code: q.get("code") || "", state: q.get("state") || "", error: q.get("error") || q.get("error_description") || ""};
        }
    } catch {
        // 视为裸 code
    }
    return {code: input, state: "", error: ""};
}

async function exchangeToken(pending: PendingOAuth, code: string): Promise<OAuthTokenSet> {
    let json: any = null;
    let text = "";
    if (pending.mode === "broker") {
        const base = pending.brokerBase.replace(/\/+$/, "");
        const res = await fetch(`${base}/exchange`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({code, code_verifier: pending.verifier}),
        });
        text = await res.text();
        if (!res.ok) throw new Error(`Broker 换取令牌失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
        json = JSON.parse(text);
    } else {
        const body = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            client_id: pending.clientId,
            redirect_uri: pending.redirectUri,
            code_verifier: pending.verifier,
            token_url: pending.tokenUrl,
        });
        if (pending.clientSecret) body.set("client_secret", pending.clientSecret);
        const res = await fetch(pending.tokenUrl, {
            method: "POST",
            headers: {"Content-Type": "application/x-www-form-urlencoded"},
            body: body.toString(),
        });
        text = await res.text();
        if (!res.ok) throw new Error(`换取令牌失败（HTTP ${res.status}）：${text.slice(0, 200)}`);
        json = JSON.parse(text);
    }
    if (!json?.access_token) throw new Error(`令牌响应缺少 access_token：${text.slice(0, 160)}`);
    const expiresIn = Number(json.expires_in) || 3600;
    return {
        accessToken: String(json.access_token),
        refreshToken: String(json.refresh_token || ""),
        expiresAt: Date.now() + expiresIn * 1000,
        scope: String(json.scope || ""),
    };
}

function loadPending(): PendingOAuth | null {
    try {
        const raw = localStorage.getItem(PENDING_KEY);
        return raw ? JSON.parse(raw) as PendingOAuth : null;
    } catch {
        return null;
    }
}

function savePending(p: PendingOAuth | null) {
    try {
        if (p) localStorage.setItem(PENDING_KEY, JSON.stringify(p));
        else localStorage.removeItem(PENDING_KEY);
    } catch { /* ignore */ }
}

async function applyTokens(plugin: IPlannerPlugin, pending: PendingOAuth, tokens: OAuthTokenSet): Promise<string> {
    if (pending.provider === "tasks") {
        const patch: Record<string, any> = {
            googleTasksAccessToken: tokens.accessToken,
            googleTasksTokenExpiresAt: tokens.expiresAt,
        };
        if (tokens.refreshToken) patch.googleTasksRefreshToken = tokens.refreshToken;
        if (pending.mode === "direct") {
            if (pending.clientId) patch.googleTasksClientId = pending.clientId;
            if (pending.clientSecret) patch.googleTasksClientSecret = pending.clientSecret;
            if (pending.tokenUrl) patch.googleTasksTokenUrl = pending.tokenUrl;
        }
        updatePlannerSettings(plugin, patch as any);
        return "Google Tasks 授权已保存（Access/Refresh Token 已写入规划器设置）";
    }
    const pluginAny = plugin as any;
    const tasks: GdriveSyncTask[] = parseGdriveSyncTasks(pluginAny?.config?.gdriveSyncTasks);
    if (!tasks.length) throw new Error("尚未配置 Google Drive 同步任务，请先在 Drive 同步对话框添加一个任务");
    const target = tasks.find(t => t.id === pending.taskId) || tasks[0];
    target.accessToken = tokens.accessToken;
    if (tokens.refreshToken) target.refreshToken = tokens.refreshToken;
    if (pending.mode === "direct") {
        if (pending.clientId) target.clientId = pending.clientId;
        if (pending.clientSecret) target.clientSecret = pending.clientSecret;
        if (pending.tokenUrl) target.tokenUrl = pending.tokenUrl;
    }
    await saveGdriveSyncTasks(pluginAny, tasks);
    if (pluginAny?.config) pluginAny.config.gdriveSyncTasks = serializeGdriveSyncTasks(tasks);
    return `Google Drive 授权已保存到同步任务「${target.name || target.localRoot || target.id}」`;
}

/** 处理授权回调（回调 URL / query / 裸 code）。可被深链桥或测试直接调用。 */
export async function handleOAuthCallbackUrl(plugin: IPlannerPlugin, raw: string, onDone?: (msg: string) => void): Promise<string> {
    const pending = loadPending();
    if (!pending) throw new Error("没有进行中的 OAuth 授权，请先点击「打开授权页」");
    const parsed = parseCallbackInput(raw);
    if (parsed.error) throw new Error(`Google 返回错误：${parsed.error}`);
    if (parsed.state && parsed.state !== pending.state) throw new Error("OAuth state 不匹配，已拒绝回调");
    if (!parsed.code) throw new Error("回调中缺少 code");
    const tokens = await exchangeToken(pending, parsed.code);
    const msg = await applyTokens(plugin, pending, tokens);
    savePending(null);
    onDone?.(msg);
    return msg;
}

export function openOAuthBridgeDialog(plugin: IPlannerPlugin, initialProvider: OAuthProvider = "tasks", onDone?: () => void): void {
    const prev = loadPending();
    const cfg = (plugin as any)?.config || {};
    const gdriveTasks = parseGdriveSyncTasks(cfg.gdriveSyncTasks);
    const dialog = new Dialog({
        title: "Google OAuth 授权（PKCE 桥接）",
        width: "560px",
        content: `<div class="b3-dialog__content"><div class="syfe-pl__formbody syfe-oauth-bridge">
            <div class="syfe-pl__formhint">使用 PKCE 授权，无需在插件内保存明文密钥（直连模式可选）。授权后点开 Google 同意页，复制最终回调地址粘贴到下方即可完成。</div>
            <label class="syfe-pl__field"><span>授权对象</span>
                <select class="b3-select" id="syfe-oauth-provider">
                    <option value="tasks">Google Tasks（任务）</option>
                    <option value="drive">Google Drive（文件同步）</option>
                </select>
            </label>
            <label class="syfe-pl__field"><span>授权模式</span>
                <select class="b3-select" id="syfe-oauth-mode">
                    <option value="broker">官方 Broker（无需 Client Secret）</option>
                    <option value="direct">直连（自填 Client ID / Token URL）</option>
                </select>
            </label>
            <label class="syfe-pl__field syfe-oauth-direct"><span>Broker 地址</span><input class="b3-text-field" id="syfe-oauth-broker" value="${BROKER_BASES[initialProvider]}"></label>
            <label class="syfe-pl__field syfe-oauth-direct" style="display:none"><span>Client ID</span><input class="b3-text-field" id="syfe-oauth-client-id" value="${String(cfg.googleTasksClientId || "")}"></label>
            <label class="syfe-pl__field syfe-oauth-direct" style="display:none"><span>Client Secret（可空）</span><input class="b3-text-field" id="syfe-oauth-client-secret" type="password"></label>
            <label class="syfe-pl__field syfe-oauth-direct" style="display:none"><span>Token URL</span><input class="b3-text-field" id="syfe-oauth-token-url" value="https://oauth2.googleapis.com/token"></label>
            <label class="syfe-pl__field syfe-oauth-direct" style="display:none"><span>Redirect URI</span><input class="b3-text-field" id="syfe-oauth-redirect" value="http://127.0.0.1:42813/oauth2callback"></label>
            <label class="syfe-pl__field syfe-oauth-drive" style="display:none"><span>同步任务</span>
                <select class="b3-select" id="syfe-oauth-task">${gdriveTasks.length ? gdriveTasks.map(t => `<option value="${t.id}">${t.name || t.localRoot || t.id}</option>`).join("") : `<option value="">（未配置 Drive 任务）</option>`}</select>
            </label>
            <div class="syfe-pl__inline"><button class="b3-button b3-button--outline" id="syfe-oauth-start">打开授权页</button>
                <button class="b3-button b3-button--outline" id="syfe-oauth-copy" disabled>复制授权链接</button></div>
            <div class="syfe-oauth-bridge__url syfe-pl__small" id="syfe-oauth-url"></div>
            <label class="syfe-pl__field"><span>粘贴回调 URL / code</span><input class="b3-text-field" id="syfe-oauth-callback" placeholder="https://...?code=...&state=... 或直接粘贴 code"></label>
            <div class="syfe-oauth-bridge__status syfe-pl__small" id="syfe-oauth-status">${prev ? `有进行中的 ${PROVIDER_LABEL[prev.provider]} 授权（${new Date(prev.createdAt).toLocaleTimeString()} 发起）` : "尚未发起授权"}</div>
        </div></div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-oauth-close">关闭</button>
            <button class="b3-button b3-button--outline" id="syfe-oauth-finish">完成授权</button>
        </div>`,
    });
    const root = dialog.element;
    const $ = <T extends HTMLElement>(id: string) => root.querySelector(`#${id}`) as T;
    const providerEl = $<HTMLSelectElement>("syfe-oauth-provider");
    const modeEl = $<HTMLSelectElement>("syfe-oauth-mode");
    const brokerEl = $<HTMLInputElement>("syfe-oauth-broker");
    const clientIdEl = $<HTMLInputElement>("syfe-oauth-client-id");
    const clientSecretEl = $<HTMLInputElement>("syfe-oauth-client-secret");
    const tokenUrlEl = $<HTMLInputElement>("syfe-oauth-token-url");
    const redirectEl = $<HTMLInputElement>("syfe-oauth-redirect");
    const taskEl = $<HTMLSelectElement>("syfe-oauth-task");
    const urlEl = $<HTMLElement>("syfe-oauth-url");
    const statusEl = $<HTMLElement>("syfe-oauth-status");
    const callbackEl = $<HTMLInputElement>("syfe-oauth-callback");
    let lastUrl = "";

    providerEl.value = initialProvider;
    const syncVisibility = () => {
        const isDirect = modeEl.value === "direct";
        const isDrive = providerEl.value === "drive";
        root.querySelectorAll<HTMLElement>(".syfe-oauth-direct").forEach(el => {
            if (el.querySelector("#syfe-oauth-broker")) return;
            el.style.display = isDirect ? "" : "none";
        });
        brokerEl.closest("label")!.style.display = isDirect ? "none" : "";
        root.querySelectorAll<HTMLElement>(".syfe-oauth-drive").forEach(el => { el.style.display = isDrive ? "" : "none"; });
        if (!isDirect) brokerEl.value = BROKER_BASES[providerEl.value as OAuthProvider];
    };
    providerEl.addEventListener("change", syncVisibility);
    modeEl.addEventListener("change", syncVisibility);
    syncVisibility();

    $("syfe-oauth-close").addEventListener("click", () => dialog.destroy());
    $("syfe-oauth-copy").addEventListener("click", async () => {
        if (!lastUrl) return;
        try { await navigator.clipboard.writeText(lastUrl); showMessage("已复制授权链接", 2000, "info"); }
        catch { showMessage(lastUrl, 4000, "info"); }
    });
    $("syfe-oauth-start").addEventListener("click", async () => {
        const provider = providerEl.value as OAuthProvider;
        const mode = modeEl.value === "direct" ? "direct" : "broker";
        if (mode === "direct" && !clientIdEl.value.trim()) {
            showMessage("直连模式需要填写 Client ID", 2500, "error");
            return;
        }
        const {verifier, challenge, method} = await pkcePair();
        const pending: PendingOAuth = {
            provider,
            mode,
            brokerBase: brokerEl.value.trim() || BROKER_BASES[provider],
            verifier,
            state: randomToken(16),
            clientId: clientIdEl.value.trim(),
            clientSecret: clientSecretEl.value.trim(),
            tokenUrl: tokenUrlEl.value.trim() || "https://oauth2.googleapis.com/token",
            redirectUri: redirectEl.value.trim(),
            taskId: taskEl.value || "",
            createdAt: Date.now(),
        };
        savePending(pending);
        lastUrl = authUrlFor(pending, challenge, method);
        urlEl.textContent = lastUrl;
        ($("syfe-oauth-copy") as HTMLButtonElement).disabled = false;
        statusEl.textContent = `已生成 ${PROVIDER_LABEL[provider]} 授权链接，正在新窗口打开…`;
        try {
            const win = window.open(lastUrl, "_blank", "width=520,height=680");
            if (!win) statusEl.textContent += "（新窗口被拦截，请点「复制授权链接」手动打开）";
        } catch { statusEl.textContent += "（请复制授权链接手动打开）"; }
    });
    $("syfe-oauth-finish").addEventListener("click", async () => {
        const raw = callbackEl.value.trim();
        if (!raw) { showMessage("请先粘贴回调 URL 或 code", 2500, "error"); return; }
        statusEl.textContent = "正在换取令牌…";
        try {
            const msg = await handleOAuthCallbackUrl(plugin, raw);
            statusEl.textContent = msg;
            showMessage(msg, 3200, "info");
            onDone?.();
            dialog.destroy();
        } catch (e: any) {
            const msg = String(e?.message || e || "授权失败");
            statusEl.textContent = msg;
            showMessage(msg, 4000, "error");
        }
    });
    if (prev) {
        providerEl.value = prev.provider;
        modeEl.value = prev.mode;
        brokerEl.value = prev.brokerBase;
        clientIdEl.value = prev.clientId || clientIdEl.value;
        tokenUrlEl.value = prev.tokenUrl || tokenUrlEl.value;
        redirectEl.value = prev.redirectUri || redirectEl.value;
        syncVisibility();
    }
}