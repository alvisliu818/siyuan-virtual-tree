// 局域网同步诊断报告:把当前配置、服务端/设备隧道状态、任务、
// 实时通道、最近事件与同步结果汇总成一段可复制的文本。
// 用于用户反馈问题时直接贴日志,不包含任何令牌明文。
import type {Plugin} from "siyuan";
import JSZip from "jszip";
import {
    getLanMinHomeDiskFreeStatus,
    getLanHttpConnectionLimitStats,
    getLanSyncConcurrencyDebug,
    isLanSyncServerRunning,
    lanSyncServerListenHost,
    lanSyncServerPort,
    normalizeLanMinHomeDiskFree,
    normalizeLanCopyRangeMethod,
    normalizeLanSyncBlockPullOrder,
    lanSyncBlockPullOrderLabel,
    normalizeLanSyncNumConnections,
    lanSyncNumConnectionsLabel,
    normalizeLanSyncHashers,
    lanSyncHashersLabel,
    normalizeLanSyncCopiers,
    lanSyncCopiersLabel,
    normalizeLanBlockIndexing,
    lanSyncBlockIndexingLabel,
    normalizeLanCrossFolderBlockReuse,
    lanSyncCrossFolderBlockReuseLabel,
    normalizeLanBlockPulling,
    lanSyncBlockPullingLabel,
    lanSyncFolderEncryptionLabel,
    isLanFolderEncryptedTask,
    normalizeLanPullMaxPendingKiB,
    normalizeLanSyncXattrFilter,
    normalizeLanSyncListenHost,
    listLanFailedItems,
    parseLanSyncTasks,
    parseLanVersionEnv,
    resolveLanMaxFolderConcurrency,
    resolveLanProgressIntervalMs,
    resolveLanPullDelaySec,
    resolveLanSyncMaxConcurrentIncomingMb,
    normalizeLanHttpMaxConnections,
    normalizeLanHttpMaxConnectionsPerIp,
    normalizeLanSyncHttpProxyUrl,
    normalizeLanSyncHttpProxyBypass,
    sanitizeLanSyncHttpProxyForDisplay,
    lanSyncCompletionPercent,
    resolveLanTaskCompression,
    describeLanTaskCompression,
    lanCompressionStatsForTest,
    getLanLinkAllowedNetworkRejectStatsForTest,
    getLanAutoAcceptStatsForTest,
    resetLanSyncBaselinesForImportedTasks,
} from "./lan-sync";
import {getLanSyncAutoDebug, getLanSyncLiveStatus, getLanSyncStates, formatLanGlobalRunConditions, normalizeLanGlobalRunConditions, describeLanWatcherIssue, formatLanRunDecision, getLanSyncForceMode, getLanRunConditionSkip, getLanRunConditionAllow} from "./lan-sync-runtime";
import {listLanRecentChanges, lanRecentActionLabel, lanRecentTypeLabel} from "./lan-sync-recent-changes";
import {getLanFolderHealthStates, refreshLanFolderHealth} from "./lan-sync-health";
import {formatLanTransferStatsDetail, getLanTransferStatsSnapshot, formatLanRuntimeStatusDetail, getLanRuntimeStatusSnapshot, getLanConnectionServiceStatus, formatLanServerStatusDetail, getLanDialStatuses, formatLanDialStatusDetail, getLanSystemErrors, formatLanSystemErrorLine} from "./lan-sync-stats";
import {lanSyncAgentStatus, parseAgentConfig, normalizeLanSyncReconnectIntervalSec} from "./lan-sync-agent";
import {getLanSyncAutoConnectDebug} from "./lan-sync-autoconnect";
import {summarizeLanPendingAccess, formatLanPendingAccessDetail} from "./lan-sync-pending";
import {summarizeLanPersistentStats, formatLanStatsSummaryDetail, getLanDeviceStatsSnapshot, getLanFolderStatsSnapshot, formatLanDeviceStatsReportLines, formatLanFolderStatsReportLines, buildLanPersistentStatsRecord} from "./lan-sync-peer-stats";
import {buildLanCompletionSnapshot, getLanTotalSyncCompletion, formatLanCompletionSummaryDetail, formatLanCompletionReportLines} from "./lan-sync-completion";
import {collectLanFolderIgnores, formatLanFolderIgnoresReportLines, summarizeLanFolderIgnores} from "./lan-sync-ignores";
import {formatLanFolderStatusReportLines, formatLanFolderStatusSummaryDetail, getLanFolderStatusSnapshots, summarizeLanFolderStatus} from "./lan-sync-folder-status";
import {listLanSyncNeedSnapshots, formatLanSyncNeedReportLines, formatLanSyncNeedSummaryDetail, summarizeLanSyncNeed, summarizeLanSyncNeedSnapshots} from "./lan-sync-need";
import {loadLanSyncFileIndex, summarizeLanSyncFileIndexBundle, summarizeLanSyncFileIndexBundles, formatLanSyncFileIndexAggregateDetail, formatLanSyncFileIndexReportLines, type LanSyncFileIndexBundle} from "./lan-sync-file-index";
import {getLanDiscoverySettings, getLanDiscoveryDebug, lanLocalIPv4, listLanRecentPeers, listLanDiscoveryRecords, buildLanDiscoveryCacheSnapshot, listLanDiscoveryDebugLogs, formatLanDiscoveryDebugLogsForCopy, LAN_DISCOVERY_DEBUG_LOG_MAX, normalizeLanAlwaysLocalNets, normalizeLanAllowedRemoteNets, normalizeLanDiscoveryMulticastAddr, normalizeLanDiscoveryInterfaceList, normalizeLanTempDeviceType, normalizeLanTempDeviceModel, normalizeLocalSendMulticastGroup, isValidLocalSendMulticastGroup, LOCALSEND_MULTICAST_GROUP_V6_DEFAULT, lanDeviceType, lanDeviceModel, getLanDiscoveryChannelStatus, describeLanDiscoveryChannels, formatLanDiscoveryErrors, getLocalSendIdentityDetails, getLocalSendIdentityDetailsAsync} from "./lan-sync-discovery";
import {formatLanSyncEvents, formatLanVerboseLogs, listLanSyncEvents, listLanVerboseLogs, normalizeLanDebugFacilities, normalizeLanDebugFacilitiesText, resolveLanSyncAuditFilePath, formatLanSystemLogLine, formatLanSystemLogTxt, getLanSystemLogCount, listLanSystemLogs, LAN_SYSTEM_LOG_MAX, LAN_HTTP_LOG_MAX, getLanHttpLogCount, listLanHttpLogs, formatLanHttpLogLine, formatLanHttpLogsForCopy} from "./lan-sync-events";
import {fmtLanDuration, fmtLanTime, lanPhaseLabel, lanTriggerLabel, listLanSyncRuns} from "./lan-diagnostics";
import {lanSyncDataFolderPath, workspaceRuntimeRoot} from "../utils/external-storage";
import {deviceLocalRoot} from "../utils/sync-root";
import {serializeLanSharedRoots} from "../utils/lan-shared-roots";
import {lanCompressionLabel, parseLanLinks, filterPausedLanDialStatuses} from "../utils/lan-links";
import {getLanTempWebSharePagesSnapshotAsync, normalizeLanTempSendMode, listLanTempOutgoingJobs, normalizeLanTempHistoryMax, lanTempWebSharePinRequired, normalizeLanTempWebSessionCookiePath, normalizeLanTempWebSessionDurationSec, getLanTempWebSessionStats, clearLanTempWebSessions} from "./lan-sync-temp";
import {describeLanTombstoneRetention, listLanTombstones, normalizeLanTombstoneRetentionDays} from "./lan-sync-tombstones";
import {getNativeRequire} from "../utils/native-require";
import {buildLanSyncPrometheusMetrics} from "./lan-sync-metrics";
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

// ===== 系统路径与版本快照（参考 Syncthing /rest/system/paths、/rest/system/version 与
// 支持包 paths.json / version-platform.json：只读展开本机路径与运行版本，不修改任何配置） =====

export interface LanSystemPathsSnapshot {
    workspace: string;
    pluginData: string;
    configFile: string;
    externalDir: string;
    lanSyncDir: string;
    auditFile: string;
    backupDir: string;
}

export interface LanSystemVersionSnapshot {
    pluginVersion: string;
    siyuanVersion: string;
    platform: string;
    arch: string;
    runtime: string;
    generatedAt: string;
}

function lanDiagWorkspaceDir(plugin?: any): string {
    try {
        if (plugin && typeof plugin.lanSyncWorkspaceDir === "function") {
            const dir = String(plugin.lanSyncWorkspaceDir() || "").trim();
            if (dir) return dir;
        }
    } catch { /* 回退到全局工作空间配置 */ }
    return String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || "").trim();
}

/** 插件实例本身不暴露版本号，桌面端从工作空间插件目录的 plugin.json 只读读取（失败返回空串）。 */
function readLanPluginManifestVersion(workspace: string): string {
    try {
        const req = getNativeRequire();
        const fs = req?.("fs");
        const pathMod = req?.("path");
        if (!workspace || !fs?.readFileSync || !pathMod?.join) return "";
        const file = pathMod.join(workspace, "data", "plugins", "siyuan-virtual-tree", "plugin.json");
        const parsed = JSON.parse(String(fs.readFileSync(file, "utf8") || "{}"));
        return String(parsed?.version || "").trim();
    } catch {
        return "";
    }
}

/** 0.6.693：诊断报告/支持包读取插件清单版本时优先使用 fs.promises，缺失时回退同步读取。 */
async function readLanPluginManifestVersionAsync(workspace: string): Promise<string> {
    try {
        const req = getNativeRequire();
        const fs = req?.("fs");
        const pathMod = req?.("path");
        if (!workspace || !pathMod?.join) return "";
        const file = pathMod.join(workspace, "data", "plugins", "siyuan-virtual-tree", "plugin.json");
        const raw: any = typeof fs?.promises?.readFile === "function"
            ? await fs.promises.readFile(file, "utf8")
            : (fs?.readFileSync ? fs.readFileSync(file, "utf8") : "");
        if (!raw) return "";
        const parsed = JSON.parse(String(raw));
        return String(parsed?.version || "").trim();
    } catch {
        return "";
    }
}

export function getLanSystemPathsSnapshot(plugin?: any): LanSystemPathsSnapshot {
    const config = plugin?.config || {};
    let pathMod: any = null;
    try { pathMod = getNativeRequire()?.("path") || null; } catch { pathMod = null; }
    const joinPath = (...parts: string[]): string => {
        const valid = parts.filter(p => !!p);
        if (!valid.length) return "";
        try {
            if (pathMod?.join) return String(pathMod.join(...valid));
        } catch { /* 退化手动拼接 */ }
        const sep = pathMod?.sep || "/";
        return valid.join(sep).replace(/[\\/]+/g, sep);
    };
    const workspace = lanDiagWorkspaceDir(plugin);
    const pluginData = workspace ? joinPath(workspace, "data", "storage", "petal", "siyuan-virtual-tree") : "";
    const externalRoot = String(config.externalStorageRoot || "");
    const externalDir = workspace ? workspaceRuntimeRoot(externalRoot, workspace) : "";
    const lanSyncDir = workspace ? lanSyncDataFolderPath(externalRoot, String(config.lanSyncDataDir || ""), workspace) : "";
    const auditFile = config.lanSyncAuditEnabled === true
        ? (resolveLanSyncAuditFilePath(String(config.lanSyncAuditFile || ""), workspace, externalRoot, String(config.lanSyncDataDir || "")) || "")
        : "";
    const rawBackup = normalizeLanSyncBackupDirInput(config.lanSyncBackupDir);
    const backupDir = rawBackup
        ? (resolveLanSyncBackupDir(String(config.lanSyncBackupDir || ""), workspace) || "")
        : "";
    return {
        workspace,
        pluginData,
        configFile: pluginData ? joinPath(pluginData, "config.json") : "",
        externalDir,
        lanSyncDir,
        auditFile,
        backupDir,
    };
}

function buildLanSystemVersionSnapshot(plugin: any, pluginVersionInput: string): LanSystemVersionSnapshot {
    const sys = (globalThis as any)?.siyuan?.config?.system || {};
    const app = (globalThis as any)?.siyuan || {};
    let platform = typeof navigator !== "undefined" ? String((navigator as any).platform || "") : "";
    let arch = "";
    let runtime = "";
    try {
        const osMod = getNativeRequire()?.("os");
        if (osMod) {
            platform = String(osMod.platform?.() || platform);
            arch = String(osMod.arch?.() || "");
        }
        const proc = (globalThis as any).process;
        if (proc?.versions) {
            const electron = String(proc.versions.electron || "");
            const node = String(proc.versions.node || "");
            runtime = [electron ? `Electron ${electron}` : "", node ? `Node ${node}` : ""].filter(Boolean).join(" / ");
        }
    } catch { /* 非桌面端降级到 navigator 信息 */ }
    return {
        pluginVersion: String(pluginVersionInput || ""),
        siyuanVersion: String(sys.kernelVersion || sys.version || app?.app?.version || ""),
        platform,
        arch,
        runtime,
        generatedAt: new Date().toISOString(),
    };
}

export function getLanSystemVersionSnapshot(plugin?: any): LanSystemVersionSnapshot {
    const workspace = lanDiagWorkspaceDir(plugin);
    const pluginVersion = String(
        (plugin as any)?.manifest?.version
        || (plugin as any)?.version
        || readLanPluginManifestVersion(workspace)
        || ""
    );
    return buildLanSystemVersionSnapshot(plugin, pluginVersion);
}

async function getLanSystemVersionSnapshotAsync(plugin?: any): Promise<LanSystemVersionSnapshot> {
    const workspace = lanDiagWorkspaceDir(plugin);
    let pluginVersion = String((plugin as any)?.manifest?.version || (plugin as any)?.version || "");
    if (!pluginVersion) pluginVersion = await readLanPluginManifestVersionAsync(workspace);
    return buildLanSystemVersionSnapshot(plugin, pluginVersion);
}

export function formatLanSystemPathsDetail(paths: LanSystemPathsSnapshot): string {
    if (!paths) return "未解析";
    return [
        `工作空间 ${paths.workspace || "未解析"}`,
        `插件数据 ${paths.pluginData || "未解析"}`,
        `配置 ${paths.configFile || "未解析"}`,
        `外部目录 ${paths.externalDir || "未解析"}`,
        `局域网同步目录 ${paths.lanSyncDir || "未解析"}`,
        `审计日志 ${paths.auditFile || "未启用/未解析"}`,
        `备份目录 ${paths.backupDir || "未设置/未解析"}`,
    ].join(" · ");
}

export function formatLanSystemVersionDetail(info: LanSystemVersionSnapshot): string {
    if (!info) return "未知版本";
    const platform = `${info.platform || "未知平台"}${info.arch ? `/${info.arch}` : ""}`;
    const parts = [
        `插件 ${info.pluginVersion || "未知"}`,
        `思源 ${info.siyuanVersion || "未知"}`,
        platform,
    ];
    if (info.runtime) parts.push(info.runtime);
    return parts.join(" · ");
}

