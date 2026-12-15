// OneDrive 同步诊断:每次同步/预览结束落一条运行记录,并生成可复制的
// Markdown 报告。记录只含任务配置与文件相对路径,不写访问令牌/刷新令牌。
import type {Plugin} from "siyuan";
import type {OdSyncTask} from "./onedrive-sync";
import type {LanSyncReport} from "./lan-sync";
import {getOneDriveConfig, isOneDriveConfigured, odAuthNeedsReauth, getOdAuthIssue, odRootMode} from "./onedrive";
import {isMobileFrontend} from "../utils/platform";
import {deviceLocalRoot} from "../utils/sync-root";
import {loadLocalStateJsonMigrated, saveLocalStateJson} from "../utils/local-state";
import {OD_PREFIX} from "../utils/onedrive-path";
import pluginMeta from "../../plugin.json";

const STORAGE_KEY = "od-sync-runs.json";
const MAX_RUNS = 60;
const MAX_DETAIL = 100;
// 只保留最近一次完整计划明细,用来喂「未同步中心」;旧记录里的 plan 会被清掉。
const MAX_PLAN = 1200;

export interface OdSyncRunPlanItem {
    path: string;
    kind: "push" | "pull" | "deleteRemote" | "remoteDeleted" | "conflict" | "skip";
    size?: number;
    remoteSize?: number;
    reason?: string;
}

export interface OdSyncRunDetails {
    pushed: string[];
    pulled: string[];
    deletedRemote: string[];
    deletedLocal: string[];
    remoteDeleted: string[];
    conflicts: string[];
    conflictCopies: string[];
    skipped: string[];
    planItems: number;
    plan?: OdSyncRunPlanItem[];
    planTruncated?: boolean;
}

export interface OdSyncRunRecord {
    id: string;
    taskId: string;
    taskName: string;
    startedAt: number;
    finishedAt: number;
    durationMs: number;
    preview: boolean;
    phase: "done" | "error" | "cancelled" | "paused";
    message: string;
    error?: string;
    direction: string;
    localRoot: string;
    remotePath: string;
    details: OdSyncRunDetails;
}

interface OdSyncRunStore {
    version: 1;
    runs: OdSyncRunRecord[];
}

let cache: OdSyncRunRecord[] | null = null;
let cachePlugin: Plugin | null = null;

function normPath(raw: string): string {
    const body = String(raw || "").trim()
        .replace(new RegExp("^" + OD_PREFIX + "/*"), "")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
    return body ? `${OD_PREFIX}/${body}` : `${OD_PREFIX}/`;
}

function cap(list: string[] | undefined): string[] {
    return Array.isArray(list) ? list.slice(0, MAX_DETAIL) : [];
}

