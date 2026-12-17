// 规划器 GitHub Gist 备份 / 恢复（参考 Momentum worklife 的 GistSyncService / githubGist）。
// 把 planner.json 作为私密 Gist 文件上传，或从 Gist 拉回并覆盖当前规划器数据。
import {httpRequest} from "../api/http";
import {parseStoredData} from "../utils/stored-data";
import {getData, replaceAll, sanitizeForImport, type IPlannerPlugin} from "./store";
import {verifyGistToken} from "../utils/gist-ics";

const GIST_API = "https://api.github.com/gists";
const STORAGE_KEY = "planner-gist.json";
export const DEFAULT_PLANNER_GIST_FILENAME = "siyuan-planner-backup.json";

export interface PlannerGistConfig {
    token: string;
    gistId: string;
    filename: string;
    auto: boolean;
    htmlUrl?: string;
    updatedAt?: number;
}

export function defaultPlannerGistConfig(): PlannerGistConfig {
    return {token: "", gistId: "", filename: DEFAULT_PLANNER_GIST_FILENAME, auto: false};
}

export async function loadPlannerGistConfig(plugin: IPlannerPlugin): Promise<PlannerGistConfig> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const parsed: any = parseStoredData(raw);
        return {
            token: String(parsed?.token || "").trim(),
            gistId: String(parsed?.gistId || "").trim(),
            filename: String(parsed?.filename || DEFAULT_PLANNER_GIST_FILENAME).trim() || DEFAULT_PLANNER_GIST_FILENAME,
            auto: parsed?.auto === true,
            htmlUrl: typeof parsed?.htmlUrl === "string" ? parsed.htmlUrl : undefined,
            updatedAt: Number.isFinite(Number(parsed?.updatedAt)) ? Number(parsed.updatedAt) : undefined,
        };
    } catch {
        return defaultPlannerGistConfig();
    }
}

export async function savePlannerGistConfig(plugin: IPlannerPlugin, cfg: PlannerGistConfig): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify({
        token: String(cfg.token || "").trim(),
        gistId: String(cfg.gistId || "").trim(),
        filename: String(cfg.filename || DEFAULT_PLANNER_GIST_FILENAME).trim() || DEFAULT_PLANNER_GIST_FILENAME,
        auto: !!cfg.auto,
        htmlUrl: cfg.htmlUrl || "",
        updatedAt: cfg.updatedAt || 0,
    }));
}

function cleanFilename(name: string): string {
    return String(name || DEFAULT_PLANNER_GIST_FILENAME).trim().replace(/[\\/:*?"<>|]/g, "_") || DEFAULT_PLANNER_GIST_FILENAME;
}

function headers(token: string, withBody: boolean): Record<string, string> {
    return {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(withBody ? {"Content-Type": "application/json"} : {}),
    };
}

function decodeJson(resp: {bytes: ArrayBuffer}): any {
    try {
        return JSON.parse(new TextDecoder().decode(resp.bytes));
    } catch {
        return null;
    }
}

function errorText(status: number, data: any, fallback: string): string {
    if (status === 401) return "Token 无效或已过期（HTTP 401）";
    if (status === 403) return "Token 没有 gist 权限或触发限流（HTTP 403）";
    if (status === 404) return "Gist 不存在或无权访问（HTTP 404）";
    const msg = String(data?.message || "").trim();
    return msg ? `${fallback}（HTTP ${status}）：${msg}` : `${fallback}（HTTP ${status}）`;
}

export async function testPlannerGistConnection(token: string): Promise<{login: string; scopes: string[]; hasGistScope: boolean}> {
    const clean = String(token || "").trim();
    if (!clean) throw new Error("请先填写 GitHub Token");
    return verifyGistToken(clean);
}

export async function uploadPlannerBackup(
    plugin: IPlannerPlugin,
    cfg: PlannerGistConfig,
): Promise<{gistId: string; htmlUrl: string; updatedAt: number; filename: string; bytes: number}> {
    const token = String(cfg.token || "").trim();
    if (!token) throw new Error("请先填写 GitHub Token");
    const filename = cleanFilename(cfg.filename);
    const content = JSON.stringify(getData(), null, 2);
    const gistId = String(cfg.gistId || "").trim();
    const body = JSON.stringify({
        description: "SiYuan Virtual Tree Planner backup",
        public: false,
        files: {[filename]: {content}},
    });
    const resp = await httpRequest(gistId ? `${GIST_API}/${encodeURIComponent(gistId)}` : GIST_API, {
        method: gistId ? "PATCH" : "POST",
        headers: headers(token, true),
        body,
        timeoutMs: 25000,
    });
    const data = decodeJson(resp);
    if (resp.status !== 200 && resp.status !== 201) {
        throw new Error(errorText(resp.status, data, "上传 Gist 备份失败"));
    }
    return {
        gistId: String(data?.id || gistId),
        htmlUrl: String(data?.html_url || ""),
        updatedAt: Date.now(),
        filename,
        bytes: content.length,
    };
}

export async function downloadPlannerBackup(cfg: PlannerGistConfig): Promise<{raw: any; filename: string; updatedAt?: string}> {
    const token = String(cfg.token || "").trim();
    const gistId = String(cfg.gistId || "").trim();
    if (!token) throw new Error("请先填写 GitHub Token");
    if (!gistId) throw new Error("请先填写 Gist ID（或先上传一次创建备份）");
    const resp = await httpRequest(`${GIST_API}/${encodeURIComponent(gistId)}`, {
        method: "GET",
        headers: headers(token, false),
        timeoutMs: 25000,
    });
    const data = decodeJson(resp);
    if (resp.status !== 200) throw new Error(errorText(resp.status, data, "读取 Gist 备份失败"));
    const files: Record<string, any> = data?.files || {};
    const wanted = cleanFilename(cfg.filename);
    let file = files[wanted];
    let filename = wanted;
    if (!file) {
        const key = Object.keys(files).find(k => /\.json$/i.test(k)) || Object.keys(files)[0];
        if (!key) throw new Error("Gist 里没有任何文件");
        file = files[key];
        filename = key;
    }
    let content = String(file?.content || "");
    if (file?.truncated && file?.raw_url) {
        const rawResp = await httpRequest(String(file.raw_url), {method: "GET", timeoutMs: 25000});
        content = new TextDecoder().decode(rawResp.bytes);
    }
    let raw: any;
    try {
        raw = JSON.parse(content);
    } catch {
        throw new Error("Gist 文件不是有效的 JSON 备份");
    }
    return {raw, filename, updatedAt: data?.updated_at};
}

export function summarizePlannerBackup(raw: any): string {
    const d = sanitizeForImport(raw);
    return `${d.habits.length} 个习惯、${d.tasks.length} 条任务、${d.goals.length} 个目标、${d.countdowns.length} 个倒数日、${d.finance?.entries?.length || 0} 笔收支`;
}

export async function restorePlannerFromGist(plugin: IPlannerPlugin, cfg: PlannerGistConfig): Promise<{summary: string; filename: string}> {
    const {raw, filename} = await downloadPlannerBackup(cfg);
    const data = sanitizeForImport(raw);
    const summary = summarizePlannerBackup(data);
    replaceAll(plugin, data);
    return {summary, filename};
}