export async function buildLanSyncDiagnosticsReport(plugin: Plugin & {config: any}): Promise<string> {
    const config = plugin?.config || {};
    const tasks = parseLanSyncTasks(config.lanSyncTasks);
    const linkStore = parseLanLinks(config.lanLinks);
    const conditionedLinkCount = linkStore.links.filter(l => l.role === "agent" && l.conditions?.enabled === true).length;
    const pausedLinkCount = linkStore.links.filter(l => l.paused === true).length;
    const groupedLinkCount = linkStore.links.filter(l => !!l.group).length;
    const requestLimitLinkCount = linkStore.links.filter(l => l.role === "server" && typeof l.maxRequestKiB === "number").length;
    const compressionLinkCount = linkStore.links.filter(l => l.compression === "metadata" || l.compression === "always" || l.compression === "never").length;
    const untrustedLinkCount = linkStore.links.filter(l => l.untrusted === true).length;
    const allowedNetworkLinkCount = linkStore.links.filter(l => Array.isArray(l.allowedNetworks) && l.allowedNetworks.length > 0).length;
    const allowedNetworkRejectStats = getLanLinkAllowedNetworkRejectStatsForTest();
    const autoAcceptLinkCount = linkStore.links.filter(l => l.autoAcceptFolders === true && l.untrusted !== true).length;
    const ignoredFoldersLinkCount = linkStore.links.filter(l => Array.isArray(l.ignoredFolders) && l.ignoredFolders.length > 0).length;
    const autoAcceptStats = getLanAutoAcceptStatsForTest();
    const introducerLinkCount = linkStore.links.filter(l => l.introducer === true && l.untrusted !== true).length;
    const skipIntroLinkCount = linkStore.links.filter(l => l.skipIntroductionRemovals === true && l.untrusted !== true).length;
    const introducedLinkCount = linkStore.links.filter(l => !!l.introducedBy).length;
    const compressionStats = lanCompressionStatsForTest();
    const savedBytes = (raw: number, wire: number): number => Math.max(0, raw - wire);
    const states = getLanSyncStates();
    const liveStatus = getLanSyncLiveStatus();
    // 生成诊断前强制刷新一次文件夹健康（stat 开销很小），避免报告里的目录/标记状态过期
    try {
        await refreshLanFolderHealth(plugin, {force: true});
    } catch { /* 健康检查失败不影响其它诊断内容 */ }
    const healthStates = getLanFolderHealthStates();
    const transferStats = getLanTransferStatsSnapshot();
    const runtimeStatus = getLanRuntimeStatusSnapshot();
    const discoveryChannels = getLanDiscoveryChannelStatus();
    const serverStatus = getLanConnectionServiceStatus();
    const dialStatuses = filterPausedLanDialStatuses(getLanDialStatuses(), linkStore);
    const systemErrors = getLanSystemErrors();
    const systemLogs = listLanSystemLogs({limit: LAN_SYSTEM_LOG_MAX});
    const systemLogCount = getLanSystemLogCount();
    const pendingAccess = summarizeLanPendingAccess();
    const persistentStats = summarizeLanPersistentStats();
    const deviceStats = getLanDeviceStatsSnapshot();
    const folderStats = getLanFolderStatsSnapshot();
    const completionSnapshot = buildLanCompletionSnapshot();
    const completionTotal = getLanTotalSyncCompletion({connectedDeviceIds: completionSnapshot.devices.map(d => d.deviceId)});
    const folderStatusSnapshots = getLanFolderStatusSnapshots();
    const folderStatusSummary = summarizeLanFolderStatus(folderStatusSnapshots);
    let needSnapshots: Awaited<ReturnType<typeof listLanSyncNeedSnapshots>> = [];
    try {
        needSnapshots = await listLanSyncNeedSnapshots(plugin);
    } catch { /* 待处理清单只读失败不影响其它诊断内容 */ }
    const needSummary = summarizeLanSyncNeedSnapshots(needSnapshots);
    let fileIndexBundles: LanSyncFileIndexBundle[] = [];
    try {
        for (const task of tasks) {
            const localRoot = deviceLocalRoot(task as any) || String(task.localRoot || "");
            fileIndexBundles.push(await loadLanSyncFileIndex(plugin as any, {id: task.id, name: task.name || task.id, localRoot}));
        }
    } catch { /* 文件索引只读失败不影响其它诊断内容 */ }
    const fileIndexSummaries = fileIndexBundles.map(summarizeLanSyncFileIndexBundle);
    const fileIndexAggregate = summarizeLanSyncFileIndexBundles(fileIndexBundles);
    let folderIgnores: Awaited<ReturnType<typeof collectLanFolderIgnores>> = [];
    try {
        folderIgnores = await collectLanFolderIgnores(tasks);
    } catch { /* 读取 .stignore 失败不影响其它诊断内容 */ }
    const systemPaths = getLanSystemPathsSnapshot(plugin);
    const versionInfo = await getLanSystemVersionSnapshotAsync(plugin);
    const localSendIdentityDetails = await getLocalSendIdentityDetailsAsync(plugin as any).catch(() => null);
    let webSharePages: Awaited<ReturnType<typeof getLanTempWebSharePagesSnapshotAsync>>;
    try {
        webSharePages = await getLanTempWebSharePagesSnapshotAsync(plugin);
    } catch (e) {
        webSharePages = {
            desktop: !!getNativeRequire(),
            dir: "",
            files: [],
            loaded: [],
            missing: [],
            errors: [String((e as any)?.message || e)],
        };
    }
    const agent = lanSyncAgentStatus();
    const agentConfig = parseAgentConfig(config.lanSyncAgent);
    let tombstones: Awaited<ReturnType<typeof listLanTombstones>> = [];
    try {
        tombstones = await listLanTombstones(plugin);
    } catch {
        // 墓碑存储只是辅助信息,读失败不影响诊断
    }
    let failedItems: Awaited<ReturnType<typeof listLanFailedItems>> = [];
    try {
        failedItems = await listLanFailedItems(plugin as any);
    } catch {
        // 失败项存储只读失败不影响诊断
    }
    const lines: string[] = [
        "# 局域网同步诊断报告",
        "",
        `- 生成时间:${new Date().toLocaleString()}`,
        `- 本机地址:${lanLocalIPv4(plugin) || "未检测到"}`,
        `- 版本与平台:${formatLanSystemVersionDetail(versionInfo)}（参考 /rest/system/version 与支持包 version-platform.json）`,
        `- 系统路径:${formatLanSystemPathsDetail(systemPaths)}（参考 /rest/system/paths）`,
        "",
        "## 服务端",
        "",
        `- 开关:${config.lanSyncEnabled ? "开启" : "关闭"}`,
        `- 运行:${isLanSyncServerRunning() ? "运行中" : "未运行"}`,
        `- 端口:${lanSyncServerPort() || Number(config.lanSyncPort) || 39099}`,
        `- 监听地址:${normalizeLanSyncListenHost(config.lanSyncListenHost)}${isLanSyncServerRunning() && lanSyncServerListenHost() ? `（实际绑定 ${lanSyncServerListenHost()}）` : ""}（参考 ListenAddresses）`,
        `- 服务监听:${formatLanServerStatusDetail(serverStatus)}（参考 /rest/system/status 的 connectionServiceStatus）`,
        `- 始终视为局域网的网段:${normalizeLanAlwaysLocalNets(config.lanSyncAlwaysLocalNets).join(", ") || "未配置"}（参考 AlwaysLocalNets；本机网卡同网段地址自动视为局域网）`,
        `- 工作空间最小磁盘余量:${(() => { const st = getLanMinHomeDiskFreeStatus(plugin); if (!st.spec) return "关闭（参考 MinHomeDiskFree）"; const mb = (b: number) => `${(b / 1048576).toFixed(0)} MB`; return `${st.spec}（保留 ${mb(st.marginBytes)}${st.freeBytes !== null ? `；当前可用 ${mb(st.freeBytes)}` : ""}）`; })()}`,
        `- 连接时覆盖远端设备名称:${config.lanSyncOverwriteRemoteDevNames === true ? "开启" : "关闭"}（参考 OverwriteRemoteDeviceNamesOnConnect）`,
        `- 令牌:${maskToken(config.lanSyncToken)}`,
        `- 并发同步上限:${resolveLanMaxFolderConcurrency(config.lanSyncMaxFolderConcurrency)}${Number(config.lanSyncMaxFolderConcurrency) < 0 ? "（不限）" : "（参考 MaxFolderConcurrency）"}`,
        `- 删除墓碑保留期:${describeLanTombstoneRetention(config)}（参考 DBDeleteRetentionInterval / 7a76685d7：默认 455 天 = 15 个月 / 10920 小时；0 = 永久保留；正数下限 1 天 = 24 小时）`,
        `- 进度刷新间隔:${resolveLanProgressIntervalMs(config.lanSyncProgressIntervalSec)} ms${resolveLanProgressIntervalMs(config.lanSyncProgressIntervalSec) === 0 ? "（不节流）" : "（参考 ProgressUpdateIntervalS / ScanProgressIntervalS）"}`,
        `- 最大并发入站请求:${resolveLanSyncMaxConcurrentIncomingMb(config.lanSyncMaxConcurrentIncomingMb)} MB${resolveLanSyncMaxConcurrentIncomingMb(config.lanSyncMaxConcurrentIncomingMb) <= 0 ? "（不限）" : "（参考 MaxConcurrentIncomingRequestKiB）"}`,
        `- 同步服务连接限额:总连接 ${normalizeLanHttpMaxConnections(config.lanSyncMaxConnections) === 0 ? "不限" : normalizeLanHttpMaxConnections(config.lanSyncMaxConnections)} · 单 IP ${normalizeLanHttpMaxConnectionsPerIp(config.lanSyncMaxConnectionsPerIp) === 0 ? "不限" : normalizeLanHttpMaxConnectionsPerIp(config.lanSyncMaxConnectionsPerIp)}（参考 ConnectionLimitEnough / ConnectionLimitMax 思路与互传协议 http 连接限额；回环地址不限单 IP）`,
        `- 出站 HTTP/HTTPS 代理:${normalizeLanSyncHttpProxyUrl(config.lanSyncHttpProxyUrl) ? `${sanitizeLanSyncHttpProxyForDisplay(config.lanSyncHttpProxyUrl)}（排除 ${normalizeLanSyncHttpProxyBypass(config.lanSyncHttpProxyBypass)}；桌面端 CONNECT 隧道，移动端明确提示仅桌面端）` : "未配置（直连）"}（参考 Dialer HTTP/HTTPS CONNECT 代理）`,
        `- 断线重连间隔:${normalizeLanSyncReconnectIntervalSec(config.lanSyncReconnectIntervalSec)} 秒（参考 ReconnectIntervalS）`,
        `- 局域网内限速:${config.lanSyncLimitBandwidthInLan === false ? "关闭（局域网/本机地址跳过限速）" : "开启"}（参考 LimitBandwidthInLan）`,
        `- 配置备份密码:${String(config.lanSyncBackupPassword || "") ? "已设置（AES-GCM，密码不写入导出备份/诊断）" : "未设置（明文备份）"}（参考安卓端 PREF_BACKUP_PASSWORD）`,
        `- 配置备份目录:${(() => { const raw = normalizeLanSyncBackupDirInput(config.lanSyncBackupDir); if (!raw) return "未设置（导出走浏览器下载）"; const resolved = resolveLanSyncBackupDir(raw, String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || "")); return resolved || "无法解析（仅桌面端可用）"; })()}（参考安卓端 PREF_BACKUP_REL_PATH_TO_ZIP）`,
        `- 只读文件/目录写入兼容:开启（参考 inWritableDir / BasicFilesystem.Remove；只读父目录临时放宽并恢复，只读文件覆盖/删除前清只读属性）`,
        `- 后台同步低优先级:${config.lanSyncLowPriority === true ? "开启（后台服务降为最低优先级）" : "关闭"}（参考 SetLowPriority）`,
        `- 同步时间显示精确时间:${config.lanSyncShowExactTimes === true ? "开启" : "关闭"}（参考安卓端 PREF_SHOW_EXACT_TIMES）`,
        `- 全局运行条件:${formatLanGlobalRunConditions(config)}`,
        `- 设备级自定义同步条件:${conditionedLinkCount} 条 agent 连接方式启用（参考安卓端 PREF_OBJECT_PREFIX_DEVICE）`,
        `- 连接方式:${linkStore.links.length} 条 · 已暂停 ${pausedLinkCount} 条（参考 DeviceConfiguration.Paused）· 已分组 ${groupedLinkCount} 条（DeviceConfiguration.Group）· 入站请求预算自定义 ${requestLimitLinkCount} 条（DeviceConfiguration.MaxRequestKiB）· 传输压缩已配置 ${compressionLinkCount} 条（DeviceConfiguration.Compression：never/metadata/always）· 不受信任设备 ${untrustedLinkCount} 条（DeviceConfiguration.Untrusted：仅允许接收端加密目录或仅推送加密密码任务）· 设备级允许网络 ${allowedNetworkLinkCount} 条（DeviceConfiguration.AllowedNetworks：CIDR/IP 与 !拒绝按顺序首命中，入站校验来源 IP、出站校验对端地址）· 允许网络已拒绝入站请求 ${allowedNetworkRejectStats.total} 次 · 自动接受共享目录 ${autoAcceptLinkCount} 条（DeviceConfiguration.AutoAcceptFolders：入站未知 rootId 自动在默认接收目录建立共享根）· 忽略共享目录 ${ignoredFoldersLinkCount} 条（DeviceConfiguration.IgnoredFolders：入站不自动接受也不记待确认）· 已自动接受 ${autoAcceptStats.total} 次 · 已忽略入站目录请求 ${autoAcceptStats.ignored} 次 · 引入者设备 ${introducerLinkCount} 条（DeviceConfiguration.Introducer：已认证对端 ping 时返回本机其他电脑端链路供自动引入）· 保留引入设备 ${skipIntroLinkCount} 条（SkipIntroductionRemovals：引入清单不再列出时保留已引入链路）· 自动引入链路 ${introducedLinkCount} 条（IntroducedBy）`,
        `- 待确认访问:${formatLanPendingAccessDetail(pendingAccess)}（参考 /rest/cluster/pending/devices、/rest/cluster/pending/folders）`,
        `- 设备与文件夹统计:${formatLanStatsSummaryDetail(persistentStats)}（参考 /rest/stats/device、/rest/stats/folder 与 安卓端 RestApi 的 DeviceStat lastSeen 缓存）`,
        `- 对端完成度与总体同步进度:${formatLanCompletionSummaryDetail(completionTotal, {allRecordedDevices: true})}（参考 /rest/db/completion?device= 与 安卓端 RemoteCompletion / LocalCompletion / RestApi.getTotalSyncCompletion）`,
        `- 文件夹状态:${formatLanFolderStatusSummaryDetail(folderStatusSummary)}（参考 /rest/db/status 与 安卓端 FolderStatus / RestApi.getFolderStatus）`,
        `- 待处理清单:${formatLanSyncNeedSummaryDetail(needSummary)}（参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files）`,
        `- 文件索引:${formatLanSyncFileIndexAggregateDetail(fileIndexAggregate)}（参考 /rest/db/browse、/rest/db/file 与 Web GUI 文件索引浏览/详情）`,
        `- 任务本机文件监听:任务级 FSWatcherEnabled 可用（关闭后不再 fs.watch 本机目录，仍接收对端实时通知；本机改动靠自动同步或定时重扫发现）`,
        "",
        "",
        "## 设备发现",
        "",
        `- 开关:${getLanDiscoverySettings(plugin).enabled ? "开启" : "关闭"}`,
        `- UDP 端口:${getLanDiscoverySettings(plugin).port}`,
        `- 广播间隔:${getLanDiscoverySettings(plugin).intervalSec} 秒`,
        `- 在线设备超时:${getLanDiscoverySettings(plugin).timeoutSec} 秒（参考第三方局域网互传客户端 discoveryTimeout，同时作用于同步发现与互传组播发现）`,
        `- 发现网卡白名单:${getLanDiscoverySettings(plugin).interfaceWhitelist.join(", ") || "未配置（不限制）"}（参考第三方局域网互传客户端 networkWhitelist）`,
        `- 发现网卡黑名单:${getLanDiscoverySettings(plugin).interfaceBlacklist.join(", ") || "未配置（不限制）"}（参考第三方局域网互传客户端 networkBlacklist）`,
        `- IPv6 组播发现:${getLanDiscoverySettings(plugin).multicastEnabled ? "开启" : "关闭"} · 地址 ${getLanDiscoverySettings(plugin).multicastAddr}（参考 LocalAnnMCAddr / lib/beacon/multicast.go）`,
        `- 发现公告携带本机地址:${plugin?.config?.lanDiscoveryAnnounceAddresses !== false ? "开启（公告附带本机网卡地址）" : "关闭（公告不附带 addrs，对端按数据包来源地址识别）"}（参考 Options.AnnounceLANAddresses）`,
        `- 第三方互传组播发现:IPv4 ${getLanDiscoverySettings(plugin).localSendMulticastGroup}:53317 · IPv6 [${LOCALSEND_MULTICAST_GROUP_V6_DEFAULT}]:53317（参考第三方局域网互传客户端 multicastGroup / group_v6，启动与刷新时按 100ms / 500ms / 2000ms 突发公告并按网卡逐地址发送）`,
        `- 临时传送设备标识:类型 ${lanDeviceType(plugin)} · 型号 ${lanDeviceModel(plugin)}（参考第三方局域网互传客户端 DeviceType / deviceModel）`,
        `- 临时传送接收历史:${plugin?.config?.lanTempSaveHistory === false ? "关闭" : "开启"} · 最多保留 ${normalizeLanTempHistoryMax(plugin?.config?.lanTempHistoryMax)} 条（参考局域网互传客户端调整接收历史上限；默认 500，范围 1~5000）`,
        `- 网页互传会话 Cookie:${(() => { const s = getLanTempWebSessionStats(plugin); const dur = s.noExpiry ? "永不过期" : `${s.durationSec} 秒`; return `路径 ${s.path} · 有效期 ${dur} · 活跃 ${s.activeSessions}/${s.maxActiveSessions} · 一次性登录令牌 ${s.activeLoginTokens}/${s.maxLoginTokens}（${Math.round(s.loginTokenTtlMs / 1000)} 秒有效）${s.pinRequired ? "" : "（未设置 PIN，不签发）"}`; })()}（0.6.672 参考 SessionCookiePath / SessionCookieDuration（987e63117）：PIN 通过后签发 HttpOnly; SameSite=Lax Cookie，默认路径 /、默认 7 天，最多 25 个会话滑过期；0.6.673 参考 magic token（9da9c11ef）：「在浏览器打开」签发 10 秒一次性免 PIN 登录令牌，消费后建会话 Cookie 并 307 去除 URL token；改 PIN、关闭网页互传或点「清除全部网页互传会话」立即失效）`,
        `- 网页互传自定义模板:${(() => { const s = webSharePages; if (!s.desktop) return "当前端不支持本地文件系统，使用内嵌页面"; if (!s.loaded.length) return `未加载自定义页面（目录 ${s.dir || "未解析"}；缺失时使用内嵌页面）`; return `已加载 ${s.loaded.join("、")}（目录 ${s.dir}）${s.errors.length ? `；异常 ${s.errors.join("；")}` : ""}`; })()}（参考互传协议 deab2010：upload.html / download.html / error-403.html，单页 ≤2 MiB，缺失自动回退内嵌页面）`,
        `- 发现通道:${describeLanDiscoveryChannels(discoveryChannels)}（参考安卓端 StatusFragment announce server 的 connected/total 语义；广播需本机同步服务正在运行）`,
        `- 发现错误:${formatLanDiscoveryErrors(discoveryChannels) || "无"}（参考 /rest/system/status discoveryErrors）`,
        `- 最近在线设备缓存:${listLanRecentPeers().length} 台（参考安卓端 PREF_CACHE_DEVICE_LASTSEEN_*；保留 30 天，不缓存令牌）`,
        `- 设备发现记录:${(() => { const records = listLanDiscoveryRecords(); const channels = records.reduce((n, r) => n + r.channels.length, 0); const logs = records.reduce((n, r) => n + r.logs.length, 0); return `${records.length} 台 · ${channels} 个通道 · ${logs} 条观察日志`; })()}（参考互传协议 discovery/store.rs：记录组播公告、出站可达/失败与入站请求；HTTPS 指纹验证后忽略未认证 HTTP 观察；每台最多 100 条日志）`,
        `- 发现缓存:${(() => { const cache = buildLanDiscoveryCacheSnapshot(); return `${cache.length} 台 · ${cache.reduce((n, e) => n + e.addresses.length, 0)} 个地址`; })()}（参考 /rest/system/discovery：按设备 ID 汇总当前发现的 protocol://host:port 地址与最近发现时间，不落盘、不含令牌）`,
        `- 发现调试日志:${listLanDiscoveryDebugLogs().length} 条（参考互传协议 DiscoveryDebugPage：会话内存环形缓冲最多 ${LAN_DISCOVERY_DEBUG_LOG_MAX} 条，格式 [HH:mm:ss] 文本；可在局域网收发调试窗口「设备发现」页签查看、主动公告、复制或清空）`,
        "",
        `## 待确认访问(${pendingAccess.pendingDevices} 台设备 / ${pendingAccess.pendingFolders} 个共享目录)`,
        "",
        `- 机制:${formatLanPendingAccessDetail(pendingAccess)}；待确认记录保留 7 天、最多 50 条，已忽略列表持久保存；参考 /rest/cluster/pending/devices、/rest/cluster/pending/folders`,
        ...(pendingAccess.totalPending || pendingAccess.ignoredDevices || pendingAccess.ignoredFolders
            ? formatLanPendingAccessDetail(pendingAccess, true).split("\n").slice(1).map(line => line.startsWith("  - ") ? line : `  - ${line}`)
            : ["  - 暂无待确认访问。"]),
        "",
        `## 设备与文件夹统计(${deviceStats.length} 台设备 / ${folderStats.length} 个任务)`,
        "",
        "- 机制:持久化保存在本机 localStorage（设备最多 100 台、任务最多 100 个）；设备最近访问来自鉴权通过的远端请求或客户端成功访问，访问间隔超过 60 秒视为新连接会话并冻结上一会话时长；任务最近扫描/最近同步来自实际同步与预览运行，最近文件记录最近一次变更并标注是否删除（参考 /rest/stats/device、/rest/stats/folder 与 安卓端 RestApi 的 lastSeen 缓存；本插件 lastFile 覆盖拉取/推送/删除，不限于拉取）",
        ...formatLanDeviceStatsReportLines(deviceStats, true),
        ...formatLanFolderStatsReportLines(folderStats, true),
        "",
        `## 对端完成度与总体同步进度(${completionSnapshot.records.length} 条记录)`,
        "",
        "- 机制:每轮预览/同步按最终计划中对端还需拉取/删除的路径估算对端完成度（完成度 = 全局字节 - 对端还需字节），与本机完成度一起持久化到 localStorage（最多 200 条）；设备完成度忽略 0% 与 100% 后取平均，总体同步进度为本机任务完成度与在线设备对端完成度的平均（参考 /rest/db/completion?device=、安卓端 RemoteCompletion / LocalCompletion / RestApi.getTotalSyncCompletion）",
        ...formatLanCompletionReportLines(completionSnapshot.records, completionSnapshot.devices),
        "",
        `## 忽略规则（.stignore，${folderIgnores.length} 个任务）`,
        "",
        "- 机制:逐任务读取本端根目录 .stignore（不读取对端），解析 #include/#escape 得到展开规则后与任务黑名单按运行时相同顺序匹配（.stignore 在前、任务黑名单在后，按顺序首条命中生效，! 例外规则需写在对应忽略规则之前；存在未锚定或多级 ! 例外规则时被忽略目录不可直接跳过，扫描器继续下探寻找被重新包含的文件（CanSkipDir 语义），普通忽略目录仍提前剪枝）；仅任务忽略规则语法为 glob（.stignore 风格）时生效；保存空内容会删除该文件；参考 /rest/db/ignores 与 安卓端 RestApi.getFolderIgnoreList/postFolderIgnoreList",
        ...formatLanFolderIgnoresReportLines(folderIgnores),
        "",
        `## 文件夹状态（/rest/db/status，${folderStatusSnapshots.length} 个任务）`,
        "",
        "- 机制:每轮预览/同步结束记录任务状态（空闲/已暂停/错误）、触发方式、状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度、对端完成度、忽略规则数、无效文件名、仅拉取未回传、失败项与文件夹健康/监听异常；出错且无本轮统计时沿用上次扫描统计；文件级协议不记录目录/符号链接与块级版本序列；参考 /rest/db/status 与 安卓端 FolderStatus / RestApi.getFolderStatus",
        ...formatLanFolderStatusReportLines(folderStatusSnapshots),
        "",
        `## 待处理项与仅拉取清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged，${needSnapshots.length} 个任务）`,
        "",
        "- 机制:每轮预览/同步保存各任务最新待处理清单到库外 local-state（每任务一份，最多 200 个任务、每清单最多 20000 项）：本端待处理项按最终计划记录上传/下载/删除对端/对端已删除/冲突/跳过，对端还需与摘要统计 remoteNeedFiles 同源，仅拉取本机变更来自仅拉取保护的修改/新增/删除；出错且无新计划时沿用上次清单并标记；文件级协议不区分 的 progress/queued/rest 运行队列与块级字段；参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI neededFilesModalView / remoteNeededFilesModalView / localChangedFilesModalView",
        ...formatLanSyncNeedReportLines(needSnapshots),
        "",
        `## 文件索引与单文件详情（/rest/db/browse、/rest/db/file，${fileIndexSummaries.length} 个任务）`,
        "",
        "- 机制:文件索引由上次同步基线（本机/对端大小、修改时间、可选哈希）、最新待处理清单、失败项、历史版本与最近变更汇总而成，不重新扫描磁盘或网络；单文件详情在本机实时 stat 文件存在/大小/修改时间；文件级协议不记录目录/符号链接、块哈希与版本向量；参考 /rest/db/browse 与 /rest/db/file",
        ...formatLanSyncFileIndexReportLines(fileIndexSummaries),
        "",
        "## 会话传输统计",
        "",
        `- ${formatLanTransferStatsDetail(transferStats, false)}`,
        `- 运行状态:${formatLanRuntimeStatusDetail(runtimeStatus, discoveryChannels)}（参考 /rest/system/status 的 uptime/sys 与 安卓端 StatusFragment 的运行时长/内存占用）`,
        `- 最近连接尝试:${formatLanDialStatusDetail(dialStatuses, false)}（参考 /rest/system/status lastDialStatus；仅记录最近一次直连/内核代理连接结果）`,
        `- 传输压缩统计:请求压缩 ${compressionStats.requestCompressed} 次（${compressionStats.requestRawBytes} → ${compressionStats.requestWireBytes} 字节，节省 ${savedBytes(compressionStats.requestRawBytes, compressionStats.requestWireBytes)} 字节）· 响应压缩 ${compressionStats.responseCompressed} 次（${compressionStats.responseRawBytes} → ${compressionStats.responseWireBytes} 字节，节省 ${savedBytes(compressionStats.responseRawBytes, compressionStats.responseWireBytes)} 字节）· 编码失败 ${compressionStats.encodeErrors} · 解码失败 ${compressionStats.decodeErrors}（参考 DeviceConfiguration.Compression：业务 JSON 请求/响应以 gzip+base64 传输，metadata 仅压缩元数据、always 同时压缩文件内容）`,
        "- 说明:统计本机本次插件运行会话内的局域网同步 HTTP 请求体/响应体与远端非回环入站数据；不含临时收发与发现广播（参考安卓端 StatusFragment 的上传/下载速率与累计流量）。",
        "",
        `## 系统错误(${systemErrors.length})`,
        "",
        `- 机制:内存环形缓冲最多 100 条，连续相同错误合并计数（×N），需手动清除；参考 /rest/system/error、/rest/system/error/clear 与支持包 errors.json`,
        ...(systemErrors.length
            ? systemErrors.slice(-100).map(e => `- ${formatLanSystemErrorLine(e, true)}`)
            : ["- 暂无系统错误。"]),
        "",
        `## 系统日志(${systemLogCount})`,
        "",
        `- 机制:内存环形缓冲最多 ${LAN_SYSTEM_LOG_MAX} 条（当前 ${systemLogCount} 条），记录同步事件、详细调试日志与系统错误，需手动清除；参考 /rest/system/log、/rest/system/log.txt 与 安卓端 LogActivity`,
        `- 级别统计:${(["DEBUG", "INFO", "WARN", "ERROR"] as const).map(level => `${level} ${systemLogs.filter(e => e.level === level).length}`).join(" · ")}`,
        "- 最近记录:",
        ...(systemLogs.length
            ? systemLogs.slice(-120).map(e => `  - ${formatLanSystemLogLine(e)}`)
            : ["  - 暂无系统日志。"]),
        "",
        "## 系统路径与版本",
        "",
        `- 版本与平台:${formatLanSystemVersionDetail(versionInfo)}（参考 /rest/system/version）`,
        `- 工作空间:${systemPaths.workspace || "未解析"}`,
        `- 插件数据目录:${systemPaths.pluginData || "未解析"}`,
        `- 配置文件:${systemPaths.configFile || "未解析"}`,
        `- 外部目录:${systemPaths.externalDir || "未解析"}`,
        `- 局域网同步数据目录:${systemPaths.lanSyncDir || "未解析"}`,
        `- 审计日志:${systemPaths.auditFile || (config.lanSyncAuditEnabled === true ? "仅桌面端可用/未解析" : "未启用")}`,
        `- 配置备份目录:${systemPaths.backupDir || (normalizeLanSyncBackupDirInput(config.lanSyncBackupDir) ? "无法解析（仅桌面端可用）" : "未设置（导出走浏览器下载）")}`,
        "- 说明:路径只读展开，不创建或修改文件（参考 /rest/system/paths 与支持包 paths.json）",
        "",
        "## 事件审计",
        "",
        `- 开关:${config.lanSyncAuditEnabled === true ? "开启" : "关闭"}（参考 AuditEnabled）`,
        `- 文件:${config.lanSyncAuditEnabled === true ? (resolveLanSyncAuditFilePath(String(config.lanSyncAuditFile || ""), String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || ""), String(config.externalStorageRoot || ""), String(config.lanSyncDataDir || "")) || "(仅桌面端可用/未解析)") : "未启用"}`,
        "",
        "## 详细调试日志",
        "",
        `- 开关:${config.lanSyncVerboseLog === true ? "开启" : "关闭"}（参考安卓端 PREF_VERBOSE_LOG；内存环形缓冲 ${listLanVerboseLogs(400).length} 条）`,
        `- 调试设施:${normalizeLanDebugFacilities(config.lanSyncDebugFacilities).join(", ") || "全部"}（参考安卓端 PREF_DEBUG_FACILITIES_ENABLED / STTRACE；可选 http / connections / discovery / fs / versioner / dialer / copy）`,
        `- 最近记录:`,
        ...(config.lanSyncVerboseLog === true ? formatLanVerboseLogs(60).split("\n").map(line => `  - ${line}`) : ["  - （未开启）"]),
        "",
        "## HTTP 请求日志（内存环形缓冲）",
        "",
        `- 内存环形缓冲:${getLanHttpLogCount()} 条（上限 ${LAN_HTTP_LOG_MAX}，令牌/PIN 等敏感查询参数自动脱敏）`,
        "- 最近记录:",
        ...(getLanHttpLogCount() > 0 ? listLanHttpLogs({limit: 40}).map(entry => `  - ${formatLanHttpLogLine(entry)}`) : ["  - （暂无）"]),
        "",
        "## HTTPS 互传证书身份（公开信息，不含私钥）",
        "",
        ...(localSendIdentityDetails ? [
            `- 证书指纹(SHA-256):${localSendIdentityDetails.fingerprint}`,
            `- 主题:${localSendIdentityDetails.subject || "—"}`,
            `- 颁发者:${localSendIdentityDetails.issuer || "—"}`,
            `- 有效期:${localSendIdentityDetails.validFrom || "—"} ~ ${localSendIdentityDetails.validTo || "—"}`,
            `- 公钥算法:${localSendIdentityDetails.publicKeyType || "—"}`,
            `- 配置端口:${localSendIdentityDetails.configuredPort} · HTTPS 启用:${localSendIdentityDetails.httpsEnabled ? "是" : "否"} · HTTPS 端口:${localSendIdentityDetails.httpsPort || "未运行"}${localSendIdentityDetails.httpsError ? `（${localSendIdentityDetails.httpsError}）` : ""} · 最低 TLS 版本:${config.lanTempRequireTls13 === true ? "1.3（仅允许）" : "1.2（兼容）"}`,
            "- 说明:仅列出公开证书信息，不包含私钥；可在「局域网设备 → 收发调试 → 证书身份」中查看证书/公钥并重置身份。",
        ] : ["- 状态:当前环境无法读取证书身份"]),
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
            const health = healthStates[task.id];
            const summaryStats = (state as any)?.summary?.stats;
            const summaryCompletion = summaryStats
                ? (Number.isFinite(Number(summaryStats.completion)) && summaryStats.completion !== undefined
                    ? Math.max(0, Math.min(100, Math.floor(Number(summaryStats.completion))))
                    : lanSyncCompletionPercent((Number(summaryStats.inSyncBytes) || 0) + (Number(summaryStats.needBytes) || 0), Number(summaryStats.needBytes) || 0, Number(summaryStats.needFiles) || 0))
                : 100;
            const watchIssue = describeLanWatcherIssue(live);
            const summaryReceiveOnly = Number(summaryStats?.receiveOnlyChangedFiles) || 0;
            const summaryReceiveOnlyDeletes = Number(summaryStats?.receiveOnlyChangedDeletes) || 0;
            const runDecision = formatLanRunDecision({
                paused: task.paused === true || state?.phase === "paused",
                forceMode: getLanSyncForceMode(plugin),
                autoEnabled: Number(task.autoMinutes) > 0,
                liveEnabled: task.liveSync === true,
                conditionSkip: live?.lastConditionSkip || getLanRunConditionSkip(task.id),
                conditionAllow: live?.lastConditionAllow || getLanRunConditionAllow(task.id),
            });
            lines.push(
                `### ${task.name || task.id}`,
                "",
                `- 本端:${deviceLocalRoot(task)}`,
                `- 文件夹健康:${health ? (health.ok ? `正常（${new Date(health.checkedAt).toLocaleString()} 检查）` : `错误[${health.state}] ${health.error || "目录/标记异常"}`) : "未检查"}（参考 FolderConfiguration.CheckPath / 9f7b4d410）`,
                `- 对端:${task.remoteUrl} · ${task.remoteRootId}`,
                `- 对端令牌:${maskToken(task.remoteToken)}`,
                `- 分组:${task.group || "未分组"} · 暂停:${task.paused ? "是" : "否"}（参考 FolderConfiguration.Group / Paused）`,
                `- 方向:${task.direction === "push" ? "仅推送" : task.direction === "pull" ? "仅拉取" : "双向"}`,
                `- 允许的远端网段:${normalizeLanAllowedRemoteNets(task.allowedRemoteNets).join(", ") || "不限"}（参考 AllowedNetworks）· 文件复制:${normalizeLanCopyRangeMethod(task.copyRangeMethod) === "all" ? "写时复制优先（失败回退）" : "标准"}（CopyRangeMethod）· 外部版本环境变量:${Object.keys(parseLanVersionEnv(task.versionEnv)).length} 项`,
                `- 自动:${Number(task.autoMinutes) > 0 ? `${Number(task.autoMinutes)} 分钟` : "关闭"} · 实时:${task.liveSync ? "开启" : "关闭"} · 本机监听:${task.fsWatcherEnabled === false ? "关闭（仅对端实时通知）" : "开启"}（FSWatcherEnabled）· 对端聚合延迟:${resolveLanPullDelaySec(task)} 秒（PullerDelayS）· 拉取待写入上限:${normalizeLanPullMaxPendingKiB(task.maxPendingKiB)} KiB（PullerMaxPendingKiB）· 跳过未下载云盘文件:${task.skipCloudPlaceholders === true ? "开启" : "关闭"} · 忽略权限位:${task.ignorePermissions === true ? "开启" : "关闭"}（IgnorePerms）· 块拉取顺序:${lanSyncBlockPullOrderLabel(task.blockPullOrder)}（BlockPullOrder）· 分片并行连接:${lanSyncNumConnectionsLabel(task.numConnections)}（NumConnections）· 扫描哈希并发:${lanSyncHashersLabel(task.hashers)}（Hashers）· 拉取文件并发:${lanSyncCopiersLabel(task.copiers)}（Copiers）· 块索引:${lanSyncBlockIndexingLabel(task.blockIndexing)}（BlockIndexing）· 跨文件夹块复用:${lanSyncCrossFolderBlockReuseLabel(task.crossFolderBlockReuse)}（CrossFolderBlockReuse）· 拉取文件块:${lanSyncBlockPullingLabel(task.blockPulling)}（BlockPulling）· 接收端加密镜像:${lanSyncFolderEncryptionLabel(task)}（FolderTypeReceiveEncrypted / EncryptionPassword）· 属主继承:${task.copyOwnershipFromParent === true ? "开启" : "关闭"}（CopyOwnershipFromParent）· 同步属主:${task.syncOwnership === true ? "开启" : "关闭"}（SyncOwnership）· 发送属主:${task.sendOwnership === true ? "开启" : "关闭"}（SendOwnership）· 同步扩展属性:${task.syncXattrs === true ? "开启" : "关闭"}（SyncXattrs）· 发送扩展属性:${task.sendXattrs === true ? "开启" : "关闭"}（SendXattrs）· 扩展属性过滤:${(() => { const f = normalizeLanSyncXattrFilter(task.xattrFilter); return `${f.entries.length ? f.entries.map(e => `${e.permit ? "+" : "-"}${e.match}`).join(",") : "全部允许"}（单条上限 ${f.maxSingleEntrySize} / 总计 ${f.maxTotalSize} 字节）`; })()}（XattrFilter）· 稀疏文件:${task.disableSparseFiles === true ? "禁用（全零分片强制写零）" : "启用（全零分片省略传输并留空）"}（DisableSparseFiles）`,
                `- 加密:${task.encrypt ? "AES-256-GCM" : "明文"} · 删除墓碑:${tombstones.filter(t => t.taskId === task.id).length} 条(保留期 ${describeLanTombstoneRetention(config)}) · 失败项:${failedItems.filter(item => item.taskId === task.id).length} 条（参考 Failed Items）`,
                `- 传输压缩:${describeLanTaskCompression(task)}（参考 DeviceConfiguration.Compression：metadata 仅元数据，always 同时压缩文件内容）`,
                `- 当前:${runStateLabel(state)}`,
                `- 运行判定:${runDecision}（参考安卓端 RunConditionMonitor.getRunDecisionExplanation）`,
                `- 最近同步摘要:${summaryStats ? `完成度 ${summaryCompletion}%（参考 FolderCompletion / Android LocalCompletion）/ 本机 ${Number(summaryStats.localFiles) || 0} 个 / 对端 ${Number(summaryStats.remoteFiles) || 0} 个 / 需处理 ${Number(summaryStats.needFiles) || 0} 个 / 已同步 ${Number(summaryStats.inSyncFiles) || 0} 个 / 无效文件名 ${Number(summaryStats.invalidFiles) || 0} 个（不计入需处理；参考 FolderSummary.InvalidFiles）${summaryReceiveOnly > 0 ? ` / 仅拉取本机变更 ${summaryReceiveOnly} 个 / ${Number(summaryStats.receiveOnlyChangedBytes) || 0} 字节${summaryReceiveOnlyDeletes > 0 ? `（含本机删除 ${summaryReceiveOnlyDeletes} 个）` : ""}（参考 FolderSummary.ReceiveOnlyChanged*）` : ""}` : "暂无（无效文件名 0 个，不计入需处理；参考 FolderSummary.InvalidFiles）"}`,
                `- 实时通道:${live ? `${live.remoteWsState || "off"}${live.remoteWsError ? ` (${live.remoteWsError})` : ""}${live.remotePending ? ` · 待补同步${live.remotePullAt ? `（约 ${Math.max(0, Math.ceil((live.remotePullAt - Date.now()) / 1000))} 秒后）` : ""}` : ""}${watchIssue ? ` · ${watchIssue.label}` : ""}` : "未启动"}`,
                `${live?.watchError ? `- 本机监听异常:${live.watchError}（第 ${Number(live.watchRetries) || 0} 次重试${live.watchRetryAt ? `，约 ${Math.max(0, Math.ceil((live.watchRetryAt - Date.now()) / 1000))} 秒后重试` : ""}；参考 FolderSummary.WatchError）` : ""}`,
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

    const recentChanges = listLanRecentChanges();
    lines.push(`## 最近变更(${recentChanges.length})`, "");
    if (!recentChanges.length) {
        lines.push("暂无最近变更。完成一次非预览同步后会记录新增/修改/删除的文件（参考安卓端 RecentChanges）。", "");
    } else {
        for (const item of recentChanges.slice(0, 50)) {
            lines.push(`- ${new Date(item.time).toLocaleString()} [${lanRecentActionLabel(item.action)}/${lanRecentTypeLabel(item.type)}] ${item.taskName || item.taskId} · ${item.path} · 来源:${item.modifiedBy}`);
        }
        if (recentChanges.length > 50) lines.push(`- … 共 ${recentChanges.length} 条（最多保留 100 条）`);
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

    lines.push(`## 失败项(${failedItems.length})`, "");
    if (!failedItems.length) {
        lines.push("暂无失败项。", "");
    } else {
        for (const item of failedItems.slice(0, 100)) {
            const taskName = tasks.find(t => t.id === item.taskId)?.name || item.taskId;
            lines.push(`- [${item.kind}] ${taskName} · ${item.path} · 失败 ${item.attempts} 次 · 最近 ${fmtLanTime(item.lastAt)}${item.reason ? ` · ${item.reason}` : ""}`);
        }
        if (failedItems.length > 100) lines.push(`- … 共 ${failedItems.length} 条（完整列表见支持包 runtime.json）`);
        lines.push("");
    }

    lines.push("## 事件明细", "", formatLanSyncEvents(events.slice(-60)));
    return lines.join("\n");
}

// ===== 局域网同步配置备份 / 恢复（参考 Syncthing Android 配置导入导出）与诊断支持包（Support Bundle） =====

const LAN_BACKUP_KIND = "siyuan-virtual-tree-lan-sync-backup";
const LAN_BACKUP_SCHEMA = 1;
const LAN_BACKUP_ENC_KIND = "siyuan-virtual-tree-lan-sync-backup-encrypted";
const LAN_BACKUP_ENC_SCHEMA = 1;
const LAN_BACKUP_PBKDF2_ITERATIONS = 150000;
const LAN_BACKUP_KEY_RE = /^lan(?:Sync|Temp|Links|Discovery)[A-Za-z0-9]*$/;
const LAN_BACKUP_BOOL_KEYS = new Set([
    "lanSyncEnabled", "lanTempReceiveEnabled", "lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly", "lanTempOverwrite",
    "lanTempCreateChecksums", "lanTempVerifyChecksums", "lanTempSaveHistory",
    "lanTempLocalSendCompat", "lanTempLocalSendHttps", "lanTempRequireTls13", "lanTempWebShareEnabled", "lanTempWebShareAutoAccept", "lanTempWebShareDownloadAutoAccept", "lanTempAutoFinish",
    "lanSyncOnStartup", "lanSyncAutoSwitch", "lanSyncAutoConnect", "lanSyncLimitBandwidthInLan",
    "lanSyncOverwriteRemoteDevNames",
    "lanDiscoveryEnabled", "lanDiscoveryMulticast", "lanDiscoveryAnnounceAddresses", "lanSyncAuditEnabled", "lanSyncVerboseLog", "lanSyncLowPriority", "lanSyncShowExactTimes",
    "lanSyncRunConditionsEnabled", "lanSyncRunWifiOnly", "lanSyncRunAllowMobileData", "lanSyncRunAllowMeteredWifi", "lanSyncRunAllowRoaming",
    "lanSyncRunUseWifiWhitelist",
    "lanSyncRunRespectBatterySaving", "lanSyncRunRespectMasterSync", "lanSyncRunAllowFlightMode", "lanSyncRunTimeSchedule",
]);
const LAN_BACKUP_NUM_KEYS = new Set([
    "lanSyncPort", "lanSyncMobileMaxMb", "lanSyncMaxFolderConcurrency", "lanSyncTombstoneRetentionDays",
    "lanSyncProgressIntervalSec", "lanSyncAutoMinutes",
    "lanSyncMaxSendKbps", "lanSyncMaxRecvKbps",
    "lanSyncReconnectIntervalSec", "lanSyncMaxConcurrentIncomingMb", "lanSyncMaxConnections", "lanSyncMaxConnectionsPerIp",
    "lanDiscoveryPort", "lanDiscoveryIntervalSec", "lanDiscoveryTimeoutSec",
    "lanTempLocalSendHttpsPort", "lanTempHistoryMax", "lanTempWebSessionDurationSec",
    "lanSyncRunMinBatteryPct", "lanSyncRunSyncDurationMin", "lanSyncRunSleepIntervalMin",
]);
const LAN_BACKUP_STRING_KEYS = new Set([
    "lanSyncTasks", "lanSyncSharedRoots", "lanSyncToken", "lanTempToken", "lanTempReceiveDir", "lanTempReceivePin",
        "lanTempWebSharePin", "lanTempWebSessionCookiePath",
    "lanSyncDeviceName", "lanSyncForceMode", "lanSyncAgent", "lanLinks",
    "lanSyncAuditFile", "lanSyncListenHost", "lanSyncAlwaysLocalNets", "lanSyncMinHomeDiskFree", "lanSyncHttpProxyUrl", "lanSyncHttpProxyBypass",
    "lanSyncRunWifiWhitelist", "lanSyncKnownWifiSsids", "lanSyncRunPowerSource", "lanSyncDebugFacilities",
    "lanDiscoveryMulticastAddr", "lanDiscoveryInterfaceWhitelist", "lanDiscoveryInterfaceBlacklist",
    "lanTempDeviceType", "lanTempDeviceModel", "lanTempLocalSendMulticastGroup", "lanTempSendMode",
]);

type LanBackupParseResult = {
    patch: Record<string, any>;
    fields: number;
    tasks: number;
    sharedRoots: number;
};

function formatLanFileStamp(date: Date): string {
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseJsonTextForBackup(raw: any, label: string): any {
    if (typeof raw !== "string") throw new Error(`${label} 必须是 JSON 字符串`);
    const text = raw.trim();
    if (!text) return label === "lanSyncTasks" || label === "lanSyncSharedRoots" || label === "lanLinks" ? [] : {};
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`备份中的 ${label} 不是有效 JSON`);
    }
}

/** 导出当前局域网同步相关配置字段（不含其它插件设置）。 */
export function serializeLanSyncConfigBackup(plugin: Plugin & {config: any}): {fileName: string; json: string} {
    const config = plugin?.config || {};
    const subset: Record<string, any> = {};
    for (const key of Object.keys(config).sort()) {
        // 备份密码与备份保存目录属于本机偏好，绝不写入导出备份（导入时保留当前本机设置）
        if (key === "lanSyncBackupPassword" || key === "lanSyncBackupDir") continue;
        if (LAN_BACKUP_KEY_RE.test(key)) subset[key] = config[key];
    }
    const now = new Date();
    const fileName = `siyuan-virtual-tree-lan-sync-backup-${formatLanFileStamp(now)}.json`;
    const version = String((plugin as any)?.version || (globalThis as any)?.syfePluginVersion || "");
    const json = JSON.stringify({
        kind: LAN_BACKUP_KIND,
        schemaVersion: LAN_BACKUP_SCHEMA,
        exportedAt: now.toISOString(),
        ...(version ? {pluginVersion: version} : {}),
        config: subset,
    }, null, 2);
    return {fileName, json};
}

// ===== 配置备份目录（参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP：相对外部存储的备份路径 / 导入导出同路径） =====
const LAN_BACKUP_FILE_RE = /^siyuan-virtual-tree-lan-sync-backup-\d{8}-\d{6}\.json$/;

/** 规范化设置页输入的备份目录：去首尾空白，限制长度，空串表示不启用（继续走浏览器下载）。 */
export function normalizeLanSyncBackupDirInput(value: any): string {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    return raw.length > 1024 ? raw.slice(0, 1024) : raw;
}

function resolveLanSyncBackupDirWithPath(configured: string, workspaceDir: string | undefined, pathMod: any): string | null {
    const raw = normalizeLanSyncBackupDirInput(configured);
    if (!raw || !pathMod) return null;
    try {
        const ws = String(workspaceDir || (globalThis as any)?.siyuan?.config?.system?.workspaceDir || "").trim();
        if (pathMod.isAbsolute(raw)) return pathMod.normalize(raw);
        return ws ? pathMod.resolve(ws, raw) : null;
    } catch {
        return null;
    }
}

/** 解析配置备份目录：留空返回 null；相对路径基于工作空间解析，绝对路径直接规范化。仅桌面端可解析。 */
export function resolveLanSyncBackupDir(configured: string, workspaceDir?: string): string | null {
    if (!normalizeLanSyncBackupDirInput(configured)) return null;
    try {
        const req = getNativeRequire();
        if (!req) return null;
        return resolveLanSyncBackupDirWithPath(configured, workspaceDir, req("path"));
    } catch {
        return null;
    }
}

/** 把配置备份/支持包写入配置的备份目录（自动创建目录，先写临时文件再替换）；未配置目录返回空串。 */
export function writeLanSyncBackupFileToDir(configured: string, workspaceDir: string | undefined, fileName: string, content: string | Uint8Array): string {
    if (!normalizeLanSyncBackupDirInput(configured)) return "";
    const req = getNativeRequire();
    if (!req) throw new Error("仅桌面端支持保存备份到本地目录");
    const dir = resolveLanSyncBackupDir(configured, workspaceDir);
    if (!dir) throw new Error("配置备份目录无法解析（相对路径需要工作空间目录，或请填写绝对路径）");
    const pathMod = req("path");
    const f = req("fs");
    const safeName = pathMod.basename(String(fileName || ""));
    if (!safeName || safeName !== String(fileName || "")) throw new Error("备份文件名无效");
    try {
        f.mkdirSync(dir, {recursive: true});
        const target = pathMod.join(dir, safeName);
        const tmp = `${target}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        try {
            f.writeFileSync(tmp, content);
            try {
                f.renameSync(tmp, target);
            } catch {
                // Windows 目标被占用或只读时退化为直接覆盖（先清只读属性）
                try { f.unlinkSync(tmp); } catch { /* 忽略 */ }
                try {
                    const st: any = f.statSync(target);
                    if ((Number(st.mode) & 0o200) === 0) f.chmodSync(target, (Number(st.mode) & 0o7777) | 0o600);
                } catch { /* 目标不存在 */ }
                f.writeFileSync(target, content);
            }
        } catch (e) {
            try { if (f.existsSync(tmp)) f.unlinkSync(tmp); } catch { /* 忽略 */ }
            throw e;
        }
        return target;
    } catch (e) {
        throw new Error(`写入配置备份目录失败：${(e as Error)?.message || e}`);
    }
}

/** 从配置备份目录读取最新一份明文/加密配置备份（按时间戳文件名倒序）。 */
export function readLatestLanSyncBackupFromDir(configured: string, workspaceDir?: string): {dir: string; fileName: string; raw: string; size: number} {
    const req = getNativeRequire();
    if (!req) throw new Error("仅桌面端支持从备份目录读取配置备份");
    const dir = resolveLanSyncBackupDir(configured, workspaceDir);
    if (!dir) throw new Error(normalizeLanSyncBackupDirInput(configured) ? "配置备份目录无法解析（相对路径需要工作空间目录，或请填写绝对路径）" : "未配置配置备份目录");
    const pathMod = req("path");
    const f = req("fs");
    if (!f.existsSync(dir)) throw new Error(`配置备份目录不存在：${dir}`);
    if (!f.statSync(dir).isDirectory()) throw new Error(`配置备份路径不是目录：${dir}`);
    const candidates = (f.readdirSync(dir) as string[])
        .filter(name => LAN_BACKUP_FILE_RE.test(name))
        .map(name => {
            let mtimeMs = 0;
            try { mtimeMs = Number(f.statSync(pathMod.join(dir, name)).mtimeMs) || 0; } catch { /* 忽略 */ }
            return {name, mtimeMs};
        })
        .sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
    if (!candidates.length) throw new Error(`配置备份目录里还没有配置备份：${dir}`);
    const fileName = candidates[0].name;
    const raw = String(f.readFileSync(pathMod.join(dir, fileName), "utf8") || "");
    return {dir, fileName, raw, size: new TextEncoder().encode(raw).length};
}

export interface LanSyncBackupFsOptions {
    native?: boolean;
    fs?: any;
    pathMod?: any;
}

/** 0.6.694：异步写入配置备份/支持包到配置目录（优先 fs.promises，缺失时回退同步 API）。 */
export async function writeLanSyncBackupFileToDirAsync(
    configured: string,
    workspaceDir: string | undefined,
    fileName: string,
    content: string | Uint8Array,
    opts?: LanSyncBackupFsOptions,
): Promise<string> {
    if (!normalizeLanSyncBackupDirInput(configured)) return "";
    const req = opts?.native === false ? null : getNativeRequire();
    const f: any = opts?.fs || (req ? req("fs") : null);
    const pathMod: any = opts?.pathMod || (req ? req("path") : null);
    if (!f || !pathMod) throw new Error("仅桌面端支持保存备份到本地目录");
    const dir = resolveLanSyncBackupDirWithPath(configured, workspaceDir, pathMod);
    if (!dir) throw new Error("配置备份目录无法解析（相对路径需要工作空间目录，或请填写绝对路径）");
    const safeName = pathMod.basename(String(fileName || ""));
    if (!safeName || safeName !== String(fileName || "")) throw new Error("备份文件名无效");
    const promiseFs = f.promises || {};
    const unlinkQuiet = async (target: string): Promise<void> => {
        try {
            if (typeof promiseFs.unlink === "function") await promiseFs.unlink(target);
            else {
                let exists = true;
                if (typeof f.existsSync === "function") {
                    try { exists = !!f.existsSync(target); } catch { exists = true; }
                }
                if (exists) f.unlinkSync(target);
            }
        } catch { /* 忽略 */ }
    };
    try {
        const target = pathMod.join(dir, safeName);
        const tmp = `${target}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
        if (typeof promiseFs.mkdir === "function") await promiseFs.mkdir(dir, {recursive: true});
        else f.mkdirSync(dir, {recursive: true});
        try {
            if (typeof promiseFs.writeFile === "function") await promiseFs.writeFile(tmp, content);
            else f.writeFileSync(tmp, content);
            try {
                if (typeof promiseFs.rename === "function") await promiseFs.rename(tmp, target);
                else f.renameSync(tmp, target);
            } catch {
                // Windows 目标被占用或只读时退化为直接覆盖（先清只读属性）
                await unlinkQuiet(tmp);
                try {
                    const st: any = typeof promiseFs.stat === "function" ? await promiseFs.stat(target) : f.statSync(target);
                    if ((Number(st?.mode) & 0o200) === 0) {
                        const nextMode = (Number(st.mode) & 0o7777) | 0o600;
                        if (typeof promiseFs.chmod === "function") await promiseFs.chmod(target, nextMode);
                        else f.chmodSync(target, nextMode);
                    }
                } catch { /* 目标不存在 */ }
                if (typeof promiseFs.writeFile === "function") await promiseFs.writeFile(target, content);
                else f.writeFileSync(target, content);
            }
        } catch (e) {
            await unlinkQuiet(tmp);
            throw e;
        }
        return target;
    } catch (e) {
        throw new Error(`写入配置备份目录失败：${(e as Error)?.message || e}`);
    }
}

/** 0.6.694：异步读取配置备份目录最新一份备份（优先 fs.promises，缺失时回退同步 API）。 */
export async function readLatestLanSyncBackupFromDirAsync(
    configured: string,
    workspaceDir?: string,
    opts?: LanSyncBackupFsOptions,
): Promise<{dir: string; fileName: string; raw: string; size: number}> {
    const req = opts?.native === false ? null : getNativeRequire();
    const f: any = opts?.fs || (req ? req("fs") : null);
    const pathMod: any = opts?.pathMod || (req ? req("path") : null);
    if (!f || !pathMod) throw new Error("仅桌面端支持从备份目录读取配置备份");
    const dir = resolveLanSyncBackupDirWithPath(configured, workspaceDir, pathMod);
    if (!dir) throw new Error(normalizeLanSyncBackupDirInput(configured) ? "配置备份目录无法解析（相对路径需要工作空间目录，或请填写绝对路径）" : "未配置配置备份目录");
    const promiseFs = f.promises || {};
    let dirStat: any;
    if (typeof promiseFs.stat === "function") {
        try {
            dirStat = await promiseFs.stat(dir);
        } catch (e: any) {
            if (e?.code === "ENOENT") throw new Error(`配置备份目录不存在：${dir}`);
            throw e;
        }
    } else {
        if (typeof f.existsSync === "function" && !f.existsSync(dir)) throw new Error(`配置备份目录不存在：${dir}`);
        dirStat = f.statSync(dir);
    }
    if (!dirStat?.isDirectory?.()) throw new Error(`配置备份路径不是目录：${dir}`);
    const rawEntries: any = typeof promiseFs.readdir === "function" ? await promiseFs.readdir(dir) : f.readdirSync(dir);
    const entryNames: string[] = Array.isArray(rawEntries)
        ? rawEntries.map(name => String(name))
        : Array.from(rawEntries || [], (name: any) => String(name));
    const candidates = await Promise.all(entryNames
        .filter(name => LAN_BACKUP_FILE_RE.test(name))
        .map(async name => {
            let mtimeMs = 0;
            try {
                const stat: any = typeof promiseFs.stat === "function"
                    ? await promiseFs.stat(pathMod.join(dir, name))
                    : f.statSync(pathMod.join(dir, name));
                mtimeMs = Number(stat?.mtimeMs) || 0;
            } catch { /* 忽略 */ }
            return {name, mtimeMs};
        }));
    candidates.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
    if (!candidates.length) throw new Error(`配置备份目录里还没有配置备份：${dir}`);
    const fileName = candidates[0].name;
    const raw = String((typeof promiseFs.readFile === "function"
        ? await promiseFs.readFile(pathMod.join(dir, fileName), "utf8")
        : f.readFileSync(pathMod.join(dir, fileName), "utf8")) || "");
    return {dir, fileName, raw, size: new TextEncoder().encode(raw).length};
}

// ===== 配置备份密码加密（参考 Syncthing Android PREF_BACKUP_PASSWORD：导出可加密码，导入凭密码解密） =====
function backupBytesToBase64(bytes: Uint8Array): string {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as any);
    }
    return btoa(bin);
}

