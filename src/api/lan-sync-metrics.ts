// 局域网同步运行指标（Prometheus 文本格式）。
// 参考 Syncthing /metrics 与支持包 metrics.txt：只读当前内存/持久化统计快照，
// 不改配置、不发起网络请求、不包含令牌或密码等敏感值。
import type {Plugin} from "siyuan";
import {
    getLanHttpConnectionLimitStats,
    isLanSyncServerRunning,
    lanSyncServerPort,
    parseLanSyncTasks,
} from "./lan-sync";
import {getLanSyncStates} from "./lan-sync-runtime";
import {getLanDiscoveryChannelStatus} from "./lan-sync-discovery";
import {getLanFolderStatusSnapshots} from "./lan-sync-folder-status";
import {getLanDeviceStatsSnapshot, getLanFolderStatsSnapshot} from "./lan-sync-peer-stats";
import {getLanTransferStatsSnapshot, getLanRuntimeStatusSnapshot} from "./lan-sync-stats";
import {currentPluginVersion} from "../utils/release-notes";

export interface LanPrometheusTaskMetric {
    id: string;
    name: string;
    direction: string;
    group?: string;
    paused: boolean;
    state?: string;
    localFiles: number;
    localBytes: number;
    remoteFiles: number;
    remoteBytes: number;
    needFiles: number;
    needDeletes: number;
    needBytes: number;
    conflicts: number;
    failed: number;
    completion: number;
    lastScanMs: number;
    lastSyncMs: number;
}

export interface LanPrometheusDeviceMetric {
    id: string;
    name: string;
    active: boolean;
    lastSeenMs: number;
    connections: number;
    requests: number;
}

export interface LanPrometheusMetricsSnapshot {
    version: string;
    siyuanVersion: string;
    platform: string;
    generatedAt: string;
    serverRunning: boolean;
    serverPort: number;
    connections: {
        total: number;
        maxTotal: number;
        perIpPeers: number;
        maxPerIp: number;
        acceptedTotal: number;
        rejectedTotal: number;
    };
    transfer: {
        upBytes: number;
        downBytes: number;
        requests: number;
        errors: number;
        upRateBps: number;
        downRateBps: number;
        peakUpRateBps: number;
        peakDownRateBps: number;
    };
    runtime: {
        uptimeSec: number;
        rssBytes: number;
        heapUsedBytes: number;
        heapTotalBytes: number;
    };
    discovery: {
        ipv4Active: boolean;
        ipv6Enabled: boolean;
        ipv6Active: boolean;
    };
    tasks: LanPrometheusTaskMetric[];
    devices: LanPrometheusDeviceMetric[];
}

