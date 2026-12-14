// 局域网同步诊断报告:把当前配置、服务端/设备隧道状态、任务、
// 实时通道、最近事件与同步结果汇总成一段可复制的文本。
// 用于用户反馈问题时直接贴日志,不包含任何令牌明文。
import type {Plugin} from "siyuan";
import {isLanSyncServerRunning, lanSyncServerPort, parseLanSyncTasks} from "./lan-sync";
import {getLanSyncLiveStatus, getLanSyncStates} from "./lan-sync-runtime";
import {lanSyncAgentStatus, parseAgentConfig} from "./lan-sync-agent";
import {lanLocalIPv4} from "./lan-sync-discovery";
import {formatLanSyncEvents, listLanSyncEvents} from "./lan-sync-events";
import {fmtLanDuration, fmtLanTime, lanPhaseLabel, lanTriggerLabel, listLanSyncRuns} from "./lan-diagnostics";
import {deviceLocalRoot} from "../utils/sync-root";
import {listLanTombstones} from "./lan-sync-tombstones";
function maskToken(value: string | undefined): string {
    return value ? "(已配置)" : "(空)";
}

function eventDetail(value: string | undefined): string {
    return value ? ` — ${value}` : "";
}

function runStateLabel(state: any): string {
    if (!state) return "未运行";
    if (state.phase === "running") return `同步中${state.message ? ` · ${state.message}` : ""}`;
    if (state.phase === "paused") return "已暂停";
    if (state.phase === "error") return `失败${state.error ? ` · ${state.error}` : ""}`;
    if (state.phase === "cancelled") return "已取消";
    return state.message || "空闲";
}

export async function buildLanSyncDiagnosticsReport(plugin: Plugin & {config: any}): Promise<string> {
    const config = plugin?.config || {};
    const tasks = parseLanSyncTasks(config.lanSyncTasks);
    const states = getLanSyncStates();
    const liveStatus = getLanSyncLiveStatus();
    const agent = lanSyncAgentStatus();
    const agentConfig = parseAgentConfig(config.lanSyncAgent);
    let tombstones: Awaited<ReturnType<typeof listLanTombstones>> = [];
    try {
        tombstones = await listLanTombstones(plugin);
    } catch {
        // 墓碑存储只是辅助信息,读失败不影响诊断
    }
    const lines: string[] = [
        "# 局域网同步诊断报告",
        "",
        `- 生成时间:${new Date().toLocaleString()}`,
        `- 本机地址:${lanLocalIPv4() || "未检测到"}`,
        "",
        "## 服务端",
        "",
        `- 开关:${config.lanSyncEnabled ? "开启" : "关闭"}`,
        `- 运行:${isLanSyncServerRunning() ? "运行中" : "未运行"}`,
        `- 端口:${lanSyncServerPort() || Number(config.lanSyncPort) || 39099}`,
        `- 令牌:${maskToken(config.lanSyncToken)}`,
        "",
        "## 设备隧道(移动端 agent)",
        "",
        `- 状态:${agent.state || "unknown"}`,
        `${agent.error ? `- 错误:${agent.error}` : "- 错误:无"}`,
        `- 服务端地址:${agentConfig.serverUrl || "(未配置)"}`,
        `- 设备名:${agentConfig.device || "(未配置)"}`,
        `- 令牌:${maskToken(agentConfig.token)}`,
        "",
        `## 同步任务(${tasks.length})`,
        "",
    ];

    if (!tasks.length) {
        lines.push("暂无任务。", "");
    } else {
        for (const task of tasks) {
            const state = states[task.id];
            const live = liveStatus.watched.find(item => item.taskId === task.id);
            lines.push(
                `### ${task.name || task.id}`,
                "",
                `- 本端:${deviceLocalRoot(task)}`,
                `- 对端:${task.remoteUrl} · ${task.remoteRootId}`,
                `- 对端令牌:${maskToken(task.remoteToken)}`,
                `- 方向:${task.direction === "push" ? "仅推送" : task.direction === "pull" ? "仅拉取" : "双向"}`,
                `- 自动:${Number(task.autoMinutes) > 0 ? `${Number(task.autoMinutes)} 分钟` : "关闭"} · 实时:${task.liveSync ? "开启" : "关闭"}`,
                `- 加密:${task.encrypt ? "AES-256-GCM" : "明文"} · 删除墓碑:${tombstones.filter(t => t.taskId === task.id).length} 条(保留 30 天)`,
                `- 当前:${runStateLabel(state)}`,
                `- 实时通道:${live ? `${live.remoteWsState || "off"}${live.remoteWsError ? ` (${live.remoteWsError})` : ""}` : "未启动"}`,
                `${live?.remoteError ? `- 对端错误:${live.remoteError}` : ""}`,
            );
            if (live?.lastEventAt || live?.remoteWsLastEventAt) {
                lines.push(`- 最近触发:${new Date(Math.max(live.lastEventAt || 0, live.remoteWsLastEventAt || 0)).toLocaleString()}${live.lastEventPath ? ` · ${live.lastEventPath}` : ""}`);
            }
            lines.push("");
        }
    }

    const events = listLanSyncEvents(120);
    lines.push(`## 最近实时事件(${events.length})`, "");
    if (!events.length) {
        lines.push("暂无事件。", "");
    } else {
        for (const event of events.slice().reverse()) {
            lines.push(`- ${new Date(event.ts).toLocaleString()} [${event.source}/${event.kind}] ${event.taskName || event.taskId || "—"}:${event.message}${eventDetail(event.detail)}`);
        }
        lines.push("");
    }

    let runs: Awaited<ReturnType<typeof listLanSyncRuns>> = [];
    try {
        runs = await listLanSyncRuns(plugin);
    } catch (e) {
        lines.push(`读取同步记录失败:${(e as Error)?.message || e}`, "");
    }
    lines.push(`## 最近同步记录(${runs.length})`, "");
    if (!runs.length) {
        lines.push("暂无同步记录。", "");
    } else {
        for (const run of runs.slice(0, 30)) {
            const d = run.details;
            lines.push(`- ${fmtLanTime(run.startedAt)} [${lanTriggerLabel(run.trigger)}/${lanPhaseLabel(run)}] ${run.taskName || run.taskId} · ${fmtLanDuration(run.durationMs)} · 推送 ${d.pushed.length} / 拉取 ${d.pulled.length} / 冲突 ${d.conflicts.length + d.conflictCopies.length}${run.error ? ` · 错误:${run.error}` : ""}`);
        }
        lines.push("");
    }

    lines.push("## 事件明细", "", formatLanSyncEvents(events.slice(-60)));
    return lines.join("\n");
}