function backupBase64ToBytes(b64: string): Uint8Array {
    const bin = atob(String(b64 || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function backupCrypto(): any {
    const c = (globalThis as any)?.crypto;
    if (!c?.subtle || typeof c.getRandomValues !== "function") {
        throw new Error("当前环境不支持加密配置备份（缺少 Web Crypto）");
    }
    return c;
}

async function deriveLanBackupKey(password: string, salt: Uint8Array, usage: "encrypt" | "decrypt"): Promise<any> {
    const c = backupCrypto();
    const enc = new TextEncoder();
    const baseKey = await c.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    return await c.subtle.deriveKey(
        {name: "PBKDF2", salt, iterations: LAN_BACKUP_PBKDF2_ITERATIONS, hash: "SHA-256"},
        baseKey,
        {name: "AES-GCM", length: 256},
        false,
        [usage],
    );
}

/** 判断备份文本是否为密码加密信封（非加密 JSON 返回 false；非法 JSON 也返回 false，由后续解析报错）。 */
export function isLanSyncEncryptedBackup(raw: string): boolean {
    try {
        const parsed = JSON.parse(String(raw || ""));
        return !!parsed && typeof parsed === "object" && parsed.kind === LAN_BACKUP_ENC_KIND;
    } catch {
        return false;
    }
}

/** 用密码把明文配置备份 JSON 加密为 AES-GCM 信封 JSON（PBKDF2-SHA256 150000 次派生密钥）。 */
export async function encryptLanSyncConfigBackup(rawJson: string, password: string): Promise<string> {
    const pass = String(password || "");
    if (!pass) return String(rawJson || "");
    const c = backupCrypto();
    const salt = new Uint8Array(16);
    const iv = new Uint8Array(12);
    c.getRandomValues(salt);
    c.getRandomValues(iv);
    const key = await deriveLanBackupKey(pass, salt, "encrypt");
    const plainBytes = new TextEncoder().encode(String(rawJson || ""));
    const cipherBuf = await c.subtle.encrypt({name: "AES-GCM", iv}, key, plainBytes);
    return JSON.stringify({
        kind: LAN_BACKUP_ENC_KIND,
        schemaVersion: LAN_BACKUP_ENC_SCHEMA,
        kdf: "PBKDF2-SHA256",
        iterations: LAN_BACKUP_PBKDF2_ITERATIONS,
        cipher: "AES-GCM",
        salt: backupBytesToBase64(salt),
        iv: backupBytesToBase64(iv),
        ciphertext: backupBytesToBase64(new Uint8Array(cipherBuf)),
    }, null, 2);
}

/** 解密加密备份信封并返回明文备份 JSON；若传入的本身是明文备份则原样返回。 */
export async function decryptLanSyncConfigBackup(raw: string, password: string): Promise<string> {
    const text = String(raw || "");
    if (!isLanSyncEncryptedBackup(text)) return text;
    let parsed: any;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error("加密备份文件不是有效的 JSON");
    }
    if (Number(parsed.schemaVersion) !== LAN_BACKUP_ENC_SCHEMA) {
        throw new Error(`不支持的加密备份版本：${parsed.schemaVersion}`);
    }
    if (parsed.kdf !== "PBKDF2-SHA256" || parsed.cipher !== "AES-GCM") {
        throw new Error("不支持的加密备份算法");
    }
    const pass = String(password || "");
    if (!pass) throw new Error("该备份已加密，请输入配置备份密码");
    let salt: Uint8Array;
    let iv: Uint8Array;
    let ciphertext: Uint8Array;
    try {
        salt = backupBase64ToBytes(String(parsed.salt || ""));
        iv = backupBase64ToBytes(String(parsed.iv || ""));
        ciphertext = backupBase64ToBytes(String(parsed.ciphertext || ""));
    } catch {
        throw new Error("加密备份字段损坏");
    }
    if (salt.length < 8 || iv.length < 12 || !ciphertext.length) throw new Error("加密备份字段损坏");
    const c = backupCrypto();
    try {
        const key = await deriveLanBackupKey(pass, salt, "decrypt");
        const plainBuf = await c.subtle.decrypt({name: "AES-GCM", iv}, key, ciphertext);
        return new TextDecoder().decode(plainBuf);
    } catch {
        throw new Error("备份密码错误或文件已损坏");
    }
}

/** 校验备份文本并生成只含局域网同步字段的补丁（不直接写配置，便于测试与 UI 确认）。 */
export function parseLanSyncConfigBackup(raw: string): LanBackupParseResult {
    let parsed: any;
    try {
        parsed = JSON.parse(String(raw || ""));
    } catch {
        throw new Error("备份文件不是有效的 JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("备份文件格式不正确");
    }
    if (parsed.kind !== LAN_BACKUP_KIND) {
        throw new Error("不是局域网同步配置备份文件（kind 不匹配）");
    }
    if (Number(parsed.schemaVersion) !== LAN_BACKUP_SCHEMA) {
        throw new Error(`不支持的备份版本：${parsed.schemaVersion}`);
    }
    const cfg = parsed.config;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        throw new Error("备份缺少 config 配置对象");
    }
    const patch: Record<string, any> = {};
    for (const [key, value] of Object.entries(cfg)) {
        if (key === "lanSyncBackupPassword" || key === "lanSyncBackupDir") continue;
        if (!LAN_BACKUP_KEY_RE.test(key)) continue;
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        if (value === null || value === undefined || (typeof value === "object")) {
            throw new Error(`配置字段 ${key} 类型无效`);
        }
        patch[key] = value;
    }
    if (!Object.keys(patch).length) throw new Error("备份里没有可导入的局域网同步字段");

    for (const key of Object.keys(patch)) {
        if (LAN_BACKUP_BOOL_KEYS.has(key)) {
            if (typeof patch[key] !== "boolean") throw new Error(`配置字段 ${key} 必须是布尔值`);
            continue;
        }
        if (LAN_BACKUP_NUM_KEYS.has(key)) {
            const n = Number(patch[key]);
            if (!Number.isFinite(n)) throw new Error(`配置字段 ${key} 必须是数字`);
            if (key === "lanSyncPort") {
                if (n < 1 || n > 65535) throw new Error("备份中的监听端口必须在 1~65535 之间");
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncMobileMaxMb") {
                if (![20, 50, 100].includes(n)) throw new Error("备份中的移动端单文件上限只能是 20 / 50 / 100");
                patch[key] = n;
            } else if (key === "lanSyncMaxFolderConcurrency") {
                const i = Math.trunc(n);
                if (i < -1) throw new Error("备份中的并发上限不能小于 -1（-1 = 不限，0 = CPU 核心数）");
                patch[key] = Math.min(64, i);
            } else if (key === "lanSyncTombstoneRetentionDays") {
                patch[key] = normalizeLanTombstoneRetentionDays(n);
            } else if (key === "lanSyncProgressIntervalSec") {
                if (n < 0 || n > 3600) throw new Error("备份中的进度刷新间隔必须在 0~3600 秒之间");
                patch[key] = n;
            } else if (key === "lanSyncAutoMinutes") {
                if (n < 0) throw new Error("备份中的自动同步间隔不能为负数");
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncMaxSendKbps" || key === "lanSyncMaxRecvKbps") {
                if (n < 0 || n > 1000000) throw new Error(`备份中的${key === "lanSyncMaxSendKbps" ? "发送" : "接收"}限速必须在 0~1000000 KB/s 之间`);
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncReconnectIntervalSec") {
                if (n < 5 || n > 3600) throw new Error("备份中的重连间隔必须在 5~3600 秒之间");
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncMaxConcurrentIncomingMb") {
                if (n < -1 || n > 1048576) throw new Error("备份中的并发入站请求上限必须在 -1~1048576 MB 之间（0 = 默认 256MB，-1 = 不限）");
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncMaxConnections") {
                if (n < 0 || n > 1024) throw new Error("备份中的同步服务最大并发连接数必须在 0~1024 之间（0 = 不限，默认 64）");
                patch[key] = normalizeLanHttpMaxConnections(n);
            } else if (key === "lanSyncMaxConnectionsPerIp") {
                if (n < 0 || n > 1024) throw new Error("备份中的同步服务单 IP 最大并发连接数必须在 0~1024 之间（0 = 不限，默认 8）");
                patch[key] = normalizeLanHttpMaxConnectionsPerIp(n);
            } else if (key === "lanDiscoveryPort") {
                if (n < 1024 || n > 65535) throw new Error("备份中的设备发现 UDP 端口必须在 1024~65535 之间");
                patch[key] = Math.floor(n);
            } else if (key === "lanDiscoveryIntervalSec") {
                if (n < 1 || n > 300) throw new Error("备份中的设备发现广播间隔必须在 1~300 秒之间");
                patch[key] = Math.round(n);
            } else if (key === "lanDiscoveryTimeoutSec") {
                if (n < 5 || n > 300) throw new Error("备份中的在线设备超时必须在 5~300 秒之间");
                patch[key] = Math.round(n);
            } else if (key === "lanTempLocalSendHttpsPort") {
                if (n < 1 || n > 65535) throw new Error("备份中的第三方局域网互传 HTTPS 端口必须在 1~65535 之间");
                patch[key] = Math.floor(n);
            } else if (key === "lanTempHistoryMax") {
                if (n < 1 || n > 5000) throw new Error("备份中的临时接收历史保留条数必须在 1~5000 之间（默认 500）");
                patch[key] = normalizeLanTempHistoryMax(n);
            } else if (key === "lanTempWebSessionDurationSec") {
                patch[key] = normalizeLanTempWebSessionDurationSec(n);
            } else if (key === "lanSyncRunMinBatteryPct") {
                if (n < 0 || n > 100) throw new Error("备份中的全局最低电量必须在 0~100% 之间");
                patch[key] = Math.floor(n);
            } else if (key === "lanSyncRunSyncDurationMin" || key === "lanSyncRunSleepIntervalMin") {
                if (n < 1 || n > 1440) throw new Error("备份中的定时运行窗口时长与休眠间隔必须在 1~1440 分钟之间");
                patch[key] = Math.floor(n);
            }
            continue;
        }
        if (LAN_BACKUP_STRING_KEYS.has(key) && typeof patch[key] !== "string") {
            throw new Error(`配置字段 ${key} 必须是字符串`);
        }
        if (key === "lanSyncAuditFile" && String(patch[key]).length > 1024) {
            throw new Error("备份中的事件审计日志文件路径过长（最多 1024 字符）");
        }
        if (key === "lanSyncListenHost") {
            patch[key] = normalizeLanSyncListenHost(patch[key]);
        }
        if (key === "lanDiscoveryMulticastAddr") {
            const rawMulticast = String(patch[key] || "").trim();
            const normalizedMulticast = normalizeLanDiscoveryMulticastAddr(rawMulticast);
            if (rawMulticast && !normalizedMulticast) {
                throw new Error("备份中的设备发现 IPv6 组播地址无效（应形如 ff12::8384 或 [ff12::8384]:39098）");
            }
            patch[key] = normalizedMulticast;
        }
        if (key === "lanDiscoveryInterfaceWhitelist" || key === "lanDiscoveryInterfaceBlacklist") {
            patch[key] = normalizeLanDiscoveryInterfaceList(patch[key]).join(", ");
        }
        if (key === "lanTempDeviceType") {
            const rawDeviceType = String(patch[key] || "").trim();
            const normalizedDeviceType = normalizeLanTempDeviceType(rawDeviceType);
            if (rawDeviceType && !normalizedDeviceType) {
                throw new Error("备份中的临时传送设备类型无效（只能是空、desktop、mobile、web、headless 或 server）");
            }
            patch[key] = normalizedDeviceType;
        }
        if (key === "lanTempDeviceModel") {
            patch[key] = normalizeLanTempDeviceModel(patch[key]);
        }
        if (key === "lanTempWebSessionCookiePath") {
            patch[key] = normalizeLanTempWebSessionCookiePath(patch[key]);
        }
        if (key === "lanTempSendMode") {
            const rawMode = String(patch[key] || "").trim();
            if (rawMode && rawMode !== "single" && rawMode !== "multiple") {
                throw new Error("备份中的临时发送模式无效（只能是 single 或 multiple）");
            }
            patch[key] = normalizeLanTempSendMode(rawMode);
        }
        if (key === "lanTempLocalSendMulticastGroup") {
            const rawGroup = String(patch[key] || "").trim();
            if (rawGroup && !isValidLocalSendMulticastGroup(rawGroup)) {
                throw new Error("备份中的第三方局域网互传组播地址无效（应为 224.0.0.0~239.255.255.255 的 IPv4 组播地址）");
            }
            patch[key] = normalizeLocalSendMulticastGroup(rawGroup);
        }
        if (key === "lanSyncAlwaysLocalNets") {
            patch[key] = normalizeLanAlwaysLocalNets(patch[key]).join(", ");
        }
        if (key === "lanSyncRunPowerSource" && patch[key] !== "any" && patch[key] !== "charger" && patch[key] !== "battery") {
            throw new Error("备份中的全局电源条件无效（只能是 any / charger / battery）");
        }
        if (key === "lanSyncDebugFacilities") {
            patch[key] = normalizeLanDebugFacilitiesText(patch[key]);
        }
        if (key === "lanSyncMinHomeDiskFree") {
            const rawHomeFree = String(patch[key] || "").trim();
            const normalizedHomeFree = normalizeLanMinHomeDiskFree(rawHomeFree);
            if (rawHomeFree && !normalizedHomeFree && rawHomeFree !== "0" && rawHomeFree !== "0%") {
                throw new Error("备份中的工作空间最小磁盘余量格式无效（填 MB 或百分比，如 256 或 1%）");
            }
            patch[key] = normalizedHomeFree;
        }
        if (typeof patch[key] !== "string" && typeof patch[key] !== "number" && typeof patch[key] !== "boolean") {
            throw new Error(`配置字段 ${key} 类型无效`);
        }
    }

    let taskCount = 0;
    if ("lanSyncTasks" in patch) {
        const tasks = parseJsonTextForBackup(patch.lanSyncTasks, "lanSyncTasks");
        if (!Array.isArray(tasks)) throw new Error("备份中的同步任务列表格式无效");
        for (const item of tasks) {
            if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
                throw new Error("备份中存在缺少 id 的同步任务");
            }
        }
        patch.lanSyncTasks = tasks.length ? JSON.stringify(tasks) : "";
        taskCount = tasks.length;
    }
    let sharedRootCount = 0;
    if ("lanSyncSharedRoots" in patch) {
        const roots = parseJsonTextForBackup(patch.lanSyncSharedRoots, "lanSyncSharedRoots");
        if (!Array.isArray(roots)) throw new Error("备份中的共享根列表格式无效");
        const normalized: Array<{id: string; name: string; path: string}> = [];
        for (const item of roots) {
            // 老版本共享根可能只有 path（运行时由 parseLanSharedRoots 自动补 id），导入时同样兼容并补齐稳定 id
            if (!item || typeof item !== "object" || Array.isArray(item)) {
                throw new Error("备份中的共享根条目格式无效");
            }
            const path = typeof item.path === "string" ? item.path.trim() : "";
            if (!path) throw new Error("备份中存在缺少 path 的共享根");
            normalized.push({
                id: typeof item.id === "string" ? item.id.trim() : "",
                name: typeof item.name === "string" ? item.name.trim() : "",
                path,
            });
        }
        patch.lanSyncSharedRoots = normalized.length ? serializeLanSharedRoots(normalized as any) : "";
        sharedRootCount = normalized.length;
    }
    if ("lanSyncAgent" in patch && String(patch.lanSyncAgent || "").trim()) {
        const agent = parseJsonTextForBackup(patch.lanSyncAgent, "lanSyncAgent");
        if (!agent || typeof agent !== "object" || Array.isArray(agent)) throw new Error("备份中的设备隧道配置格式无效");
    }
    if ("lanLinks" in patch && String(patch.lanLinks || "").trim()) {
        const linksRaw = parseJsonTextForBackup(patch.lanLinks, "lanLinks");
        // 当前配置格式是 {activeId, links:[...]}；同时兼容老版本的裸数组格式
        let list: any[];
        if (Array.isArray(linksRaw)) {
            list = linksRaw;
        } else if (linksRaw && typeof linksRaw === "object" && Array.isArray((linksRaw as any).links)) {
            list = (linksRaw as any).links;
        } else {
            throw new Error("备份中的连接方式列表格式无效");
        }
        for (const item of list) {
            if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || !item.id.trim()) {
                throw new Error("备份中存在缺少 id 的连接方式");
            }
        }
        const activeId = Array.isArray(linksRaw)
            ? ""
            : (typeof (linksRaw as any).activeId === "string" ? (linksRaw as any).activeId : "");
        patch.lanLinks = JSON.stringify({activeId, links: list});
    }
    if ("lanSyncForceMode" in patch && patch.lanSyncForceMode !== "" && patch.lanSyncForceMode !== "force-start" && patch.lanSyncForceMode !== "force-stop") {
        throw new Error("备份中的强制开关模式无效");
    }
    return {patch, fields: Object.keys(patch).length, tasks: taskCount, sharedRoots: sharedRootCount};
}

