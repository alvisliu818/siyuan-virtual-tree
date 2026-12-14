// 局域网同步运行记录:每次实际同步结束(完成/暂停/取消/失败)落一条,
// 供侧边栏「同步记录…」查看。记录只含任务配置与文件相对路径,
// 不写访问令牌。预览(计划生成)不写入,避免把只读扫描混进同步历史。
import type {Plugin} from "siyuan";
import type {LanSyncReport, LanSyncTask} from "./lan-sync";
import {deviceLocalRoot} from "../utils/sync-root";
import {loadLocalStateJsonMigrated, saveLocalStateJson} from "../utils/local-state";

const STORAGE_KEY = "lan-sync-runs.json";
const MAX_RUNS = 100;
const MAX_DETAIL = 100;

export type LanSyncRunTrigger = "manual" | "plan" | "auto" | "live" | "unsynced";
export type LanSyncRunPhase = "done" | "error" | "cancelled" | "paused";

export interface LanSyncRunDetails {
    pushed: string[];
    pulled: string[];
    deletedRemote: string[];
    deletedLocal: string[];
    remoteDeleted: string[];
    conflicts: string[];
    conflictCopies: string[];
    autoMerged: string[];
    skipped: string[];
    planItems: number;
}

export interface LanSyncRunRecord {
    id: string;
    taskId: string;
    taskName: string;
    startedAt: number;
    finishedAt: number;
    durationMs: number;
    trigger: LanSyncRunTrigger;
    phase: LanSyncRunPhase;
    message: string;
    error?: string;
    direction: string;
    localRoot: string;
    remoteUrl: string;
    remoteRootId: string;
    details: LanSyncRunDetails;
}

interface LanSyncRunStore {
    version: 1;
    runs: LanSyncRunRecord[];
}

let cache: LanSyncRunRecord[] | null = null;
let cachePlugin: Plugin | null = null;

function cap(list: string[] | undefined): string[] {
    return Array.isArray(list) ? list.slice(0, MAX_DETAIL) : [];
}

function idOf(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeTrigger(raw: unknown): LanSyncRunTrigger {
    return raw === "plan" || raw === "auto" || raw === "live" || raw === "unsynced" ? raw : "manual";
}

function sanitizeRuns(raw: unknown): LanSyncRunRecord[] {
    const src = raw && typeof raw === "object" ? (raw as any).runs : null;
    if (!Array.isArray(src)) return [];
    const out: LanSyncRunRecord[] = [];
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
            trigger: normalizeTrigger(x.trigger),
            phase: x.phase === "error" ? "error"
                : x.phase === "cancelled" ? "cancelled"
                    : x.phase === "paused" ? "paused" : "done",
            message: String(x.message || ""),
            error: x.error ? String(x.error) : undefined,
            direction: String(x.direction || "both"),
            localRoot: String(x.localRoot || ""),
            remoteUrl: String(x.remoteUrl || ""),
            remoteRootId: String(x.remoteRootId || ""),
            details: {
                pushed: cap(x.details?.pushed),
                pulled: cap(x.details?.pulled),
                deletedRemote: cap(x.details?.deletedRemote),
                deletedLocal: cap(x.details?.deletedLocal),
                remoteDeleted: cap(x.details?.remoteDeleted),
                conflicts: cap(x.details?.conflicts),
                conflictCopies: cap(x.details?.conflictCopies),
                autoMerged: cap(x.details?.autoMerged),
                skipped: cap(x.details?.skipped),
                planItems: Number(x.details?.planItems) || 0,
            },
        });
    }
    return out
        .filter(r => r.startedAt > 0)
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, MAX_RUNS);
}

async function loadRuns(plugin: Plugin): Promise<LanSyncRunRecord[]> {
    if (cache && cachePlugin === plugin) return cache;
    cachePlugin = plugin;
    try {
        cache = sanitizeRuns(await loadLocalStateJsonMigrated<LanSyncRunStore>(plugin, STORAGE_KEY));
    } catch {
        cache = [];
    }
    return cache;
}

async function saveRuns(plugin: Plugin, runs: LanSyncRunRecord[]): Promise<void> {
    cache = runs.slice(0, MAX_RUNS);
    cachePlugin = plugin;
    const data: LanSyncRunStore = {version: 1, runs: cache};
    await saveLocalStateJson(STORAGE_KEY, data);
}