function idOf(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

const PLAN_KINDS = new Set(["push", "pull", "deleteRemote", "remoteDeleted", "conflict", "skip"]);

function capPlan(raw: unknown): OdSyncRunPlanItem[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: OdSyncRunPlanItem[] = [];
    for (const item of raw.slice(0, MAX_PLAN)) {
        if (!item || typeof item !== "object") continue;
        const p = item as any;
        const path = String(p.path || "");
        if (!path) continue;
        const kind = PLAN_KINDS.has(String(p.kind)) ? String(p.kind) as OdSyncRunPlanItem["kind"] : "skip";
        out.push({
            path,
            kind,
            ...(Number(p.size) >= 0 ? {size: Number(p.size)} : {}),
            ...(Number(p.remoteSize) >= 0 ? {remoteSize: Number(p.remoteSize)} : {}),
            ...(p.reason ? {reason: String(p.reason)} : {}),
        });
    }
    return out;
}

function sanitizeRuns(raw: unknown): OdSyncRunRecord[] {
    const src = raw && typeof raw === "object" ? (raw as any).runs : null;
    if (!Array.isArray(src)) return [];
    const out: OdSyncRunRecord[] = [];
    for (const item of src) {
        if (!item || typeof item !== "object") continue;
        const x = item as any;
        if (!x.taskId || !x.id) continue;
        out.push({
            id: String(x.id),
            taskId: String(x.taskId),
            taskName: String(x.taskName || ""),
            startedAt: Number(x.startedAt) || 0,
            finishedAt: Number(x.finishedAt) || 0,
            durationMs: Number(x.durationMs) || 0,
            preview: x.preview === true,
            phase: x.phase === "error" ? "error"
                : x.phase === "cancelled" ? "cancelled"
                    : x.phase === "paused" ? "paused" : "done",
            message: String(x.message || ""),
            error: x.error ? String(x.error) : undefined,
            direction: String(x.direction || "both"),
            localRoot: String(x.localRoot || ""),
            remotePath: String(x.remotePath || ""),
            details: {
                pushed: cap(x.details?.pushed),
                pulled: cap(x.details?.pulled),
                deletedRemote: cap(x.details?.deletedRemote),
                deletedLocal: cap(x.details?.deletedLocal),
                remoteDeleted: cap(x.details?.remoteDeleted),
                conflicts: cap(x.details?.conflicts),
                conflictCopies: cap(x.details?.conflictCopies),
                skipped: cap(x.details?.skipped),
                planItems: Number(x.details?.planItems) || 0,
                ...(capPlan(x.details?.plan)?.length ? {plan: capPlan(x.details?.plan)} : {}),
                ...(x.details?.planTruncated === true ? {planTruncated: true} : {}),
            },
        });
    }
    return out.slice(0, MAX_RUNS);
}

async function loadRuns(plugin: Plugin): Promise<OdSyncRunRecord[]> {
    if (cache && cachePlugin === plugin) return cache;
    cachePlugin = plugin;
    try {
        cache = sanitizeRuns(await loadLocalStateJsonMigrated<OdSyncRunStore>(plugin, STORAGE_KEY));
    } catch {
        cache = [];
    }
    return cache;
}

async function saveRuns(plugin: Plugin, runs: OdSyncRunRecord[]): Promise<void> {
    cache = runs.slice(0, MAX_RUNS);
    cachePlugin = plugin;
    const data: OdSyncRunStore = {version: 1, runs: cache};
    await saveLocalStateJson(STORAGE_KEY, data);
}

export async function recordOdSyncRun(
    plugin: Plugin,
    task: OdSyncTask,
    input: {
        startedAt: number;
        preview: boolean;
        report?: LanSyncReport;
        phase: "done" | "error" | "cancelled" | "paused";
        message: string;
        error?: string;
        /** 选择性同步(只跑了部分路径)时不要覆盖上一次完整计划快照 */
        partial?: boolean;
    },
): Promise<void> {
    const report = input.report;
    const finishedAt = Date.now();
    const fullRun = !input.partial && Array.isArray(report?.plan);
    const fullPlan = fullRun ? capPlan(report!.plan) : undefined;
    const record: OdSyncRunRecord = {
        id: idOf(),
        taskId: task.id,
        taskName: task.name || task.id,
        startedAt: input.startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - input.startedAt),
        preview: input.preview,
        phase: input.phase,
        message: input.message,
        error: input.error,
        direction: task.direction,
        localRoot: deviceLocalRoot(task),
        remotePath: normPath(task.remotePath),
        details: {
            pushed: cap(report?.pushed),
            pulled: cap(report?.pulled),
            deletedRemote: cap(report?.deletedRemote),
            deletedLocal: cap(report?.deletedLocal),
            remoteDeleted: cap(report?.remoteDeleted),
            conflicts: cap(report?.conflicts),
            conflictCopies: cap(report?.conflictCopies),
            skipped: cap(report?.skipped),
            planItems: report?.plan?.length || 0,
            ...(fullPlan?.length ? {plan: fullPlan, planTruncated: (report?.plan?.length || 0) > fullPlan.length} : {}),
        },
    };
    const runs = await loadRuns(plugin);
    runs.unshift(record);
    // 每个任务只留最新一份完整计划,避免 od-sync-runs.json 越滚越大
    if (fullRun) {
        for (const old of runs.slice(1)) {
            if (old.taskId === task.id && old.details?.plan) delete old.details.plan;
        }
    }
    await saveRuns(plugin, runs);
}

export async function listOdSyncRuns(plugin: Plugin, taskId?: string): Promise<OdSyncRunRecord[]> {
    const runs = await loadRuns(plugin);
    return (taskId ? runs.filter(r => r.taskId === taskId) : runs).slice();
}

export async function clearOdSyncRuns(plugin: Plugin, taskId?: string): Promise<void> {
    const runs = await loadRuns(plugin);
    const next = taskId ? runs.filter(r => r.taskId !== taskId) : [];
    await saveRuns(plugin, next);
}

function fmtTime(ts: number): string {
    if (!ts) return "—";
    return new Date(ts).toLocaleString();
}

function fmtDuration(ms: number): string {
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    const m = Math.floor(ms / 60_000);
    const s = Math.round((ms % 60_000) / 1000);
    return `${m}m ${s}s`;
}

function resultLabel(run: OdSyncRunRecord): string {
    if (run.phase === "error") return "失败";
    if (run.phase === "cancelled") return "已取消";
    if (run.phase === "paused") return "已暂停";
    return run.preview ? "预览" : "完成";
}