/** 0.6.1089：配置备份导入持久化与并发串行生命周期计划。导入先等待前一次导入完成，合并最新内存配置后先写盘，写盘成功才提交内存配置并清空临时网页会话；写盘失败保持内存配置与网页会话原样并向调用方抛错，同时吸收队列错误让后续导入继续执行；重置缺失目录/标记任务的同步基线只在提交后执行且失败仅记录警告，不影响导入结果。 */
export type LanBackupApplyPhase = "prepare" | "save" | "saved" | "save-failed" | "committed" | "baseline-checked" | "queue-next";
export interface LanBackupApplyPlan {
    proceed: boolean;
    writeDisk: boolean;
    assignConfig: boolean;
    clearSessions: boolean;
    resetBaselines: boolean;
    reportResult: boolean;
    throwError: boolean;
    continueQueue: boolean;
}
export function lanBackupApplyLifecyclePlan(phase: LanBackupApplyPhase): LanBackupApplyPlan {
    const off: LanBackupApplyPlan = {proceed: false, writeDisk: false, assignConfig: false, clearSessions: false, resetBaselines: false, reportResult: false, throwError: false, continueQueue: false};
    const known: LanBackupApplyPhase[] = ["prepare", "save", "saved", "save-failed", "committed", "baseline-checked", "queue-next"];
    if (!known.includes(phase)) return off;
    if (phase === "prepare") return {...off, proceed: true};
    if (phase === "save") return {...off, proceed: true, writeDisk: true};
    if (phase === "saved") return {...off, proceed: true, assignConfig: true, clearSessions: true};
    if (phase === "save-failed") return {...off, proceed: false, throwError: true, continueQueue: true};
    if (phase === "committed") return {...off, proceed: true, resetBaselines: true};
    if (phase === "baseline-checked") return {...off, proceed: true, reportResult: true, continueQueue: true};
    return {...off, proceed: true, continueQueue: true};
}