export async function recordLanSyncRun(
    plugin: Plugin,
    task: LanSyncTask,
    input: {
        startedAt: number;
        preview: boolean;
        trigger?: LanSyncRunTrigger;
        report?: LanSyncReport;
        phase: LanSyncRunPhase;
        message: string;
        error?: string;
    },
): Promise<void> {
    // 预览只读扫描不写入历史,避免与真正的同步运行混在一起。
    if (input.preview) return;
    const report = input.report;
    const finishedAt = Date.now();
    const record: LanSyncRunRecord = {
        id: idOf(),
        taskId: task.id,
        taskName: task.name || task.id,
        startedAt: input.startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - input.startedAt),
        trigger: normalizeTrigger(input.trigger),
        phase: input.phase,
        message: input.message,
        error: input.error,
        direction: task.direction,
        localRoot: deviceLocalRoot(task),
        remoteUrl: task.remoteUrl,
        remoteRootId: task.remoteRootId,
        details: {
            pushed: cap(report?.pushed),
            pulled: cap(report?.pulled),
            deletedRemote: cap(report?.deletedRemote),
            deletedLocal: cap(report?.deletedLocal),
            remoteDeleted: cap(report?.remoteDeleted),
            conflicts: cap(report?.conflicts),
            conflictCopies: cap(report?.conflictCopies),
            autoMerged: cap(report?.autoMerged),
            skipped: cap(report?.skipped),
            planItems: report?.plan?.length || 0,
        },
    };
    const runs = await loadRuns(plugin);
    runs.unshift(record);
    await saveRuns(plugin, runs);
}

export async function listLanSyncRuns(plugin: Plugin, taskId?: string): Promise<LanSyncRunRecord[]> {
    const runs = await loadRuns(plugin);
    return (taskId ? runs.filter(r => r.taskId === taskId) : runs).slice();
}

export async function clearLanSyncRuns(plugin: Plugin, taskId?: string): Promise<void> {
    const runs = await loadRuns(plugin);
    await saveRuns(plugin, taskId ? runs.filter(r => r.taskId !== taskId) : []);
}

export function lanTriggerLabel(trigger: LanSyncRunTrigger): string {
    if (trigger === "plan") return "计划";
    if (trigger === "auto") return "自动";
    if (trigger === "live") return "实时";
    if (trigger === "unsynced") return "未同步中心";
    return "手动";
}

export function lanPhaseLabel(run: LanSyncRunRecord): string {
    if (run.phase === "error") return "失败";
    if (run.phase === "cancelled") return "已取消";
    if (run.phase === "paused") return "已暂停";
    return "完成";
}

export function fmtLanTime(ts: number): string {
    if (!ts) return "—";
    return new Date(ts).toLocaleString();
}

export function fmtLanDuration(ms: number): string {
    if (ms < 1000) return `${ms} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    const m = Math.floor(ms / 60_000);
    const s = Math.round((ms % 60_000) / 1000);
    return `${m}m ${s}s`;
}

export function buildLanSyncHistoryReport(runs: LanSyncRunRecord[], task: LanSyncTask): string {
    const lines: string[] = [
        `# 局域网同步记录`,
        "",
        `- 任务:${task.name || task.id}`,
        `- 本端:${deviceLocalRoot(task)}`,
        `- 对端:${task.remoteUrl} · ${task.remoteRootId}`,
        `- 方向:${task.direction === "push" ? "仅推送" : task.direction === "pull" ? "仅拉取" : "拉取推送"}`,
        `- 记录数:${runs.length}`,
        "",
    ];
    if (!runs.length) {
        lines.push("暂无同步记录。运行一次「开始同步」或「执行计划」后会在这里生成记录。");
        return lines.join("\n");
    }
    lines.push(
        "| 时间 | 方式 | 结果 | 耗时 | 推送 | 拉取 | 删除 | 冲突 | 跳过 |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const run of runs) {
        const d = run.details;
        lines.push(`| ${fmtLanTime(run.startedAt)} | ${lanTriggerLabel(run.trigger)} | ${lanPhaseLabel(run)} | ${fmtLanDuration(run.durationMs)} | ${d.pushed.length} | ${d.pulled.length} | ${d.deletedRemote.length + d.deletedLocal.length} | ${d.conflicts.length + d.conflictCopies.length} | ${d.skipped.length} |`);
    }
    const errors = runs.filter(r => r.phase === "error" || r.error).slice(0, 10);
    if (errors.length) {
        lines.push("", "## 最近错误", "");
        for (const run of errors) lines.push(`- ${fmtLanTime(run.startedAt)}:${run.error || run.message || "未知错误"}`);
    }
    return lines.join("\n");
}
