// Hearth Jira 待办卡（参考 hearth/cards/jira.ts 与 jira.ts：按 JQL 拉取当前账号相关 issue）。
// 配置和最近结果只保存在本机 localStorage；网络请求走插件统一 httpRequest（桌面端 Node / 移动端内核代理）。
import {httpRequest} from "../api/http";
import {assertExternalCallsAllowed} from "./privacy-settings";

export interface JiraConfig {
    host: string;
    authMode: "cloud" | "pat";
    email: string;
    token: string;
    jql: string;
    maxResults: number;
}

export interface JiraIssue {
    key: string;
    summary: string;
    status: string;
    statusCategory: string;
    priority: string;
    assignee: string;
    due: string;
    updated: string;
    url: string;
}

export interface JiraCache {
    time: number;
    issues: JiraIssue[];
}

const CONFIG_KEY = "syfe-jira-cfg-v1";
const CACHE_KEY = "syfe-jira-cache-v1";
const DEFAULT_JQL = "assignee = currentUser() AND resolution = Unresolved ORDER BY updated DESC";

export function defaultJiraConfig(): JiraConfig {
    return {host: "", authMode: "cloud", email: "", token: "", jql: DEFAULT_JQL, maxResults: 12};
}

export function normalizeJiraHost(raw: string): string {
    let host = String(raw || "").trim().replace(/\/+$/, "");
    if (!host) return "";
    if (!/^https?:\/\//i.test(host)) host = `https://${host}`;
    return host;
}

export function loadJiraConfig(): JiraConfig {
    const base = defaultJiraConfig();
    try {
        const raw = JSON.parse(localStorage.getItem(CONFIG_KEY) || "null");
        if (!raw || typeof raw !== "object") return base;
        return {
            host: normalizeJiraHost(String(raw.host || "")),
            authMode: raw.authMode === "pat" ? "pat" : "cloud",
            email: String(raw.email || "").trim(),
            token: String(raw.token || ""),
            jql: String(raw.jql || "").trim() || base.jql,
            maxResults: Math.max(1, Math.min(50, Number(raw.maxResults) || base.maxResults)),
        };
    } catch {
        return base;
    }
}

export function saveJiraConfig(cfg: JiraConfig): JiraConfig {
    const clean: JiraConfig = {
        host: normalizeJiraHost(cfg.host),
        authMode: cfg.authMode === "pat" ? "pat" : "cloud",
        email: String(cfg.email || "").trim(),
        token: String(cfg.token || ""),
        jql: String(cfg.jql || "").trim() || DEFAULT_JQL,
        maxResults: Math.max(1, Math.min(50, Number(cfg.maxResults) || 12)),
    };
    try {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(clean));
    } catch {
        // 存储不可用时仍使用当前配置
    }
    return clean;
}

export function jiraConfigured(cfg: JiraConfig): boolean {
    if (!cfg.host || !cfg.token) return false;
    if (cfg.authMode === "cloud" && !cfg.email) return false;
    return true;
}

export function loadJiraCache(): JiraCache | null {
    try {
        const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
        if (!raw || !Array.isArray(raw.issues)) return null;
        return {
            time: Number(raw.time) || 0,
            issues: (raw.issues as any[]).map((x: any) => normalizeIssue(x)).filter((x): x is JiraIssue => !!x),
        };
    } catch {
        return null;
    }
}

export function saveJiraCache(issues: JiraIssue[]): void {
    try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({time: Date.now(), issues} satisfies JiraCache));
    } catch {
        // 忽略缓存失败
    }
}

function normalizeIssue(raw: any): JiraIssue | null {
    if (!raw || typeof raw !== "object" || !raw.key) return null;
    const fields = raw.fields || {};
    const status = fields.status || {};
    const priority = fields.priority || {};
    const assignee = fields.assignee || {};
    return {
        key: String(raw.key),
        summary: String(fields.summary || ""),
        status: String(status.name || ""),
        statusCategory: String(status.statusCategory?.key || ""),
        priority: String(priority.name || ""),
        assignee: String(assignee.displayName || assignee.name || ""),
        due: String(fields.duedate || ""),
        updated: String(fields.updated || ""),
        url: String(raw.self || ""),
    };
}

function base64Utf8(text: string): string {
    try {
        const bytes = new TextEncoder().encode(text);
        let bin = "";
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin);
    } catch {
        return btoa(text);
    }
}

function jiraError(status: number, data: any, fallback: string): string {
    if (status === 401) return "认证失败（HTTP 401）：请检查邮箱/Token 或认证方式";
    if (status === 403) return "没有权限访问该 Jira 项目（HTTP 403）";
    if (status === 404) return "Jira 地址或接口路径不正确（HTTP 404）";
    const detail = data?.errorMessages?.join("；") || data?.message || "";
    return detail ? `${fallback}（HTTP ${status}）：${detail}` : `${fallback}（HTTP ${status}）`;
}

export async function fetchJiraIssues(cfg: JiraConfig): Promise<JiraIssue[]> {
    assertExternalCallsAllowed();
    if (!jiraConfigured(cfg)) throw new Error("请先配置 Jira 地址、账号和 Token");
    const basePath = cfg.authMode === "cloud" ? "/rest/api/3/search" : "/rest/api/2/search";
    const params = `jql=${encodeURIComponent(cfg.jql)}&maxResults=${cfg.maxResults}&fields=summary,status,priority,assignee,duedate,updated`;
    const headers: Record<string, string> = {Accept: "application/json"};
    if (cfg.authMode === "cloud") {
        headers.Authorization = `Basic ${base64Utf8(`${cfg.email}:${cfg.token}`)}`;
    } else {
        headers.Authorization = `Bearer ${cfg.token}`;
    }
    const resp = await httpRequest(`${cfg.host}${basePath}?${params}`, {method: "GET", headers, timeoutMs: 20000});
    let data: any = null;
    try {
        data = JSON.parse(new TextDecoder().decode(resp.bytes));
    } catch {
        data = null;
    }
    if (resp.status !== 200) throw new Error(jiraError(resp.status, data, "查询 Jira 失败"));
    const rawIssues: any[] = Array.isArray(data?.issues) ? data.issues : [];
    const normalized: JiraIssue[] = rawIssues.map((x: any) => normalizeIssue(x)).filter((x: JiraIssue | null): x is JiraIssue => !!x);
    return normalized.map((issue: JiraIssue) => ({
        ...issue,
        url: `${cfg.host}/browse/${encodeURIComponent(issue.key)}`,
    }));
}