/** 测试用：0.6.1089 配置备份导入持久化失败不污染内存与会话、成功后提交并串行续队门控（8 项）。 */
export function lanBackupApplyLifecycle1089ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanBackupApplyLifecyclePlan;
    const prep = p("prepare");
    const save = p("save");
    const saved = p("saved");
    const failed = p("save-failed");
    const committed = p("committed");
    const checked = p("baseline-checked");
    const next = p("queue-next");
    const unknown = p("unknown" as LanBackupApplyPhase);
    const off = (x: LanBackupApplyPlan): boolean => x.proceed === false && x.writeDisk === false && x.assignConfig === false && x.clearSessions === false && x.resetBaselines === false && x.reportResult === false && x.throwError === false && x.continueQueue === false;
    const checks = [
        {name: "导入准备阶段只允许读取并合并最新配置，不写盘不提交不清会话", pass: prep.proceed === true && prep.writeDisk === false && prep.assignConfig === false && prep.clearSessions === false && prep.resetBaselines === false},
        {name: "导入保存阶段只允许写入合并快照，不提前提交内存配置或清空网页会话", pass: save.proceed === true && save.writeDisk === true && save.assignConfig === false && save.clearSessions === false && save.resetBaselines === false},
        {name: "磁盘保存成功后允许提交内存配置并清空网页会话", pass: saved.proceed === true && saved.assignConfig === true && saved.clearSessions === true && saved.resetBaselines === false && saved.reportResult === false},
        {name: "磁盘保存失败保持内存配置与网页会话原样且向调用方抛错同时队列继续", pass: failed.proceed === false && failed.assignConfig === false && failed.clearSessions === false && failed.resetBaselines === false && failed.throwError === true && failed.continueQueue === true},
        {name: "配置提交后允许检查并重置缺失目录或标记任务的同步基线", pass: committed.proceed === true && committed.resetBaselines === true && committed.assignConfig === false && committed.clearSessions === false},
        {name: "基线检查完成后允许返回导入结果并继续后续队列", pass: checked.proceed === true && checked.reportResult === true && checked.continueQueue === true && checked.writeDisk === false},
        {name: "队列推进阶段不再重复写盘提交清会话或重置基线", pass: next.proceed === true && next.continueQueue === true && next.writeDisk === false && next.assignConfig === false && next.clearSessions === false && next.resetBaselines === false && next.reportResult === false},
        {name: "未知导入阶段拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}

/**
 * 0.6.1122：配置备份导入写队列共享运行时生命周期计划。
 * 导入串行队列尾 Promise 提升到全局运行时；热更新后新旧 bundle 共用同一条导入队列，备份解密解析后的配置合并、先写盘再提交内存与清会话、提交后基线重置以及失败抛错语义严格按共享顺序执行，避免旧 bundle 尚未完成的导入与新 bundle 导入并发写盘或清会话覆盖新配置。
 */
export type LanBackupApplySharedRuntimePhase = "init-existing" | "init-new" | "enqueue" | "execute" | "settle-ok" | "settle-error";
export interface LanBackupApplySharedRuntimePlan {
    proceed: boolean;
    reuseShared: boolean;
    createShared: boolean;
    waitPrevious: boolean;
    linkSharedTail: boolean;
    execute: boolean;
    keepQueueAlive: boolean;
    preserveCallerError: boolean;
    absorbChainError: boolean;
}
export function lanBackupApplySharedRuntimeLifecyclePlan(sharedValid: boolean, tailCurrent: boolean, phase: LanBackupApplySharedRuntimePhase): LanBackupApplySharedRuntimePlan {
    const off: LanBackupApplySharedRuntimePlan = {proceed: false, reuseShared: false, createShared: false, waitPrevious: false, linkSharedTail: false, execute: false, keepQueueAlive: false, preserveCallerError: false, absorbChainError: false};
    const known: LanBackupApplySharedRuntimePhase[] = ["init-existing", "init-new", "enqueue", "execute", "settle-ok", "settle-error"];
    if (!known.includes(phase)) return off;
    if (phase === "init-existing") return sharedValid === true ? {...off, proceed: true, reuseShared: true} : off;
    if (phase === "init-new") return sharedValid === false ? {...off, proceed: true, createShared: true} : off;
    if (sharedValid !== true) return off;
    if (phase === "enqueue") return {...off, proceed: true, waitPrevious: true, linkSharedTail: true};
    if (phase === "execute") return tailCurrent === true ? {...off, proceed: true, execute: true} : off;
    if (phase === "settle-ok") return {...off, proceed: true, keepQueueAlive: true};
    return {...off, proceed: true, keepQueueAlive: true, preserveCallerError: true, absorbChainError: true};
}
export function lanBackupApplySharedRuntimeLifecycle1122ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const p = lanBackupApplySharedRuntimeLifecyclePlan;
    const initOld = p(true, true, "init-existing");
    const initOldMissing = p(false, true, "init-existing");
    const initNew = p(false, false, "init-new");
    const initNewExisting = p(true, true, "init-new");
    const enqLive = p(true, true, "enqueue");
    const enqInvalid = p(false, true, "enqueue");
    const execLive = p(true, true, "execute");
    const execInvalid = p(true, false, "execute");
    const okLive = p(true, true, "settle-ok");
    const errLive = p(true, true, "settle-error");
    const settleInvalid = p(false, true, "settle-ok");
    const unknown = p(true, true, "unknown" as LanBackupApplySharedRuntimePhase);
    const off = (x: LanBackupApplySharedRuntimePlan): boolean => x.proceed === false && x.reuseShared === false && x.createShared === false && x.waitPrevious === false && x.linkSharedTail === false && x.execute === false && x.keepQueueAlive === false && x.preserveCallerError === false && x.absorbChainError === false;
    const checks = [
        {name: "初始化发现已有有效共享配置导入队列直接复用", pass: initOld.proceed === true && initOld.reuseShared === true && initOld.createShared === false && off(initOldMissing)},
        {name: "初始化无有效共享配置导入队列创建共享队尾 Promise", pass: initNew.proceed === true && initNew.createShared === true && initNew.reuseShared === false && off(initNewExisting)},
        {name: "配置备份导入入队等待共享队尾前序导入并链接新共享队尾，无效共享拒绝", pass: enqLive.proceed === true && enqLive.waitPrevious === true && enqLive.linkSharedTail === true && enqLive.execute === false && enqLive.keepQueueAlive === false && off(enqInvalid)},
        {name: "导入轮到当前操作且共享队尾归属有效时才允许合并配置与写盘", pass: execLive.proceed === true && execLive.execute === true && execLive.waitPrevious === false && off(execInvalid)},
        {name: "导入任务成功后共享队列继续存活允许后续跨 bundle 导入继续", pass: okLive.proceed === true && okLive.keepQueueAlive === true && okLive.preserveCallerError === false && okLive.absorbChainError === false},
        {name: "导入失败保留调用方原始拒绝", pass: errLive.proceed === true && errLive.preserveCallerError === true},
        {name: "导入失败吸收链侧错误以保持共享导入队列存活且无效共享拒绝结算", pass: errLive.keepQueueAlive === true && errLive.absorbChainError === true && errLive.execute === false && off(settleInvalid)},
        {name: "未知配置备份导入共享运行时阶段一律拒绝全部动作", pass: off(unknown)},
    ];
    return {ok: checks.every(c => c.pass === true), checks};
}
export interface LanBackupApplyQueueRuntimeState {
    tail: Promise<void>;
}
const lanBackupApplyQueueFallback: LanBackupApplyQueueRuntimeState = {tail: Promise.resolve()};
export function lanBackupApplyQueueRuntime(): LanBackupApplyQueueRuntimeState {
    try {
        const g = globalThis as any;
        const existing = g.__syfeLanBackupApplyQueueRuntime;
        const valid = !!(existing && typeof existing === "object" && existing.tail && typeof existing.tail.then === "function");
        const init = lanBackupApplySharedRuntimeLifecyclePlan(valid, true, valid ? "init-existing" : "init-new");
        if (init.reuseShared && valid) return existing as LanBackupApplyQueueRuntimeState;
        if (init.createShared) {
            const created: LanBackupApplyQueueRuntimeState = {tail: Promise.resolve()};
            g.__syfeLanBackupApplyQueueRuntime = created;
            return created;
        }
    } catch { /* 忽略共享运行时访问失败 */ }
    return lanBackupApplyQueueFallback;
}

function enqueueLanBackupApplyJob<T>(job: () => Promise<T>): Promise<T> {
    const rt = lanBackupApplyQueueRuntime();
    const sharedBegin = lanBackupApplySharedRuntimeLifecyclePlan(true, true, "enqueue");
    if (!sharedBegin.proceed || !sharedBegin.waitPrevious || !sharedBegin.linkSharedTail) return Promise.reject(new Error("配置导入共享队列不可用"));
    let executed = false;
    const guardedJob = async (): Promise<T> => {
        lanBackupApplyQueueRuntime();
        const sharedExec = lanBackupApplySharedRuntimeLifecyclePlan(true, true, "execute");
        if (!sharedExec.proceed || !sharedExec.execute) throw new Error("配置导入共享队列不可执行");
        executed = true;
        return await job();
    };
    const run = rt.tail.then(guardedJob);
    // 0.6.1089：无论本轮导入成功或失败，队列只做顺序推进；错误由 run 原样交给调用方，后续导入仍继续执行。
    rt.tail = run.then(
        () => {
            const sharedDone = lanBackupApplySharedRuntimeLifecyclePlan(true, executed, "settle-ok");
            if (!sharedDone.proceed || !sharedDone.keepQueueAlive) throw new Error("配置导入共享队列未续链");
            return undefined;
        },
        () => {
            const sharedFailed = lanBackupApplySharedRuntimeLifecyclePlan(true, executed, "settle-error");
            if (!sharedFailed.proceed || !sharedFailed.keepQueueAlive || !sharedFailed.absorbChainError) throw new Error("配置导入共享队列失败后未续链");
            return undefined;
        },
    );
    const nextPlan = lanBackupApplyLifecyclePlan("queue-next");
    if (!nextPlan.continueQueue) rt.tail = Promise.resolve();
    return run;
}

/** 应用局域网同步配置备份：只覆盖备份中包含的局域网字段并持久化（运行态由插件入口统一重启）。 */
export async function applyLanSyncConfigBackup(plugin: Plugin & {config: any}, raw: string, password = ""): Promise<{fields: number; tasks: number; sharedRoots: number; resetBaselines: number; resetBaselineTasks: string[]}> {
    const plainRaw = await decryptLanSyncConfigBackup(raw, password);
    const parsed = parseLanSyncConfigBackup(plainRaw);
    return await enqueueLanBackupApplyJob(async () => {
        const prepPlan = lanBackupApplyLifecyclePlan("prepare");
        if (!prepPlan.proceed) throw new Error("导入配置准备阶段被拒绝");
        const merged = {...(plugin.config || {}), ...parsed.patch};
        const beforeTasks = parseLanSyncTasks(plugin.config?.lanSyncTasks).length;
        const beforeRootsLen = (() => {
            try {
                const a = JSON.parse(String(plugin.config?.lanSyncSharedRoots || "[]"));
                return Array.isArray(a) ? a.length : 0;
            } catch {
                return 0;
            }
        })();
        const savePlan = lanBackupApplyLifecyclePlan("save");
        if (savePlan.writeDisk && typeof (plugin as any).saveData === "function") {
            try {
                await (plugin as any).saveData("config.json", JSON.stringify(merged));
            } catch (e) {
                const failPlan = lanBackupApplyLifecyclePlan("save-failed");
                if (failPlan.throwError) throw e;
            }
        }
        const savedPlan = lanBackupApplyLifecyclePlan("saved");
        if (savedPlan.assignConfig) plugin.config = merged;
        // 0.6.672/0.6.1089：导入配置并成功落盘后旧网页互传会话立即失效，避免沿用导入前的浏览器登录态；写盘失败不提前清会话。
        if (savedPlan.clearSessions) clearLanTempWebSessions();
        // 0.6.617：参考 Syncthing Android b9618ac6，导入后若任务本端目录/文件夹标记缺失或无效，
        // 自动重置该任务同步基线，避免沿用旧安装的基线误判删除或冲突；不清用户文件、不创建标记。
        let resetBaselineTasks: string[] = [];
        const committedPlan = lanBackupApplyLifecyclePlan("committed");
        if (committedPlan.resetBaselines && "lanSyncTasks" in parsed.patch) {
            try {
                const importedTasks = parseLanSyncTasks(parsed.patch.lanSyncTasks);
                const reset = await resetLanSyncBaselinesForImportedTasks(plugin, importedTasks);
                resetBaselineTasks = reset.resetTaskIds.slice();
            } catch (e) {
                console.warn("[siyuan-file-editor] 导入配置后检查文件夹路径/标记失败:", e);
            }
        }
        const donePlan = lanBackupApplyLifecyclePlan("baseline-checked");
        if (!donePlan.reportResult) throw new Error("导入配置收尾阶段被拒绝");
        return {
            fields: parsed.fields,
            tasks: "lanSyncTasks" in parsed.patch ? parsed.tasks : beforeTasks,
            sharedRoots: "lanSyncSharedRoots" in parsed.patch ? parsed.sharedRoots : beforeRootsLen,
            resetBaselines: resetBaselineTasks.length,
            resetBaselineTasks,
        };
    });
}

/** 支持包中不应出现的凭据类字段名（参考 Syncthing 9e262d84d 支持包配置脱敏；含 TLS/签名私钥）。 */
function isLanSecretFieldName(key: string): boolean {
    const k = String(key || "");
    return /token|password|passwd|secret|passphrase|pin$|pinCode$/i.test(k)
        || /(?:^|[a-z])(?:api|tls|private|signing|encryption|custom)_?key$|^key$/i.test(k);
}

function redactSecretValues(value: any): any {
    if (Array.isArray(value)) return value.map(redactSecretValues);
    if (value && typeof value === "object") {
        const out: Record<string, any> = {};
        for (const [key, raw] of Object.entries(value)) {
            if (isLanSecretFieldName(key)) {
                out[key] = typeof raw === "string" && raw ? "(已脱敏)" : raw;
            } else {
                out[key] = redactSecretValues(raw);
            }
        }
        return out;
    }
    return value;
}

/** 供支持包使用的脱敏 LAN 配置：JSON 字符串字段展开为可读对象，令牌/密码/私钥类字段一律替换为“(已脱敏)”。 */
export function buildLanSyncRedactedConfig(plugin: Plugin & {config: any}): Record<string, any> {
    const config = plugin?.config || {};
    const out: Record<string, any> = {};
    const jsonFields = ["lanSyncTasks", "lanSyncSharedRoots", "lanSyncAgent", "lanLinks"];
    for (const key of Object.keys(config).sort()) {
        if (!LAN_BACKUP_KEY_RE.test(key)) continue;
        const raw = config[key];
        if (jsonFields.includes(key)) {
            const text = String(raw ?? "").trim();
            if (!text) {
                out[key] = key === "lanSyncAgent" ? {} : [];
            } else {
                try {
                    out[key] = redactSecretValues(JSON.parse(text));
                } catch {
                    out[key] = redactSecretValues(text);
                }
            }
        } else {
            out[key] = redactSecretValues(raw);
        }
    }
    return redactSecretValues(out);
}

/** 生成诊断支持包（参考 Syncthing Android Support Bundle）：zip 内含 README、诊断报告、脱敏配置与机器可读运行态。 */
export async function buildLanSyncSupportBundle(plugin: Plugin & {config: any}): Promise<{fileName: string; files: Record<string, string>; zip: JSZip}> {
    const generatedAt = new Date();
    const config = plugin?.config || {};
    const safeDevice = String(config.lanSyncDeviceName || "device").replace(/[^\w.\-]+/g, "_").slice(0, 40) || "device";
    const fileName = `siyuan-lan-sync-support-bundle-${safeDevice}-${formatLanFileStamp(generatedAt)}.zip`;
    let diagnostics = "";
    try {
        diagnostics = await buildLanSyncDiagnosticsReport(plugin);
    } catch (e) {
        diagnostics = `生成诊断报告失败：${(e as Error)?.message || e}`;
    }
    let autoConnect: any = {};
    try {
        autoConnect = getLanSyncAutoConnectDebug();
    } catch { /* 诊断字段缺失不影响支持包 */ }
    let autoDebug: any = {};
    try {
        autoDebug = getLanSyncAutoDebug();
    } catch { /* 忽略 */ }
    let recentRuns: any[] = [];
    try {
        recentRuns = (await listLanSyncRuns(plugin)).slice(0, 30).map((run: any) => ({
            taskId: run.taskId,
            taskName: run.taskName,
            startedAt: run.startedAt,
            durationMs: run.durationMs,
            trigger: run.trigger,
            phase: run.phase,
            message: run.message,
            error: run.error,
            pushed: run.details?.pushed?.length || 0,
            pulled: run.details?.pulled?.length || 0,
            conflicts: (run.details?.conflicts?.length || 0) + (run.details?.conflictCopies?.length || 0),
        }));
    } catch { /* 忽略 */ }
    let failedItems: any[] = [];
    try {
        failedItems = (await listLanFailedItems(plugin as any)).slice(0, 300).map(item => ({
            taskId: item.taskId,
            path: item.path,
            kind: item.kind,
            reason: item.reason,
            attempts: item.attempts,
            firstAt: item.firstAt,
            lastAt: item.lastAt,
        }));
    } catch { /* 忽略 */ }
    const runtimeLinkStore = parseLanLinks(config.lanLinks);
    try {
        await refreshLanFolderHealth(plugin, {force: true});
    } catch { /* 健康检查失败不影响支持包导出 */ }
    const bundleSystemPaths = getLanSystemPathsSnapshot(plugin);
    const bundleVersionInfo = await getLanSystemVersionSnapshotAsync(plugin);
    let bundleWebSharePages: Awaited<ReturnType<typeof getLanTempWebSharePagesSnapshotAsync>>;
    try {
        bundleWebSharePages = await getLanTempWebSharePagesSnapshotAsync(plugin);
    } catch (e) {
        bundleWebSharePages = {
            desktop: !!getNativeRequire(),
            dir: "",
            files: [],
            loaded: [],
            missing: [],
            errors: [String((e as any)?.message || e)],
        };
    }
    const bundleSystemLogCount = getLanSystemLogCount();
    const bundlePendingAccess = summarizeLanPendingAccess();
    const bundleStatsSummary = summarizeLanPersistentStats();
    const bundleStatsRecord = buildLanPersistentStatsRecord();
    const bundleCompletionSnapshot = buildLanCompletionSnapshot();
    const bundleCompletionTotal = getLanTotalSyncCompletion({connectedDeviceIds: bundleCompletionSnapshot.devices.map(d => d.deviceId)});
    const bundleFolderStatus = getLanFolderStatusSnapshots();
    const bundleFolderStatusSummary = summarizeLanFolderStatus(bundleFolderStatus);
    let bundleNeed: Awaited<ReturnType<typeof listLanSyncNeedSnapshots>> = [];
    try {
        bundleNeed = await listLanSyncNeedSnapshots(plugin);
    } catch { /* 待处理清单只读失败不影响支持包 */ }
    const bundleNeedAggregate = summarizeLanSyncNeedSnapshots(bundleNeed);
    const bundleNeedSummaries = bundleNeed.map(s => summarizeLanSyncNeed(s));
    const bundleTasks = parseLanSyncTasks(config.lanSyncTasks);
    let bundleFileIndex: LanSyncFileIndexBundle[] = [];
    try {
        for (const task of bundleTasks) {
            const localRoot = deviceLocalRoot(task as any) || String(task.localRoot || "");
            bundleFileIndex.push(await loadLanSyncFileIndex(plugin as any, {id: task.id, name: task.name || task.id, localRoot}));
        }
    } catch { /* 文件索引只读失败不影响支持包 */ }
    const bundleFileIndexSummaries = bundleFileIndex.map(summarizeLanSyncFileIndexBundle);
    const bundleFileIndexAggregate = summarizeLanSyncFileIndexBundles(bundleFileIndex);
    const bundleIgnoreRecords = (await collectLanFolderIgnores(bundleTasks).catch(() => []));
    const bundleHttpLogCount = getLanHttpLogCount();
    const bundleHttpLogs = listLanHttpLogs({limit: 200});
    const bundleDiscoveryCache = buildLanDiscoveryCacheSnapshot();
    const bundleDiscoveryDebugLogs = listLanDiscoveryDebugLogs();
    let bundleLocalSendIdentity: Awaited<ReturnType<typeof getLocalSendIdentityDetailsAsync>> = null;
    try {
        bundleLocalSendIdentity = await getLocalSendIdentityDetailsAsync(plugin as any);
    } catch { /* 证书身份只读失败不影响支持包 */ }
    const runtime = {
        generatedAt: generatedAt.toISOString(),
        pluginVersion: bundleVersionInfo.pluginVersion || String((plugin as any)?.version || ""),
        platform: {
            userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
            platform: typeof navigator !== "undefined" ? String((navigator as any).platform || "") : "",
            language: typeof navigator !== "undefined" ? navigator.language : "",
        },
        versionPlatform: bundleVersionInfo,
        systemPaths: bundleSystemPaths,
        systemLogCount: bundleSystemLogCount,
        pendingAccess: bundlePendingAccess,
        persistentStats: bundleStatsSummary,
        stats: bundleStatsRecord,
        completion: bundleCompletionTotal,
        completionDevices: bundleCompletionSnapshot.devices,
        completionRecords: bundleCompletionSnapshot.records,
        folderStatusSummary: bundleFolderStatusSummary,
        folderStatus: bundleFolderStatus,
        needSummary: bundleNeedAggregate,
        needSnapshots: bundleNeedSummaries,
        fileIndexSummary: bundleFileIndexAggregate,
        fileIndexSnapshots: bundleFileIndexSummaries,
        ignoreSummary: summarizeLanFolderIgnores(bundleIgnoreRecords),
        server: {
            running: isLanSyncServerRunning(),
            port: lanSyncServerPort() || Number(config.lanSyncPort) || 39099,
            connectionLimit: getLanHttpConnectionLimitStats(),
        },
        discovery: getLanDiscoveryDebug(),
        temporalDevice: {
            type: lanDeviceType(plugin),
            model: lanDeviceModel(plugin),
            sendMode: normalizeLanTempSendMode(config.lanTempSendMode),
            outgoingJobsRunning: listLanTempOutgoingJobs().filter(j => j.status === "running").length,
            webShareAutoAccept: config.lanTempWebShareAutoAccept === true,
            webShareDownloadAutoAccept: config.lanTempWebShareDownloadAutoAccept === true,
            webSharePinRequired: lanTempWebSharePinRequired(plugin),
            webSession: getLanTempWebSessionStats(plugin),
        },
        webSharePages: bundleWebSharePages,
        concurrency: getLanSyncConcurrencyDebug(),
        resolvedConcurrencyLimit: resolveLanMaxFolderConcurrency(config.lanSyncMaxFolderConcurrency),
        resolvedProgressIntervalMs: resolveLanProgressIntervalMs(config.lanSyncProgressIntervalSec),
        globalRateLimitsKbps: {
            send: Math.max(0, Math.floor(Number(config.lanSyncMaxSendKbps) || 0)),
            recv: Math.max(0, Math.floor(Number(config.lanSyncMaxRecvKbps) || 0)),
        },
        lowPriority: config.lanSyncLowPriority === true,
        showExactTimes: config.lanSyncShowExactTimes === true,
        backup: {
            passwordSet: String(config.lanSyncBackupPassword || "") !== "",
            dir: normalizeLanSyncBackupDirInput(config.lanSyncBackupDir),
            resolvedDir: resolveLanSyncBackupDir(String(config.lanSyncBackupDir || ""), String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || "")) || "",
        },
        globalRunConditions: normalizeLanGlobalRunConditions(config),
        linkConditions: runtimeLinkStore.links.filter(l => l.role === "agent" && l.conditions?.enabled === true).map(l => ({
            id: l.id,
            name: l.name || l.id,
            ...l.conditions,
        })),
        links: runtimeLinkStore.links.map(l => ({
            id: l.id,
            role: l.role,
            name: l.name || l.id,
            paused: l.paused === true,
            group: l.group || "",
            maxSendKbps: l.maxSendKbps || 0,
            maxRecvKbps: l.maxRecvKbps || 0,
            maxRequestKiB: l.maxRequestKiB === undefined ? null : l.maxRequestKiB,
            compression: l.compression || "",
            untrusted: l.untrusted === true,
            allowedNetworks: Array.isArray(l.allowedNetworks) ? [...l.allowedNetworks] : [],
            autoAcceptFolders: l.autoAcceptFolders === true && l.untrusted !== true,
            ignoredFolders: Array.isArray(l.ignoredFolders) ? [...l.ignoredFolders] : [],
            introducer: l.introducer === true && l.untrusted !== true,
            skipIntroductionRemovals: l.skipIntroductionRemovals === true && l.untrusted !== true,
            introducedBy: l.introducedBy || "",
            introducedFromId: l.introducedFromId || "",
        })),
        discoverySettings: getLanDiscoverySettings(plugin),
        recentPeers: listLanRecentPeers(),
        deviceDiscovery: listLanDiscoveryRecords(),
        discoveryCache: bundleDiscoveryCache,
        discoveryDebugLogs: {
            count: bundleDiscoveryDebugLogs.length,
            max: LAN_DISCOVERY_DEBUG_LOG_MAX,
            entries: bundleDiscoveryDebugLogs,
        },
        audit: {
            enabled: config.lanSyncAuditEnabled === true,
            file: config.lanSyncAuditEnabled === true
                ? (resolveLanSyncAuditFilePath(String(config.lanSyncAuditFile || ""), String((globalThis as any)?.siyuan?.config?.system?.workspaceDir || ""), String(config.externalStorageRoot || ""), String(config.lanSyncDataDir || "")) || "")
                : "",
        },
        verboseLog: {
            enabled: config.lanSyncVerboseLog === true,
            facilities: normalizeLanDebugFacilities(config.lanSyncDebugFacilities),
            entries: config.lanSyncVerboseLog === true ? listLanVerboseLogs(120) : [],
        },
        httpLog: {
            count: bundleHttpLogCount,
            max: LAN_HTTP_LOG_MAX,
            entries: bundleHttpLogs,
        },
        localSendIdentity: bundleLocalSendIdentity ? {
            fingerprint: bundleLocalSendIdentity.fingerprint,
            subject: bundleLocalSendIdentity.subject,
            issuer: bundleLocalSendIdentity.issuer,
            validFrom: bundleLocalSendIdentity.validFrom,
            validTo: bundleLocalSendIdentity.validTo,
            serialNumber: bundleLocalSendIdentity.serialNumber,
            publicKeyType: bundleLocalSendIdentity.publicKeyType,
            configuredPort: bundleLocalSendIdentity.configuredPort,
            httpsEnabled: bundleLocalSendIdentity.httpsEnabled,
            httpsPort: bundleLocalSendIdentity.httpsPort,
            httpsError: bundleLocalSendIdentity.httpsError,
        } : null,
        tasks: bundleTasks.map(task => ({
            id: task.id,
            name: task.name,
            group: task.group || "",
            direction: task.direction,
            liveSync: task.liveSync === true,
            fsWatcherEnabled: task.fsWatcherEnabled !== false,
            autoMinutes: task.autoMinutes,
            rescanIntervalSec: task.rescanIntervalSec,
            pullDelaySec: resolveLanPullDelaySec(task),
            paused: task.paused === true,
            encrypt: task.encrypt === true,
            skipCloudPlaceholders: task.skipCloudPlaceholders === true,
            ignorePermissions: task.ignorePermissions === true,
            blockPullOrder: normalizeLanSyncBlockPullOrder(task.blockPullOrder),
            numConnections: normalizeLanSyncNumConnections(task.numConnections),
            numConnectionsLabel: lanSyncNumConnectionsLabel(task.numConnections),
            hashers: normalizeLanSyncHashers(task.hashers),
            hashersLabel: lanSyncHashersLabel(task.hashers),
            copiers: normalizeLanSyncCopiers(task.copiers),
            copiersLabel: lanSyncCopiersLabel(task.copiers),
            blockIndexing: normalizeLanBlockIndexing(task.blockIndexing),
            blockIndexingLabel: lanSyncBlockIndexingLabel(task.blockIndexing),
            crossFolderBlockReuse: normalizeLanCrossFolderBlockReuse(task.crossFolderBlockReuse),
            crossFolderBlockReuseLabel: lanSyncCrossFolderBlockReuseLabel(task.crossFolderBlockReuse),
            receiveEncrypted: task.receiveEncrypted === true,
            folderEncryptionEnabled: isLanFolderEncryptedTask(task),
            folderEncryptionLabel: lanSyncFolderEncryptionLabel(task),
            copyOwnershipFromParent: task.copyOwnershipFromParent === true,
            syncOwnership: task.syncOwnership === true,
            sendOwnership: task.sendOwnership === true,
            syncXattrs: task.syncXattrs === true,
            sendXattrs: task.sendXattrs === true,
            xattrFilter: normalizeLanSyncXattrFilter(task.xattrFilter),
            disableSparseFiles: task.disableSparseFiles === true,
            allowedRemoteNets: normalizeLanAllowedRemoteNets(task.allowedRemoteNets),
            copyRangeMethod: normalizeLanCopyRangeMethod(task.copyRangeMethod),
            maxPendingKiB: normalizeLanPullMaxPendingKiB(task.maxPendingKiB),
            compression: resolveLanTaskCompression(task),
            compressionLabel: lanCompressionLabel(resolveLanTaskCompression(task)),
            versionEnvKeys: Object.keys(parseLanVersionEnv(task.versionEnv)),
        })),
        liveStatus: getLanSyncLiveStatus(),
        states: getLanSyncStates(),
        transferStats: getLanTransferStatsSnapshot(),
        compressionStats: lanCompressionStatsForTest(),
        runtimeStatus: getLanRuntimeStatusSnapshot(),
        discoveryChannels: getLanDiscoveryChannelStatus(),
        discoveryErrors: (() => {
            const channels = getLanDiscoveryChannelStatus();
            return {ipv4: channels.ipv4Error || "", ipv6: channels.ipv6Error || ""};
        })(),
        connectionServiceStatus: getLanConnectionServiceStatus(),
        lastDialStatus: filterPausedLanDialStatuses(getLanDialStatuses(), config.lanLinks),
        folderHealth: getLanFolderHealthStates(),
        autoConnect,
        autoDebug,
        recentRuns,
        recentEvents: listLanSyncEvents(200),
        recentChanges: listLanRecentChanges().slice(0, 100),
        failedItems,
        systemErrors: getLanSystemErrors(),
    };
    const readme = [
        "思源虚拟文档树 · 局域网同步诊断支持包",
        "",
        `生成时间：${generatedAt.toLocaleString()}`,
        "",
        "文件说明：",
        "- diagnostics.txt：可读诊断报告（配置摘要、运行态、任务、最近事件与同步记录），不含令牌明文",
        "- metrics.txt：Prometheus 文本格式运行指标（服务/连接/传输统计/任务文件与字节/设备活跃；参考 /metrics 与支持包 metrics.txt）",
        "- config.redacted.json：局域网同步配置脱敏副本（令牌/密码/私钥类字段替换为“(已脱敏)”）",
        "- runtime.json：机器可读运行态（并发槽位、实时监听、待补同步、自动连接、失败项、待确认访问、设备与文件夹统计摘要/快照、对端完成度与总体同步进度、待处理清单摘要、任务参数、服务监听/最近连接/发现错误/系统错误、系统路径、版本平台、系统日志数与最近事件）",
        "- errors.json：本次运行会话记录的系统错误（仅存在系统错误时附带；参考支持包 errors.json；已脱敏令牌/密码参数）",
        "- log-inmemory.txt：本次运行会话的系统日志（内存环形缓冲最多 1000 条，按时间正序；参考支持包 log-inmemory.txt / /rest/system/log）",
        "- paths.json：展开后的工作空间/插件数据/配置/外部目录/审计日志/备份目录路径（参考 /rest/system/paths）",
        "- version-platform.json：插件版本、思源版本、平台、架构与运行时（参考 /rest/system/version）",
        "- pending-access.json：未配对设备访问申请、未知共享目录请求与已忽略列表（参考 /rest/cluster/pending/devices、/rest/cluster/pending/folders）",
        "- stats.json：持久化的设备统计（lastSeen / lastConnectionDurationS / 设备名 / 地址 / 连接与请求次数）与任务文件夹统计（lastScan / lastSync / lastFile 含删除标记 / 成功与失败次数；参考 /rest/stats/device、/rest/stats/folder）",
        "- completion.json：任务对端完成度记录与设备汇总（对端完成度、还需文件数/字节数、本机完成度、预览/暂停标记；参考 /rest/db/completion?device= 与 安卓端 RemoteCompletion）",
        "- ignores.json：各任务根目录 .stignore 原文、展开后的有效规则、错误与生效状态（参考 /rest/db/ignores 与 安卓端 RestApi.getFolderIgnoreList）",
        "- folder-status.json：各任务最新的文件夹状态快照（状态/状态变化时间、本机与全局文件数/字节、需处理与待删除项、已同步、完成度、对端完成度、忽略规则、无效文件、仅拉取未回传、失败项、健康与监听异常；参考 /rest/db/status 与 安卓端 FolderStatus）",
        "- need.json：各任务最新的待处理项/对端还需/仅拉取本机变更清单（本端待处理项含上传/下载/删除对端/对端已删除/冲突/跳过及大小与原因，对端还需与摘要统计同源，仅拉取变更含修改/新增/删除；参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files）",
        "- file-index.json：各任务文件索引摘要与需关注条目（来自同步基线、待处理清单、失败项、历史版本与最近变更的只读汇总，不重新扫描磁盘/网络；参考 /rest/db/browse、/rest/db/file）",
        "- http-logs.txt：本次运行会话内存环形缓冲中的局域网收发 HTTP 请求日志（入站/出站、方法、脱敏路径、状态、耗时、字节与来源）",
        "- localsend-identity.json：本机 HTTPS 互传证书公开信息与证书/公钥 PEM（不含私钥）",
        "- discovery-cache.json：当前发现缓存（设备 ID、名称、协议、protocol://host:port 地址列表与最近发现时间；参考 /rest/system/discovery；不含令牌）",
        "- discovery-logs.txt：本次运行会话的发现调试日志（[HH:mm:ss] 文本，最多 200 条；参考互传协议 DiscoveryDebugPage）",
        "",
        "隐私说明：本支持包中的令牌/密码/私钥均已脱敏，不包含可用连接凭据；如需迁移完整配置请使用设置页的“导出配置”。",
        "",
    ].join("\n");
    const systemErrors = getLanSystemErrors();
    let metricsText = "";
    try {
        metricsText = await buildLanSyncPrometheusMetrics(plugin);
    } catch (e) {
        metricsText = `# 生成运行指标失败：${(e as Error)?.message || e}\n`;
    }
    const files: Record<string, string> = {
        "README.txt": readme,
        "diagnostics.txt": diagnostics,
        "metrics.txt": metricsText,
        "config.redacted.json": JSON.stringify(buildLanSyncRedactedConfig(plugin), null, 2),
        "runtime.json": JSON.stringify(runtime, null, 2),
        "log-inmemory.txt": formatLanSystemLogTxt(listLanSystemLogs({limit: LAN_SYSTEM_LOG_MAX})),
        "paths.json": JSON.stringify(bundleSystemPaths, null, 2),
        "version-platform.json": JSON.stringify(bundleVersionInfo, null, 2),
        "pending-access.json": JSON.stringify(bundlePendingAccess, null, 2),
        "stats.json": JSON.stringify(bundleStatsRecord, null, 2),
        "completion.json": JSON.stringify(bundleCompletionSnapshot, null, 2),
        "ignores.json": JSON.stringify({generatedAt: generatedAt.toISOString(), tasks: bundleIgnoreRecords}, null, 2),
        "folder-status.json": JSON.stringify({generatedAt: generatedAt.toISOString(), summary: bundleFolderStatusSummary, snapshots: bundleFolderStatus}, null, 2),
        "need.json": JSON.stringify({generatedAt: generatedAt.toISOString(), summary: bundleNeedAggregate, tasks: bundleNeed}, null, 2),
        "file-index.json": JSON.stringify({
            generatedAt: generatedAt.toISOString(),
            summary: bundleFileIndexAggregate,
            tasks: bundleFileIndex.map((b, i) => ({
                ...bundleFileIndexSummaries[i],
                issueEntries: b.entries.filter(e => e.issueCount > 0).slice(0, 2000),
            })),
        }, null, 2),
        "http-logs.txt": bundleHttpLogs.length ? formatLanHttpLogsForCopy(bundleHttpLogs) : "暂无 HTTP 请求日志。\n",
        "discovery-cache.json": JSON.stringify({
            generatedAt: generatedAt.toISOString(),
            count: bundleDiscoveryCache.length,
            entries: bundleDiscoveryCache,
        }, null, 2),
        "discovery-logs.txt": bundleDiscoveryDebugLogs.length ? formatLanDiscoveryDebugLogsForCopy(bundleDiscoveryDebugLogs) : "暂无发现日志。\n",
        "localsend-identity.json": JSON.stringify({
            generatedAt: generatedAt.toISOString(),
            identity: bundleLocalSendIdentity ? {
                fingerprint: bundleLocalSendIdentity.fingerprint,
                subject: bundleLocalSendIdentity.subject,
                issuer: bundleLocalSendIdentity.issuer,
                validFrom: bundleLocalSendIdentity.validFrom,
                validTo: bundleLocalSendIdentity.validTo,
                serialNumber: bundleLocalSendIdentity.serialNumber,
                publicKeyType: bundleLocalSendIdentity.publicKeyType,
                configuredPort: bundleLocalSendIdentity.configuredPort,
                httpsEnabled: bundleLocalSendIdentity.httpsEnabled,
                httpsPort: bundleLocalSendIdentity.httpsPort,
                httpsError: bundleLocalSendIdentity.httpsError,
                certPem: bundleLocalSendIdentity.certPem,
                publicKeyPem: bundleLocalSendIdentity.publicKeyPem,
                privateKeyIncluded: false,
            } : null,
        }, null, 2),
    };
    if (systemErrors.length) {
        files["errors.json"] = JSON.stringify(systemErrors.map(e => ({
            when: e.when > 0 ? new Date(e.when).toISOString() : "",
            source: e.source,
            message: e.message,
            count: e.count,
        })), null, 2);
    }
    const zip = new JSZip();
    for (const [name, text] of Object.entries(files)) zip.file(name, text);
    return {fileName, files, zip};
}

