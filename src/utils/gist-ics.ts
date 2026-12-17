// GitHub Gist ICS 发布（参考 momentum worklife 的 GistSyncService：把日历 ICS 发布到私密 Gist 供订阅）。
import {httpRequest} from "../api/http";
import {parseStoredData} from "./stored-data";

const GIST_API = "https://api.github.com/gists";
const STORAGE_KEY = "gist-ics.json";

export interface GistIcsConfig {
    token?: string;
    gistId?: string;
    filename?: string;
    htmlUrl?: string;
    rawUrl?: string;
    updatedAt?: number;
}

export interface GistPublishResult {
    id: string;
    htmlUrl: string;
    rawUrl: string;
    filename: string;
}

export function defaultGistFilename(): string {
    return "siyuan-planner.ics";
}

export function buildGistPayload(filename: string, content: string, isUpdate: boolean): string {
    const body: Record<string, unknown> = {
        description: "SiYuan Planner calendar (ICS)",
        public: false,
        files: {[filename]: {content}},
    };
    if (!isUpdate) body.description = "SiYuan Planner calendar (ICS)";
    return JSON.stringify(body);
}

function decodeJson(resp: {bytes: ArrayBuffer}): any {
    try {
        return JSON.parse(new TextDecoder().decode(resp.bytes));
    } catch {
        return null;
    }
}

function githubHeaders(token: string, withBody: boolean): Record<string, string> {
    return {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(withBody ? {"Content-Type": "application/json"} : {}),
    };
}

function errorText(status: number, data: any, fallback: string): string {
    if (status === 401) return "Token 无效或已过期（HTTP 401）";
    if (status === 403) return "Token 没有 gist 权限或触发限流（HTTP 403）";
    if (status === 404) return "Gist 不存在或无权访问（HTTP 404）";
    const msg = String(data?.message || "").trim();
    return msg ? `${fallback}（HTTP ${status}）：${msg}` : `${fallback}（HTTP ${status}）`;
}

export async function verifyGistToken(token: string): Promise<{login: string; scopes: string[]; hasGistScope: boolean}> {
    const resp = await httpRequest("https://api.github.com/user", {
        method: "GET",
        headers: githubHeaders(token, false),
        timeoutMs: 20000,
    });
    const data = decodeJson(resp);
    if (resp.status !== 200) throw new Error(errorText(resp.status, data, "验证 Token 失败"));
    const scopesHeader = resp.headers["x-oauth-scopes"] || "";
    const scopes = scopesHeader.split(",").map(s => s.trim()).filter(Boolean);
    return {login: String(data?.login || ""), scopes, hasGistScope: scopes.length === 0 || scopes.includes("gist")};
}

export async function publishIcsToGist(token: string, gistId: string | undefined, content: string, filename = defaultGistFilename()): Promise<GistPublishResult> {
    const cleanToken = String(token || "").trim();
    if (!cleanToken) throw new Error("请先填写 GitHub Token");
    const cleanFile = String(filename || defaultGistFilename()).trim().replace(/[\\/:*?"<>|]/g, "_") || defaultGistFilename();
    const cleanId = String(gistId || "").trim();
    const isUpdate = !!cleanId;
    const resp = await httpRequest(isUpdate ? `${GIST_API}/${encodeURIComponent(cleanId)}` : GIST_API, {
        method: isUpdate ? "PATCH" : "POST",
        headers: githubHeaders(cleanToken, true),
        body: buildGistPayload(cleanFile, content, isUpdate),
        timeoutMs: 25000,
    });
    const data = decodeJson(resp);
    if ((resp.status !== 200 && resp.status !== 201) || !data?.id) {
        throw new Error(errorText(resp.status, data, "发布到 Gist 失败"));
    }
    const rawFromApi = String(data?.files?.[cleanFile]?.raw_url || "");
    const owner = String(data?.owner?.login || /githubusercontent\.com\/([^/]+)\//.exec(rawFromApi)?.[1] || "");
    const stableRaw = owner
        ? `https://gist.githubusercontent.com/${owner}/${data.id}/raw/${cleanFile}`
        : rawFromApi;
    return {
        id: String(data.id),
        htmlUrl: String(data.html_url || (cleanId ? `https://gist.github.com/${cleanId}` : "")),
        rawUrl: stableRaw,
        filename: cleanFile,
    };
}

export async function loadGistConfig(plugin: any): Promise<GistIcsConfig> {
    try {
        const raw = await plugin?.loadData?.(STORAGE_KEY);
        const data = parseStoredData(raw);
        if (!data || typeof data !== "object") return {};
        const cfg = data as GistIcsConfig;
        return {
            token: typeof cfg.token === "string" ? cfg.token : "",
            gistId: typeof cfg.gistId === "string" ? cfg.gistId : "",
            filename: typeof cfg.filename === "string" && cfg.filename.trim() ? cfg.filename : defaultGistFilename(),
            htmlUrl: typeof cfg.htmlUrl === "string" ? cfg.htmlUrl : "",
            rawUrl: typeof cfg.rawUrl === "string" ? cfg.rawUrl : "",
            updatedAt: typeof cfg.updatedAt === "number" ? cfg.updatedAt : 0,
        };
    } catch {
        return {};
    }
}

export async function saveGistConfig(plugin: any, cfg: GistIcsConfig): Promise<void> {
    try {
        await plugin?.saveData?.(STORAGE_KEY, JSON.stringify({
            token: cfg.token || "",
            gistId: cfg.gistId || "",
            filename: cfg.filename || defaultGistFilename(),
            htmlUrl: cfg.htmlUrl || "",
            rawUrl: cfg.rawUrl || "",
            updatedAt: cfg.updatedAt || 0,
        }));
    } catch {
        // 配置保存失败不影响已完成的发布
    }
}