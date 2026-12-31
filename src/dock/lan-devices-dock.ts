// 侧栏「局域网设备」发现面板：展示本机地址/服务状态与当前在线的局域网设备，
// 支持立即扫描（UDP 39098 广播）、复制地址/连接码，以及带目标打开临时发送对话框。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {LAN_DEVICES_DOCK_TYPE} from "../constants";
import {isLanSyncServerRunning, lanSyncServerPort, parseLanSyncTasks} from "../api/lan-sync";
import {
    formatLanHostForUrl,
    getLanDiscoverySettings,
    lanDeviceDisplayName,
    lanDiscoverySupported,
    lanLocalDeviceId,
    lanLocalIPv4,
    listLanPeers,
    listLanRecentPeers,
    refreshLanDiscovery,
    startLanDiscovery,
    describeLanDeviceDiscovery,
    resolveLanPreferredBaseUrl,
    type LanPeer,
} from "../api/lan-sync-discovery";
import {
    addLanTempFavorite,
    createLanTempScanSlot,
    editLanTempFavorite,
    formatLanTempSystemDateTime,
    isLanTempFavorite,
    lanDockScanOutcome,
    lanTempConnectionString,
    lanTempPing,
    lanTempProbeOutcome,
    listLanTempFavorites,
    normalizeLanTempFavoriteTarget,
    removeLanTempFavorite,
    resolveLanLocalSendPinnedFingerprint,
    startLanLocalSendStagedScan,
    validateLanTempFavoriteDraft,
    type LanTempConnection,
    type LanTempFavoriteInput,
    type LanTempFavoritePrefill,
    type LanTempScanHandle,
} from "../api/lan-sync-temp";
import {openLanTempConfirmDialog, lanFavoriteRemoveConfirmExecutionPlan, openLanTempDialog} from "../components/lan-sync-temp-dialog";
import {openLanDeviceDiscoveryDialog} from "../components/lan-device-discovery-dialog";
import {openLanDeviceIdDialog} from "../components/lan-sync-pairing-dialog";
import {openLanNetworkInterfacesDialog, openLanTransferDebugDialog, openLanTroubleshootDialog} from "../components/lan-network-troubleshoot-dialog";
import {openLanSyncDialog} from "../components/lan-sync-dialog";
import {openLanSyncPendingDialog} from "../components/lan-sync-pending-dialog";
import {LAN_PENDING_ACCESS_EVENT, summarizeLanPendingAccess} from "../api/lan-sync-pending";
import {getLanDeviceStatsSnapshot, formatLanDeviceStatsBrief, LAN_PEER_STATS_EVENT} from "../api/lan-sync-peer-stats";
import {getLanDeviceCompletionSummary, formatLanDeviceCompletionBrief, LAN_COMPLETION_EVENT} from "../api/lan-sync-completion";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";
import {lanProtocolBadgeHtml} from "../utils/lan-protocol-badge";

// 侧栏「局域网设备」专属图标：中心节点连向四周设备节点，表示局域网设备发现。
export const LAN_DEVICES_ICON_ID = "iconSyfeLanDevices";
export const LAN_DEVICES_ICON_SVG = `<symbol id="${LAN_DEVICES_ICON_ID}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="2.2"/>
  <circle cx="5" cy="6" r="1.8"/>
  <circle cx="19" cy="6" r="1.8"/>
  <circle cx="5" cy="18" r="1.8"/>
  <circle cx="19" cy="18" r="1.8"/>
  <path d="M6.4 7.3 10.3 10.6"/>
  <path d="M17.6 7.3 13.7 10.6"/>
  <path d="M6.4 16.7 10.3 13.4"/>
  <path d="M17.6 16.7 13.7 13.4"/>
</symbol>`;

export interface IPluginForLanDevices extends Plugin {
    app: any;
    name: string;
    config: any;
}

interface LanDevicesDockInstance {
    element: HTMLElement;
    _clickHandler?: (e: MouseEvent) => void;
    _pendingHandler?: () => void;
    _statsHandler?: () => void;
    _completionHandler?: () => void;
    _timer?: number;
    _scanTimers?: number[];
    _toolbar?: PanelToolbarHandle;
    _dispose?: () => void;
}

export interface LanDevicesLocalView {
    deviceId: string;
    name: string;
    addresses: string[];
    discoverySupported: boolean;
    discoveryEnabled: boolean;
    discoveryPort: number;
    discoveryIntervalSec: number;
    syncRunning: boolean;
    syncPort: number;
    tempReceiveEnabled: boolean;
    tempConnectionString: string;
}

export interface LanDevicesPeerView {
    deviceId: string;
    name: string;
    address: string;
    port: number;
    roots: Array<{id: string; name: string; chunked: boolean}>;
    rootNames: string[];
    lastSeen: number;
    ageMs: number;
    tempEnabled: boolean;
    hasTempToken: boolean;
    tempPinRequired: boolean;
    tempSenderId: string;
    favorite: boolean;
    viaAgent: boolean;
    localAgent: boolean;
    baseUrl: string;
    tempConnectionString: string;
    /** 持久化设备统计摘要（参考 Syncthing /rest/stats/device）：最近访问、连接时长与请求次数 */
    statsText?: string;
    /** 对端完成度摘要（参考 Syncthing /rest/db/completion?device= 与 Syncthing Android RemoteCompletion） */
    completionText?: string;
    /** 发现协议：syfe 私有广播 / localsend 官方 LocalSend v2 */
    protocol?: "syfe" | "localsend";
    version?: string;
    deviceModel?: string;
    /** LocalSend HTTPS/mTLS 对端与证书指纹 */
    tls?: boolean;
    fingerprint?: string;
    /** LocalSend v2.2 对端公告支持共享下载 */
    hasDownload?: boolean;
    /** 设备发现记录摘要（通道状态与日志条数，参考 LocalSend discovery/store.rs） */
    discoveryText?: string;
}

/** 最近在线过的离线设备（本地缓存，不包含令牌）。 */
export interface LanDevicesRecentPeerView {
    deviceId: string;
    name: string;
    address: string;
    port: number;
    baseUrl: string;
    lastSeen: number;
    ageMs: number;
    favorite: boolean;
    statsText?: string;
    completionText?: string;
}

/** 收藏设备（参考 LocalSend FavoriteDevice；在线时优先用实时地址/令牌，离线时用保存的令牌直达）。 */
export interface LanDevicesFavoriteView {
    deviceId: string;
    senderId: string;
    name: string;
    address: string;
    port: number;
    baseUrl: string;
    tempToken: string;
    tempEnabled: boolean;
    pinRequired: boolean;
    online: boolean;
    lastSeen: number;
    ageMs: number;
    statsText?: string;
    completionText?: string;
    /** 收藏的第三方互传 v2 设备协议、HTTPS/指纹与下载能力 */
    protocol?: "syfe" | "localsend";
    tls?: boolean;
    fingerprint?: string;
    hasDownload?: boolean;
    /** 用户自定义别名（参考 LocalSend FavoriteDevice.customAlias） */
    customAlias?: boolean;
    /** 设备发现记录摘要（通道状态与日志条数） */
    discoveryText?: string;
}