/** 0.6.694：配置备份目录读写异步化与同步回退回归。 */
export async function lanSyncBackupAsync0694ForTest(): Promise<any> {
    const checks: Array<{name: string; ok: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, ok: !!pass, ...(pass ? {} : {detail})});
    };
    rec("backup_async_api_ready",
        typeof writeLanSyncBackupFileToDirAsync === "function"
        && typeof readLatestLanSyncBackupFromDirAsync === "function",
        {writeAsync: typeof writeLanSyncBackupFileToDirAsync, readAsync: typeof readLatestLanSyncBackupFromDirAsync});
    const req = getNativeRequire();
    if (!req) {
        return {ok: checks.every(c => c.ok), skipped: true, platform: "mobile", checks, skippedReason: "移动端无 Node fs，配置备份目录读写异步用例跳过"};
    }
    const fs = req("fs");
    const pathMod = req("path");
    const os = req("os");
    const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
    const runTimed = async <T>(fn: () => Promise<T>): Promise<{value: T; ticks: number}> => {
        let ticks = 0;
        const timer = setInterval(() => { ticks++; }, 2);
        try {
            const value = await fn();
            return {value, ticks};
        } finally {
            clearInterval(timer);
        }
    };
    const errorMessage = async (fn: () => Promise<any>): Promise<string> => {
        try {
            await fn();
            return "";
        } catch (e: any) {
            return String(e?.message || e);
        }
    };
    let tmpDir = "";
    try {
        tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-bak0694-"));
        const backupDir = pathMod.join(tmpDir, "backups");
        const olderName = "siyuan-virtual-tree-lan-sync-backup-20261228-235800.json";
        const latestName = "siyuan-virtual-tree-lan-sync-backup-20261228-235900.json";
        const payload = JSON.stringify({kind: "syfe-backup-0694", value: 694}, null, 2);
        await fs.promises.mkdir(backupDir, {recursive: true});
        await fs.promises.writeFile(pathMod.join(backupDir, olderName), "{\"old\":true}", "utf8");

        const calls = {mkdir: 0, writeFile: 0, rename: 0, stat: 0, readdir: 0, readFile: 0, sync: 0};
        const slowFs: any = {
            promises: {
                mkdir: async (...args: any[]) => { calls.mkdir++; await delay(20); return (fs.promises.mkdir as any)(...args); },
                writeFile: async (...args: any[]) => { calls.writeFile++; await delay(20); return (fs.promises.writeFile as any)(...args); },
                rename: async (...args: any[]) => { calls.rename++; await delay(20); return (fs.promises.rename as any)(...args); },
                stat: async (...args: any[]) => { calls.stat++; await delay(20); return (fs.promises.stat as any)(...args); },
                readdir: async (...args: any[]) => { calls.readdir++; await delay(20); return (fs.promises.readdir as any)(...args); },
                readFile: async (...args: any[]) => { calls.readFile++; await delay(20); return (fs.promises.readFile as any)(...args); },
            },
            mkdirSync: () => { calls.sync++; throw new Error("sync mkdirSync called"); },
            writeFileSync: () => { calls.sync++; throw new Error("sync writeFileSync called"); },
            renameSync: () => { calls.sync++; throw new Error("sync renameSync called"); },
            statSync: () => { calls.sync++; throw new Error("sync statSync called"); },
            readdirSync: () => { calls.sync++; throw new Error("sync readdirSync called"); },
            readFileSync: () => { calls.sync++; throw new Error("sync readFileSync called"); },
            chmodSync: () => { calls.sync++; throw new Error("sync chmodSync called"); },
            unlinkSync: () => { calls.sync++; throw new Error("sync unlinkSync called"); },
            existsSync: () => { calls.sync++; throw new Error("sync existsSync called"); },
        };
        const target = pathMod.join(backupDir, latestName);
        const writeTimed = await runTimed(() => writeLanSyncBackupFileToDirAsync(backupDir, undefined, latestName, payload, {fs: slowFs, pathMod}));
        const readTimed = await runTimed(() => readLatestLanSyncBackupFromDirAsync(backupDir, undefined, {fs: slowFs, pathMod}));
        const rv = readTimed.value;
        const asyncRoundtripOk = writeTimed.value === target && writeTimed.ticks >= 2
            && readTimed.ticks >= 1 && rv.dir === backupDir && rv.fileName === latestName
            && rv.raw === payload && rv.size === Buffer.byteLength(payload)
            && fs.readFileSync(target, "utf8") === payload
            && calls.mkdir === 1 && calls.writeFile === 1 && calls.rename === 1
            && calls.stat === 3 && calls.readdir === 1 && calls.readFile === 1 && calls.sync === 0;
        rec("backup_async_write_and_read_latest", asyncRoundtripOk,
            {saved: writeTimed.value, fileName: rv.fileName, size: rv.size,
                writeTicks: writeTimed.ticks, readTicks: readTimed.ticks, calls});

        const replaceTarget = pathMod.join(backupDir, "fallback-readonly.json");
        fs.writeFileSync(replaceTarget, "OLD-0694", "utf8");
        const repCalls = {mkdir: 0, tmpWrite: 0, targetWrite: 0, rename: 0, stat: 0, chmod: 0, unlink: 0, sync: 0};
        const replaceFs: any = {
            promises: {
                mkdir: async () => { repCalls.mkdir++; },
                writeFile: async (p: any, data: any) => {
                    if (String(p) === replaceTarget) repCalls.targetWrite++;
                    else repCalls.tmpWrite++;
                    return fs.promises.writeFile(p, data);
                },
                rename: async () => { repCalls.rename++; throw new Error("EBUSY simulated"); },
                stat: async (p: any) => {
                    repCalls.stat++;
                    if (String(p) === replaceTarget) return {isFile: () => true, mode: 0o444};
                    return fs.promises.stat(p);
                },
                chmod: async (p: any, mode: any) => { repCalls.chmod++; return fs.promises.chmod(p, mode); },
                unlink: async (p: any) => { repCalls.unlink++; return fs.promises.unlink(p); },
            },
            mkdirSync: () => { repCalls.sync++; throw new Error("sync mkdirSync called"); },
            writeFileSync: () => { repCalls.sync++; throw new Error("sync writeFileSync called"); },
            renameSync: () => { repCalls.sync++; throw new Error("sync renameSync called"); },
            statSync: () => { repCalls.sync++; throw new Error("sync statSync called"); },
            chmodSync: () => { repCalls.sync++; throw new Error("sync chmodSync called"); },
            unlinkSync: () => { repCalls.sync++; throw new Error("sync unlinkSync called"); },
            existsSync: () => { repCalls.sync++; throw new Error("sync existsSync called"); },
        };
        const newPayload = "{\"fallback\":\"0694\"}";
        const repSaved = await writeLanSyncBackupFileToDirAsync(backupDir, undefined, "fallback-readonly.json", newPayload, {fs: replaceFs, pathMod});
        const replaceOk = repSaved === replaceTarget && fs.readFileSync(replaceTarget, "utf8") === newPayload
            && repCalls.mkdir === 1 && repCalls.tmpWrite === 1 && repCalls.rename === 1
            && repCalls.stat === 1 && repCalls.chmod === 1 && repCalls.unlink === 1
            && repCalls.targetWrite === 1 && repCalls.sync === 0;
        rec("backup_write_replace_fallback_async", replaceOk, {repSaved, repCalls});

        const syncDir = pathMod.join(tmpDir, "sync-backups");
        const syncName = latestName;
        const syncPayload = "{\"syncFallback\":\"0694\"}";
        const syncCalls = {mkdir: 0, writeFile: 0, rename: 0, exists: 0, stat: 0, readdir: 0, readFile: 0};
        const syncOnlyFs: any = {
            mkdirSync: (p: any, o: any) => { syncCalls.mkdir++; return fs.mkdirSync(p, o); },
            writeFileSync: (p: any, d: any) => { syncCalls.writeFile++; return fs.writeFileSync(p, d); },
            renameSync: (a: any, b: any) => { syncCalls.rename++; return fs.renameSync(a, b); },
            existsSync: (p: any) => { syncCalls.exists++; return fs.existsSync(p); },
            statSync: (p: any) => { syncCalls.stat++; return fs.statSync(p); },
            readdirSync: (p: any) => { syncCalls.readdir++; return fs.readdirSync(p); },
            readFileSync: (p: any, e?: any) => { syncCalls.readFile++; return fs.readFileSync(p, e); },
            unlinkSync: () => { throw new Error("unexpected unlinkSync"); },
        };
        const syncSaved = await writeLanSyncBackupFileToDirAsync(syncDir, undefined, syncName, syncPayload, {fs: syncOnlyFs, pathMod});
        const syncRead = await readLatestLanSyncBackupFromDirAsync(syncDir, undefined, {fs: syncOnlyFs, pathMod});
        const syncFallbackOk = syncSaved === pathMod.join(syncDir, syncName)
            && syncRead.fileName === syncName && syncRead.raw === syncPayload
            && syncRead.size === Buffer.byteLength(syncPayload)
            && syncCalls.mkdir === 1 && syncCalls.writeFile === 1 && syncCalls.rename === 1
            && syncCalls.exists === 1 && syncCalls.stat === 2 && syncCalls.readdir === 1 && syncCalls.readFile === 1;
        rec("backup_async_sync_fallback", syncFallbackOk, {syncSaved, syncCalls, syncFileName: syncRead.fileName});

        const notDirPath = pathMod.join(tmpDir, "not-dir-0694");
        fs.writeFileSync(notDirPath, "plain-file", "utf8");
        const emptyDir = pathMod.join(tmpDir, "empty-dir-0694");
        fs.mkdirSync(emptyDir);
        const missingDir = pathMod.join(tmpDir, "missing-dir-0694");
        const emptyConfiguredSaved = await writeLanSyncBackupFileToDirAsync("   ", undefined, "x.json", "{}", {fs: slowFs, pathMod});
        const badNameMsg = await errorMessage(() => writeLanSyncBackupFileToDirAsync(backupDir, undefined, "../evil.json", "{}", {fs: slowFs, pathMod}));
        const mobileWriteMsg = await errorMessage(() => writeLanSyncBackupFileToDirAsync(backupDir, undefined, "x.json", "{}", {native: false, pathMod}));
        const mobileReadMsg = await errorMessage(() => readLatestLanSyncBackupFromDirAsync(backupDir, undefined, {native: false, pathMod}));
        const emptyConfiguredReadMsg = await errorMessage(() => readLatestLanSyncBackupFromDirAsync("", undefined, {fs: slowFs, pathMod}));
        const missingDirMsg = await errorMessage(() => readLatestLanSyncBackupFromDirAsync(missingDir, undefined, {fs: slowFs, pathMod}));
        const notDirMsg = await errorMessage(() => readLatestLanSyncBackupFromDirAsync(notDirPath, undefined, {fs: slowFs, pathMod}));
        const noBackupMsg = await errorMessage(() => readLatestLanSyncBackupFromDirAsync(emptyDir, undefined, {fs: slowFs, pathMod}));
        const errorBranchesOk = emptyConfiguredSaved === ""
            && badNameMsg.includes("备份文件名无效")
            && mobileWriteMsg.includes("仅桌面端支持保存备份到本地目录")
            && mobileReadMsg.includes("仅桌面端支持从备份目录读取配置备份")
            && emptyConfiguredReadMsg.includes("未配置配置备份目录")
            && missingDirMsg.includes("配置备份目录不存在")
            && notDirMsg.includes("配置备份路径不是目录")
            && noBackupMsg.includes("还没有配置备份");
        rec("backup_async_error_branches", errorBranchesOk,
            {emptyConfiguredSaved, badNameMsg, mobileWriteMsg, mobileReadMsg,
                emptyConfiguredReadMsg, missingDirMsg, notDirMsg, noBackupMsg});
    } catch (e: any) {
        checks.push({name: "backup_async_0694_exception", ok: false, detail: String(e?.stack || e)});
    } finally {
        if (tmpDir) {
            try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* 忽略 */ }
        }
    }
    return {ok: checks.every(c => c.ok), skipped: false, platform: "desktop", checks};
}