function num(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function escapeLabel(value: unknown): string {
    return String(value ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/"/g, "\\\"");
}

function labels(pairs: Record<string, unknown>): string {
    const parts: string[] = [];
    for (const key of Object.keys(pairs)) {
        const val = pairs[key];
        if (val === undefined || val === null) continue;
        parts.push(`${key}="${escapeLabel(val)}"`);
    }
    return parts.length ? `{${parts.join(",")}}` : "";
}

function metricLine(name: string, labelPairs: Record<string, unknown>, value: number): string {
    const n = Number(value);
    const safe = Number.isFinite(n) ? n : 0;
    const text = Number.isInteger(safe) ? String(safe) : String(Number(safe.toFixed(6)));
    return `${name}${labels(labelPairs)} ${text}`;
}

function metricHeader(name: string, help: string, type: "gauge" | "counter"): string[] {
    return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
}

/** 把收集到的快照格式化为合法的 Prometheus 文本暴露格式（按指标分组、无敏感字段）。 */
export function formatLanPrometheusMetrics(snapshot: LanPrometheusMetricsSnapshot): string {
    const out: string[] = [];
    out.push(...metricHeader("siyuan_lan_sync_info", "Plugin build information.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_info", {
        version: snapshot.version,
        siyuan_version: snapshot.siyuanVersion,
        platform: snapshot.platform,
    }, 1));
    out.push(...metricHeader("siyuan_lan_sync_generated_timestamp_seconds", "Unix timestamp when the metrics snapshot was generated.", "gauge"));
    const generatedSec = Date.parse(snapshot.generatedAt) / 1000;
    out.push(metricLine("siyuan_lan_sync_generated_timestamp_seconds", {}, Number.isFinite(generatedSec) ? generatedSec : 0));

    out.push(...metricHeader("siyuan_lan_sync_server_up", "Whether the LAN sync HTTP server is running (1=up, 0=down).", "gauge"));
    out.push(metricLine("siyuan_lan_sync_server_up", {}, snapshot.serverRunning ? 1 : 0));
    out.push(...metricHeader("siyuan_lan_sync_server_port", "Configured LAN sync HTTP server port.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_server_port", {}, snapshot.serverPort));

    out.push(...metricHeader("siyuan_lan_sync_http_connections_active", "Current active inbound HTTP connections.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_http_connections_active", {}, snapshot.connections.total));
    out.push(metricLine("siyuan_lan_sync_http_connections_max", {}, snapshot.connections.maxTotal));
    out.push(metricLine("siyuan_lan_sync_http_connections_per_ip_peers", {}, snapshot.connections.perIpPeers));
    out.push(metricLine("siyuan_lan_sync_http_connections_per_ip_max", {}, snapshot.connections.maxPerIp));
    out.push(...metricHeader("siyuan_lan_sync_http_connections_accepted_total", "Total accepted inbound HTTP connections.", "counter"));
    out.push(metricLine("siyuan_lan_sync_http_connections_accepted_total", {}, snapshot.connections.acceptedTotal));
    out.push(...metricHeader("siyuan_lan_sync_http_connections_rejected_total", "Total rejected inbound HTTP connections due to limits.", "counter"));
    out.push(metricLine("siyuan_lan_sync_http_connections_rejected_total", {}, snapshot.connections.rejectedTotal));

    out.push(...metricHeader("siyuan_lan_sync_transfer_bytes_total", "Accumulated LAN sync request/response body bytes.", "counter"));
    out.push(metricLine("siyuan_lan_sync_transfer_bytes_total", {direction: "up"}, snapshot.transfer.upBytes));
    out.push(metricLine("siyuan_lan_sync_transfer_bytes_total", {direction: "down"}, snapshot.transfer.downBytes));
    out.push(...metricHeader("siyuan_lan_sync_transfer_requests_total", "Accumulated LAN sync HTTP requests.", "counter"));
    out.push(metricLine("siyuan_lan_sync_transfer_requests_total", {}, snapshot.transfer.requests));
    out.push(...metricHeader("siyuan_lan_sync_transfer_errors_total", "Accumulated LAN sync HTTP request errors.", "counter"));
    out.push(metricLine("siyuan_lan_sync_transfer_errors_total", {}, snapshot.transfer.errors));
    out.push(...metricHeader("siyuan_lan_sync_transfer_rate_bytes_per_second", "Current and peak LAN sync transfer rates.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_transfer_rate_bytes_per_second", {direction: "up", kind: "current"}, snapshot.transfer.upRateBps));
    out.push(metricLine("siyuan_lan_sync_transfer_rate_bytes_per_second", {direction: "down", kind: "current"}, snapshot.transfer.downRateBps));
    out.push(metricLine("siyuan_lan_sync_transfer_rate_bytes_per_second", {direction: "up", kind: "peak"}, snapshot.transfer.peakUpRateBps));
    out.push(metricLine("siyuan_lan_sync_transfer_rate_bytes_per_second", {direction: "down", kind: "peak"}, snapshot.transfer.peakDownRateBps));

    out.push(...metricHeader("siyuan_lan_sync_runtime_uptime_seconds", "Plugin runtime uptime in seconds.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_runtime_uptime_seconds", {}, snapshot.runtime.uptimeSec));
    out.push(...metricHeader("siyuan_lan_sync_runtime_memory_bytes", "Plugin runtime memory usage in bytes.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_runtime_memory_bytes", {kind: "rss"}, snapshot.runtime.rssBytes));
    out.push(metricLine("siyuan_lan_sync_runtime_memory_bytes", {kind: "heap_used"}, snapshot.runtime.heapUsedBytes));
    out.push(metricLine("siyuan_lan_sync_runtime_memory_bytes", {kind: "heap_total"}, snapshot.runtime.heapTotalBytes));

    out.push(...metricHeader("siyuan_lan_sync_discovery_channel_up", "Whether each LAN discovery channel is currently active (1=up, 0=down).", "gauge"));
    out.push(metricLine("siyuan_lan_sync_discovery_channel_up", {channel: "ipv4"}, snapshot.discovery.ipv4Active ? 1 : 0));
    out.push(metricLine("siyuan_lan_sync_discovery_channel_up", {channel: "ipv6"}, snapshot.discovery.ipv6Active ? 1 : 0));
    out.push(metricLine("siyuan_lan_sync_discovery_channel_enabled", {channel: "ipv6"}, snapshot.discovery.ipv6Enabled ? 1 : 0));

    out.push(...metricHeader("siyuan_lan_sync_task_info", "Sync task metadata (always 1 per configured task).", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_info", {
            task_id: task.id,
            task_name: task.name,
            direction: task.direction,
            group: task.group || "",
            paused: task.paused ? "true" : "false",
            state: task.state || "idle",
        }, 1));
    }
    out.push(...metricHeader("siyuan_lan_sync_task_files", "File counts per sync task.", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "local"}, task.localFiles));
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "remote"}, task.remoteFiles));
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "need"}, task.needFiles));
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "need_delete"}, task.needDeletes));
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "conflicts"}, task.conflicts));
        out.push(metricLine("siyuan_lan_sync_task_files", {task_id: task.id, kind: "failed"}, task.failed));
    }
    out.push(...metricHeader("siyuan_lan_sync_task_bytes", "Byte totals per sync task.", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_bytes", {task_id: task.id, kind: "local"}, task.localBytes));
        out.push(metricLine("siyuan_lan_sync_task_bytes", {task_id: task.id, kind: "remote"}, task.remoteBytes));
        out.push(metricLine("siyuan_lan_sync_task_bytes", {task_id: task.id, kind: "need"}, task.needBytes));
    }
    out.push(...metricHeader("siyuan_lan_sync_task_completion_percent", "Task completion percentage (0-100, -1 if unavailable).", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_completion_percent", {task_id: task.id}, task.completion));
    }
    out.push(...metricHeader("siyuan_lan_sync_task_last_scan_timestamp_seconds", "Last scan timestamp per sync task.", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_last_scan_timestamp_seconds", {task_id: task.id}, task.lastScanMs > 0 ? task.lastScanMs / 1000 : 0));
    }
    out.push(...metricHeader("siyuan_lan_sync_task_last_sync_timestamp_seconds", "Last successful sync timestamp per sync task.", "gauge"));
    for (const task of snapshot.tasks) {
        out.push(metricLine("siyuan_lan_sync_task_last_sync_timestamp_seconds", {task_id: task.id}, task.lastSyncMs > 0 ? task.lastSyncMs / 1000 : 0));
    }

    out.push(...metricHeader("siyuan_lan_sync_device_active", "Whether a known device currently has an active session (1=active, 0=inactive).", "gauge"));
    for (const device of snapshot.devices) {
        out.push(metricLine("siyuan_lan_sync_device_active", {
            device_id: device.id,
            device_name: device.name,
        }, device.active ? 1 : 0));
    }
    out.push(...metricHeader("siyuan_lan_sync_device_last_seen_timestamp_seconds", "Last seen timestamp per known device.", "gauge"));
    out.push(...metricHeader("siyuan_lan_sync_device_connections_total", "Connection count per known device.", "counter"));
    out.push(...metricHeader("siyuan_lan_sync_device_requests_total", "Request count per known device.", "counter"));
    for (const device of snapshot.devices) {
        const l = {device_id: device.id, device_name: device.name};
        out.push(metricLine("siyuan_lan_sync_device_last_seen_timestamp_seconds", l, device.lastSeenMs > 0 ? device.lastSeenMs / 1000 : 0));
        out.push(metricLine("siyuan_lan_sync_device_connections_total", l, device.connections));
        out.push(metricLine("siyuan_lan_sync_device_requests_total", l, device.requests));
    }

    out.push(...metricHeader("siyuan_lan_sync_tasks_total", "Number of configured sync tasks.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_tasks_total", {}, snapshot.tasks.length));
    out.push(...metricHeader("siyuan_lan_sync_devices_total", "Number of known devices.", "gauge"));
    out.push(metricLine("siyuan_lan_sync_devices_total", {}, snapshot.devices.length));

    return out.join("\n") + "\n";
}

/** 收集当前运行态指标并返回快照与 Prometheus 文本。 */
export async function collectLanPrometheusMetrics(plugin: any): Promise<{text: string; snapshot: LanPrometheusMetricsSnapshot}> {
    const config = plugin?.config || {};
    let pluginVersion = currentPluginVersion(plugin);
    if (!pluginVersion) {
        try {
            const workspace = String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || "");
            const req = (globalThis as any)?.require;
            const fs = req?.("fs");
            const pathMod = req?.("path");
            if (workspace && fs?.readFileSync && pathMod?.join) {
                const manifest = JSON.parse(String(fs.readFileSync(pathMod.join(workspace, "data", "plugins", "siyuan-virtual-tree", "plugin.json"), "utf8") || "{}"));
                pluginVersion = String(manifest?.version || "");
            }
        } catch { /* 版本缺失不影响指标 */ }
    }
    const sys = (globalThis as any)?.siyuan?.config?.system || {};
    const siyuanVersion = String(sys.kernelVersion || sys.version || (globalThis as any)?.siyuan?.app?.version || "");
    let platform = typeof navigator !== "undefined" ? String((navigator as any).platform || "") : "";
    try { platform = String((globalThis as any)?.process?.platform || platform); } catch { /* 忽略 */ }
    const tasks = parseLanSyncTasks(config.lanSyncTasks);
    const states = getLanSyncStates();
    const folderSnapshots = getLanFolderStatusSnapshots();
    const folderByTask = new Map(folderSnapshots.map(s => [s.taskId, s]));
    const folderStats = new Map<string, any>();
    // 仅供统计的轻量查询；不触发任何磁盘扫描或网络请求。
    try {
        const stats = getLanFolderStatsSnapshot();
        for (const s of Array.isArray(stats) ? stats : []) folderStats.set(String(s.folderId || ""), s);
    } catch { /* 无统计时归零 */ }
    const taskMetrics: LanPrometheusTaskMetric[] = tasks.map(task => {
        const snap = folderByTask.get(task.id);
        const stat = folderStats.get(task.id);
        const st: any = states?.[task.id];
        const direction = String(task.direction || "bidirectional");
        const needList = Array.isArray((st as any)?.plan?.need) ? (st as any).plan.need : [];
        const conflictCount = Array.isArray((st as any)?.plan?.conflicts) ? (st as any).plan.conflicts.length : 0;
        return {
            id: String(task.id),
            name: String(task.name || task.id),
            direction,
            group: String(task.group || ""),
            paused: task.paused === true,
            state: String(st?.phase || snap?.state || (task.paused ? "paused" : "idle")),
            localFiles: num(snap?.localFiles ?? stat?.localFiles),
            localBytes: num(snap?.localBytes ?? stat?.localBytes),
            remoteFiles: num(snap?.remoteFiles ?? stat?.remoteFiles),
            remoteBytes: num(snap?.remoteBytes ?? stat?.remoteBytes),
            needFiles: num(snap?.needFiles ?? stat?.needFiles ?? needList.length),
            needDeletes: num(snap?.needDeletes ?? stat?.needDeletes),
            needBytes: num(snap?.needBytes ?? stat?.needBytes),
            conflicts: num((snap as any)?.conflicts ?? stat?.conflicts ?? conflictCount),
            failed: num((snap as any)?.failed ?? stat?.failed ?? stat?.pullErrors),
            completion: num(snap?.completion ?? stat?.completion ?? -1),
            lastScanMs: num(stat?.lastScan ?? snap?.recordedAt),
            lastSyncMs: num(stat?.lastSync ?? (st?.phase === "done" ? st?.updatedAt : 0)),
        };
    });
    const devices: LanPrometheusDeviceMetric[] = getLanDeviceStatsSnapshot().map(d => ({
        id: String(d.deviceId || ""),
        name: String(d.deviceName || d.deviceId || ""),
        active: d.active === true,
        lastSeenMs: num(d.lastSeen),
        connections: num(d.connections),
        requests: num(d.requestCount),
    }));
    const transfer = getLanTransferStatsSnapshot();
    const runtime: any = getLanRuntimeStatusSnapshot();
    const discovery = getLanDiscoveryChannelStatus();
    const connections = getLanHttpConnectionLimitStats();
    const snapshot: LanPrometheusMetricsSnapshot = {
        version: pluginVersion,
        siyuanVersion,
        platform,
        generatedAt: new Date().toISOString(),
        serverRunning: isLanSyncServerRunning(),
        serverPort: num(lanSyncServerPort()) || num(config.lanSyncPort) || 39099,
        connections: {
            total: num(connections?.total),
            maxTotal: num(connections?.maxTotal),
            perIpPeers: num(connections?.perIpPeers),
            maxPerIp: num(connections?.maxPerIp),
            acceptedTotal: num(connections?.acceptedTotal),
            rejectedTotal: num(connections?.rejectedTotal),
        },
        transfer: {
            upBytes: num(transfer.upBytes),
            downBytes: num(transfer.downBytes),
            requests: num(transfer.requests),
            errors: num(transfer.errors),
            upRateBps: num(transfer.upRateBps),
            downRateBps: num(transfer.downRateBps),
            peakUpRateBps: num(transfer.peakUpRateBps),
            peakDownRateBps: num(transfer.peakDownRateBps),
        },
        runtime: {
            uptimeSec: num(runtime?.uptimeSec),
            rssBytes: num(runtime?.rssBytes),
            heapUsedBytes: num(runtime?.heapUsedBytes),
            heapTotalBytes: num(runtime?.heapTotalBytes),
        },
        discovery: {
            ipv4Active: discovery?.ipv4Active === true,
            ipv6Enabled: discovery?.ipv6Enabled === true,
            ipv6Active: discovery?.ipv6Active === true,
        },
        tasks: taskMetrics,
        devices,
    };
    return {text: formatLanPrometheusMetrics(snapshot), snapshot};
}

export async function buildLanSyncPrometheusMetrics(plugin: any): Promise<string> {
    return (await collectLanPrometheusMetrics(plugin)).text;
}