function pipe(s: string): string {
    return String(s || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function detailBlock(label: string, list: string[]): string[] {
    if (!list.length) return [];
    const lines = [`**${label}(${list.length})**`];
    for (const item of list.slice(0, MAX_DETAIL)) lines.push(`- ${item}`);
    if (list.length > MAX_DETAIL) lines.push(`- … 其余 ${list.length - MAX_DETAIL} 项未展开`);
    return lines;
}

export async function buildOdDiagnosticReport(plugin: Plugin, task: OdSyncTask): Promise<string> {
    const cfg = getOneDriveConfig();
    const runs = await listOdSyncRuns(plugin, task.id);
    const version = String((plugin as any)?.manifest?.version || pluginMeta.version || "unknown");
    const lines: string[] = [
        `# OneDrive 同步诊断报告`,
        "",
        `- 生成时间:${fmtTime(Date.now())}`,
        `- 插件版本:${version}`,
        `- 运行平台:${isMobileFrontend() ? "移动端" : "桌面端"}`,
        `- OneDrive 账号:${cfg.account || "未记录"}`,
        `- 授权状态:${odAuthNeedsReauth() ? `已失效(${getOdAuthIssue()?.message || "需重新授权"})` : isOneDriveConfigured() ? "已配置" : "未配置"}`,
        `- 根模式:${odRootMode() === "appfolder" ? "应用目录(AppFolder)" : "整个 OneDrive"}`,
        "",
        `## 任务`,
        "",
        `- 名称:${task.name || task.id}`,
        `- ID:${task.id}`,
        `- 本端目录:${deviceLocalRoot(task)}`,
        `- 远端目录:${normPath(task.remotePath)}`,
        `- 同步方式:${task.direction === "push" ? "仅推送" : task.direction === "pull" ? "仅拉取" : "拉取推送"}`,
        `- 包含规则:${task.includeRules || "—"}`,
        `- 排除规则:${task.excludeRules || "—"}`,
        `- 自动同步:${Number(task.autoMinutes) > 0 ? `${Number(task.autoMinutes)} 分钟` : "关闭"}`,
        `- 实时同步:${task.liveSync ? "开启" : "关闭"}`,
        `- 单文件上限:${task.maxFileBytes && task.maxFileBytes > 0 ? `${Math.round(task.maxFileBytes / 1024 / 1024)} MB` : "默认"}`,
        "",
    ];

    if (!runs.length) {
        lines.push("## 同步记录", "", "暂无同步记录。运行一次「立即同步」或「计划同步」后会在这里生成记录。");
        return lines.join("\n");
    }

    const last = runs[0];
    lines.push(
        "## 最近状态",
        "",
        `- 最近运行:${fmtTime(last.startedAt)}`,
        `- 结果:${resultLabel(last)}${last.error ? `(${last.error})` : ""}`,
        `- 耗时:${fmtDuration(last.durationMs)}`,
        "",
        "## 最近同步记录",
        "",
        "| 时间 | 模式 | 结果 | 耗时 | 推送 | 拉取 | 删云端 | 删本机 | 冲突 | 跳过 |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const run of runs.slice(0, 30)) {
        const d = run.details;
        lines.push(`| ${pipe(fmtTime(run.startedAt))} | ${run.preview ? "计划" : "同步"} | ${resultLabel(run)} | ${fmtDuration(run.durationMs)} | ${d.pushed.length} | ${d.pulled.length} | ${d.deletedRemote.length} | ${d.deletedLocal.length} | ${d.conflicts.length + d.conflictCopies.length} | ${d.skipped.length} |`);
    }

    const errors = runs.filter(r => r.phase === "error").slice(0, 5);
    if (errors.length) {
        lines.push("", "## 最近错误", "");
        for (const run of errors) {
            lines.push(`- ${fmtTime(run.startedAt)}:${run.error || run.message || "未知错误"}`);
        }
    }

    lines.push(
        "",
        "## 最近一次详情",
        "",
        `- 模式:${last.preview ? "计划预览" : "实际同步"}`,
        `- 消息:${last.message || "—"}`,
        `- 计划项:${last.details.planItems}`,
        "",
    );
    lines.push(...detailBlock("推送云端", last.details.pushed));
    lines.push(...detailBlock("拉取本机", last.details.pulled));
    lines.push(...detailBlock("删除云端", last.details.deletedRemote));
    lines.push(...detailBlock("删除本机", last.details.deletedLocal));
    lines.push(...detailBlock("云端已删(本机保留)", last.details.remoteDeleted));
    lines.push(...detailBlock("冲突", last.details.conflicts));
    lines.push(...detailBlock("冲突副本", last.details.conflictCopies));
    lines.push(...detailBlock("跳过", last.details.skipped));
    if (!last.details.pushed.length && !last.details.pulled.length && !last.details.skipped.length) {
        lines.push("本次没有文件变更。");
    }
    return lines.join("\n");
}