export interface LanDevicesSnapshot {
    local: LanDevicesLocalView;
    peers: LanDevicesPeerView[];
    favorites: LanDevicesFavoriteView[];
    recentPeers: LanDevicesRecentPeerView[];
    scannedAt: number;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function peerTempConnection(peer: LanPeer): string {
    if (!peer.address || !peer.port || !peer.tempEnabled || !peer.tempToken) return "";
    return `syfe-temp://${formatLanHostForUrl(peer.address)}:${peer.port}?token=${encodeURIComponent(peer.tempToken)}`;
}

/** 当前设备发现快照（面板与调试接口共用）。 */
export function lanDevicesSnapshot(plugin: any): LanDevicesSnapshot {
    const now = Date.now();
    const discovery = getLanDiscoverySettings(plugin);
    const statsById = new Map(getLanDeviceStatsSnapshot(now).map(entry => [entry.deviceId, entry]));
    const statsTextFor = (deviceId: string, senderId = ""): string => {
        const entry = statsById.get(deviceId) || (senderId ? statsById.get(senderId) : undefined);
        return formatLanDeviceStatsBrief(entry, {now});
    };
    let pausedTaskIds: string[] = [];
    try {
        pausedTaskIds = parseLanSyncTasks(plugin?.config?.lanSyncTasks).filter(t => t.paused === true).map(t => t.id);
    } catch { /* 配置异常时按未暂停处理 */ }
    const completionTextFor = (deviceId: string, senderId = "", address = "", port = 0): string => {
        const candidates = [
            deviceId,
            senderId,
            address && port > 0 ? `addr:${address}:${port}` : "",
        ].filter(Boolean);
        for (const id of candidates) {
            const summary = getLanDeviceCompletionSummary(id, {pausedTaskIds});
            if (summary) return formatLanDeviceCompletionBrief(summary);
        }
        return "";
    };
    const rawPeers = listLanPeers();
    const peers = rawPeers.map(peer => {
        const localAgent = String(peer.deviceId || "").startsWith("localagent:");
        const isLocalSend = peer.protocol === "localsend";
        const rawLsTls = isLocalSend && (peer.tls === true || !!peer.certFingerprint);
        const fallbackBaseUrl = peer.address && peer.port ? `${rawLsTls ? "https" : "http"}://${formatLanHostForUrl(peer.address)}:${peer.port}` : "";
        const fallbackFingerprint = rawLsTls ? String(peer.certFingerprint || peer.tempSenderId || "") : "";
        // 最佳通道拨号：优先采用设备发现记录中可达/优先级更高的通道（参考 LocalSend get_best_channel）
        const preferred = resolveLanPreferredBaseUrl(peer.deviceId, fallbackBaseUrl, fallbackFingerprint);
        const baseUrl = preferred?.baseUrl || fallbackBaseUrl;
        const lsTls = isLocalSend
            ? (preferred?.source === "channel" ? preferred.protocol === "https" : rawLsTls)
            : false;
        const fingerprint = isLocalSend
            ? (lsTls ? String(preferred?.source === "channel" ? (preferred.fingerprint || fallbackFingerprint) : fallbackFingerprint) : "")
            : "";
        const tempSenderId = String(peer.tempSenderId || "");
        const tempEnabled = isLocalSend
            ? peer.tempEnabled !== false && !!peer.address && peer.port > 0
            : peer.tempEnabled === true && !!peer.tempToken && !!peer.address && peer.port > 0;
        return {
            deviceId: peer.deviceId,
            name: peer.name || (isLocalSend ? "局域网互传设备" : "SiYuan 设备"),
            address: peer.address || "",
            port: peer.port || 0,
            roots: (peer.roots || []).map(root => ({
                id: root.id,
                name: root.name || root.id,
                chunked: root.chunked !== false,
            })),
            rootNames: (peer.roots || []).map(root => root.name || root.id),
            lastSeen: peer.lastSeen || now,
            ageMs: Math.max(0, now - (peer.lastSeen || now)),
            tempEnabled,
            hasTempToken: !!peer.tempToken,
            tempPinRequired: peer.tempPinRequired === true,
            tempSenderId,
            favorite: isLanTempFavorite(peer.deviceId) || (!!tempSenderId && isLanTempFavorite(tempSenderId)),
            viaAgent: peer.viaAgent === true,
            localAgent,
            baseUrl,
            tempConnectionString: peerTempConnection(peer),
            statsText: statsTextFor(peer.deviceId, tempSenderId),
            completionText: completionTextFor(peer.deviceId, tempSenderId, peer.address || "", peer.port || 0),
            protocol: isLocalSend ? ("localsend" as const) : ("syfe" as const),
            version: isLocalSend ? String(peer.version || "") : undefined,
            deviceModel: isLocalSend ? String(peer.deviceModel || "") : undefined,
            tls: lsTls || undefined,
            fingerprint: lsTls ? String(fingerprint || "") || undefined : undefined,
            hasDownload: isLocalSend && peer.hasDownload === true,
            discoveryText: describeLanDeviceDiscovery(peer.deviceId) || undefined,
        };
    });
    const localDeviceId = lanLocalDeviceId();
    const activeIds = new Set(peers.map(peer => peer.deviceId));
    const recentPeers: LanDevicesRecentPeerView[] = listLanRecentPeers(activeIds)
        .filter(peer => peer.deviceId !== localDeviceId)
        .map(peer => ({
            deviceId: peer.deviceId,
            name: peer.name || "SiYuan 设备",
            address: peer.address || "",
            port: peer.port || 0,
            baseUrl: peer.address && peer.port ? `http://${formatLanHostForUrl(peer.address)}:${peer.port}` : "",
            lastSeen: peer.lastSeen,
            ageMs: Math.max(0, now - peer.lastSeen),
            favorite: isLanTempFavorite(peer.deviceId),
            statsText: statsTextFor(peer.deviceId),
            completionText: completionTextFor(peer.deviceId, "", peer.address || "", peer.port || 0),
        }));
    const favorites: LanDevicesFavoriteView[] = listLanTempFavorites().map(fav => {
        const live = rawPeers.find(peer => peer.deviceId === fav.deviceId
            || (!!fav.senderId && (peer.tempSenderId === fav.senderId || peer.deviceId === fav.senderId)));
        const liveLocalSend = live?.protocol === "localsend";
        const favLocalSend = fav.protocol === "localsend" || String(fav.deviceId || "").startsWith("localsend:");
        const localSend = liveLocalSend || (!live && favLocalSend);
        const liveTempEnabled = !!live && (
            liveLocalSend
                ? live.tempEnabled !== false && !!live.address && live.port > 0
                : live.tempEnabled === true && !!live.tempToken && !!live.address && live.port > 0
        );
        const address = live?.address || fav.address || "";
        const port = live?.port || fav.port || 0;
        const tempToken = live ? (liveTempEnabled && !liveLocalSend ? String(live.tempToken || "") : "") : String(fav.tempToken || "");
        const pinRequired = live ? live.tempPinRequired === true : fav.pinRequired === true;
        const senderId = String(live?.tempSenderId || fav.senderId || "");
        const name = fav.customAlias === true
            ? String(fav.name || live?.name || "局域网设备")
            : String(live?.name || fav.name || "局域网设备");
        const lsTls = localSend && (live ? (live.tls === true || !!live.certFingerprint) : fav.tls === true);
        const fingerprint = localSend
            ? String(live?.certFingerprint || live?.tempSenderId || fav.fingerprint || "").toUpperCase() || undefined
            : undefined;
        if (live && liveTempEnabled) {
            const changed = live.deviceId !== fav.deviceId
                || (senderId && senderId !== (fav.senderId || ""))
                || address !== fav.address
                || port !== fav.port
                || tempToken !== (fav.tempToken || "")
                || name !== fav.name
                || pinRequired !== (fav.pinRequired === true)
                || (liveLocalSend && fav.protocol !== "localsend")
                || (liveLocalSend && (lsTls === true) !== (fav.tls === true))
                || (liveLocalSend && (fingerprint || "") !== (fav.fingerprint || ""));
            if (changed) {
                try {
                    addLanTempFavorite({
                        deviceId: fav.deviceId,
                        senderId,
                        name,
                        address,
                        port,
                        tempToken,
                        pinRequired,
                        ...(liveLocalSend ? {protocol: "localsend" as const, tls: lsTls, fingerprint, version: String(live.version || "")} : {}),
                        lastSeen: live.lastSeen || now,
                    });
                } catch { /* 忽略存储异常 */ }
            }
        }
        const lastSeen = live?.lastSeen || fav.lastSeen || 0;
        const fallbackBaseUrl = address && port ? `${lsTls ? "https" : "http"}://${formatLanHostForUrl(address)}:${port}` : "";
        const fallbackFingerprint = fingerprint || "";
        const preferred = resolveLanPreferredBaseUrl(live?.deviceId || fav.deviceId, fallbackBaseUrl, fallbackFingerprint);
        const favTls = localSend ? (preferred?.source === "channel" ? preferred.protocol === "https" : lsTls) : false;
        // HTTPS 固定证书/通道指纹；HTTP 保留保存或声明的指纹供发送前核对（参考 LocalSend 179ac170，无加密时声明指纹是唯一依据）
        const favFingerprint = resolveLanLocalSendPinnedFingerprint({
            localSend,
            tls: favTls,
            fallbackFingerprint,
            channelFingerprint: preferred?.source === "channel" ? preferred.fingerprint : undefined,
        });
        return {
            deviceId: fav.deviceId,
            senderId,
            name,
            address,
            port,
            baseUrl: preferred?.baseUrl || fallbackBaseUrl,
            tempToken,
            tempEnabled: !!address && port > 0 && (localSend ? (live ? liveTempEnabled : true) : !!tempToken && (!live || liveTempEnabled)),
            pinRequired,
            online: !!live,
            lastSeen,
            ageMs: lastSeen ? Math.max(0, now - lastSeen) : Number.MAX_SAFE_INTEGER,
            statsText: statsTextFor(fav.deviceId, senderId),
            completionText: completionTextFor(fav.deviceId, senderId, address, port),
            protocol: localSend ? "localsend" as const : undefined,
            tls: favTls || undefined,
            fingerprint: favFingerprint,
            hasDownload: localSend && live?.hasDownload === true,
            customAlias: fav.customAlias === true || undefined,
            discoveryText: describeLanDeviceDiscovery(live?.deviceId || fav.deviceId) || undefined,
        };
    });
    return {
        local: {
            deviceId: localDeviceId,
            name: lanDeviceDisplayName(plugin),
            addresses: lanLocalIPv4(plugin),
            discoverySupported: lanDiscoverySupported(),
            discoveryEnabled: discovery.enabled,
            discoveryPort: discovery.port,
            discoveryIntervalSec: discovery.intervalSec,
            syncRunning: isLanSyncServerRunning(),
            syncPort: lanSyncServerPort(),
            tempReceiveEnabled: plugin?.config?.lanTempReceiveEnabled === true,
            tempConnectionString: plugin?.config?.lanTempReceiveEnabled === true ? lanTempConnectionString(plugin) : "",
        },
        peers,
        favorites,
        recentPeers,
        scannedAt: now,
    };
}

export type LanDevicesHostStage = "scan-result" | "scan-error" | "scan-finish" | "timer-render";

/** 0.6.1035：设备面板异步扫描收尾与延迟重绘共生周期计划。面板销毁或宿主脱离文档后，扫描完成/失败不提示、收尾与定时器不重绘。 */
export function lanDevicesHostLifecyclePlan(present: boolean, stage: LanDevicesHostStage): {proceed: boolean; showToast: boolean; render: boolean} {
    const empty = {proceed: false, showToast: false, render: false};
    if (present !== true) return empty;
    if (stage === "scan-result" || stage === "scan-error") return {proceed: true, showToast: true, render: false};
    if (stage === "scan-finish" || stage === "timer-render") return {proceed: true, showToast: false, render: true};
    return empty;
}

/** 测试用：0.6.1035 设备面板异步扫描提示与收尾/延迟重绘在面板销毁或宿主脱离后静默（8 项）。 */
export function lanDevicesHostLifecycle1035ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const resultLive = lanDevicesHostLifecyclePlan(true, "scan-result");
    const resultDead = lanDevicesHostLifecyclePlan(false, "scan-result");
    const errorLive = lanDevicesHostLifecyclePlan(true, "scan-error");
    const errorDead = lanDevicesHostLifecyclePlan(false, "scan-error");
    const finishLive = lanDevicesHostLifecyclePlan(true, "scan-finish");
    const finishDead = lanDevicesHostLifecyclePlan(false, "scan-finish");
    const timerLive = lanDevicesHostLifecyclePlan(true, "timer-render");
    const timerDead = lanDevicesHostLifecyclePlan(false, "timer-render");
    const unknownLive = lanDevicesHostLifecyclePlan(true, "unknown" as LanDevicesHostStage);
    const unknownDead = lanDevicesHostLifecyclePlan(false, "unknown" as LanDevicesHostStage);
    const quiet = (p: any): boolean => p.proceed === false && p.showToast === false && p.render === false;
    const checks = [
        {name: "面板挂载时扫描成功允许提示且不重绘", pass: resultLive.proceed === true && resultLive.showToast === true && resultLive.render === false},
        {name: "面板销毁或脱离后扫描成功不提示不重绘", pass: quiet(resultDead)},
        {name: "面板挂载时扫描失败允许错误提示", pass: errorLive.proceed === true && errorLive.showToast === true && errorLive.render === false},
        {name: "面板销毁或脱离后扫描失败错误提示静默", pass: quiet(errorDead)},
        {name: "面板挂载时扫描收尾允许重绘且不额外提示", pass: finishLive.proceed === true && finishLive.render === true && finishLive.showToast === false},
        {name: "面板销毁或脱离后扫描收尾不重绘", pass: quiet(finishDead)},
        {name: "面板挂载时延迟定时器允许重绘且不提示", pass: timerLive.proceed === true && timerLive.render === true && timerLive.showToast === false},
        {name: "面板销毁或脱离后定时重绘与未知阶段一律静默拒绝", pass: quiet(timerDead) && quiet(unknownLive) && quiet(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanDevicesCopyStage = "start" | "success" | "error";

/** 0.6.1021：设备面板复制生命周期计划。启动时面板已销毁不写剪贴板；复制成功或失败返回后仅面板存活才提示结果。 */
export function lanDevicesCopyLifecyclePlan(alive: boolean, stage: LanDevicesCopyStage): {proceed: boolean; writeClipboard: boolean; showOk: boolean; showError: boolean} {
    const live = alive === true;
    if (stage === "start") {
        return {proceed: live, writeClipboard: live, showOk: false, showError: false};
    }
    if (stage === "success") {
        return {proceed: false, writeClipboard: false, showOk: live, showError: false};
    }
    if (stage === "error") {
        return {proceed: false, writeClipboard: false, showOk: false, showError: live};
    }
    return {proceed: false, writeClipboard: false, showOk: false, showError: false};
}

/** 测试用：0.6.1021 设备面板复制在面板销毁后不写剪贴板、复制成功或失败提示均静默（8 项）。 */
export function lanDevicesCopyLifecycle1021ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const startLive = lanDevicesCopyLifecyclePlan(true, "start");
    const startDead = lanDevicesCopyLifecyclePlan(false, "start");
    const okLive = lanDevicesCopyLifecyclePlan(true, "success");
    const okDead = lanDevicesCopyLifecyclePlan(false, "success");
    const errLive = lanDevicesCopyLifecyclePlan(true, "error");
    const errDead = lanDevicesCopyLifecyclePlan(false, "error");
    const unknown = lanDevicesCopyLifecyclePlan(true, "unknown" as LanDevicesCopyStage);
    const all = [startLive, startDead, okLive, okDead, errLive, errDead, unknown];
    const checks = [
        {name: "复制启动时面板存活允许写入剪贴板", pass: startLive.proceed === true && startLive.writeClipboard === true && startLive.showOk === false && startLive.showError === false},
        {name: "复制启动时面板已销毁拒绝写入剪贴板", pass: startDead.proceed === false && startDead.writeClipboard === false && startDead.showOk === false && startDead.showError === false},
        {name: "复制成功时面板存活允许提示成功", pass: okLive.proceed === false && okLive.writeClipboard === false && okLive.showOk === true && okLive.showError === false},
        {name: "复制成功时面板已销毁不提示", pass: okDead.proceed === false && okDead.writeClipboard === false && okDead.showOk === false && okDead.showError === false},
        {name: "复制失败时面板存活允许提示错误", pass: errLive.proceed === false && errLive.writeClipboard === false && errLive.showOk === false && errLive.showError === true},
        {name: "复制失败时面板已销毁不提示", pass: errDead.proceed === false && errDead.writeClipboard === false && errDead.showOk === false && errDead.showError === false},
        {name: "复制未知阶段一律拒绝", pass: unknown.proceed === false && unknown.writeClipboard === false && unknown.showOk === false && unknown.showError === false},
        {name: "复制各阶段不会同时启动与提示且成功失败提示互斥", pass: all.every(p => !(p.showOk && p.showError) && !(p.proceed && (p.showOk || p.showError || p.writeClipboard === false)))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

async function copyText(text: string, okMsg: string, alive: () => boolean): Promise<void> {
    const start = lanDevicesCopyLifecyclePlan(alive(), "start");
    if (!start.proceed || !start.writeClipboard) return;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
        } else {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            ta.remove();
        }
        const done = lanDevicesCopyLifecyclePlan(alive(), "success");
        if (done.showOk) showMessage(okMsg, 2000);
    } catch (e) {
        const fail = lanDevicesCopyLifecyclePlan(alive(), "error");
        if (fail.showError) showMessage(`复制失败:${(e as Error)?.message || e}`, 3000, "error");
    }
}

function fmtAge(ms: number): string {
    const sec = Math.max(0, Math.round(ms / 1000));
    if (sec < 3) return "刚刚";
    if (sec < 60) return `${sec} 秒前`;
    return `${Math.floor(sec / 60)} 分钟前`;
}

function fmtRecentAge(ms: number): string {
    const min = Math.max(0, Math.floor(ms / 60000));
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hours = Math.floor(min / 60);
    if (hours < 24) return `${hours} 小时前`;
    return `${Math.floor(hours / 24)} 天前`;
}

interface ActiveFavoriteDialogState {
    modal: Dialog;
    mode: "add" | "edit";
    favoriteId: string;
    prefill: boolean;
    busy: boolean;
    closed?: boolean;
}

let activeFavoriteDialog: ActiveFavoriteDialogState | null = null;

export interface LanFavoriteDialogSnapshot {
    open: boolean;
    mode?: "add" | "edit";
    favoriteId?: string;
    name?: string;
    address?: string;
    port?: string;
    token?: string;
    error?: string;
    busy?: boolean;
}

export function readLanFavoriteEditDialogSnapshot(): LanFavoriteDialogSnapshot {
    const state = activeFavoriteDialog;
    if (!state) return {open: false};
    const root = state.modal.element.querySelector(".syfe-lanfavdlg") as HTMLElement | null;
    if (!root || !root.isConnected) {
        activeFavoriteDialog = null;
        return {open: false};
    }
    const inputValue = (sel: string): string => (root.querySelector(sel) as HTMLInputElement | null)?.value || "";
    return {
        open: true,
        mode: state.mode,
        favoriteId: state.favoriteId,
        name: inputValue("[data-fav-name]"),
        address: inputValue("[data-fav-address]"),
        port: inputValue("[data-fav-port]"),
        token: inputValue("[data-fav-token]"),
        error: String(root.querySelector("[data-fav-err]")?.textContent || ""),
        busy: state.busy,
    };
}

/**
 * 添加/编辑收藏设备对话框（参考 LocalSend FavoriteEditDialog / FavoritesDialog）：
 * 支持手工填写地址、端口、连接码或临时令牌探测添加；编辑时可改自定义别名与地址端口，并校验输入。
 */
export function openLanFavoriteEditDialog(
    plugin: IPluginForLanDevices,
    opts: {favoriteId?: string; prefill?: LanTempFavoritePrefill; onChanged?: () => void} = {},
): Dialog | null {
    const favoriteId = String(opts.favoriteId || "").trim();
    const editMode = !!favoriteId;
    const fav = editMode ? listLanTempFavorites().find(item => item.deviceId === favoriteId) : undefined;
    if (editMode && !fav) {
        showMessage("收藏设备不存在", 2200, "error");
        return null;
    }
    if (activeFavoriteDialog) {
        const prev = activeFavoriteDialog;
        activeFavoriteDialog = null;
        try { prev.modal.destroy(); } catch { /* 忽略 */ }
    }
    // 参考 LocalSend f39ee29b FavoriteEditDialog(prefilledDevice)：从在线设备/发现记录收藏时预填该设备信息，
    // 保存时沿用预填的设备 ID、临时令牌、协议、HTTPS 与证书指纹，不重新探测未知地址。
    const prefill = editMode ? undefined : opts.prefill;
    const prefillMode = !!prefill;
    const defaultPort = String(Math.max(1, Number(plugin?.config?.lanSyncPort) || 39099));
    const initialName = editMode ? String(fav?.name || "") : String(prefill?.name || "");
    const initialAddress = editMode ? String(fav?.address || "") : String(prefill?.address || "");
    const initialPort = editMode
        ? String(fav?.port || defaultPort)
        : String(prefill?.port || (prefill?.protocol === "localsend" ? 53317 : defaultPort));
    const protocolLabel = fav?.protocol === "localsend" ? "第三方局域网互传 v2" : "SiYuan 局域网临时接收";
    const prefillProtocolLabel = prefill?.protocol === "localsend" ? "第三方局域网互传 v2" : "SiYuan 局域网临时接收";
    const addedAtText = fav?.addedAt ? formatLanTempSystemDateTime(fav.addedAt) : "";
    const infoHtml = editMode
        ? `<div class="syfe-lanfavdlg__info">
            <div><span class="syfe-lanfavdlg__infolabel">设备 ID</span><span class="syfe-lanfavdlg__infoval" data-fav-info="deviceId">${esc(fav?.deviceId || "")}</span></div>
            <div><span class="syfe-lanfavdlg__infolabel">协议</span><span class="syfe-lanfavdlg__infoval">${esc(protocolLabel)}${fav?.tls ? " · HTTPS" : ""}</span></div>
            ${fav?.fingerprint ? `<div><span class="syfe-lanfavdlg__infolabel">指纹</span><span class="syfe-lanfavdlg__infoval" data-fav-info="fingerprint">${esc(fav.fingerprint)}</span></div>` : ""}
            ${addedAtText ? `<div><span class="syfe-lanfavdlg__infolabel">添加时间</span><span class="syfe-lanfavdlg__infoval">${esc(addedAtText)}</span></div>` : ""}
        </div>`
        : prefillMode
            ? `<div class="syfe-lanfavdlg__hint" data-fav-prefill-hint="1">已用发现的设备信息预填；可修改名称、地址与端口后保存，设备 ID、协议${prefill?.tempToken ? "、临时令牌" : ""}与证书指纹会一并保留。<div class="syfe-lanfavdlg__prefillmeta" data-fav-prefill-meta="1">${esc(prefill?.deviceId || "")} · ${esc(prefillProtocolLabel)}${prefill?.tls ? " · HTTPS" : ""}</div></div>`
            : `<div class="syfe-lanfavdlg__hint">填写对方的 IP/主机名与端口后自动探测；也可直接粘贴本机连接码（syfe-temp://…）或第三方局域网互传地址（默认端口 53317）。</div>`;
    const dialogTitle = editMode ? "编辑收藏设备" : "添加收藏设备";
    const saveLabel = editMode ? "保存" : prefillMode ? "保存" : "探测并添加";
    let destroyCleanup: (() => void) | null = null;
    const modal = new Dialog({
        title: dialogTitle,
        width: "460px",
        height: editMode ? "430px" : "500px",
        destroyCallback: () => { try { destroyCleanup?.(); } catch { /* 忽略 */ } },
        content: `<div class="b3-dialog__content syfe-lanfavdlg" data-lan-fav-dialog="1" data-fav-mode="${editMode ? "edit" : "add"}" data-fav-id="${esc(fav?.deviceId || "")}" data-fav-prefill="${prefillMode ? "1" : "0"}" data-fav-device-id="${esc(prefill?.deviceId || "")}">
            ${infoHtml}
            <label class="syfe-lanfavdlg__field">
                <span>名称${editMode ? "" : "（留空使用对方名称）"}</span>
                <input class="b3-text-field" data-fav-name="1" maxlength="120" autocomplete="off" placeholder="例如 客厅笔记本" value="${esc(initialName)}" />
            </label>
            <label class="syfe-lanfavdlg__field">
                <span>地址（IP/主机名或连接码）</span>
                <input class="b3-text-field" data-fav-address="1" maxlength="512" autocomplete="off" placeholder="例如 192.168.1.5 或 192.168.1.5:53317" value="${esc(initialAddress)}" />
            </label>
            <div class="syfe-lanfavdlg__row">
                <label class="syfe-lanfavdlg__field syfe-lanfavdlg__port">
                    <span>端口</span>
                    <input class="b3-text-field" data-fav-port="1" inputmode="numeric" maxlength="5" autocomplete="off" value="${esc(initialPort)}" />
                </label>
                ${editMode ? "" : `<label class="syfe-lanfavdlg__field fn__flex-1">
                    <span>连接码 / 临时令牌（可选）</span>
                    <input class="b3-text-field" data-fav-token="1" autocomplete="off" placeholder="${prefillMode ? "已保留当前设备临时令牌（留空即沿用）" : "syfe-temp 设备令牌，或粘贴完整连接码"}" />
                </label>`}
            </div>
            <div class="syfe-lanfavdlg__err" data-fav-err="1"></div>
            <div class="syfe-lanfavdlg__actions">
                ${editMode ? `<button class="b3-button b3-button--cancel syfe-lanfavdlg__danger" id="syfe-lanfav-delete">取消收藏</button>` : ""}
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lanfav-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lanfav-save">${saveLabel}</button>
            </div>
        </div>`,
    });
    const root = modal.element.querySelector(".syfe-lanfavdlg") as HTMLElement;
    const nameInput = root.querySelector("[data-fav-name]") as HTMLInputElement;
    const addrInput = root.querySelector("[data-fav-address]") as HTMLInputElement;
    const portInput = root.querySelector("[data-fav-port]") as HTMLInputElement;
    const tokenInput = root.querySelector("[data-fav-token]") as HTMLInputElement | null;
    const errEl = root.querySelector("[data-fav-err]") as HTMLElement;
    const saveBtn = root.querySelector("#syfe-lanfav-save") as HTMLButtonElement;
    const cancelBtn = root.querySelector("#syfe-lanfav-cancel") as HTMLButtonElement;
    const deleteBtn = root.querySelector("#syfe-lanfav-delete") as HTMLButtonElement | null;
    const state: ActiveFavoriteDialogState = {modal, mode: editMode ? "edit" : "add", favoriteId: fav?.deviceId || "", prefill: prefillMode, busy: false};
    activeFavoriteDialog = state;
    const probeSlot = createLanTempScanSlot();
    const close = (): void => {
        state.closed = true;
        if (activeFavoriteDialog === state) activeFavoriteDialog = null;
        probeSlot.abort();
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    // 参考 LocalSend 6520d7fb：点击标题栏 X / ESC 直接销毁弹窗时也要忽略迟到的探测结果，避免向已销毁 UI 回写或误保存收藏。
    const isDialogAlive = (): boolean => {
        if (activeFavoriteDialog !== state) return false;
        if (state.closed || !root.isConnected || !modal.element?.isConnected) {
            if (activeFavoriteDialog === state) activeFavoriteDialog = null;
            probeSlot.abort();
            return false;
        }
        return true;
    };
    destroyCleanup = () => {
        state.closed = true;
        if (activeFavoriteDialog === state) activeFavoriteDialog = null;
        probeSlot.abort();
    };
    const setBusy = (busy: boolean): void => {
        state.busy = busy;
        saveBtn.disabled = busy;
        cancelBtn.disabled = false;
        if (deleteBtn) deleteBtn.disabled = busy;
        nameInput.disabled = busy;
        addrInput.disabled = busy;
        portInput.disabled = busy;
        if (tokenInput) tokenInput.disabled = busy;
        saveBtn.textContent = busy ? "正在探测…" : saveLabel;
    };
    const fail = (message: string, field?: "name" | "address" | "port" | "token"): void => {
        errEl.textContent = message;
        if (field === "name") nameInput.focus();
        else if (field === "port") portInput.focus();
        else if (field === "token") tokenInput?.focus();
        else addrInput.focus();
    };
    cancelBtn.addEventListener("click", close);
    deleteBtn?.addEventListener("click", () => {
        if (!fav || state.busy) return;
        openLanTempConfirmDialog("favoriteRemove", {
            title: "取消收藏设备",
            content: `确定取消收藏「${fav.name}」吗？取消后该设备不再自动接收，离线时也无法直达发送。`,
            confirmText: "取消收藏",
            cancelText: "保留",
        }, () => {
            const execution = lanFavoriteRemoveConfirmExecutionPlan(isDialogAlive(), "favorite-edit");
            if (!execution.proceed || !execution.mutateData) return;
            removeLanTempFavorite(fav.deviceId);
            if (execution.closeDialog) close();
            if (execution.notifyChanged) opts.onChanged?.();
            if (execution.notifyUser) showMessage(`已取消收藏「${fav.name}」`, 2200, "info");
        });
    });
    saveBtn.addEventListener("click", () => {
        void (async () => {
            if (state.busy || !isDialogAlive()) return;
            errEl.textContent = "";
            const nameVal = nameInput.value.trim();
            if (editMode && fav) {
                const checked = validateLanTempFavoriteDraft({name: nameVal, address: addrInput.value, port: portInput.value}, {requireName: true});
                if (!checked.ok) {
                    fail(checked.error || "收藏信息无效", checked.field);
                    return;
                }
                const res = editLanTempFavorite(fav.deviceId, {name: checked.name, address: checked.address, port: checked.port});
                if (!res.ok) {
                    fail(res.error || "保存失败");
                    return;
                }
                close();
                opts.onChanged?.();
                showMessage(`已更新收藏设备「${res.favorite?.name || checked.name}」`, 2500, "info");
                return;
            }
            if (prefillMode && prefill) {
                // 参考 LocalSend f39ee29b：保存预填设备的收藏编辑结果，不重新探测，并沿用设备 ID、令牌、协议与指纹。
                if (!String(prefill.deviceId || "").trim()) {
                    fail("预填设备缺少设备 ID，无法保存收藏", "address");
                    return;
                }
                const checked = validateLanTempFavoriteDraft({
                    name: nameVal,
                    address: addrInput.value,
                    port: portInput.value,
                    token: tokenInput?.value.trim() || "",
                }, {requireName: true});
                if (!checked.ok) {
                    fail(checked.error || "收藏信息无效", checked.field);
                    return;
                }
                const baseName = String(prefill.name || "").trim();
                const typedName = String(checked.name || "");
                const tokenVal = String(checked.token || prefill.tempToken || "").trim();
                const input: LanTempFavoriteInput = {
                    deviceId: prefill.deviceId,
                    senderId: prefill.senderId,
                    name: typedName,
                    address: String(checked.address || ""),
                    port: Number(checked.port) || 0,
                    tempToken: tokenVal,
                    pinRequired: prefill.pinRequired === true,
                    protocol: prefill.protocol === "localsend" ? "localsend" : "syfe",
                    tls: prefill.tls === true || undefined,
                    fingerprint: prefill.fingerprint,
                    version: prefill.version,
                    customAlias: typedName !== baseName ? true : undefined,
                    lastSeen: prefill.lastSeen || Date.now(),
                };
                addLanTempFavorite(input);
                close();
                opts.onChanged?.();
                showMessage(`已收藏「${typedName}」`, 2400, "info");
                return;
            }
            if (nameVal.length > 120) {
                fail("名称不能超过 120 个字符", "name");
                return;
            }
            let addrRaw = addrInput.value.trim();
            let tokenRaw = tokenInput?.value.trim() || "";
            if (/^syfe-(?:temp|lan):\/\//i.test(tokenRaw)) {
                addrRaw = tokenRaw;
                tokenRaw = "";
            }
            const target = normalizeLanTempFavoriteTarget(addrRaw, portInput.value, tokenRaw);
            if (!target.ok) {
                fail(target.error || "地址格式无效", target.field);
                return;
            }
            const host = target.address || "";
            const portNum = Number(target.port) || 0;
            const syfeMode = !!target.token || /^syfe-(?:temp|lan):\/\//i.test(addrRaw);
            if (!isDialogAlive()) return;
            setBusy(true);
            errEl.textContent = "正在探测目标设备…";
            const probeHandle = probeSlot.begin();
            try {
                let input: LanTempFavoriteInput;
                if (syfeMode) {
                    const conn: LanTempConnection = {baseUrl: `http://${formatLanHostForUrl(host)}:${portNum}`, token: target.token || ""};
                    const ping = await lanTempPing(conn, 5000, probeHandle.signal);
                    if (!isDialogAlive() || probeHandle.signal.aborted) {
                        probeSlot.finish(probeHandle);
                        return;
                    }
                    const pingDeviceId = String(ping?.deviceId || "").trim();
                    input = {
                        deviceId: pingDeviceId || `manual:${host}:${portNum}`,
                        name: nameVal || String(ping?.name || "").trim() || host,
                        address: host,
                        port: portNum,
                        tempToken: conn.token,
                        pinRequired: ping?.pinRequired === true,
                        customAlias: nameVal ? true : undefined,
                        lastSeen: Date.now(),
                    };
                } else {
                    const schemes: Array<"http" | "https"> = target.scheme === "https"
                        ? ["https"]
                        : target.scheme === "http"
                            ? ["http"]
                            : (portNum === 53317 ? ["http", "https"] : ["http"]);
                    let ping: any = null;
                    let lastError: any = null;
                    let usedScheme: "http" | "https" = schemes[0];
                    for (const scheme of schemes) {
                        const conn: LanTempConnection = {baseUrl: `${scheme}://${formatLanHostForUrl(host)}:${portNum}`, token: "", protocol: "localsend"};
                        try {
                            ping = await lanTempPing(conn, 4200, probeHandle.signal);
                            if (!isDialogAlive() || probeHandle.signal.aborted) {
                                probeSlot.finish(probeHandle);
                                return;
                            }
                            usedScheme = scheme;
                            break;
                        } catch (e) {
                            lastError = e;
                            if (!isDialogAlive() || probeHandle.signal.aborted) {
                                probeSlot.finish(probeHandle);
                                return;
                            }
                        }
                    }
                    if (!isDialogAlive() || probeHandle.signal.aborted) {
                        probeSlot.finish(probeHandle);
                        return;
                    }
                    if (!ping) throw lastError || new Error("目标无响应");
                    const fingerprint = String(ping?.fingerprint || "").trim().toUpperCase() || undefined;
                    const tls = ping?.tls === true || usedScheme === "https" || target.scheme === "https";
                    input = {
                        deviceId: fingerprint ? `localsend:${fingerprint}` : `manual:${host}:${portNum}`,
                        name: nameVal || String(ping?.name || "").trim() || "局域网互传设备",
                        address: host,
                        port: portNum,
                        protocol: "localsend",
                        tls: tls || undefined,
                        fingerprint,
                        version: String(ping?.version || "").trim() || undefined,
                        pinRequired: false,
                        customAlias: nameVal ? true : undefined,
                        lastSeen: Date.now(),
                    };
                }
                const outcome = lanTempProbeOutcome({
                    alive: isDialogAlive(),
                    aborted: probeHandle.signal.aborted,
                    current: probeSlot.finish(probeHandle),
                    failed: false,
                });
                if (outcome !== "success") return;
                addLanTempFavorite(input);
                close();
                opts.onChanged?.();
                showMessage(`已添加收藏设备「${input.name || host}」`, 2600, "info");
            } catch (e) {
                const outcome = lanTempProbeOutcome({
                    alive: isDialogAlive(),
                    aborted: probeHandle.signal.aborted,
                    current: probeSlot.finish(probeHandle),
                    failed: true,
                });
                if (outcome !== "error") return;
                setBusy(false);
                const message = (e as Error)?.message || String(e);
                fail(`探测失败：${message}。请确认地址/端口正确，且对方已开启临时接收或第三方局域网互传`);
            }
        })();
    });
    // 参考 LocalSend 39584ae2：在任一文本输入框按 Enter 等同于点击保存/探测（IME 组合输入期间不触发）。
    root.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        const target = e.target as HTMLInputElement | null;
        if (!target || target.tagName !== "INPUT") return;
        if (/^(checkbox|radio|button|submit)$/i.test(target.type || "")) return;
        e.preventDefault();
        saveBtn.click();
    });
    return modal;
}

/** 在线设备 → 收藏编辑预填信息（保留临时令牌、senderId、协议、HTTPS 指纹与版本）。 */
export function buildLanFavoritePrefillFromPeer(peer: LanPeer): LanTempFavoritePrefill {
    const isLocalSendPeer = peer.protocol === "localsend";
    const lsTls = isLocalSendPeer && (peer.tls === true || !!peer.certFingerprint);
    const favoriteFp = isLocalSendPeer
        ? String(peer.tls && peer.certFingerprint ? peer.certFingerprint : (peer.tempSenderId || "")).toUpperCase()
        : "";
    return {
        deviceId: peer.deviceId,
        senderId: peer.tempSenderId || undefined,
        name: peer.name || "局域网设备",
        address: peer.address || "",
        port: peer.port || 0,
        tempToken: peer.tempEnabled && peer.tempToken ? peer.tempToken : undefined,
        pinRequired: peer.tempPinRequired === true,
        protocol: isLocalSendPeer ? "localsend" : "syfe",
        tls: lsTls || undefined,
        fingerprint: favoriteFp || undefined,
        version: isLocalSendPeer ? (String(peer.version || "") || undefined) : undefined,
        lastSeen: peer.lastSeen || Date.now(),
    };
}

/**
 * 带收藏交互的设备发现记录窗口（参考 LocalSend f39ee29b）：
 * 点击未收藏设备的「收藏设备」打开预填收藏编辑弹窗，保存后才真正收藏；取消收藏先二次确认。
 */
export function openLanDeviceDiscoveryDialogWithFavorites(
    plugin: IPluginForLanDevices,
    deviceId?: string,
    opts: {onChanged?: () => void} = {},
): Dialog {
    return openLanDeviceDiscoveryDialog(deviceId, plugin, {
        addFavorite: (prefill, onAdded) => {
            openLanFavoriteEditDialog(plugin, {
                prefill,
                onChanged: () => {
                    try { onAdded(); } catch { /* 忽略 */ }
                    opts.onChanged?.();
                },
            });
        },
        onFavoriteChanged: () => opts.onChanged?.(),
    });
}

export function createLanDevicesDockConfig(plugin: IPluginForLanDevices) {
    return {
        type: LAN_DEVICES_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 300, height: 0},
            icon: LAN_DEVICES_ICON_ID,
            title: "局域网设备",
            hotkey: "",
            show: false,
            // 与其余侧栏面板 index 错开
            index: 10,
        },
        data: {},
        init(this: LanDevicesDockInstance) {
            this.element.classList.add("syfe-landevices", "syfe-odsync", "fn__flex-column");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    logo: {icon: LAN_DEVICES_ICON_ID, text: "局域网设备"},
                    className: "syfe-odsync__toolbar syfe-landevices__toolbar",
                    buttons: `
                    <span class="block__icon ariaLabel syfe-landevices__pendingbtn" data-action="pending" aria-label="待确认访问（未配对设备与未知共享目录）" data-position="north">
                        <svg><use xlink:href="#iconInbox"></use></svg>
                        <span class="syfe-landevices__pendingbadge" id="syfe-landevices-pending-badge" style="display:none">0</span>
                    </span>
                    <span class="block__icon ariaLabel" data-action="scan" aria-label="立即扫描局域网设备" title="立即扫描局域网设备" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="network-interfaces" aria-label="本机网络接口" title="本机网络接口（查看网卡与过滤规则）" data-position="north">
                        <svg><use xlink:href="#iconGlobe"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="troubleshoot" aria-label="连接排障" title="连接排障（服务状态、防火墙与常见问题）" data-position="north">
                        <svg><use xlink:href="#iconBug"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="transfer-debug" aria-label="收发调试（HTTP 日志与证书身份）" title="收发调试（HTTP 日志与证书身份）" data-position="north">
                        <svg><use xlink:href="#iconInfo"></use></svg>
                    </span>`,
                })}
                <div class="syfe-landevices__summary"></div>
                <div class="syfe-odsync__scroll syfe-landevices__scroll">
                    <div class="syfe-landevices__sec">
                        <div class="syfe-landevices__sechead">
                            <span>本机</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--outline syfe-landevices__btn" data-action="open-settings">同步设置…</button>
                        </div>
                        <div class="syfe-landevices__local" id="syfe-landevices-local"></div>
                    </div>
                    <div class="syfe-landevices__sec">
                        <div class="syfe-landevices__sechead">
                            <span>发现的设备</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--outline syfe-landevices__btn" data-action="discovery-log-all" title="查看设备发现记录（各设备通道状态与最近观察日志）">发现记录</button>
                            <button class="b3-button b3-button--outline syfe-landevices__btn" data-action="scan">立即扫描</button>
                            <button class="b3-button b3-button--outline syfe-landevices__btn" data-action="scan-http" title="子网回退扫描：对本机每个 IPv4 网卡所在 /24 的其他主机并发发送互传 v2 注册探测（HTTPS 优先，再 HTTP）探测第三方局域网互传客户端">扫描互传设备</button>
                            <button class="b3-button b3-button--outline syfe-landevices__btn" data-action="transfer-debug" title="查看局域网收发 HTTP 请求日志、本机 HTTPS 证书身份并重置证书">收发调试</button>
                        </div>
                        <div class="syfe-landevices__devices" id="syfe-landevices-devices"></div>
                    </div>
                    <div class="syfe-landevices__foot">
                        同一 Wi-Fi/热点下自动发现；防火墙需放行 UDP ${getLanDiscoverySettings(plugin).port} 与同步端口。手机端经电脑端服务端接入后也会显示在这里；组播不可达时可点「扫描互传设备」按 /24 子网 HTTP(S) 探测第三方局域网互传客户端。
                    </div>
                </div>`;

            const summaryEl = this.element.querySelector(".syfe-landevices__summary") as HTMLElement;
            const toolbarEl = this.element.querySelector(".syfe-landevices__toolbar") as HTMLElement;
            this._toolbar = mountPanelToolbar(toolbarEl);
            const localEl = this.element.querySelector("#syfe-landevices-local") as HTMLElement;
            const devicesEl = this.element.querySelector("#syfe-landevices-devices") as HTMLElement;
            const pendingBadgeEl = this.element.querySelector("#syfe-landevices-pending-badge") as HTMLElement | null;
            const pendingBtnEl = this.element.querySelector('[data-action="pending"]') as HTMLElement | null;

            let disposed = false;
            const hostPresent = (): boolean => !disposed && !!this.element?.isConnected;
            let scanningUntil = 0;
            let httpScanInFlight = false;
            const httpScanSlot = createLanTempScanSlot();
            let httpScanHandle: LanTempScanHandle | null = null;
            let lastLocalHtml = "";
            let lastDevicesHtml = "";
            let lastSummaryHtml = "";
            let lastPendingTotal = -1;

            const renderLocal = (snap: LanDevicesSnapshot): void => {
                const local = snap.local;
                const ips = local.addresses.length
                    ? local.addresses.map(ip => `<span class="syfe-landevices__chip">${esc(ip)}</span>`).join("")
                    : `<span class="syfe-landevices__muted">未检测到局域网地址</span>`;
                const syncText = local.syncRunning
                    ? `运行中 · 端口 ${local.syncPort || "?"}`
                    : "未开启";
                const tempText = local.tempReceiveEnabled ? "允许接收" : "未开启";
                const codeRow = local.tempConnectionString
                    ? `<div class="syfe-landevices__coderow">
                            <span class="syfe-landevices__code" title="${esc(local.tempConnectionString)}">${esc(local.tempConnectionString)}</span>
                            <button class="b3-button b3-button--text syfe-landevices__btn" data-action="copy-local-code">复制连接码</button>
                        </div>`
                    : "";
                const unsupported = !local.discoverySupported
                    ? `<div class="syfe-landevices__note">当前端不支持 UDP 设备发现；请在桌面端打开此面板，手机可被电脑端发现并经电脑端转发。</div>`
                    : !local.discoveryEnabled
                        ? `<div class="syfe-landevices__note">局域网设备发现已关闭；可在「设置 → 局域网同步」开启「启用局域网设备发现」，仍可手动填写地址/连接串同步。</div>`
                        : "";
                const html = `
                    <div class="syfe-landevices__localhead">
                        <div class="syfe-landevices__localname">${esc(local.name)}</div>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-landevices__btn" data-action="local-device-id" title="查看并复制本机设备 ID，展示设备 ID 二维码供另一台设备扫码识别">我的设备 ID</button>
                    </div>
                    <div class="syfe-landevices__addrrow">${ips}</div>
                    <div class="syfe-landevices__metaline">
                        <span>同步服务：${esc(syncText)}</span>
                        <span>临时接收：${esc(tempText)}</span>
                        <span>发现端口：UDP ${local.discoveryPort}</span>
                    </div>
                    ${codeRow}
                    ${unsupported}`;
                if (html !== lastLocalHtml) {
                    lastLocalHtml = html;
                    localEl.innerHTML = html;
                }
            };

            const renderRecent = (recent: LanDevicesRecentPeerView[]): string => {
                if (!recent.length) return "";
                const rows = recent.map(peer => `<div class="syfe-landevices__device syfe-landevices__device--offline" data-recent-peer-id="${esc(peer.deviceId)}">
                    <div class="syfe-landevices__devicehead">
                        <span class="syfe-landevices__dot syfe-landevices__dot--offline"></span>
                        <span class="syfe-landevices__devicename" title="${esc(peer.name)}">${esc(peer.name)}</span>
                        <span class="syfe-landevices__badge syfe-landevices__badge--off">离线</span>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-landevices__age">${esc(fmtRecentAge(peer.ageMs))}</span>
                    </div>
                    <div class="syfe-landevices__peeraddr">${esc(peer.baseUrl || `${peer.address}:${peer.port}`)}</div>
                    ${peer.statsText ? `<div class="syfe-landevices__stats" data-device-stats-detail="${esc(peer.deviceId)}" title="持久化的对端访问统计（参考 /rest/stats/device）：最近访问、连接时长与请求次数">${esc(peer.statsText)}</div>` : ""}
                    ${peer.completionText ? `<div class="syfe-landevices__stats syfe-landevices__completion" data-device-completion-detail="${esc(peer.deviceId)}" title="对端完成度（参考 /rest/db/completion?device= 与 安卓端 RemoteCompletion）：对端还需要从本端拉取或删除的文件数与字节数">${esc(peer.completionText)}</div>` : ""}
                    <div class="syfe-landevices__actions">
                        <button class="b3-button b3-button--text syfe-landevices__btn" data-action="toggle-fav" data-recent="1" data-peer-id="${esc(peer.deviceId)}">${peer.favorite ? "取消收藏" : "收藏"}</button>
                        <button class="b3-button b3-button--text syfe-landevices__btn" data-action="device-id-qr" data-peer-id="${esc(peer.deviceId)}" title="查看该设备的设备 ID 二维码，便于另一台设备扫码识别">设备 ID</button>
                        <button class="b3-button b3-button--text syfe-landevices__btn" data-action="copy-addr" data-recent="1" data-peer-id="${esc(peer.deviceId)}">复制地址</button>
                    </div>
                </div>`).join("");
                return `<div class="syfe-landevices__recent">
                    <div class="syfe-landevices__recenthead"><span>最近在线（离线缓存）</span><span class="fn__flex-1"></span><span class="syfe-landevices__muted">${recent.length} 台</span></div>
                    ${rows}
                </div>`;
            };
            const renderFavorites = (favorites: LanDevicesFavoriteView[]): string => {
                const rows = favorites.map(fav => {
                    const onlineBadge = fav.online
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--ok">在线</span>`
                        : `<span class="syfe-landevices__badge syfe-landevices__badge--off">离线</span>`;
                    const pinBadge = fav.pinRequired
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--agent">需要 PIN</span>`
                        : "";
                    const protoBadge = lanProtocolBadgeHtml(fav.protocol, fav.tls);
                    const dlBadge = fav.hasDownload
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--ok">可共享下载</span>`
                        : "";
                    const actions = [
                        fav.tempEnabled
                            ? `<button class="b3-button b3-button--outline syfe-landevices__btn" data-action="send-favorite" data-favorite-id="${esc(fav.deviceId)}">发送文件</button>`
                            : `<span class="syfe-landevices__muted">等待设备开启临时接收</span>`,
                        fav.discoveryText
                            ? `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="discovery-log" data-peer-id="${esc(fav.deviceId)}" data-favorite-id="${esc(fav.deviceId)}">通道/日志</button>`
                            : "",
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="device-id-qr" data-peer-id="${esc(fav.deviceId)}" title="查看该设备的设备 ID 二维码，便于另一台设备扫码识别">设备 ID</button>`,
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="edit-favorite" data-favorite-id="${esc(fav.deviceId)}" title="编辑收藏设备名称、地址与端口，或取消收藏">编辑</button>`,
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="toggle-fav" data-favorite-id="${esc(fav.deviceId)}">取消收藏</button>`,
                    ].filter(Boolean).join("");
                    const addrText = fav.baseUrl || `${fav.address || "?"}:${fav.port || "?"}`;
                    const ageText = fav.online ? fmtAge(fav.ageMs) : (fav.lastSeen ? fmtRecentAge(fav.ageMs) : "尚未在线");
                    return `<div class="syfe-landevices__device" data-favorite-id="${esc(fav.deviceId)}">
                        <div class="syfe-landevices__devicehead">
                            <span class="syfe-landevices__dot${fav.online ? "" : " syfe-landevices__dot--offline"}"></span>
                            <span class="syfe-landevices__devicename" title="${esc(fav.name)}">${esc(fav.name)}</span>
                            <span class="syfe-landevices__badge syfe-landevices__badge--fav">已收藏</span>
                            ${onlineBadge}${pinBadge}${protoBadge}${dlBadge}
                            <span class="fn__flex-1"></span>
                            <span class="syfe-landevices__age">${esc(ageText)}</span>
                        </div>
                        <div class="syfe-landevices__peeraddr">${esc(addrText)}</div>
                        ${fav.statsText ? `<div class="syfe-landevices__stats" data-device-stats-detail="${esc(fav.deviceId)}" title="持久化的对端访问统计（参考 /rest/stats/device）">${esc(fav.statsText)}</div>` : ""}
                        ${fav.completionText ? `<div class="syfe-landevices__stats syfe-landevices__completion" data-device-completion-detail="${esc(fav.deviceId)}" title="对端完成度（参考 /rest/db/completion?device= 与 安卓端 RemoteCompletion）：对端还需要从本端拉取或删除的文件数与字节数">${esc(fav.completionText)}</div>` : ""}
                        ${fav.discoveryText ? `<div class="syfe-landevices__stats syfe-landevices__discovery" data-device-discovery-detail="${esc(fav.deviceId)}" title="设备发现记录（局域网互传设备发现记录）：各通道探测结果与最近观察日志">${esc(fav.discoveryText)}</div>` : ""}
                        <div class="syfe-landevices__actions">${actions}</div>
                    </div>`;
                }).join("");
                const emptyHtml = favorites.length
                    ? ""
                    : `<div class="syfe-landevices__empty syfe-landevices__empty--fav">暂无收藏设备；可点击在线设备的「收藏」，或点右上角「添加收藏」手动填写地址/连接码。</div>`;
                return `<div class="syfe-landevices__recent syfe-landevices__favorites">
                    <div class="syfe-landevices__recenthead">
                        <span>收藏设备（可自动接收/直达发送）</span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-landevices__btn" data-action="add-favorite" title="手动按地址/连接码添加收藏设备，支持 SiYuan 临时接收与第三方局域网互传 v2">添加收藏</button>
                        <span class="syfe-landevices__muted">${favorites.length} 台</span>
                    </div>
                    ${emptyHtml}${rows}
                </div>`;
            };
            const renderDevices = (snap: LanDevicesSnapshot): void => {
                const scanning = Date.now() < scanningUntil;
                const recentHtml = renderRecent(snap.recentPeers);
                const favoritesHtml = renderFavorites(snap.favorites || []);
                if (!snap.peers.length) {
                    const empty = !snap.local.discoveryEnabled
                        ? `<div class="syfe-landevices__empty">局域网设备发现已关闭。<br>可在「设置 → 局域网同步」开启「启用局域网设备发现」，或手动填写地址/连接串同步。</div>`
                        : snap.local.discoverySupported
                        ? (scanning || httpScanInFlight
                            ? `<div class="syfe-landevices__empty">${httpScanInFlight ? "正在通过 HTTP(S) 探测本机各网卡所在 /24 子网的局域网互传设备…" : `正在扫描局域网设备…（UDP ${snap.local.discoveryPort}）`}</div>`
                            : `<div class="syfe-landevices__empty">暂未发现局域网设备。<br>请确认对端已开启「启用同步服务端」或临时接收、与本机在同一 Wi-Fi/热点，并放行 UDP ${snap.local.discoveryPort} 与同步端口；点击「立即扫描」重试，或点「扫描互传设备」按 /24 子网 HTTP(S) 探测第三方局域网互传客户端。</div>`)
                        : `<div class="syfe-landevices__empty">移动端不直接监听局域网广播；在电脑端「局域网设备」面板可查看手机，或到「局域网收发」查看已接入设备。</div>`;
                    const html = favoritesHtml + empty + recentHtml;
                    if (html !== lastDevicesHtml) {
                        lastDevicesHtml = html;
                        devicesEl.innerHTML = html;
                    }
                    return;
                }
                const html = snap.peers.map(peer => {
                    const isLocalSend = peer.protocol === "localsend";
                    const meta = isLocalSend
                        ? `第三方互传 v2 直连${peer.version ? " · v" + peer.version : ""}${peer.deviceModel ? " · " + peer.deviceModel : ""}${peer.hasDownload ? " · 支持共享下载" : ""}`
                        : peer.viaAgent
                            ? (peer.localAgent ? "经本机服务端转发" : "经电脑端服务端转发")
                            : "局域网直连";
                    const kindBadge = isLocalSend
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--agent">第三方互传 v2</span>`
                        : peer.viaAgent
                            ? `<span class="syfe-landevices__badge syfe-landevices__badge--agent">${peer.localAgent ? "移动端 · 本机转发" : "移动端 · 经转发"}</span>`
                            : `<span class="syfe-landevices__badge">SiYuan 设备</span>`;
                    const protoBadge = lanProtocolBadgeHtml(peer.protocol, peer.tls);
                    const recvBadge = peer.tempEnabled
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--ok">${isLocalSend ? "可用第三方互传 v2 发送" : "可接收文件"}${peer.tempPinRequired ? " · 需要 PIN" : ""}</span>`
                        : `<span class="syfe-landevices__badge syfe-landevices__badge--off">未开临时接收</span>`;
                    const rootBadge = peer.roots.length
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--ok">可同步 · ${peer.roots.length} 个共享根</span>`
                        : "";
                    const dlBadge = peer.hasDownload
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--ok">可共享下载</span>`
                        : "";
                    const favBadge = peer.favorite
                        ? `<span class="syfe-landevices__badge syfe-landevices__badge--fav">已收藏</span>`
                        : "";
                    const rootsLine = peer.rootNames.length
                        ? `<div class="syfe-landevices__roots" title="${esc(peer.rootNames.join("、"))}">共享根：${esc(peer.rootNames.join("、"))}</div>`
                        : "";
                    const actions = [
                        peer.tempEnabled
                            ? `<button class="b3-button b3-button--outline syfe-landevices__btn" data-action="send" data-peer-id="${esc(peer.deviceId)}">发送文件</button>`
                            : "",
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="toggle-fav" data-peer-id="${esc(peer.deviceId)}">${peer.favorite ? "取消收藏" : "收藏"}</button>`,
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="copy-addr" data-peer-id="${esc(peer.deviceId)}">复制地址</button>`,
                        `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="device-id-qr" data-peer-id="${esc(peer.deviceId)}" title="查看该设备的设备 ID 二维码，便于另一台设备扫码识别">设备 ID</button>`,
                        peer.discoveryText
                            ? `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="discovery-log" data-peer-id="${esc(peer.deviceId)}">通道/日志</button>`
                            : "",
                        peer.tempConnectionString
                            ? `<button class="b3-button b3-button--text syfe-landevices__btn" data-action="copy-code" data-peer-id="${esc(peer.deviceId)}">复制连接码</button>`
                            : "",
                    ].filter(Boolean).join("");
                    return `<div class="syfe-landevices__device" data-peer-id="${esc(peer.deviceId)}">
                        <div class="syfe-landevices__devicehead">
                            <span class="syfe-landevices__dot"></span>
                            <span class="syfe-landevices__devicename" title="${esc(peer.name)}">${esc(peer.name)}</span>
                            ${kindBadge}${protoBadge}
                            <span class="fn__flex-1"></span>
                            <span class="syfe-landevices__age">${esc(fmtAge(peer.ageMs))}</span>
                        </div>
                        <div class="syfe-landevices__peeraddr">${esc(peer.baseUrl || `${peer.address}:${peer.port}`)} <span class="syfe-landevices__muted">· ${esc(meta)}</span></div>
                        <div class="syfe-landevices__badges">${recvBadge}${rootBadge}${dlBadge}${favBadge}</div>
                        ${rootsLine}
                        ${peer.statsText ? `<div class="syfe-landevices__stats" data-device-stats-detail="${esc(peer.deviceId)}" title="持久化的对端访问统计（参考 /rest/stats/device）：最近访问、连接时长与请求次数">${esc(peer.statsText)}</div>` : ""}
                        ${peer.completionText ? `<div class="syfe-landevices__stats syfe-landevices__completion" data-device-completion-detail="${esc(peer.deviceId)}" title="对端完成度（参考 /rest/db/completion?device= 与 安卓端 RemoteCompletion）：对端还需要从本端拉取或删除的文件数与字节数">${esc(peer.completionText)}</div>` : ""}
                        ${peer.discoveryText ? `<div class="syfe-landevices__stats syfe-landevices__discovery" data-device-discovery-detail="${esc(peer.deviceId)}" title="设备发现记录（局域网互传设备发现记录）：各通道探测结果与最近观察日志">${esc(peer.discoveryText)}</div>` : ""}
                        <div class="syfe-landevices__actions">${actions}</div>
                    </div>`;
                }).join("") + recentHtml;
                if (html !== lastDevicesHtml) {
                    lastDevicesHtml = html;
                    devicesEl.innerHTML = html;
                }
            };

            const render = (): void => {
                if (disposed) return;
                const snap = lanDevicesSnapshot(plugin);
                const scanning = Date.now() < scanningUntil;
                const summary = !snap.local.discoveryEnabled
                    ? "设备发现已关闭"
                    : httpScanInFlight
                        ? `正在 HTTP(S) 扫描 /24 子网… · 已有 ${snap.peers.length} 台设备`
                        : scanning
                            ? `正在扫描… · UDP ${snap.local.discoveryPort} · 已有 ${snap.peers.length} 台设备`
                            : `在线 ${snap.peers.length} 台设备 · UDP ${snap.local.discoveryPort} · 每 ${snap.local.discoveryIntervalSec} 秒广播`;
                if (summary !== lastSummaryHtml) {
                    lastSummaryHtml = summary;
                    summaryEl.textContent = summary;
                }
                const pendingTotal = summarizeLanPendingAccess().totalPending;
                if (pendingTotal !== lastPendingTotal) {
                    lastPendingTotal = pendingTotal;
                    if (pendingBadgeEl) {
                        pendingBadgeEl.textContent = pendingTotal > 99 ? "99+" : String(pendingTotal);
                        pendingBadgeEl.style.display = pendingTotal > 0 ? "" : "none";
                    }
                    if (pendingBtnEl) {
                        pendingBtnEl.setAttribute("aria-label", pendingTotal > 0
                            ? `待确认访问（${pendingTotal} 项未处理）`
                            : "待确认访问（未配对设备与未知共享目录）");
                    }
                }
                renderLocal(snap);
                renderDevices(snap);
            };

            const triggerScan = (): void => {
                const discoveryCfg = getLanDiscoverySettings(plugin);
                if (!discoveryCfg.enabled) {
                    showMessage("局域网设备发现已关闭，请在设置 → 局域网同步中开启", 3000, "info");
                    return;
                }
                scanningUntil = Date.now() + 2500;
                if (this._scanTimers) for (const timer of this._scanTimers) clearTimeout(timer);
                this._scanTimers = [];
                try {
                    if (lanDiscoverySupported()) {
                        startLanDiscovery(plugin);
                        refreshLanDiscovery();
                    }
                } catch {
                    // 广播失败不影响面板渲染
                }
                render();
                // 广播后多渲染几次，尽快接收对端响应并恢复扫描态
                for (const delay of [350, 900, 1600, 2600]) {
                    const timer = window.setTimeout(() => {
                        if (!hostPresent()) return;
                        render();
                    }, delay);
                    this._scanTimers!.push(timer);
                }
            };

            const triggerHttpScan = async (): Promise<void> => {
                if (!hostPresent()) return;
                if (httpScanInFlight) {
                    showMessage("正在扫描局域网互传设备，请稍候…", 2000, "info");
                    return;
                }
                const discoveryCfg = getLanDiscoverySettings(plugin);
                if (!discoveryCfg.enabled) {
                    showMessage("局域网设备发现已关闭，请在设置 → 局域网同步中开启", 3000, "info");
                    return;
                }
                if (!lanDiscoverySupported()) {
                    showMessage("当前环境不支持 HTTP 子网扫描，请在桌面端使用", 3000, "info");
                    return;
                }
                httpScanInFlight = true;
                const handle = httpScanSlot.begin();
                httpScanHandle = handle;
                render();
                showMessage("正在通过公告与收藏设备快速发现局域网互传设备（无确认时回退 /24 子网扫描）…", 2500, "info");
                try {
                    const res = await startLanLocalSendStagedScan({plugin: plugin as any, signal: handle.signal});
                    const current = httpScanSlot.finish(handle);
                    const resultPlan = lanDevicesHostLifecyclePlan(hostPresent(), "scan-result");
                    const outcome = lanDockScanOutcome({
                        disposed: !resultPlan.proceed,
                        aborted: handle.signal.aborted,
                        current,
                        failed: false,
                    });
                    if (outcome !== "success" || !resultPlan.showToast) return;
                    if (res.found > 0) {
                        if (res.escalated) showMessage(`扫描完成：发现 ${res.found} 台局域网互传设备`, 3500, "info");
                        else showMessage(`快速发现完成：已确认 ${res.found} 台局域网互传设备（已跳过 /24 子网扫描）`, 3500, "info");
                    } else if (!res.escalated) {
                        showMessage("快速发现完成：未确认局域网互传设备（已检查公告与收藏设备，已跳过 /24 子网扫描）", 3500, "info");
                    } else if (res.interfaces.length) {
                        showMessage(`扫描完成：已探测 ${res.scannedInterfaces.length || res.interfaces.length} 个网卡的 /24 子网，未发现局域网互传设备`, 3500, "info");
                    } else {
                        showMessage("未检测到可扫描的 IPv4 网卡，请检查网络接口白名单/黑名单", 3500, "info");
                    }
                } catch (e) {
                    const current = httpScanSlot.finish(handle);
                    const errorPlan = lanDevicesHostLifecyclePlan(hostPresent(), "scan-error");
                    const outcome = lanDockScanOutcome({
                        disposed: !errorPlan.proceed,
                        aborted: handle.signal.aborted,
                        current,
                        failed: true,
                    });
                    if (errorPlan.showToast && outcome === "error") showMessage(`扫描失败：${(e as Error)?.message || e}`, 4000, "error");
                } finally {
                    if (httpScanHandle === handle) {
                        httpScanHandle = null;
                        httpScanInFlight = false;
                        if (lanDevicesHostLifecyclePlan(hostPresent(), "scan-finish").render) render();
                    }
                }
            };

            const findPeer = (peerId: string): LanPeer | null => {
                return listLanPeers().find(p => p.deviceId === peerId) || null;
            };

            const clickHandler = (e: MouseEvent): void => {
                const target = e.target as HTMLElement | null;
                const actionEl = target?.closest?.("[data-action]") as HTMLElement | null;
                if (!actionEl || !this.element.contains(actionEl)) return;
                const action = actionEl.dataset.action || "";
                if (action === "pending") {
                    e.preventDefault();
                    openLanSyncPendingDialog(plugin as any);
                    return;
                }
                if (action === "scan") {
                    e.preventDefault();
                    triggerScan();
                    return;
                }
                if (action === "scan-http") {
                    e.preventDefault();
                    void triggerHttpScan();
                    return;
                }
                if (action === "network-interfaces") {
                    e.preventDefault();
                    openLanNetworkInterfacesDialog(plugin as any, {onSaved: () => render()});
                    return;
                }
                if (action === "troubleshoot") {
                    e.preventDefault();
                    openLanTroubleshootDialog(plugin as any);
                    return;
                }
                if (action === "transfer-debug") {
                    e.preventDefault();
                    openLanTransferDebugDialog(plugin as any);
                    return;
                }
                if (action === "discovery-log" || action === "discovery-log-all") {
                    e.preventDefault();
                    const peerId = action === "discovery-log" ? String(actionEl.dataset.peerId || "") : "";
                    openLanDeviceDiscoveryDialogWithFavorites(plugin, peerId || undefined, {onChanged: () => render()});
                    return;
                }
                if (action === "open-settings") {
                    e.preventDefault();
                    openLanSyncDialog(plugin as any);
                    return;
                }
                if (action === "copy-local-code") {
                    e.preventDefault();
                    const snap = lanDevicesSnapshot(plugin);
                    if (snap.local.tempConnectionString) {
                        void copyText(snap.local.tempConnectionString, "已复制本机连接码", () => !disposed && !!this.element?.isConnected);
                    }
                    return;
                }
                if (action === "local-device-id") {
                    e.preventDefault();
                    const snap = lanDevicesSnapshot(plugin);
                    openLanDeviceIdDialog(lanLocalDeviceId(), snap.local.name, true, plugin);
                    return;
                }
                if (action === "device-id-qr") {
                    e.preventDefault();
                    const peerId = actionEl.dataset.peerId || actionEl.dataset.favoriteId || "";
                    if (!peerId) return;
                    const snap = lanDevicesSnapshot(plugin);
                    const peer = snap.peers.find(p => p.deviceId === peerId);
                    const fav = snap.favorites.find(f => f.deviceId === peerId);
                    const recent = snap.recentPeers.find(r => r.deviceId === peerId);
                    const name = peer?.name || fav?.name || recent?.name || peerId;
                    const localId = lanLocalDeviceId();
                    openLanDeviceIdDialog(peerId, name, !!localId && localId.toLowerCase() === peerId.toLowerCase(), plugin);
                    return;
                }
                const favoriteId = actionEl.dataset.favoriteId || "";
                if (action === "add-favorite") {
                    e.preventDefault();
                    openLanFavoriteEditDialog(plugin, {onChanged: () => render()});
                    return;
                }
                if (action === "edit-favorite" && favoriteId) {
                    e.preventDefault();
                    openLanFavoriteEditDialog(plugin, {favoriteId, onChanged: () => render()});
                    return;
                }
                if (action === "toggle-fav" && favoriteId) {
                    e.preventDefault();
                    const fav = lanDevicesSnapshot(plugin).favorites.find(item => item.deviceId === favoriteId);
                    const label = fav?.name || favoriteId;
                    openLanTempConfirmDialog("favoriteRemove", {
                        title: "取消收藏设备",
                        content: `确定取消收藏「${label}」吗？取消后该设备不再自动接收，离线时也无法直达发送。`,
                        confirmText: "取消收藏",
                        cancelText: "保留",
                    }, () => {
                        const execution = lanFavoriteRemoveConfirmExecutionPlan(!disposed && !!this.element?.isConnected, "devices-dock");
                        if (!execution.proceed) return;
                        if (execution.mutateData) removeLanTempFavorite(favoriteId);
                        if (execution.notifyUser) showMessage(`已取消收藏「${label}」`, 2000, "info");
                        if (execution.render) render();
                    });
                    return;
                }
                if (action === "send-favorite") {
                    e.preventDefault();
                    const fav = lanDevicesSnapshot(plugin).favorites.find(item => item.deviceId === favoriteId);
                    if (!fav) {
                        showMessage("收藏设备不存在，请重新扫描", 2500, "error");
                        render();
                        return;
                    }
                    if (!fav.tempEnabled || !fav.baseUrl || (fav.protocol !== "localsend" && !fav.tempToken)) {
                        showMessage(fav.protocol === "localsend" ? "该设备暂不可发送" : "该设备暂未开启临时接收，无法发送", 3000, "error");
                        return;
                    }
                    openLanTempDialog(plugin as any, {
                        tab: "send",
                        target: {
                            name: fav.name || "局域网设备",
                            baseUrl: fav.baseUrl,
                            token: fav.protocol === "localsend" ? "" : fav.tempToken,
                            peerId: fav.deviceId,
                            pinRequired: fav.pinRequired,
                            protocol: fav.protocol,
                            tls: fav.tls,
                            fingerprint: fav.fingerprint,
                            download: fav.hasDownload === true,
                        },
                    });
                    return;
                }
                const peerId = actionEl.dataset.peerId || "";
                if (!peerId) return;
                const peer = findPeer(peerId);
                if (!peer) {
                    if (action === "toggle-fav") {
                        e.preventDefault();
                        const snap = lanDevicesSnapshot(plugin);
                        const recent = snap.recentPeers.find(item => item.deviceId === peerId);
                        const fav = snap.favorites.find(item => item.deviceId === peerId);
                        if (isLanTempFavorite(peerId)) {
                            const label = fav?.name || recent?.name || peerId;
                            openLanTempConfirmDialog("favoriteRemove", {
                                title: "取消收藏设备",
                                content: `确定取消收藏「${label}」吗？取消后该设备不再自动接收，离线时也无法直达发送。`,
                                confirmText: "取消收藏",
                                cancelText: "保留",
                            }, () => {
                                const execution = lanFavoriteRemoveConfirmExecutionPlan(!disposed && !!this.element?.isConnected, "devices-dock");
                                if (!execution.proceed) return;
                                if (execution.mutateData) removeLanTempFavorite(peerId);
                                if (execution.notifyUser) showMessage(`已取消收藏「${label}」`, 2000);
                                if (execution.render) render();
                            });
                            return;
                        } else if (recent) {
                            // 参考 LocalSend f39ee29b：先打开预填的收藏编辑弹窗，保存后才加入收藏。
                            openLanFavoriteEditDialog(plugin, {
                                prefill: {
                                    deviceId: recent.deviceId,
                                    name: recent.name,
                                    address: recent.address,
                                    port: recent.port,
                                    protocol: "syfe",
                                    lastSeen: recent.lastSeen,
                                },
                                onChanged: () => render(),
                            });
                            return;
                        } else if (fav) {
                            showMessage("设备已离线，请重新扫描", 2500, "error");
                            return;
                        }
                        render();
                        return;
                    }
                    if (action === "copy-addr" && actionEl.dataset.recent === "1") {
                        e.preventDefault();
                        const recent = lanDevicesSnapshot(plugin).recentPeers.find(item => item.deviceId === peerId);
                        if (recent?.baseUrl) {
                            void copyText(recent.baseUrl, "已复制设备地址", () => !disposed && !!this.element?.isConnected);
                            return;
                        }
                    }
                    showMessage("设备已离线，请重新扫描", 2500, "error");
                    render();
                    return;
                }
                if (action === "toggle-fav") {
                    e.preventDefault();
                    if (isLanTempFavorite(peer.deviceId) || (!!peer.tempSenderId && isLanTempFavorite(peer.tempSenderId))) {
                        const favEntry = listLanTempFavorites().find(item => item.deviceId === peer.deviceId || (!!peer.tempSenderId && (item.deviceId === peer.tempSenderId || item.senderId === peer.tempSenderId)));
                        const label = favEntry?.name || peer.name || "该设备";
                        openLanTempConfirmDialog("favoriteRemove", {
                            title: "取消收藏设备",
                            content: `确定取消收藏「${label}」吗？取消后该设备不再自动接收，离线时也无法直达发送。`,
                            confirmText: "取消收藏",
                            cancelText: "保留",
                        }, () => {
                            const execution = lanFavoriteRemoveConfirmExecutionPlan(!disposed && !!this.element?.isConnected, "devices-dock");
                            if (!execution.proceed) return;
                            if (execution.mutateData) {
                                removeLanTempFavorite(peer.deviceId);
                                if (peer.tempSenderId && peer.tempSenderId !== peer.deviceId) removeLanTempFavorite(peer.tempSenderId);
                            }
                            if (execution.notifyUser) showMessage(`已取消收藏「${label}」`, 2000);
                            if (execution.render) render();
                        });
                        return;
                    }
                    // 参考 LocalSend f39ee29b：点击未收藏设备的收藏按钮先打开预填的收藏编辑弹窗，保存后才加入收藏。
                    openLanFavoriteEditDialog(plugin, {
                        prefill: buildLanFavoritePrefillFromPeer(peer),
                        onChanged: () => render(),
                    });
                    return;
                }
                if (action === "copy-addr") {
                    e.preventDefault();
                    const copyPeer = peer as any;
                    const scheme = peer.protocol === "localsend" && (copyPeer.tls === true || !!copyPeer.certFingerprint) ? "https" : "http";
                    if (peer.address && peer.port) void copyText(`${scheme}://${formatLanHostForUrl(peer.address)}:${peer.port}`, "已复制设备地址", () => !disposed && !!this.element?.isConnected);
                    return;
                }
                if (action === "copy-code") {
                    e.preventDefault();
                    const code = peerTempConnection(peer);
                    if (code) void copyText(code, "已复制连接码", () => !disposed && !!this.element?.isConnected);
                    return;
                }
                if (action === "send") {
                    e.preventDefault();
                    const isLocalSendPeer = peer.protocol === "localsend";
                    if (!peer.tempEnabled || !peer.address || !peer.port || (!isLocalSendPeer && !peer.tempToken)) {
                        showMessage("该设备未开启临时接收", 3000, "error");
                        return;
                    }
                    const lsTls = isLocalSendPeer && (peer.tls === true || !!peer.certFingerprint);
                    openLanTempDialog(plugin as any, {
                        tab: "send",
                        target: {
                            name: peer.name || "局域网设备",
                            baseUrl: `${lsTls ? "https" : "http"}://${formatLanHostForUrl(peer.address)}:${peer.port}`,
                            token: isLocalSendPeer ? "" : String(peer.tempToken || ""),
                            peerId: peer.deviceId,
                            pinRequired: peer.tempPinRequired === true,
                            protocol: isLocalSendPeer ? "localsend" : undefined,
                            tls: lsTls || undefined,
                            fingerprint: lsTls ? String(peer.certFingerprint || "") : undefined,
                            download: isLocalSendPeer && peer.hasDownload === true,
                        },
                    });
                }
            };

            this._clickHandler = clickHandler;
            this.element.addEventListener("click", clickHandler);
            this._pendingHandler = () => render();
            window.addEventListener(LAN_PENDING_ACCESS_EVENT, this._pendingHandler);
            this._statsHandler = () => render();
            window.addEventListener(LAN_PEER_STATS_EVENT, this._statsHandler);
            this._completionHandler = () => render();
            window.addEventListener(LAN_COMPLETION_EVENT, this._completionHandler);

            render();
            // 打开面板时主动重播一次广播，尽快刷新在线设备
            if (lanDiscoverySupported() && getLanDiscoverySettings(plugin).enabled) {
                try {
                    startLanDiscovery(plugin);
                    refreshLanDiscovery();
                } catch {
                    // 忽略
                }
            }
            this._timer = window.setInterval(() => {
                if (disposed || !this.element?.isConnected) return;
                render();
            }, 1500);
            this._dispose = () => {
                disposed = true;
                httpScanSlot.abort();
                httpScanHandle = null;
            };
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: LanDevicesDockInstance) {
            if (this._dispose) {
                try { this._dispose(); } catch { /* 忽略 */ }
                this._dispose = undefined;
            }
            if (this._toolbar) {
                this._toolbar.destroy();
                this._toolbar = undefined;
            }
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._pendingHandler) window.removeEventListener(LAN_PENDING_ACCESS_EVENT, this._pendingHandler);
            if (this._statsHandler) window.removeEventListener(LAN_PEER_STATS_EVENT, this._statsHandler);
            if (this._completionHandler) window.removeEventListener(LAN_COMPLETION_EVENT, this._completionHandler);
            if (this._timer) clearInterval(this._timer);
            if (this._scanTimers) for (const timer of this._scanTimers) clearTimeout(timer);
            this._clickHandler = undefined;
            this._pendingHandler = undefined;
            this._statsHandler = undefined;
            this._completionHandler = undefined;
            this._timer = undefined;
            this._scanTimers = undefined;
        },
    };
}