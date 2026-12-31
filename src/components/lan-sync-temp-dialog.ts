// 局域网临时文件传送对话框：附近设备/手动连接码、发送进度、
// 接收开关与目录设置、待确认请求的接受/拒绝、接收进度与会话记录。
import {Dialog, showMessage} from "siyuan";
import {formatLanFileSize} from "../utils/lan-links";
import type {Plugin} from "siyuan";
import {isLanSyncServerRunning, restartLocalSendHttpsServer} from "../api/lan-sync";
import {
    acquireLanTempUi,
    acceptLanTempTransferAsync,
    acceptLanTempWebDownloadRequest,
    applyLanTempPendingQuickRename,
    cancelActiveLanTempTransfers,
    cancelLanTempOutgoingJob,
    cancelLanTempTransfer,
    cleanupStaleLanTempArtifacts,
    clearFinishedLanTempOutgoingJobs,
    clearFinishedLanTempTransfers,
    clearLanTempHistory,
    clearLanTempOutgoingJobs,
    buildLanTempHashtagHosts,
    buildLanTempMessageLabel,
    buildLanTempMessageTooltip,
    buildLanTempMessageVirtualFiles,
    clearLanTempRecentDevices,
    computeLanTempProgressStats,
    measureLanTempSpeed,
    dismissLanTempOutgoingJob,
    ensureLanTempToken,
    formatLanTempDuration,
    formatLanTempSpeed,
    formatLanTempSystemDateTime,
    generateLanTempPin,
    describeLanTempPickedPathAsync,
    getLanTempFileKindInfo,
    getLanTempDownloadShareSnapshot,
    getLanTempTransfer,
    isLanTempDownloadShareActive,
    isLanTempFavorite,
    parseLanTempMessageLink,
    type LanTempMessageLinkInfo,
    LOCALSEND_DEFAULT_PORT,
    buildLanTempClipboardFileName,
    buildLanTempVisualHashtags,
    lanTempConnectionString,
    lanTempWebShareHttpsUrl,
    lanTempWebShareHttpsUrls,
    createLanTempWebShareLoginUrl,
    lanTempWebShareUrl,
    lanTempWebShareUrls,
    lanTempWebSharePin,
    lanTempWebSharePinRequired,
    lanTempWebShareHasIndependentPin,
    lanTempBatchMessagePreview,
    lanTempLocalSendDownloadFile,
    lanTempLocalSendPrepareDownload,
    lanTempLocalSendProbe,
    lanTempPing,
    lanTempReceivePin,
    lanTempReceiveSupported,
    lanTempRenameExtSuffix,
    lanTempSendPaths,
    lanTempSendText,
    lanTempSendModeOf,
    listLanTempFavorites,
    listLanTempOutgoingJobs,
    listLanTempRecentDevices,
    normalizeLanTempSendMode,
    formatLanTempOutgoingFileSummary,
    parseLanTempHashtagCode,
    retryLanTempOutgoingJob,
    retryLanTempOutgoingFailedFiles,
    startLanTempOutgoingJob,
    recordLanTempRecentDevice,
    readLanTempPickedThumbAsync,
    declineLanTempWebDownloadRequest,
    ensureLanTempWebSharePagesDirAsync,
    getLanTempWebSharePagesSnapshotAsync,
    listLanTempHistory,
    listLanTempWebDownloadRequests,
    listLanTempTransfers,
    normalizeLanTempPin,
    openLanTempReceiveFolderResult,
    parseLanTempConnectionString,
    parseLanTempLocalSendAddress,
    rejectLanTempTransfer,
    removeLanTempHistoryEntry,
    renameLanTempPendingFile,
    resetLanTempPendingSelection,
    resolveLanTempReceiveDirAsync,
    resolveLanTempWebSharePagesDir,
    resolveLanTempAutoOpenPrompt,
    resolveLanTempReceiveShortcut,
    resolveLanLocalSendPinnedFingerprint,
    shouldLanTempAutoPickBeforeAction0620,
    createLanTempProgressSampler,
    isLanTempSendProgressKeyFrame,
    createLanTempScanSlot,
    lanTempConnectStillApplies,
    lanTempDownloadStillApplies,
    lanTempShareFeatureDisable,
    lanTempShareSelectionChange,
    startLanLocalSendStagedScan,
    setLanTempPendingDestinationAsync,
    startLanTempDownloadShare,
    stopLanTempDownloadShare,
    summarizeLanTempPickItems,
    updateLanTempPendingSelection,
    lanTempSendSymlinkSkipSuffix,
    type LanTempConnection,
    type LanTempAutoOpenPromptData,
    type LanTempDownloadFileView,
    type LanTempHistoryEntry,
    type LanTempOutgoingJob,
    type LanTempSendMode,
    type LanTempSendProgress,
    type LanTempTransferView,
    type LanTempWebSharePagesSnapshot,
} from "../api/lan-sync-temp";
import {formatLanHostForUrl, formatLanHostForDisplay, lanDeviceDisplayName, lanLocalIPv4, listLanPeers, refreshLanDiscovery, resolveLanPreferredBaseUrl, getLocalSendIdentityDetailsAsync, getLocalSendIdentityAsync, validateCustomLocalSendIdentity, applyCustomLocalSendIdentity, resetLocalSendIdentity, type LocalSendCustomIdentityValidation} from "../api/lan-sync-discovery";
import {openPluginDialog} from "./plugin-dialog";
import {openLanFingerprintVerifyDialog, openLanQrCodeDialog, openLanTextZoomDialog, parseLanScannedQrPayload, pickAndDecodeLanQrImage} from "./lan-sync-pairing-dialog";
import {canVerifyLanTempTargetIdentity, isLanCertificateFingerprint} from "../api/lan-sync-verify";
import {refreshLanSyncAgentRegistration} from "../api/lan-sync-agent";
import {isMobileFrontend} from "../utils/platform";
import {saveConfig} from "../utils/config";
import {getNativeRequire} from "../utils/native-require";
import {showOpenDialog} from "../utils/open-dialog";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {openExternalUrl} from "../utils/link-mount";
import {lanProtocolBadgeHtml} from "../utils/lan-protocol-badge";
import {
    activeReleaseNotesBanner,
    clearReleaseNotesBanner,
    currentPluginVersion,
    dismissReleaseNotesBanner,
    type ReleaseNote,
} from "../utils/release-notes";
import {openReleaseNotesDialog} from "./release-notes-dialog";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 替换可滚动列表的 HTML 并保留滚动位置。
 * 参考 LocalSend 2733c962：接收页/列表因轮询刷新、新请求插入或状态变化重绘时，
 * 不应把正在查看列表的用户跳回顶部。滚动范围变小时夹取到新的最大值。
 */
export function replaceHtmlPreservingScroll(el: HTMLElement | null, html: string): void {
    if (!el) return;
    const top = Math.max(0, Number(el.scrollTop) || 0);
    const left = Math.max(0, Number(el.scrollLeft) || 0);
    el.innerHTML = html;
    if (top > 0) {
        el.scrollTop = Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight));
    }
    if (left > 0) {
        el.scrollLeft = Math.min(left, Math.max(0, el.scrollWidth - el.clientWidth));
    }
}

/** 拖拽文件时 DataTransfer.types 同时兼容 FrozenArray（includes）与 DOMStringList（length/item）。 */
export function isLanFileDragData(dataTransfer: any): boolean {
    if (!dataTransfer) return false;
    const types = dataTransfer.types;
    if (!types) return false;
    if (typeof types.includes === "function") {
        try {
            if (types.includes("Files")) return true;
        } catch { /* 回退到逐个比较 */ }
    }
    const len = Number(types.length) || 0;
    for (let i = 0; i < len; i++) {
        if (String(types[i] || "").toLowerCase() === "files") return true;
    }
    return false;
}

export interface LanDropPathsResult {
    /** 能解析出的本机绝对路径（已去重，保持拖入顺序；目录同样作为一条路径）。 */
    paths: string[];
    /** 无法解析出本机路径的拖入项数量（例如浏览器拖入的非本地文件）。 */
    skipped: number;
}

function resolveDroppedSinglePath(file: any): string {
    if (!file) return "";
    // 测试注入字段优先，其次兼容旧版 Electron 的 File.path，最后使用新版 webUtils.getPathForFile。
    const testPath = String(file.__syfeTestPath || "").trim();
    if (testPath) return testPath;
    const legacy = String(file.path || "").trim();
    if (legacy) return legacy;
    const req = getNativeRequire();
    if (req) {
        try {
            const webUtils = req("electron")?.webUtils;
            if (webUtils && typeof webUtils.getPathForFile === "function") {
                const p = String(webUtils.getPathForFile(file) || "").trim();
                if (p) return p;
            }
        } catch { /* 忽略不可用环境 */ }
    }
    return "";
}

/** 从拖放 DataTransfer 中解析本机文件/文件夹路径（参考 LocalSend HomePage DropTarget 的文件与文件夹混合拖入）。 */
export function resolveLanDropFilePaths(dataTransfer: any): LanDropPathsResult {
    const files: any[] = [];
    try {
        const list = dataTransfer?.files;
        if (list && Number(list.length) > 0) {
            for (let i = 0; i < list.length; i++) files.push(list[i]);
        } else if (dataTransfer?.items && Number(dataTransfer.items.length) > 0) {
            for (let i = 0; i < dataTransfer.items.length; i++) {
                const it = dataTransfer.items[i];
                if (String(it?.kind || "") === "file" && typeof it.getAsFile === "function") {
                    const f = it.getAsFile();
                    if (f) files.push(f);
                }
            }
        }
    } catch { /* 忽略不可读的 DataTransfer */ }
    const paths: string[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const f of files) {
        const p = resolveDroppedSinglePath(f);
        if (!p) {
            skipped++;
            continue;
        }
        if (seen.has(p)) continue;
        seen.add(p);
        paths.push(p);
    }
    return {paths, skipped};
}

export interface LanDropOverlayHandle {
    readonly element: HTMLElement;
    show(rect: {left: number; top: number; width: number; height: number}, title?: string, hint?: string): void;
    hide(): void;
    destroy(): void;
    isVisible(): boolean;
}

/** 文件拖拽悬停遮罩：覆盖目标窗口区域并显示松开提示，pointer-events:none 不干扰拖放事件。 */
export function createLanDropOverlay(): LanDropOverlayHandle {
    const el = document.createElement("div");
    el.className = "syfe-landropmask";
    el.dataset.lanDropMask = "1";
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `<div class="syfe-landropmask__card">
        <span class="syfe-landropmask__icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M4 16.5v1.8A1.7 1.7 0 0 0 5.7 20h12.6a1.7 1.7 0 0 0 1.7-1.7v-1.8"/></svg></span>
        <div class="syfe-landropmask__title"></div>
        <div class="syfe-landropmask__hint"></div>
    </div>`;
    const titleEl = el.querySelector(".syfe-landropmask__title") as HTMLElement;
    const hintEl = el.querySelector(".syfe-landropmask__hint") as HTMLElement;
    document.body.appendChild(el);
    return {
        element: el,
        show(rect, title, hint) {
            const left = Math.max(0, Math.round(Number(rect?.left) || 0));
            const top = Math.max(0, Math.round(Number(rect?.top) || 0));
            const width = Math.max(80, Math.round(Number(rect?.width) || 0));
            const height = Math.max(80, Math.round(Number(rect?.height) || 0));
            el.style.left = `${left}px`;
            el.style.top = `${top}px`;
            el.style.width = `${width}px`;
            el.style.height = `${height}px`;
            titleEl.textContent = title || "松开鼠标，添加到发送清单";
            hintEl.textContent = hint || "支持一次拖入多个文件或文件夹（可混合拖入）";
            el.hidden = false;
            el.setAttribute("aria-hidden", "false");
        },
        hide() {
            el.hidden = true;
            el.setAttribute("aria-hidden", "true");
        },
        destroy() {
            try { el.remove(); } catch { /* 忽略 */ }
        },
        isVisible() {
            return !el.hidden;
        },
    };
}

function fmtSize(bytes: number): string {
    // 参考 LocalSend 1.18.0 asReadableFileSize：十进制单位（1 KB = 1000 B），KB/MB/GB 固定一位小数。
    return formatLanFileSize(bytes);
}

function fmtTime(ts: number): string {
    return formatLanTempSystemDateTime(ts, {timeOnly: true});
}

function fmtDateTime(ts: number): string {
    return formatLanTempSystemDateTime(ts);
}

function statusText(status: LanTempTransferView["status"]): string {
    switch (status) {
    case "pending": return "等待确认";
    case "accepted": return "已接受，等待文件";
    case "receiving": return "正在接收";
    case "completed": return "已完成";
    case "rejected": return "已拒绝";
    case "cancelled": return "已取消";
    case "expired": return "已超时";
    case "failed": return "失败";
    default: return status;
    }
}

let lanTempPickerOverrideForTest: ((kind: "file" | "dir") => Promise<string[]>) | null = null;

/** 仅自动化测试使用：替换系统文件选择器返回路径；传入 null 恢复真实选择器。 */
export function setLanTempPickerOverrideForTest(fn: unknown): void {
    lanTempPickerOverrideForTest = typeof fn === "function" ? fn as (kind: "file" | "dir") => Promise<string[]> : null;
}

async function pickNativePaths(kind: "file" | "dir"): Promise<string[]> {
    if (lanTempPickerOverrideForTest) {
        try {
            const res = await lanTempPickerOverrideForTest(kind);
            return (Array.isArray(res) ? res : []).map(p => String(p || "").trim()).filter(Boolean);
        } catch {
            return [];
        }
    }
    const req = getNativeRequire();
    if (req) {
        try {
            const {ipcRenderer} = req("electron");
            const properties = kind === "dir" ? ["openDirectory"] : ["openFile", "multiSelections"];
            const res = await ipcRenderer.invoke("siyuan-get", {
                cmd: "showOpenDialog",
                properties,
                filters: [],
                title: kind === "dir" ? "选择要临时发送的文件夹" : "选择要临时发送的文件（可多选）",
            });
            const paths = Array.isArray(res?.filePaths) ? res.filePaths.map((p: any) => String(p)).filter(Boolean) : [];
            if (paths.length) return paths;
            return [];
        } catch {
            // 回退到通用封装
        }
    }
    const one = await showOpenDialog({properties: [kind === "dir" ? "openDirectory" : "openFile"], title: kind === "dir" ? "选择要临时发送的文件夹" : "选择要临时发送的文件"});
    return one ? [one] : [];
}

type TempTarget = LanTempConnection & {name: string; peerId: string; pinRequired?: boolean; favorite?: boolean; offline?: boolean};

export interface LanTempDialogOptions {
    tab?: "send" | "receive";
    initialPaths?: string[];
    /** 从设备发现面板进入时预选目标设备 */
    target?: LanTempConnection & {name?: string; peerId?: string; pinRequired?: boolean};
}

function lanTempExtSuffix(rel: string): string {
    const base = String(rel || "").split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    if (dot < 0) return "";
    const ext = base.slice(dot + 1).toLowerCase();
    return ext ? `.${ext}` : "";
}

/** 接收历史条目详情字段（参考 LocalSend FileInfoDialog / ReceiveHistoryEntry 展示）。 */
export function formatLanTempHistoryInfoRows(entry: LanTempHistoryEntry): Array<{label: string; value: string}> {
    const size = Math.max(0, Number(entry?.fileSize) || 0);
    const sizeText = `${fmtSize(size)}（${size} 字节）`;
    const sender = String(entry?.senderName || "").trim() || "局域网设备";
    const time = fmtDateTime(entry?.timestamp || 0);
    if (entry?.isMessage) {
        const rows: Array<{label: string; value: string}> = [
            {label: "类型", value: "文本消息"},
            {label: "内容", value: String(entry.fileName || "")},
            {label: "大小", value: sizeText},
            {label: "发送者", value: sender},
            {label: "接收时间", value: time},
        ];
        if (entry.sha256) rows.push({label: "SHA-256", value: entry.sha256});
        if (entry.message && entry.message !== entry.fileName) rows.push({label: "附言", value: entry.message});
        return rows;
    }
    const rows: Array<{label: string; value: string}> = [
        {label: "文件名", value: String(entry?.fileName || "")},
        {label: "保存路径", value: String(entry?.path || entry?.savedDir || "") || "（未记录）"},
        {label: "大小", value: sizeText},
        {label: "发送者", value: sender},
        {label: "接收时间", value: time},
        {label: "完整性校验", value: entry?.sha256 ? (entry.verified ? "SHA-256 校验通过" : "已记录 SHA-256（未校验）") : "未提供校验和"},
    ];
    if (entry?.sha256) rows.push({label: "SHA-256", value: entry.sha256});
    if (entry?.message) rows.push({label: "留言", value: entry.message});
    return rows;
}

let activeHistoryInfoDialog: Dialog | null = null;

/** 0.6.968：临时收发相关弹窗销毁动作仅首次执行清理与底层销毁。 */
export function lanTempModalDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.968 临时收发辅助/主弹窗与证书身份弹窗销毁幂等（8 项）。 */
export function lanTempModalsLifecycle0968ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const first = lanTempModalDestroyAction(false);
    const again = lanTempModalDestroyAction(true);
    const simulate = () => {
        let closed = false;
        let clean = 0;
        let orig = 0;
        const destroy = (): void => {
            const action = lanTempModalDestroyAction(closed);
            if (!action.cleanup) return;
            closed = true;
            if (action.cleanup) clean += 1;
            if (action.destroy) orig += 1;
        };
        destroy();
        destroy();
        return {closed, clean, orig};
    };
    const history = simulate();
    const cannot = simulate();
    const simple = simulate();
    const dest = simulate();
    const main = simulate();
    const identity = simulate();
    const checks = [
        {name: "未关闭弹窗首次销毁允许清理与底层销毁", pass: first.cleanup === true && first.destroy === true},
        {name: "已关闭弹窗重复销毁拒绝清理与底层销毁", pass: again.cleanup === false && again.destroy === false},
        {name: "历史详情与无法打开弹窗连续销毁均仅一次", pass: history.clean === 1 && history.orig === 1 && cannot.clean === 1 && cannot.orig === 1},
        {name: "提示与确认弹窗连续销毁清理与底层仅一次", pass: simple.clean === 1 && simple.orig === 1 && simple.closed === true},
        {name: "目标目录与待接收改名弹窗连续销毁清理与底层仅一次", pass: dest.clean === 1 && dest.orig === 1 && dest.closed === true},
        {name: "主临时传送弹窗连续销毁清理与底层仅一次", pass: main.clean === 1 && main.orig === 1 && main.closed === true},
        {name: "证书身份弹窗连续销毁清理与底层仅一次", pass: identity.clean === 1 && identity.orig === 1 && identity.closed === true},
        {name: "重复销毁动作统一保持已关闭状态且不再触发", pass: [history, cannot, simple, dest, main, identity].every(s => s.closed === true && lanTempModalDestroyAction(s.closed).cleanup === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.946：主临时传送弹窗异步 UI 写回仅在弹窗未关闭时执行。 */
export function lanTempMainAsyncUiApplies(closed: boolean): boolean {
    return closed !== true;
}

/** 0.6.946：主临时传送弹窗复制结果仅在存活时提示成功或兜底。 */
export function lanTempMainCopyAction(closed: boolean, ok: boolean): {showOk: boolean; showFallback: boolean} {
    const live = closed !== true;
    return {showOk: live && ok === true, showFallback: live && ok !== true};
}

/** 0.6.946：主临时传送弹窗打开目录/文件失败仅在存活时提示错误。 */
export function lanTempMainOpenErrorAction(closed: boolean, ok: boolean): {showError: boolean} {
    return {showError: closed !== true && ok !== true};
}

/** 测试用：0.6.946 主临时传送弹窗异步 UI 写回门控（8 项）。 */
export function lanTempMainDialogLifecycle0946ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanTempMainCopyAction(false, true);
    const failAlive = lanTempMainCopyAction(false, false);
    const okClosed = lanTempMainCopyAction(true, true);
    const failClosed = lanTempMainCopyAction(true, false);
    const openFailAlive = lanTempMainOpenErrorAction(false, false);
    const openOkAlive = lanTempMainOpenErrorAction(false, true);
    const openFailClosed = lanTempMainOpenErrorAction(true, false);
    const checks = [
        {name: "主弹窗未关闭时允许异步 UI 写回", pass: lanTempMainAsyncUiApplies(false) === true},
        {name: "主弹窗关闭后跳过异步 UI 写回", pass: lanTempMainAsyncUiApplies(true) === false},
        {name: "复制成功且存活提示成功不显示兜底", pass: okAlive.showOk === true && okAlive.showFallback === false},
        {name: "复制失败且存活显示兜底不提示成功", pass: failAlive.showOk === false && failAlive.showFallback === true},
        {name: "复制成功但主弹窗关闭后静默", pass: okClosed.showOk === false && okClosed.showFallback === false},
        {name: "复制失败但主弹窗关闭后静默", pass: failClosed.showOk === false && failClosed.showFallback === false},
        {name: "打开失败仅主弹窗存活时提示错误", pass: openFailAlive.showError === true && openFailClosed.showError === false},
        {name: "打开成功时不提示错误", pass: openOkAlive.showError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanTempMainConfirmKind = "historyClear" | "cancelReceive" | "cancelSend";

/** 0.6.1006：临时传送主弹窗二次确认执行计划。主弹窗关闭后，清空接收历史、取消接收、取消发送确认均不执行操作、不刷新界面、不提示。 */
export function lanTempMainConfirmExecutionPlan(closed: boolean, kind: LanTempMainConfirmKind): {proceed: boolean; mutateData: boolean; render: boolean; notify: boolean} {
    const valid = kind === "historyClear" || kind === "cancelReceive" || kind === "cancelSend";
    const live = closed !== true && valid;
    return {proceed: live, mutateData: live, render: live && kind !== "cancelSend", notify: live};
}

/** 测试用：0.6.1006 临时传送主弹窗清空历史/取消接收/取消发送确认在弹窗关闭后不执行（8 项）。 */
export function lanTempMainConfirmExecution1006ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const historyLive = lanTempMainConfirmExecutionPlan(false, "historyClear");
    const receiveLive = lanTempMainConfirmExecutionPlan(false, "cancelReceive");
    const sendLive = lanTempMainConfirmExecutionPlan(false, "cancelSend");
    const historyClosed = lanTempMainConfirmExecutionPlan(true, "historyClear");
    const receiveClosed = lanTempMainConfirmExecutionPlan(true, "cancelReceive");
    const sendClosed = lanTempMainConfirmExecutionPlan(true, "cancelSend");
    const liveAll = [historyLive, receiveLive, sendLive];
    const closedAll = [historyClosed, receiveClosed, sendClosed];
    const unknown = lanTempMainConfirmExecutionPlan(false, "unknown" as LanTempMainConfirmKind);
    const checks = [
        {name: "临时传送清空历史确认存活允许清空历史并刷新提示", pass: historyLive.proceed === true && historyLive.mutateData === true && historyLive.render === true && historyLive.notify === true},
        {name: "临时传送取消接收确认存活允许取消接收并刷新提示", pass: receiveLive.proceed === true && receiveLive.mutateData === true && receiveLive.render === true && receiveLive.notify === true},
        {name: "临时传送取消发送确认存活允许中止发送并提示", pass: sendLive.proceed === true && sendLive.mutateData === true && sendLive.render === false && sendLive.notify === true},
        {name: "临时传送主弹窗关闭后清空历史确认不执行", pass: historyClosed.proceed === false && historyClosed.mutateData === false && historyClosed.render === false && historyClosed.notify === false},
        {name: "临时传送主弹窗关闭后取消接收确认不执行", pass: receiveClosed.proceed === false && receiveClosed.mutateData === false && receiveClosed.render === false && receiveClosed.notify === false},
        {name: "临时传送主弹窗关闭后取消发送确认不执行", pass: sendClosed.proceed === false && sendClosed.mutateData === false && sendClosed.render === false && sendClosed.notify === false},
        {name: "临时传送确认计划存活三类确认均允许执行且与关闭门控一致", pass: liveAll.every(p => p.proceed === true && p.mutateData === true && p.notify === true) && closedAll.every(p => p.proceed === lanTempMainAsyncUiApplies(true) && p.mutateData === false) && liveAll.every(p => p.proceed === lanTempMainAsyncUiApplies(false))},
        {name: "临时传送未知确认类型一律拒绝", pass: unknown.proceed === false && unknown.mutateData === false && unknown.render === false && unknown.notify === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanFavoriteRemoveConfirmTarget = "discovery" | "favorite-edit" | "devices-dock";

/** 0.6.1007：取消收藏设备二次确认执行计划。所属弹窗或侧栏关闭后不修改收藏、不通知父界面、不关闭弹窗、不渲染也不提示。 */
export function lanFavoriteRemoveConfirmExecutionPlan(alive: boolean, target: LanFavoriteRemoveConfirmTarget): {proceed: boolean; mutateData: boolean; notifyChanged: boolean; closeDialog: boolean; render: boolean; notifyUser: boolean} {
    const valid = target === "discovery" || target === "favorite-edit" || target === "devices-dock";
    const live = alive === true && valid;
    return {
        proceed: live,
        mutateData: live,
        notifyChanged: live && (target === "discovery" || target === "favorite-edit"),
        closeDialog: live && target === "favorite-edit",
        render: live && (target === "discovery" || target === "devices-dock"),
        notifyUser: live,
    };
}

/** 测试用：0.6.1007 设备发现、收藏编辑和局域网设备栏的取消收藏确认在所属界面关闭后不修改收藏（8 项）。 */
export function lanFavoriteRemoveConfirmExecution1007ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const discoveryLive = lanFavoriteRemoveConfirmExecutionPlan(true, "discovery");
    const editLive = lanFavoriteRemoveConfirmExecutionPlan(true, "favorite-edit");
    const dockLive = lanFavoriteRemoveConfirmExecutionPlan(true, "devices-dock");
    const discoveryClosed = lanFavoriteRemoveConfirmExecutionPlan(false, "discovery");
    const editClosed = lanFavoriteRemoveConfirmExecutionPlan(false, "favorite-edit");
    const dockClosed = lanFavoriteRemoveConfirmExecutionPlan(false, "devices-dock");
    const liveAll = [discoveryLive, editLive, dockLive];
    const closedAll = [discoveryClosed, editClosed, dockClosed];
    const unknown = lanFavoriteRemoveConfirmExecutionPlan(true, "unknown" as LanFavoriteRemoveConfirmTarget);
    const checks = [
        {name: "设备发现取消收藏确认存活允许移除并通知渲染", pass: discoveryLive.proceed === true && discoveryLive.mutateData === true && discoveryLive.notifyChanged === true && discoveryLive.render === true && discoveryLive.notifyUser === true && discoveryLive.closeDialog === false},
        {name: "收藏编辑取消收藏确认存活允许移除并关闭通知", pass: editLive.proceed === true && editLive.mutateData === true && editLive.notifyChanged === true && editLive.closeDialog === true && editLive.render === false && editLive.notifyUser === true},
        {name: "局域网设备栏取消收藏确认存活允许移除并提示渲染", pass: dockLive.proceed === true && dockLive.mutateData === true && dockLive.notifyUser === true && dockLive.render === true && dockLive.notifyChanged === false && dockLive.closeDialog === false},
        {name: "设备发现弹窗关闭后取消收藏确认不修改收藏", pass: discoveryClosed.proceed === false && discoveryClosed.mutateData === false && discoveryClosed.notifyChanged === false && discoveryClosed.render === false && discoveryClosed.notifyUser === false},
        {name: "收藏编辑弹窗关闭后取消收藏确认不修改收藏", pass: editClosed.proceed === false && editClosed.mutateData === false && editClosed.notifyChanged === false && editClosed.closeDialog === false && editClosed.notifyUser === false},
        {name: "局域网设备栏关闭后取消收藏确认不修改收藏", pass: dockClosed.proceed === false && dockClosed.mutateData === false && dockClosed.notifyChanged === false && dockClosed.render === false && dockClosed.notifyUser === false},
        {name: "取消收藏确认计划存活与关闭门控一致", pass: liveAll.every(p => p.proceed === true && p.mutateData === true && p.notifyUser === true) && closedAll.every(p => p.proceed === false && p.mutateData === false && p.notifyUser === false)},
        {name: "取消收藏未知目标一律拒绝", pass: unknown.proceed === false && unknown.mutateData === false && unknown.notifyChanged === false && unknown.closeDialog === false && unknown.render === false && unknown.notifyUser === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.945：历史详情弹窗打开文件失败时仅在弹窗存活时展示无法打开提示。 */
export function lanHistoryOpenFileResultAction(alive: boolean, ok: boolean): {showCannotOpenDialog: boolean} {
    return {showCannotOpenDialog: alive === true && ok !== true};
}

/** 0.6.945：历史详情弹窗打开所在文件夹失败时仅在弹窗存活时提示错误。 */
export function lanHistoryOpenFolderResultAction(alive: boolean, ok: boolean): {showError: boolean} {
    return {showError: alive === true && ok !== true};
}

/** 0.6.945：提示/确认弹窗销毁时仅在仍为活动实例时释放引用与类型。 */
export function lanTempSimpleDialogDestroyPlan(activeDialog: unknown, activeKind: string, modal: unknown, kind: string): {clearActive: boolean; clearKind: boolean} {
    const clearActive = !!modal && activeDialog === modal;
    return {clearActive, clearKind: clearActive && activeKind === kind};
}

/** 0.6.945：待接收改名弹窗销毁时释放活动引用并取消延迟聚焦定时器。 */
export function lanTempFilenameDestroyPlan(activeDialog: unknown, modal: unknown, hasFocusTimer: boolean): {clearActive: boolean; clearTimer: boolean} {
    return {
        clearActive: !!modal && activeDialog === modal,
        clearTimer: hasFocusTimer === true,
    };
}

/** 0.6.945：延迟聚焦仅在改名弹窗仍存活时执行。 */
export function lanTempFilenameFocusApplies(alive: boolean): boolean {
    return alive === true;
}

/** 测试用：0.6.945 临时接收弹窗销毁清理、改名聚焦定时器与历史详情异步错误门控（8 项）。 */
export function lanTempDialogLifecycle0945ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const fnActive = lanTempFilenameDestroyPlan(modal, modal, true);
    const fnOther = lanTempFilenameDestroyPlan(other, modal, true);
    const fnNull = lanTempFilenameDestroyPlan(null, modal, false);
    const noticeActive = lanTempSimpleDialogDestroyPlan(modal, "quickSave", modal, "quickSave");
    const confirmActive = lanTempSimpleDialogDestroyPlan(modal, "historyClear", modal, "historyClear");
    const noticeOther = lanTempSimpleDialogDestroyPlan(other, "sendMode", modal, "quickSave");
    const confirmOther = lanTempSimpleDialogDestroyPlan(other, "cancelSend", modal, "historyClear");
    const fileAliveFail = lanHistoryOpenFileResultAction(true, false);
    const fileClosedFail = lanHistoryOpenFileResultAction(false, false);
    const folderAliveFail = lanHistoryOpenFolderResultAction(true, false);
    const folderClosedFail = lanHistoryOpenFolderResultAction(false, false);
    const fileAliveOk = lanHistoryOpenFileResultAction(true, true);
    const folderAliveOk = lanHistoryOpenFolderResultAction(true, true);
    const checks = [
        {name: "改名弹窗销毁计划释放活动引用并取消聚焦定时器", pass: fnActive.clearActive === true && fnActive.clearTimer === true},
        {name: "改名弹窗已被新实例接管时不清引用但仍取消自身定时器", pass: fnOther.clearActive === false && fnOther.clearTimer === true},
        {name: "无活动改名弹窗且无定时器时不误清理", pass: fnNull.clearActive === false && fnNull.clearTimer === false},
        {name: "改名弹窗延迟聚焦仅在存活时执行", pass: lanTempFilenameFocusApplies(true) === true && lanTempFilenameFocusApplies(false) === false},
        {name: "提示与确认弹窗销毁时清理活动引用和类型", pass: noticeActive.clearActive === true && noticeActive.clearKind === true && confirmActive.clearActive === true && confirmActive.clearKind === true},
        {name: "提示与确认弹窗已被新实例接管时不清新引用与类型", pass: noticeOther.clearActive === false && noticeOther.clearKind === false && confirmOther.clearActive === false && confirmOther.clearKind === false},
        {name: "历史详情打开文件失败仅存活时展示无法打开提示", pass: fileAliveFail.showCannotOpenDialog === true && fileClosedFail.showCannotOpenDialog === false && fileAliveOk.showCannotOpenDialog === false},
        {name: "历史详情打开文件夹失败仅存活时提示错误", pass: folderAliveFail.showError === true && folderClosedFail.showError === false && folderAliveOk.showError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.944：历史详情弹窗销毁时释放活动弹窗引用。 */
export function lanHistoryInfoDestroyPlan(activeDialog: unknown, modal: unknown): {clearActive: boolean} {
    return {clearActive: !!modal && activeDialog === modal};
}

/** 0.6.944：文本复制结果仅在触发弹窗仍存活时提示成功或兜底文本，关闭后静默。 */
export function lanTempCopyResultAction(alive: boolean, ok: boolean): {showOk: boolean; showFallback: boolean} {
    const live = alive === true;
    return {showOk: live && ok === true, showFallback: live && ok !== true};
}

/** 测试用：0.6.944 临时接收文本复制关闭后静默与历史详情弹窗销毁清理（8 项）。 */
export function lanTempCopyLifecycle0944ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanHistoryInfoDestroyPlan(modal, modal);
    const pOther = lanHistoryInfoDestroyPlan(other, modal);
    const pNull = lanHistoryInfoDestroyPlan(null, modal);
    const okAlive = lanTempCopyResultAction(true, true);
    const failAlive = lanTempCopyResultAction(true, false);
    const okClosed = lanTempCopyResultAction(false, true);
    const failClosed = lanTempCopyResultAction(false, false);
    const checks = [
        {name: "当前历史详情弹窗销毁计划释放活动引用", pass: pActive.clearActive === true},
        {name: "新历史详情弹窗接管时不清活动引用", pass: pOther.clearActive === false},
        {name: "无活动历史详情弹窗时不清理", pass: pNull.clearActive === false},
        {name: "复制成功且存活提示成功不显示兜底", pass: okAlive.showOk === true && okAlive.showFallback === false},
        {name: "复制失败且存活显示兜底不提示成功", pass: failAlive.showOk === false && failAlive.showFallback === true},
        {name: "复制成功但弹窗关闭后静默", pass: okClosed.showOk === false && okClosed.showFallback === false},
        {name: "复制失败但弹窗关闭后静默", pass: failClosed.showOk === false && failClosed.showFallback === false},
        {name: "关闭后成功与失败均不提示任何消息", pass: !(okClosed.showOk || okClosed.showFallback || failClosed.showOk || failClosed.showFallback)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

async function copyLanTempText(text: string, okMsg: string, fallbackLabel: string, isAlive?: () => boolean): Promise<boolean> {
    const live = (): boolean => typeof isAlive !== "function" || isAlive() === true;
    try {
        await navigator.clipboard.writeText(text);
        const action = lanTempCopyResultAction(live(), true);
        if (action.showOk) showMessage(okMsg, 2000, "info");
        return true;
    } catch {
        const action = lanTempCopyResultAction(live(), false);
        if (action.showFallback) showMessage(`${fallbackLabel}：${text}`, 4500, "info");
        return false;
    }
}

export interface LanTempHistoryInfoDialogOptions {
    plugin?: any;
    onHistoryChanged?: () => void;
}

/** 接收历史单条详情弹窗（参考 LocalSend FileInfoDialog + ReceiveHistoryPage：文件名/路径/大小/来源/时间/校验信息，并可复制文本/链接/打开文件）。 */
export function openLanTempHistoryInfoDialog(entry: LanTempHistoryEntry, opts: LanTempHistoryInfoDialogOptions = {}): Dialog | null {
    if (!entry) return null;
    if (activeHistoryInfoDialog) {
        const prev = activeHistoryInfoDialog;
        activeHistoryInfoDialog = null;
        try { prev.destroy(); } catch { /* 忽略 */ }
    }
    const rows = formatLanTempHistoryInfoRows(entry);
    const isMessage = entry.isMessage === true;
    const messageText = isMessage ? String(entry.fileName || "") : "";
    const linkInfo = isMessage ? parseLanTempMessageLink(messageText) : null;
    const link = !!linkInfo;
    const filePath = String(entry.path || entry.savedDir || "");
    const mobile = isMobileFrontend();
    const actionButtons = [
        isMessage
            ? `<button class="b3-button b3-button--text" id="syfe-lanhistinfo-copy" data-info-action="copy-message">复制文本</button>`
            : `<button class="b3-button b3-button--text" id="syfe-lanhistinfo-copy" data-info-action="copy-path">复制路径</button>`,
        link ? `<button class="b3-button b3-button--outline" id="syfe-lanhistinfo-openlink" data-info-action="open-link" data-open-link-kind="${linkInfo && !linkInfo.isWeb ? "external" : "web"}" data-open-link-scheme="${esc(linkInfo?.scheme || "")}" title="${esc(lanTempLinkButtonTitle(linkInfo))}">${esc(lanTempLinkButtonLabel(linkInfo))}</button>` : "",
        isMessage ? "" : `<button class="b3-button b3-button--outline" id="syfe-lanhistinfo-openfile" data-info-action="open-file">${mobile ? "查看保存路径" : "打开文件"}</button>`,
        isMessage || mobile ? "" : `<button class="b3-button b3-button--outline" id="syfe-lanhistinfo-openfolder" data-info-action="open-folder">打开所在文件夹</button>`,
        `<span class="fn__flex-1"></span>`,
        `<button class="b3-button b3-button--outline" id="syfe-lanhistinfo-close">关闭</button>`,
    ].filter(Boolean).join("");
    const modal = new Dialog({
        title: isMessage ? "消息详情" : "文件详情",
        width: "560px",
        height: "480px",
        content: `<div class="b3-dialog__content syfe-lanhistinfo" data-lan-history-info-dialog="1" data-history-id="${esc(entry.id)}" data-history-kind="${entry.isMessage ? "message" : "file"}">
            <div class="syfe-lanhistinfo__list">
                ${rows.map(row => `<div class="syfe-lanhistinfo__row" data-info-row="1" data-info-label="${esc(row.label)}">
                    <div class="syfe-lanhistinfo__label">${esc(row.label)}</div>
                    <div class="syfe-lanhistinfo__value" data-info-value="1">${esc(row.value)}</div>
                </div>`).join("")}
            </div>
            <div class="syfe-lanhistinfo__actions">${actionButtons}</div>
        </div>`,
    });
    activeHistoryInfoDialog = modal;
    let mountAlive = true;
    let actionBusy = false;
    const isAlive = (): boolean => mountAlive && activeHistoryInfoDialog === modal && modal.element.isConnected;
    const close = (): void => {
        if (activeHistoryInfoDialog === modal) activeHistoryInfoDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    modal.element.querySelector("#syfe-lanhistinfo-close")?.addEventListener("click", close);
    modal.element.querySelector("#syfe-lanhistinfo-copy")?.addEventListener("click", () => {
        void copyLanTempText(isMessage ? messageText : filePath, isMessage ? "已复制文本消息" : "已复制文件路径", isMessage ? "文本消息" : "路径", isAlive);
    });
    modal.element.querySelector("#syfe-lanhistinfo-openlink")?.addEventListener("click", () => {
        if (linkInfo) openLanTempMessageLinkUrl(messageText, info => openExternalUrl(info.url));
    });
    modal.element.querySelector("#syfe-lanhistinfo-openfile")?.addEventListener("click", async () => {
        if (!lanTempDialogAsyncGate(actionBusy, isAlive())) return;
        if (mobile) {
            showMessage(`移动端保存路径：${filePath}`, 3500, "info");
            return;
        }
        if (!filePath) {
            showMessage("该历史条目没有保存路径", 2500, "info");
            return;
        }
        actionBusy = true;
        let result: Awaited<ReturnType<typeof openLanTempReceiveFolderResult>>;
        try {
            result = await openLanTempReceiveFolderResult(filePath, true);
        } catch (e) {
            const failure = lanTempDialogAsyncFailure(isAlive());
            if (failure.resetBusy) actionBusy = false;
            if (failure.showError) showMessage(`无法打开文件：${(e as Error)?.message || e}`, 3500, "error");
            return;
        }
        if (isAlive()) actionBusy = false;
        if (lanHistoryOpenFileResultAction(isAlive(), result.ok).showCannotOpenDialog) {
            openLanTempCannotOpenFileDialog(filePath, result.error, {
                missing: result.missing,
                entry,
                plugin: opts.plugin,
                onHistoryChanged: opts.onHistoryChanged,
                onRemoved: close,
            });
        }
    });
    modal.element.querySelector("#syfe-lanhistinfo-openfolder")?.addEventListener("click", async () => {
        if (!lanTempDialogAsyncGate(actionBusy, isAlive())) return;
        if (!filePath || mobile) return;
        actionBusy = true;
        let result: Awaited<ReturnType<typeof openLanTempReceiveFolderResult>>;
        try {
            result = await openLanTempReceiveFolderResult(filePath);
        } catch (e) {
            const failure = lanTempDialogAsyncFailure(isAlive());
            if (failure.resetBusy) actionBusy = false;
            if (failure.showError) showMessage(`无法打开所在文件夹：${(e as Error)?.message || e}`, 3500, "error");
            return;
        }
        if (isAlive()) actionBusy = false;
        if (lanHistoryOpenFolderResultAction(isAlive(), result.ok).showError) showMessage(`无法打开所在文件夹：${result.error}`, 3500, "error");
    });
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanHistoryInfoDestroyPlan(activeHistoryInfoDialog, modal);
        mountAlive = false;
        if (plan.clearActive) activeHistoryInfoDialog = null;
    };
    let historyInfoClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(historyInfoClosed);
        if (!action.cleanup) return;
        historyInfoClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    return modal;
}

export function readLanTempHistoryInfoSnapshot(): {open: boolean; id?: string; kind?: string; rows?: Array<{label: string; value: string}>} {
    const root = document.querySelector(".syfe-lanhistinfo[data-lan-history-info-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const rows: Array<{label: string; value: string}> = [];
    root.querySelectorAll<HTMLElement>("[data-info-row]").forEach(el => {
        rows.push({
            label: String(el.dataset.infoLabel || ""),
            value: String(el.querySelector("[data-info-value]")?.textContent || ""),
        });
    });
    return {
        open: true,
        id: String(root.dataset.historyId || ""),
        kind: String(root.dataset.historyKind || ""),
        rows,
    };
}

export interface LanTempCannotOpenFileDialogOptions {
    missing?: boolean;
    title?: string;
    subject?: string;
    entry?: LanTempHistoryEntry;
    plugin?: any;
    onHistoryChanged?: () => void;
    onRemoved?: () => void;
}

let activeCannotOpenFileDialog: Dialog | null = null;

/** 0.6.943：无法打开文件提示弹窗销毁时释放活动弹窗引用。 */
export function lanCannotOpenDestroyPlan(activeDialog: unknown, modal: unknown): {clearActive: boolean} {
    return {clearActive: !!modal && activeDialog === modal};
}

/** 0.6.943：复制路径结果仅在弹窗存活时提示已复制或显示路径兜底。 */
export function lanCannotOpenCopyAction(alive: boolean, ok: boolean): {showCopied: boolean; showFallback: boolean} {
    const live = alive === true;
    return {showCopied: live && ok === true, showFallback: live && ok !== true};
}

/** 0.6.943：打开所在文件夹结果仅在弹窗存活时关闭弹窗并提示，关闭后静默。 */
export function lanCannotOpenFolderAction(alive: boolean, ok: boolean): {close: boolean; showMessage: boolean} {
    const live = alive === true;
    return {close: live && ok === true, showMessage: live};
}

/** 测试用：0.6.943 无法打开文件提示弹窗销毁清理与复制/打开文件夹异步结果门控（8 项）。 */
export function lanCannotOpenLifecycle0943ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanCannotOpenDestroyPlan(modal, modal);
    const pOther = lanCannotOpenDestroyPlan(other, modal);
    const pNull = lanCannotOpenDestroyPlan(null, modal);
    const copyOkAlive = lanCannotOpenCopyAction(true, true);
    const copyFailAlive = lanCannotOpenCopyAction(true, false);
    const copyOkClosed = lanCannotOpenCopyAction(false, true);
    const copyFailClosed = lanCannotOpenCopyAction(false, false);
    const folderOkAlive = lanCannotOpenFolderAction(true, true);
    const folderFailAlive = lanCannotOpenFolderAction(true, false);
    const folderOkClosed = lanCannotOpenFolderAction(false, true);
    const folderFailClosed = lanCannotOpenFolderAction(false, false);
    const checks = [
        {name: "当前弹窗销毁计划释放活动引用", pass: pActive.clearActive === true},
        {name: "新弹窗已接管时不清活动引用", pass: pOther.clearActive === false},
        {name: "无活动引用时不清理", pass: pNull.clearActive === false},
        {name: "复制成功存活提示已复制", pass: copyOkAlive.showCopied === true && copyOkAlive.showFallback === false},
        {name: "复制失败存活显示路径兜底", pass: copyFailAlive.showCopied === false && copyFailAlive.showFallback === true},
        {name: "复制关闭后不提示成功或兜底", pass: copyOkClosed.showCopied === false && copyOkClosed.showFallback === false && copyFailClosed.showCopied === false && copyFailClosed.showFallback === false},
        {name: "打开文件夹存活成功关闭提示且失败仅提示错误", pass: folderOkAlive.close === true && folderOkAlive.showMessage === true && folderFailAlive.close === false && folderFailAlive.showMessage === true},
        {name: "打开文件夹关闭后不关闭不提示", pass: folderOkClosed.close === false && folderOkClosed.showMessage === false && folderFailClosed.close === false && folderFailClosed.showMessage === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

function closeActiveCannotOpenFileDialog(): void {
    const prev = activeCannotOpenFileDialog;
    activeCannotOpenFileDialog = null;
    try { prev?.destroy(); } catch { /* 忽略 */ }
}

function lanTempParentPath(target: string): string {
    try {
        const path = getNativeRequire()?.("path");
        if (path?.dirname) return String(path.dirname(target));
    } catch { /* 忽略 */ }
    const idx = Math.max(target.lastIndexOf("/"), target.lastIndexOf("\\"));
    return idx > 0 ? target.slice(0, idx) : target;
}

/**
 * 无法打开已接收/所选文件提示弹窗（参考 LocalSend CannotOpenFileDialog）：
 * 展示文件路径与系统返回原因；可复制路径、打开所在文件夹，接收历史条目可移除本机历史（不删除文件）。
 */
export function openLanTempCannotOpenFileDialog(filePath: string, reason: string, opts: LanTempCannotOpenFileDialogOptions = {}): Dialog | null {
    closeActiveCannotOpenFileDialog();
    const target = String(filePath || "");
    const why = String(reason || "").trim() || "系统未能打开该文件";
    const title = String(opts.title || "无法打开文件");
    const subject = String(opts.subject || "文件");
    const fileName = target.split(/[\\/]/).filter(Boolean).pop() || target || "（未知）";
    const missing = opts.missing === true;
    const entry = opts.entry;
    const hint = missing
        ? `该${subject}已不存在，可能已被移动或删除。`
        : `可能是本机缺少可打开该${subject}的默认应用，或系统暂时无法调用它。`;
    const modal = new Dialog({
        title,
        width: "580px",
        height: "380px",
        content: `<div class="b3-dialog__content syfe-lancannotopen" data-lan-cannot-open-dialog="1" data-cannot-open-title="${esc(title)}" data-cannot-open-path="${esc(target)}" data-cannot-open-reason="${esc(why)}" data-cannot-open-missing="${missing ? "1" : "0"}" data-cannot-open-file-name="${esc(fileName)}">
            <div class="syfe-lancannotopen__hint">无法用系统默认应用打开该${esc(subject)}。${esc(hint)}</div>
            <div class="syfe-lancannotopen__list">
                <div class="syfe-lancannotopen__row" data-cannot-open-row="file">
                    <div class="syfe-lancannotopen__label">${esc(subject)}名称</div>
                    <div class="syfe-lancannotopen__value" data-cannot-open-value="file">${esc(fileName)}</div>
                </div>
                <div class="syfe-lancannotopen__row" data-cannot-open-row="path">
                    <div class="syfe-lancannotopen__label">完整路径</div>
                    <div class="syfe-lancannotopen__value syfe-lancannotopen__value--path" data-cannot-open-value="path">${esc(target || "（未记录）")}</div>
                </div>
                <div class="syfe-lancannotopen__row" data-cannot-open-row="reason">
                    <div class="syfe-lancannotopen__label">系统原因</div>
                    <div class="syfe-lancannotopen__value" data-cannot-open-value="reason">${esc(why)}</div>
                </div>
            </div>
            <div class="syfe-lancannotopen__actions">
                <button class="b3-button b3-button--text" id="syfe-lancannotopen-copy">复制路径</button>
                <button class="b3-button b3-button--outline" id="syfe-lancannotopen-folder">打开所在文件夹</button>
                ${entry ? `<button class="b3-button b3-button--outline" id="syfe-lancannotopen-remove">从历史移除</button>` : ""}
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lancannotopen-close">关闭</button>
            </div>
        </div>`,
    });
    activeCannotOpenFileDialog = modal;
    let mountAlive = true;
    let actionBusy = false;
    const isAlive = (): boolean => mountAlive && activeCannotOpenFileDialog === modal && modal.element.isConnected;
    const close = (): void => {
        if (activeCannotOpenFileDialog === modal) activeCannotOpenFileDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    modal.element.querySelector("#syfe-lancannotopen-close")?.addEventListener("click", close);
    modal.element.querySelector("#syfe-lancannotopen-copy")?.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(target);
            const action = lanCannotOpenCopyAction(isAlive(), true);
            if (action.showCopied) showMessage("已复制文件路径", 2000, "info");
        } catch {
            const action = lanCannotOpenCopyAction(isAlive(), false);
            if (action.showFallback) showMessage(`路径：${target}`, 4500, "info");
        }
    });
    modal.element.querySelector("#syfe-lancannotopen-folder")?.addEventListener("click", async () => {
        if (!lanTempDialogAsyncGate(actionBusy, isAlive())) return;
        const parent = lanTempParentPath(target);
        if (!parent || parent === target) {
            if (lanTempDialogAsyncGate(actionBusy, isAlive())) showMessage("无法确定所在文件夹", 2500, "error");
            return;
        }
        actionBusy = true;
        let result: Awaited<ReturnType<typeof openLanTempReceiveFolderResult>>;
        try {
            result = await openLanTempReceiveFolderResult(parent, true);
        } catch (e) {
            const failure = lanTempDialogAsyncFailure(isAlive());
            if (failure.resetBusy) actionBusy = false;
            if (failure.showError) showMessage(`无法打开所在文件夹：${(e as Error)?.message || e}`, 3500, "error");
            return;
        }
        if (isAlive()) actionBusy = false;
        const action = lanCannotOpenFolderAction(isAlive(), !!result.ok);
        if (!action.showMessage) return;
        if (!result.ok) {
            showMessage(`无法打开所在文件夹：${result.error}`, 3500, "error");
            return;
        }
        if (action.close) close();
        showMessage(`已打开所在文件夹：${parent}`, 2800, "info");
    });
    modal.element.querySelector("#syfe-lancannotopen-remove")?.addEventListener("click", () => {
        if (!entry) return;
        close();
        try {
            removeLanTempHistoryEntry(entry.id, opts.plugin);
            opts.onRemoved?.();
            opts.onHistoryChanged?.();
            showMessage("已从接收历史移除（文件未删除）", 2400, "info");
        } catch (e) {
            showMessage(`移除失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    });
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanCannotOpenDestroyPlan(activeCannotOpenFileDialog, modal);
        mountAlive = false;
        if (plan.clearActive) activeCannotOpenFileDialog = null;
    };
    let cannotOpenClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(cannotOpenClosed);
        if (!action.cleanup) return;
        cannotOpenClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    return modal;
}

export function readLanTempCannotOpenFileSnapshot(): {open: boolean; title?: string; path?: string; reason?: string; missing?: boolean; fileName?: string; canRemove?: boolean} {
    const root = activeCannotOpenFileDialog?.element?.querySelector("[data-lan-cannot-open-dialog]") as HTMLElement | null;
    if (!activeCannotOpenFileDialog || !root || !root.isConnected || !root.closest(".b3-dialog--open")) return {open: false};
    return {
        open: true,
        title: String(root.dataset.cannotOpenTitle || ""),
        path: String(root.dataset.cannotOpenPath || ""),
        reason: String(root.dataset.cannotOpenReason || ""),
        missing: root.dataset.cannotOpenMissing === "1",
        fileName: String(root.dataset.cannotOpenFileName || ""),
        canRemove: !!root.querySelector("#syfe-lancannotopen-remove"),
    };
}

export interface LanTempOpenFileDialogOptions {
    plugin?: any;
    onHistoryChanged?: () => void;
    countdownSec?: number;
}

/** 0.6.935 自动打开提示关闭计划：仅当销毁/关闭的是当前提示弹窗时才释放全局活动状态与倒计时。 */
export function lanTempOpenFileClosePlan(activeModal: unknown, modal: unknown, hasTimer: boolean, remaining: number): {release: boolean; clearTimer: boolean; remaining: number} {
    const release = !!modal && activeModal === modal;
    return {
        release,
        clearTimer: release && hasTimer === true,
        remaining: release ? 0 : Math.max(0, Number(remaining) || 0),
    };
}

/** 0.6.935 自动打开提示异步打开结果归属：弹窗已关闭或被新提示替换后忽略迟到结果。 */
export function lanTempOpenFileResultApplies(activeModal: unknown, modal: unknown): boolean {
    return !!modal && activeModal === modal;
}

/** 0.6.986 临时接收开关保存结果计划：保存前失败需回滚且仅存活提示错误；保存后成功或后续刷新失败均保留已保存值，后续失败仅存活提示警告；关闭后静默，存活才刷新界面。 */
export function lanTempRecvEnabledPlan(want: boolean, closed: boolean, phase: "preSave" | "postSave", failed: boolean): {rollback: boolean; rollbackTo: boolean; keepSaved: boolean; showError: boolean; showWarning: boolean; refreshEnabled: boolean} {
    const rollback = failed === true && phase === "preSave";
    return {
        rollback,
        rollbackTo: !want,
        keepSaved: !rollback,
        showError: failed === true && phase === "preSave" && closed !== true,
        showWarning: failed === true && phase === "postSave" && closed !== true,
        refreshEnabled: closed !== true,
    };
}

/** 测试用：0.6.986 临时接收开关保存前失败回滚、保存后失败保留已保存值与存活提示（8 项）。 */
export function lanTempRecvEnabled0986ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const preOk = lanTempRecvEnabledPlan(true, false, "preSave", false);
    const preFail = lanTempRecvEnabledPlan(true, false, "preSave", true);
    const preFailClosed = lanTempRecvEnabledPlan(true, true, "preSave", true);
    const postOk = lanTempRecvEnabledPlan(true, false, "postSave", false);
    const postFail = lanTempRecvEnabledPlan(true, false, "postSave", true);
    const postFailClosed = lanTempRecvEnabledPlan(true, true, "postSave", true);
    const uiAlive = lanTempRecvEnabledPlan(false, false, "postSave", true);
    const uiClosed = lanTempRecvEnabledPlan(false, true, "postSave", true);
    const checks = [
        {name: "保存前成功保留已保存值不回滚", pass: preOk.rollback === false && preOk.keepSaved === true && preOk.rollbackTo === false && preOk.showError === false && preOk.showWarning === false},
        {name: "保存前失败需要回滚到旧值", pass: preFail.rollback === true && preFail.rollbackTo === false && preFail.keepSaved === false},
        {name: "保存前失败仅在存活时提示错误", pass: preFail.showError === true && preFail.showWarning === false && preFailClosed.showError === false && preFailClosed.showWarning === false},
        {name: "关闭后保存前失败仍回滚但静默", pass: preFailClosed.rollback === true && preFailClosed.rollbackTo === false && preFailClosed.showError === false},
        {name: "保存后成功保留已保存值且不提示异常", pass: postOk.rollback === false && postOk.keepSaved === true && postOk.showError === false && postOk.showWarning === false},
        {name: "保存后后续失败不回滚且存活时提示警告", pass: postFail.rollback === false && postFail.rollbackTo === false && postFail.keepSaved === true && postFail.showWarning === true && postFail.showError === false},
        {name: "关闭后保存后失败不回滚且静默不提示", pass: postFailClosed.rollback === false && postFailClosed.keepSaved === true && postFailClosed.showWarning === false && postFailClosed.showError === false},
        {name: "存活刷新界面而关闭后不刷新", pass: uiAlive.refreshEnabled === true && uiClosed.refreshEnabled === false && postOk.refreshEnabled === true && preFailClosed.refreshEnabled === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.985 发送清单条目打开动作计划：关闭或打开中拒绝；存活成功应用界面；存活失败打开无法打开提示弹窗；存活异常提示错误；关闭后全部静默且不重置忙碌。 */
export function lanTempPickedOpenPlan(closed: boolean, busy: boolean, stage: "gate" | "ok" | "fail" | "error"): {allow: boolean; applyUi: boolean; openCannotOpen: boolean; showError: boolean; resetBusy: boolean} {
    if (stage === "gate") {
        if (closed === true || busy === true) return {allow: false, applyUi: false, openCannotOpen: false, showError: false, resetBusy: false};
        return {allow: true, applyUi: false, openCannotOpen: false, showError: false, resetBusy: false};
    }
    if (closed === true) return {allow: false, applyUi: false, openCannotOpen: false, showError: false, resetBusy: false};
    if (stage === "ok") return {allow: true, applyUi: true, openCannotOpen: false, showError: false, resetBusy: true};
    if (stage === "fail") return {allow: true, applyUi: true, openCannotOpen: true, showError: false, resetBusy: true};
    return {allow: true, applyUi: true, openCannotOpen: false, showError: true, resetBusy: true};
}

/** 测试用：0.6.985 发送清单条目打开防重、结果存活门控与异常兜底（8 项）。 */
export function lanTempPickedOpen0985ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const gateOk = lanTempPickedOpenPlan(false, false, "gate");
    const gateBusy = lanTempPickedOpenPlan(false, true, "gate");
    const gateClosed = lanTempPickedOpenPlan(true, false, "gate");
    const ok = lanTempPickedOpenPlan(false, false, "ok");
    const fail = lanTempPickedOpenPlan(false, false, "fail");
    const error = lanTempPickedOpenPlan(false, false, "error");
    const closedOk = lanTempPickedOpenPlan(true, false, "ok");
    const closedFail = lanTempPickedOpenPlan(true, false, "fail");
    const closedError = lanTempPickedOpenPlan(true, false, "error");
    const checks = [
        {name: "存活空闲允许打开条目", pass: gateOk.allow === true && gateOk.applyUi === false && gateOk.resetBusy === false},
        {name: "打开进行中拒绝重复点击", pass: gateBusy.allow === false && gateBusy.applyUi === false && gateBusy.resetBusy === false},
        {name: "弹窗关闭后拒绝打开", pass: gateClosed.allow === false && gateClosed.applyUi === false && gateClosed.openCannotOpen === false && gateClosed.showError === false},
        {name: "存活打开成功应用界面不弹无法打开提示", pass: ok.applyUi === true && ok.openCannotOpen === false && ok.showError === false && ok.resetBusy === true},
        {name: "存活打开失败弹出无法打开提示并重置忙碌", pass: fail.applyUi === true && fail.openCannotOpen === true && fail.showError === false && fail.resetBusy === true},
        {name: "存活打开异常提示错误并重置忙碌", pass: error.applyUi === true && error.openCannotOpen === false && error.showError === true && error.resetBusy === true},
        {name: "关闭后打开成功不应用界面不重置忙碌", pass: closedOk.applyUi === false && closedOk.openCannotOpen === false && closedOk.showError === false && closedOk.resetBusy === false},
        {name: "关闭后打开失败或异常均静默不弹窗不提示", pass: closedFail.applyUi === false && closedFail.openCannotOpen === false && closedFail.showError === false && closedFail.resetBusy === false && closedError.applyUi === false && closedError.openCannotOpen === false && closedError.showError === false && closedError.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.984 发送启动计划：关闭、发送中或启动中静默拒绝；共享下载中仅存活空闲时拒绝并提示等待；存活空闲时已有内容直接发送，否则先自动选文件；选完仅在存活且有内容时继续，存活无内容提示缺失，关闭后静默。 */
export function lanTempSendStartPlan(closed: boolean, busy: boolean, dlBusy: boolean, hasSelection: boolean, afterPick: boolean): {allow: boolean; showDownloadBusy: boolean; needPick: boolean; proceed: boolean; showMissing: boolean} {
    if (afterPick === true) {
        if (closed === true) return {allow: true, showDownloadBusy: false, needPick: false, proceed: false, showMissing: false};
        if (hasSelection !== true) return {allow: true, showDownloadBusy: false, needPick: false, proceed: false, showMissing: true};
        return {allow: true, showDownloadBusy: false, needPick: false, proceed: true, showMissing: false};
    }
    if (closed === true || busy === true) return {allow: false, showDownloadBusy: false, needPick: false, proceed: false, showMissing: false};
    if (dlBusy === true) return {allow: false, showDownloadBusy: true, needPick: false, proceed: false, showMissing: false};
    if (hasSelection !== true) return {allow: true, showDownloadBusy: false, needPick: true, proceed: false, showMissing: false};
    return {allow: true, showDownloadBusy: false, needPick: false, proceed: true, showMissing: false};
}

/** 测试用：0.6.984 发送启动防重、下载占用提示、选文件后存活门控与缺失提示（8 项）。 */
export function lanTempSendStart0984ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const direct = lanTempSendStartPlan(false, false, false, true, false);
    const needPick = lanTempSendStartPlan(false, false, false, false, false);
    const busy = lanTempSendStartPlan(false, true, false, false, false);
    const downloading = lanTempSendStartPlan(false, false, true, true, false);
    const closed = lanTempSendStartPlan(true, false, true, true, false);
    const afterOk = lanTempSendStartPlan(false, false, false, true, true);
    const afterEmpty = lanTempSendStartPlan(false, false, false, false, true);
    const afterClosed = lanTempSendStartPlan(true, false, false, true, true);
    const checks = [
        {name: "存活空闲已有内容允许直接发送不选文件", pass: direct.allow === true && direct.needPick === false && direct.proceed === true && direct.showMissing === false && direct.showDownloadBusy === false},
        {name: "存活空闲无内容允许并需要先自动选文件", pass: needPick.allow === true && needPick.needPick === true && needPick.proceed === false && needPick.showMissing === false},
        {name: "发送中或启动中静默拒绝重复点击不提示下载占用", pass: busy.allow === false && busy.needPick === false && busy.proceed === false && busy.showDownloadBusy === false},
        {name: "共享下载中存活空闲拒绝发送并提示等待", pass: downloading.allow === false && downloading.showDownloadBusy === true && downloading.needPick === false && downloading.proceed === false},
        {name: "关闭后拒绝启动且不提示下载占用", pass: closed.allow === false && closed.showDownloadBusy === false && closed.needPick === false && closed.proceed === false},
        {name: "存活选完已有内容继续发送", pass: afterOk.proceed === true && afterOk.showMissing === false},
        {name: "存活选完仍无内容提示缺失且不继续", pass: afterEmpty.proceed === false && afterEmpty.showMissing === true},
        {name: "关闭后选完不继续也不提示缺失", pass: afterClosed.proceed === false && afterClosed.showMissing === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.983 共享下载启动计划：关闭或启动中拒绝；存活空闲时已有路径直接开始，否则先自动选文件；选完仅在存活且有路径时继续，存活无路径提示缺失，关闭后静默。 */
export function lanTempShareStartPlan(closed: boolean, busy: boolean, hasPaths: boolean, afterPick: boolean): {allow: boolean; needPick: boolean; proceed: boolean; showMissing: boolean} {
    if (afterPick === true) {
        if (closed === true) return {allow: true, needPick: false, proceed: false, showMissing: false};
        if (hasPaths !== true) return {allow: true, needPick: false, proceed: false, showMissing: true};
        return {allow: true, needPick: false, proceed: true, showMissing: false};
    }
    if (closed === true || busy === true) return {allow: false, needPick: false, proceed: false, showMissing: false};
    if (hasPaths !== true) return {allow: true, needPick: true, proceed: false, showMissing: false};
    return {allow: true, needPick: false, proceed: true, showMissing: false};
}

/** 0.6.983 共享下载启动结果提示计划：关闭后成功、取消、失败全部静默；存活成功刷新并提示，取消仅在路径未变时提示，失败仅存活提示。 */
export function lanTempShareStartUiPlan(closed: boolean, outcome: "ok" | "abort" | "error", pathChanged: boolean): {apply: boolean; showSuccess: boolean; showAbort: boolean; showError: boolean} {
    if (closed === true) return {apply: false, showSuccess: false, showAbort: false, showError: false};
    if (outcome === "ok") return {apply: true, showSuccess: true, showAbort: false, showError: false};
    if (outcome === "abort") return {apply: true, showSuccess: false, showAbort: pathChanged !== true, showError: false};
    return {apply: true, showSuccess: false, showAbort: false, showError: true};
}

/** 测试用：0.6.983 共享下载启动防重、选文件后存活门控与结果提示（8 项）。 */
export function lanTempShareStart0983ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const direct = lanTempShareStartPlan(false, false, true, false);
    const needPick = lanTempShareStartPlan(false, false, false, false);
    const busy = lanTempShareStartPlan(false, true, true, false);
    const closed = lanTempShareStartPlan(true, false, true, false);
    const afterOk = lanTempShareStartPlan(false, false, true, true);
    const afterEmpty = lanTempShareStartPlan(false, false, false, true);
    const afterClosed = lanTempShareStartPlan(true, false, true, true);
    const okUi = lanTempShareStartUiPlan(false, "ok", false);
    const abortUi = lanTempShareStartUiPlan(false, "abort", false);
    const abortChangedUi = lanTempShareStartUiPlan(false, "abort", true);
    const errorUi = lanTempShareStartUiPlan(false, "error", false);
    const closedOk = lanTempShareStartUiPlan(true, "ok", false);
    const closedAbort = lanTempShareStartUiPlan(true, "abort", false);
    const closedError = lanTempShareStartUiPlan(true, "error", false);
    const checks = [
        {name: "存活空闲已有路径允许直接开始不选文件", pass: direct.allow === true && direct.needPick === false && direct.proceed === true && direct.showMissing === false},
        {name: "存活空闲无路径允许并需要先自动选文件", pass: needPick.allow === true && needPick.needPick === true && needPick.proceed === false && needPick.showMissing === false},
        {name: "启动中拒绝重复点击且不选文件不提示", pass: busy.allow === false && busy.needPick === false && busy.proceed === false && busy.showMissing === false},
        {name: "弹窗关闭后拒绝启动", pass: closed.allow === false && closed.needPick === false && closed.proceed === false},
        {name: "存活选完已有路径继续开始", pass: afterOk.proceed === true && afterOk.showMissing === false},
        {name: "存活选完仍无路径提示缺失且不继续", pass: afterEmpty.proceed === false && afterEmpty.showMissing === true},
        {name: "关闭后选完不继续也不提示缺失", pass: afterClosed.proceed === false && afterClosed.showMissing === false},
        {name: "结果提示存活按成功取消失败区分且关闭后全部静默", pass: okUi.apply === true && okUi.showSuccess === true && abortUi.showAbort === true && abortChangedUi.showAbort === false && errorUi.showError === true && closedOk.showSuccess === false && closedAbort.showAbort === false && closedError.showError === false && closedOk.apply === false && closedError.apply === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.982 共享下载收尾计划：关闭后不查询目录不提示不刷新；存活取消只刷新；失败只提示失败不查目录；成功缺目录时才查询目录并提示成功。 */
export function lanTempDownloadFinishPlan(closed: boolean, aborted: boolean, failed: boolean, hasDir: boolean): {resolveDir: boolean; showFailure: boolean; showSuccess: boolean; renderUi: boolean} {
    if (closed === true) return {resolveDir: false, showFailure: false, showSuccess: false, renderUi: false};
    if (aborted === true) return {resolveDir: false, showFailure: false, showSuccess: false, renderUi: true};
    if (failed === true) return {resolveDir: false, showFailure: true, showSuccess: false, renderUi: true};
    return {resolveDir: hasDir !== true, showFailure: false, showSuccess: true, renderUi: true};
}

/** 测试用：0.6.982 共享下载收尾异步结果门控与目录查询计划（8 项）。 */
export function lanTempDownloadFinish0982ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okDir = lanTempDownloadFinishPlan(false, false, false, true);
    const okNoDir = lanTempDownloadFinishPlan(false, false, false, false);
    const failDir = lanTempDownloadFinishPlan(false, false, true, true);
    const failNoDir = lanTempDownloadFinishPlan(false, false, true, false);
    const aborted = lanTempDownloadFinishPlan(false, true, false, false);
    const closedOk = lanTempDownloadFinishPlan(true, false, false, false);
    const closedFail = lanTempDownloadFinishPlan(true, false, true, true);
    const closedAbort = lanTempDownloadFinishPlan(true, true, false, false);
    const checks = [
        {name: "存活成功已有目录不查询目录并提示成功刷新", pass: okDir.resolveDir === false && okDir.showSuccess === true && okDir.showFailure === false && okDir.renderUi === true},
        {name: "存活成功缺少目录需查询目录并提示成功刷新", pass: okNoDir.resolveDir === true && okNoDir.showSuccess === true && okNoDir.showFailure === false && okNoDir.renderUi === true},
        {name: "存活失败已有目录不查询目录只提示失败", pass: failDir.resolveDir === false && failDir.showFailure === true && failDir.showSuccess === false && failDir.renderUi === true},
        {name: "存活失败缺少目录也不查询目录", pass: failNoDir.resolveDir === false && failNoDir.showFailure === true && failNoDir.showSuccess === false},
        {name: "存活已取消不提示不查询但刷新界面", pass: aborted.resolveDir === false && aborted.showFailure === false && aborted.showSuccess === false && aborted.renderUi === true},
        {name: "关闭后成功不查询目录不提示不刷新", pass: closedOk.resolveDir === false && closedOk.showSuccess === false && closedOk.showFailure === false && closedOk.renderUi === false},
        {name: "关闭后失败不提示不刷新且不查询目录", pass: closedFail.resolveDir === false && closedFail.showFailure === false && closedFail.renderUi === false},
        {name: "关闭后取消静默不刷新", pass: closedAbort.resolveDir === false && closedAbort.showSuccess === false && closedAbort.showFailure === false && closedAbort.renderUi === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.981 主临时传送弹窗二维码识图动作计划：关闭或识图中拒绝；仅存活时填入字段与提示；仅存活允许时重置忙碌。 */
export function lanTempQrScanActionPlan(closed: boolean, busy: boolean, outcome: "pending" | "empty" | "invalid" | "needsBase" | "fill" | "error"): {allowed: boolean; apply: boolean; showMessage: boolean; resetBusy: boolean} {
    const allowed = closed !== true && busy !== true;
    return {
        allowed,
        apply: allowed && outcome === "fill",
        showMessage: allowed && (outcome === "invalid" || outcome === "needsBase" || outcome === "fill" || outcome === "error"),
        resetBusy: allowed,
    };
}

/** 测试用：0.6.981 主临时传送弹窗二维码识图防重、存活与异常门控（8 项）。 */
export function lanTempQrScan0981ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const pending = lanTempQrScanActionPlan(false, false, "pending");
    const fill = lanTempQrScanActionPlan(false, false, "fill");
    const invalid = lanTempQrScanActionPlan(false, false, "invalid");
    const needsBase = lanTempQrScanActionPlan(false, false, "needsBase");
    const err = lanTempQrScanActionPlan(false, false, "error");
    const empty = lanTempQrScanActionPlan(false, false, "empty");
    const busy = lanTempQrScanActionPlan(false, true, "fill");
    const closedPlans = [lanTempQrScanActionPlan(true, false, "fill"), lanTempQrScanActionPlan(true, false, "invalid"), lanTempQrScanActionPlan(true, false, "needsBase"), lanTempQrScanActionPlan(true, false, "error"), lanTempQrScanActionPlan(true, false, "empty")];
    const checks = [
        {name: "存活空闲开始识图允许并可重置忙碌", pass: pending.allowed === true && pending.apply === false && pending.showMessage === false && pending.resetBusy === true},
        {name: "存活识图成功填入字段并提示且重置忙碌", pass: fill.allowed === true && fill.apply === true && fill.showMessage === true && fill.resetBusy === true},
        {name: "存活无效二维码仅提示不填入且重置忙碌", pass: invalid.allowed === true && invalid.apply === false && invalid.showMessage === true && invalid.resetBusy === true},
        {name: "存活设备ID未发现仅提示不填入且重置忙碌", pass: needsBase.allowed === true && needsBase.apply === false && needsBase.showMessage === true && needsBase.resetBusy === true},
        {name: "存活识图异常仅提示错误且重置忙碌", pass: err.allowed === true && err.apply === false && err.showMessage === true && err.resetBusy === true},
        {name: "存活识图无内容静默且重置忙碌", pass: empty.allowed === true && empty.apply === false && empty.showMessage === false && empty.resetBusy === true},
        {name: "识图进行中拒绝重复且不碰忙碌状态", pass: busy.allowed === false && busy.apply === false && busy.showMessage === false && busy.resetBusy === false},
        {name: "关闭后所有识图结果均不填入不提示不重置", pass: closedPlans.every(p => p.allowed === false && p.apply === false && p.showMessage === false && p.resetBusy === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.980 主临时传送弹窗发送模式保存计划：成功后采用新模式并在切到单设备时清后台任务，失败回滚原模式；仅存活时刷新界面与提示，仅允许时重置忙碌。 */
export function lanTempSendModeSavePlan(prev: "single" | "multiple", next: "single" | "multiple", saved: boolean, closed: boolean): {mode: "single" | "multiple"; clearJobs: boolean; refreshUi: boolean; showSwitched: boolean; showError: boolean; resetBusy: boolean} {
    const live = closed !== true;
    if (saved === true) {
        return {mode: next, clearJobs: next === "single", refreshUi: live, showSwitched: live, showError: false, resetBusy: live};
    }
    return {mode: prev, clearJobs: false, refreshUi: live, showSwitched: false, showError: live, resetBusy: live};
}

/** 测试用：0.6.980 主临时传送弹窗发送模式切换保存失败回滚与防重（8 项）。 */
export function lanTempSendModeSave0980ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okMulti = lanTempSendModeSavePlan("single", "multiple", true, false);
    const okSingle = lanTempSendModeSavePlan("multiple", "single", true, false);
    const failMulti = lanTempSendModeSavePlan("single", "multiple", false, false);
    const failSingle = lanTempSendModeSavePlan("multiple", "single", false, false);
    const closedOk = lanTempSendModeSavePlan("single", "multiple", true, true);
    const closedFail = lanTempSendModeSavePlan("single", "multiple", false, true);
    const closedOkSingle = lanTempSendModeSavePlan("multiple", "single", true, true);
    const closedFailSingle = lanTempSendModeSavePlan("multiple", "single", false, true);
    const checks = [
        {name: "存活保存成功切多设备采用新模式刷新并提示且不清任务", pass: okMulti.mode === "multiple" && okMulti.clearJobs === false && okMulti.refreshUi === true && okMulti.showSwitched === true && okMulti.showError === false && okMulti.resetBusy === true},
        {name: "存活保存成功切单设备清除后台任务并刷新提示", pass: okSingle.mode === "single" && okSingle.clearJobs === true && okSingle.refreshUi === true && okSingle.showSwitched === true && okSingle.showError === false},
        {name: "存活保存失败回滚原模式不清任务不提示成功", pass: failMulti.mode === "single" && failMulti.clearJobs === false && failMulti.showSwitched === false && failMulti.refreshUi === true},
        {name: "存活保存失败提示错误并重置忙碌", pass: failMulti.showError === true && failMulti.resetBusy === true && failSingle.showError === true && failSingle.resetBusy === true},
        {name: "切单设备保存失败回滚多设备且不清后台任务", pass: failSingle.mode === "multiple" && failSingle.clearJobs === false && failSingle.showSwitched === false},
        {name: "关闭后保存成功采用新模式但不刷新不提示不重置", pass: closedOk.mode === "multiple" && closedOk.refreshUi === false && closedOk.showSwitched === false && closedOk.resetBusy === false},
        {name: "关闭后保存失败仍回滚原模式且静默", pass: closedFail.mode === "single" && closedFail.showError === false && closedFail.refreshUi === false && closedFail.resetBusy === false},
        {name: "关闭后切单设备保存结果不刷新不提示且任务按结果处理", pass: closedOkSingle.clearJobs === true && closedOkSingle.refreshUi === false && closedOkSingle.showSwitched === false && closedFailSingle.mode === "multiple" && closedFailSingle.clearJobs === false && closedFailSingle.showError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.979 主临时传送弹窗路径选择结果计划：关闭或选择进行中忽略；存活且非失败时应用选中的路径；失败仅存活提示；仅存活允许时重置忙碌。 */
export function lanTempPickPathsPlan(closed: boolean, busy: boolean, count: number, failed: boolean): {allow: boolean; applyPaths: boolean; showError: boolean; resetBusy: boolean} {
    const allow = closed !== true && busy !== true;
    return {allow, applyPaths: allow && failed !== true && count > 0, showError: allow && failed === true, resetBusy: allow};
}

/** 测试用：0.6.979 主临时传送弹窗路径选择防重、存活与异常门控（8 项）。 */
export function lanTempPickPaths0979ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const idle = lanTempPickPathsPlan(false, false, 0, false);
    const picked = lanTempPickPathsPlan(false, false, 2, false);
    const failed = lanTempPickPathsPlan(false, false, 0, true);
    const busy = lanTempPickPathsPlan(false, true, 2, false);
    const closedIdle = lanTempPickPathsPlan(true, false, 0, false);
    const closedPicked = lanTempPickPathsPlan(true, false, 3, false);
    const closedFailed = lanTempPickPathsPlan(true, false, 0, true);
    const busyFailed = lanTempPickPathsPlan(false, true, 0, true);
    const checks = [
        {name: "存活空闲无选择允许并可重置忙碌", pass: idle.allow === true && idle.resetBusy === true && idle.applyPaths === false && idle.showError === false},
        {name: "存活选择到路径时应用路径不提示错误且重置忙碌", pass: picked.allow === true && picked.applyPaths === true && picked.showError === false && picked.resetBusy === true},
        {name: "存活选择异常仅提示错误不应用路径且重置忙碌", pass: failed.allow === true && failed.applyPaths === false && failed.showError === true && failed.resetBusy === true},
        {name: "选择进行中拒绝重复且不碰忙碌状态", pass: busy.allow === false && busy.applyPaths === false && busy.showError === false && busy.resetBusy === false},
        {name: "关闭后空闲选择不应用不提示不重置", pass: closedIdle.allow === false && closedIdle.applyPaths === false && closedIdle.showError === false && closedIdle.resetBusy === false},
        {name: "关闭后迟到路径结果不写发送清单", pass: closedPicked.allow === false && closedPicked.applyPaths === false && closedPicked.resetBusy === false},
        {name: "关闭后选择异常静默", pass: closedFailed.allow === false && closedFailed.showError === false && closedFailed.resetBusy === false},
        {name: "进行中即使失败也彻底忽略", pass: busyFailed.allow === false && busyFailed.applyPaths === false && busyFailed.showError === false && busyFailed.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.978 主临时传送弹窗剪贴板粘贴结果计划：关闭后不写发送清单不提示不恢复按钮，存活时文本/图片写清单并提示，通知与错误仅提示。 */
export function lanTempPasteUiPlan(closed: boolean, outcome: "text" | "image" | "notice" | "error"): {applySelection: boolean; showMessage: boolean; resetButton: boolean} {
    const live = closed !== true;
    return {applySelection: live && (outcome === "text" || outcome === "image"), showMessage: live, resetButton: live};
}

/** 测试用：0.6.978 主临时传送弹窗剪贴板粘贴异步结果门控（8 项）。 */
export function lanTempPasteUi0978ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const textAlive = lanTempPasteUiPlan(false, "text");
    const imageAlive = lanTempPasteUiPlan(false, "image");
    const noticeAlive = lanTempPasteUiPlan(false, "notice");
    const errorAlive = lanTempPasteUiPlan(false, "error");
    const closedPlans = [lanTempPasteUiPlan(true, "text"), lanTempPasteUiPlan(true, "image"), lanTempPasteUiPlan(true, "notice"), lanTempPasteUiPlan(true, "error")];
    const checks = [
        {name: "存活粘贴文本写入清单并提示且恢复按钮", pass: textAlive.applySelection === true && textAlive.showMessage === true && textAlive.resetButton === true},
        {name: "存活粘贴图片写入清单并提示且恢复按钮", pass: imageAlive.applySelection === true && imageAlive.showMessage === true && imageAlive.resetButton === true},
        {name: "存活无内容提示不写清单且恢复按钮", pass: noticeAlive.applySelection === false && noticeAlive.showMessage === true && noticeAlive.resetButton === true},
        {name: "存活读取异常仅提示错误且恢复按钮", pass: errorAlive.applySelection === false && errorAlive.showMessage === true && errorAlive.resetButton === true},
        {name: "关闭后粘贴文本不写清单不提示不恢复", pass: closedPlans[0].applySelection === false && closedPlans[0].showMessage === false && closedPlans[0].resetButton === false},
        {name: "关闭后粘贴图片不写清单不提示不恢复", pass: closedPlans[1].applySelection === false && closedPlans[1].showMessage === false && closedPlans[1].resetButton === false},
        {name: "关闭后无内容提示与错误均静默", pass: closedPlans[2].showMessage === false && closedPlans[3].showMessage === false},
        {name: "关闭后所有结果均不改清单不提示不碰按钮", pass: closedPlans.every(p => p.applySelection === false && p.showMessage === false && p.resetButton === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.977 主临时传送弹窗接收请求动作计划：关闭或同一请求处理中时忽略，仅存活且允许时提示错误与重绘列表。 */
export function lanTempReceiveActionPlan(closed: boolean, busy: boolean, failed: boolean): {allowed: boolean; showError: boolean; renderList: boolean} {
    const allowed = closed !== true && busy !== true;
    return {allowed, showError: allowed && failed === true, renderList: allowed};
}

/** 测试用：0.6.977 接收请求动作防重与失败提示门控（8 项）。 */
export function lanTempReceiveAction0977ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okPlan = lanTempReceiveActionPlan(false, false, false);
    const failAlive = lanTempReceiveActionPlan(false, false, true);
    const failBusy = lanTempReceiveActionPlan(false, true, true);
    const okBusy = lanTempReceiveActionPlan(false, true, false);
    const failClosed = lanTempReceiveActionPlan(true, false, true);
    const okClosed = lanTempReceiveActionPlan(true, false, false);
    const failedClosedBusy = lanTempReceiveActionPlan(true, true, true);
    const checks = [
        {name: "存活空闲非失败动作允许且仅重绘列表", pass: okPlan.allowed === true && okPlan.showError === false && okPlan.renderList === true},
        {name: "存活空闲失败动作允许并提示错误与重绘", pass: failAlive.allowed === true && failAlive.showError === true && failAlive.renderList === true},
        {name: "同一请求处理中拒绝重复并静默", pass: failBusy.allowed === false && failBusy.showError === false && failBusy.renderList === false},
        {name: "处理中即使成功结果也被忽略", pass: okBusy.allowed === false && okBusy.showError === false && okBusy.renderList === false},
        {name: "关闭后失败动作不提示不重绘", pass: failClosed.allowed === false && failClosed.showError === false && failClosed.renderList === false},
        {name: "关闭后成功动作也不重绘", pass: okClosed.allowed === false && okClosed.showError === false && okClosed.renderList === false},
        {name: "关闭且处理中失败彻底静默", pass: failedClosedBusy.allowed === false && failedClosedBusy.showError === false && failedClosedBusy.renderList === false},
        {name: "所有被忽略动作均不提示不重绘", pass: [failBusy, okBusy, failClosed, okClosed, failedClosedBusy].every(p => p.allowed === false && p.showError === false && p.renderList === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanTempMessageDeferredStage = "copy-after-copy" | "open-after-accept";

/** 0.6.1011：主临时传送弹窗文本消息异步延续计划。复制完成或待确认请求接受完成后弹窗已关闭时，不再接收待确认请求、不再打开外部链接。 */
export function lanTempMessageDeferredPlan(closed: boolean, stage: LanTempMessageDeferredStage, pending: boolean): {proceed: boolean; acceptPending: boolean; openExternal: boolean} {
    const alive = closed !== true;
    if (stage === "copy-after-copy") {
        return {proceed: alive, acceptPending: alive && pending === true, openExternal: false};
    }
    if (stage === "open-after-accept") {
        return {proceed: alive, acceptPending: false, openExternal: alive};
    }
    return {proceed: false, acceptPending: false, openExternal: false};
}

/** 测试用：0.6.1011 主临时传送弹窗文本消息复制/打开在等待后按弹窗存活门控（8 项）。 */
export function lanTempMessageDeferred1011ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const copyAlivePending = lanTempMessageDeferredPlan(false, "copy-after-copy", true);
    const copyClosedPending = lanTempMessageDeferredPlan(true, "copy-after-copy", true);
    const copyAliveNormal = lanTempMessageDeferredPlan(false, "copy-after-copy", false);
    const openAlivePending = lanTempMessageDeferredPlan(false, "open-after-accept", true);
    const openClosedPending = lanTempMessageDeferredPlan(true, "open-after-accept", true);
    const openAliveNormal = lanTempMessageDeferredPlan(false, "open-after-accept", false);
    const copyClosedNormal = lanTempMessageDeferredPlan(true, "copy-after-copy", false);
    const openClosedNormal = lanTempMessageDeferredPlan(true, "open-after-accept", false);
    const unknown = lanTempMessageDeferredPlan(false, "unknown" as LanTempMessageDeferredStage, true);
    const checks = [
        {name: "文本复制完成后存活允许接收待确认请求", pass: copyAlivePending.proceed === true && copyAlivePending.acceptPending === true && copyAlivePending.openExternal === false},
        {name: "文本复制完成后弹窗关闭不再接收待确认请求", pass: copyClosedPending.proceed === false && copyClosedPending.acceptPending === false && copyClosedPending.openExternal === false},
        {name: "非待确认文本复制完成后只结束动作不接收", pass: copyAliveNormal.proceed === true && copyAliveNormal.acceptPending === false && copyAliveNormal.openExternal === false},
        {name: "外部链接待确认接受完成后存活允许打开链接", pass: openAlivePending.proceed === true && openAlivePending.openExternal === true && openAlivePending.acceptPending === false},
        {name: "外部链接待确认接受完成后弹窗关闭不打开链接", pass: openClosedPending.proceed === false && openClosedPending.openExternal === false && openClosedPending.acceptPending === false},
        {name: "外部链接无需接收确认时存活允许打开链接", pass: openAliveNormal.proceed === true && openAliveNormal.openExternal === true && openAliveNormal.acceptPending === false},
        {name: "弹窗关闭后两种延续动作均不接收也不打开", pass: copyClosedNormal.proceed === false && copyClosedNormal.acceptPending === false && copyClosedNormal.openExternal === false && openClosedNormal.proceed === false && openClosedNormal.acceptPending === false && openClosedNormal.openExternal === false},
        {name: "文本消息未知延续阶段一律拒绝", pass: unknown.proceed === false && unknown.acceptPending === false && unknown.openExternal === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1033：主临时传送弹窗「扫描互传设备」按钮异步生命周期计划。
 * 弹窗关闭后扫描启动、结果刷新/提示、失败提示与收尾恢复按钮全部静默；切换页签或中止/取消时只保留收尾恢复按钮。 */
export type LanTempScanLsStage = "start" | "result" | "error" | "finish";
export interface LanTempScanLsPlan {
    proceed: boolean;
    renderPeers: boolean;
    showResult: boolean;
    showError: boolean;
    resetButton: boolean;
}
export function lanTempScanLsLifecyclePlan(closed: boolean, stage: LanTempScanLsStage, opts?: {activeTabSend?: boolean; aborted?: boolean; canceled?: boolean}): LanTempScanLsPlan {
    const empty: LanTempScanLsPlan = {proceed: false, renderPeers: false, showResult: false, showError: false, resetButton: false};
    const live = closed !== true;
    if (stage === "start") return {...empty, proceed: live};
    if (!live) return empty;
    const onSendTab = opts?.activeTabSend !== false;
    const aborted = opts?.aborted === true;
    const canceled = opts?.canceled === true;
    if (stage === "result") {
        const ok = onSendTab && !aborted && !canceled;
        return {proceed: ok, renderPeers: ok, showResult: ok, showError: false, resetButton: false};
    }
    if (stage === "error") {
        return {proceed: false, renderPeers: false, showResult: false, showError: onSendTab && !aborted, resetButton: false};
    }
    if (stage === "finish") {
        return {proceed: true, renderPeers: false, showResult: false, showError: false, resetButton: true};
    }
    return empty;
}

/** 测试用：0.6.1033 主临时传送弹窗扫描互传设备关闭/切页/取消/中止后门控（8 项）。 */
export function lanTempScanLsLifecycle1033ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveStart = lanTempScanLsLifecyclePlan(false, "start");
    const closedStart = lanTempScanLsLifecyclePlan(true, "start");
    const aliveResult = lanTempScanLsLifecyclePlan(false, "result", {activeTabSend: true, aborted: false, canceled: false});
    const otherTabResult = lanTempScanLsLifecyclePlan(false, "result", {activeTabSend: false});
    const abortedResult = lanTempScanLsLifecyclePlan(false, "result", {activeTabSend: true, aborted: true});
    const canceledResult = lanTempScanLsLifecyclePlan(false, "result", {activeTabSend: true, canceled: true});
    const closedResult = lanTempScanLsLifecyclePlan(true, "result", {activeTabSend: true});
    const aliveError = lanTempScanLsLifecyclePlan(false, "error", {activeTabSend: true, aborted: false});
    const otherTabError = lanTempScanLsLifecyclePlan(false, "error", {activeTabSend: false});
    const abortedError = lanTempScanLsLifecyclePlan(false, "error", {activeTabSend: true, aborted: true});
    const closedError = lanTempScanLsLifecyclePlan(true, "error", {activeTabSend: true});
    const aliveFinish = lanTempScanLsLifecyclePlan(false, "finish", {activeTabSend: false, aborted: true, canceled: true});
    const closedFinish = lanTempScanLsLifecyclePlan(true, "finish");
    const unknownAlive = lanTempScanLsLifecyclePlan(false, "unknown" as LanTempScanLsStage);
    const unknownClosed = lanTempScanLsLifecyclePlan(true, "unknown" as LanTempScanLsStage);
    const quiet = (p: LanTempScanLsPlan): boolean => p.renderPeers === false && p.showResult === false && p.showError === false && p.resetButton === false;
    const checks = [
        {name: "弹窗存活时扫描互传设备按钮允许启动扫描", pass: aliveStart.proceed === true && quiet(aliveStart)},
        {name: "弹窗关闭后扫描启动被拒绝且不写界面", pass: closedStart.proceed === false && quiet(closedStart)},
        {name: "已在发送页且未取消时扫描结果允许刷新并提示", pass: aliveResult.proceed === true && aliveResult.renderPeers === true && aliveResult.showResult === true && aliveResult.showError === false && aliveResult.resetButton === false},
        {name: "切换页签、扫描已取消或中止时不写结果", pass: [otherTabResult, abortedResult, canceledResult].every(p => p.proceed === false && quiet(p))},
        {name: "弹窗关闭后扫描结果一律不写界面不提示", pass: closedResult.proceed === false && quiet(closedResult)},
        {name: "扫描失败仅弹窗存活且在发送页且未中止时提示", pass: aliveError.showError === true && aliveError.proceed === false && aliveError.renderPeers === false && aliveError.showResult === false && aliveError.resetButton === false && otherTabError.showError === false && abortedError.showError === false && closedError.showError === false},
        {name: "扫描收尾仅弹窗存活时恢复扫描按钮", pass: aliveFinish.proceed === true && aliveFinish.resetButton === true && aliveFinish.renderPeers === false && aliveFinish.showResult === false && aliveFinish.showError === false && closedFinish.proceed === false && closedFinish.resetButton === false},
        {name: "扫描互传设备未知阶段一律拒绝", pass: [unknownAlive, unknownClosed].every(p => p.proceed === false && quiet(p))},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.976 主临时传送弹窗开关设置保存门控：已关闭或该开关保存进行中时拒绝重复保存并恢复控件。 */
export function lanTempMainToggleSaveDecision(closed: boolean, busy: boolean): {allowed: boolean; resetControl: boolean} {
    const allowed = closed !== true && busy !== true;
    return {allowed, resetControl: !allowed};
}

/** 0.6.976 主临时传送弹窗开关设置保存结果应用：失败时回滚多个配置键，并仅在存活时要求刷新界面与提示错误。 */
export function lanTempMainToggleSaveApply(target: Record<string, any>, previous: Record<string, any>, keys: string[], ok: boolean, closed: boolean): {rolledBack: boolean; refreshUi: boolean; showError: boolean} {
    if (ok === true) return {rolledBack: false, refreshUi: false, showError: false};
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(previous, key)) target[key] = previous[key];
    }
    const live = closed !== true;
    return {rolledBack: true, refreshUi: live, showError: live};
}

/** 测试用：0.6.976 临时收发开关设置保存门控与失败回滚（8 项）。 */
export function lanTempMainToggleSave0976ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const idle = lanTempMainToggleSaveDecision(false, false);
    const busy = lanTempMainToggleSaveDecision(false, true);
    const closed = lanTempMainToggleSaveDecision(true, false);
    const liveTarget = {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false, other: "keep"};
    const livePrev = {lanTempAutoAccept: false, lanTempAutoAcceptFavoritesOnly: true};
    const liveOk = lanTempMainToggleSaveApply(liveTarget, livePrev, ["lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly"], true, false);
    const failTarget = {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false, other: "keep"};
    const failAction = lanTempMainToggleSaveApply(failTarget, livePrev, ["lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly"], false, false);
    const closedTarget = {lanTempAutoAccept: true, lanTempAutoAcceptFavoritesOnly: false};
    const closedAction = lanTempMainToggleSaveApply(closedTarget, livePrev, ["lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly"], false, true);
    const checks = [
        {name: "存活空闲允许开关保存", pass: idle.allowed === true && idle.resetControl === false},
        {name: "同一开关保存进行中拒绝重复并恢复控件", pass: busy.allowed === false && busy.resetControl === true},
        {name: "弹窗关闭后拒绝开关保存", pass: closed.allowed === false && closed.resetControl === true},
        {name: "保存成功不改回目标值且不触发回滚提示", pass: liveOk.rolledBack === false && liveOk.refreshUi === false && liveOk.showError === false && liveTarget.lanTempAutoAccept === true && liveTarget.lanTempAutoAcceptFavoritesOnly === false},
        {name: "保存失败回滚关联多个配置键", pass: failAction.rolledBack === true && failTarget.lanTempAutoAccept === false && failTarget.lanTempAutoAcceptFavoritesOnly === true},
        {name: "保存失败回滚不误改无关配置键", pass: failTarget.other === "keep"},
        {name: "存活时保存失败要求刷新界面并提示错误", pass: failAction.refreshUi === true && failAction.showError === true},
        {name: "关闭后保存失败仍回滚但界面静默", pass: closedAction.rolledBack === true && closedAction.refreshUi === false && closedAction.showError === false && closedTarget.lanTempAutoAccept === false && closedTarget.lanTempAutoAcceptFavoritesOnly === true},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.975 主临时传送弹窗发送完成UI动作：关闭后静默，仅存活时按成功/取消/失败写回界面与提示。 */
export function lanTempSendCompletionUiAction(closed: boolean, outcome: "ok" | "aborted" | "error"): {applyUi: boolean; showSuccess: boolean; showFailure: boolean; focusPin: boolean; renderProgress: boolean} {
    const live = closed !== true;
    const ok = live && outcome === "ok";
    const failed = live && outcome === "error";
    return {applyUi: live, showSuccess: ok, showFailure: failed, focusPin: failed, renderProgress: live};
}

/** 测试用：0.6.975 临时发送完成提示与进度写回门控（8 项）。 */
export function lanTempSendCompletion0975ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okAlive = lanTempSendCompletionUiAction(false, "ok");
    const abortAlive = lanTempSendCompletionUiAction(false, "aborted");
    const errAlive = lanTempSendCompletionUiAction(false, "error");
    const okClosed = lanTempSendCompletionUiAction(true, "ok");
    const abortClosed = lanTempSendCompletionUiAction(true, "aborted");
    const errClosed = lanTempSendCompletionUiAction(true, "error");
    const checks = [
        {name: "存活发送成功允许UI写回", pass: okAlive.applyUi === true && okAlive.renderProgress === true},
        {name: "存活发送成功仅提示成功且不聚焦PIN", pass: okAlive.showSuccess === true && okAlive.showFailure === false && okAlive.focusPin === false},
        {name: "存活发送取消允许写回进度但不提示成功失败", pass: abortAlive.applyUi === true && abortAlive.renderProgress === true && abortAlive.showSuccess === false && abortAlive.showFailure === false},
        {name: "存活发送失败提示失败并聚焦PIN", pass: errAlive.showFailure === true && errAlive.focusPin === true && errAlive.showSuccess === false},
        {name: "关闭后发送成功静默且不写进度", pass: okClosed.applyUi === false && okClosed.showSuccess === false && okClosed.renderProgress === false},
        {name: "关闭后发送取消静默且不写进度", pass: abortClosed.applyUi === false && abortClosed.renderProgress === false},
        {name: "关闭后发送失败不提示不聚焦PIN", pass: errClosed.showFailure === false && errClosed.focusPin === false && errClosed.renderProgress === false},
        {name: "关闭后所有结果均不再写回界面", pass: [okClosed, abortClosed, errClosed].every(a => a.applyUi === false && a.showSuccess === false && a.showFailure === false && a.focusPin === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.974 主临时传送弹窗设置保存门控：弹窗未关闭且当前无保存动作时才允许触发。 */
export function lanTempMainSettingSaveGate(closed: boolean, busy: boolean): boolean {
    return lanTempMainAsyncUiApplies(closed) && busy !== true;
}

/** 0.6.974 主临时传送弹窗设置保存收尾：失败时回滚内存配置，仅未关闭时恢复按钮并提示结果。 */
export function lanTempMainSettingSaveResult(closed: boolean, ok: boolean): {resetBusy: boolean; showSuccess: boolean; showError: boolean; rollback: boolean} {
    const live = lanTempMainAsyncUiApplies(closed);
    return {resetBusy: live, showSuccess: live && ok === true, showError: live && ok !== true, rollback: ok !== true};
}

/** 测试用：0.6.974 主临时传送弹窗设置保存防重与失败回滚（8 项）。 */
export function lanTempMainSettingSave0974ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okAlive = lanTempMainSettingSaveResult(false, true);
    const failAlive = lanTempMainSettingSaveResult(false, false);
    const okClosed = lanTempMainSettingSaveResult(true, true);
    const failClosed = lanTempMainSettingSaveResult(true, false);
    const checks = [
        {name: "主弹窗存活且空闲时允许设置保存", pass: lanTempMainSettingSaveGate(false, false) === true},
        {name: "设置保存进行中拒绝重复触发", pass: lanTempMainSettingSaveGate(false, true) === false},
        {name: "主弹窗关闭后拒绝设置保存", pass: lanTempMainSettingSaveGate(true, false) === false},
        {name: "存活保存成功恢复按钮并提示成功且不回滚", pass: okAlive.resetBusy === true && okAlive.showSuccess === true && okAlive.showError === false && okAlive.rollback === false},
        {name: "存活保存失败恢复按钮并提示错误且回滚", pass: failAlive.resetBusy === true && failAlive.showError === true && failAlive.showSuccess === false && failAlive.rollback === true},
        {name: "关闭后保存失败不提示但仍回滚配置", pass: failClosed.resetBusy === false && failClosed.showError === false && failClosed.rollback === true},
        {name: "关闭后保存成功静默且不回滚", pass: okClosed.resetBusy === false && okClosed.showSuccess === false && okClosed.showError === false && okClosed.rollback === false},
        {name: "关闭且保存中仍拒绝触发", pass: lanTempMainSettingSaveGate(true, true) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.973 主临时传送弹窗打开类按钮门控：弹窗未关闭且当前无打开动作时才允许触发。 */
export function lanTempMainOpenActionGate(closed: boolean, busy: boolean): boolean {
    return lanTempMainAsyncUiApplies(closed) && busy !== true;
}

/** 0.6.973 主临时传送弹窗打开动作收尾：仅未关闭时恢复按钮可用并提示异常。 */
export function lanTempMainOpenActionFailure(closed: boolean): {resetBusy: boolean; showError: boolean} {
    const live = lanTempMainAsyncUiApplies(closed);
    return {resetBusy: live, showError: live};
}

/** 测试用：0.6.973 主临时传送弹窗打开类按钮防重与异常兜底（8 项）。 */
export function lanTempMainOpenAction0973ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const failAlive = lanTempMainOpenActionFailure(false);
    const failClosed = lanTempMainOpenActionFailure(true);
    const checks = [
        {name: "主弹窗存活且空闲时允许打开动作", pass: lanTempMainOpenActionGate(false, false) === true},
        {name: "主弹窗打开动作进行中拒绝重复触发", pass: lanTempMainOpenActionGate(false, true) === false},
        {name: "主弹窗关闭后拒绝打开动作", pass: lanTempMainOpenActionGate(true, false) === false},
        {name: "主弹窗关闭且动作进行中仍拒绝触发", pass: lanTempMainOpenActionGate(true, true) === false},
        {name: "主弹窗存活时异常恢复按钮可用", pass: failAlive.resetBusy === true},
        {name: "主弹窗存活时异常显示错误提示", pass: failAlive.showError === true},
        {name: "主弹窗关闭后异常不恢复按钮也不提示", pass: failClosed.resetBusy === false && failClosed.showError === false},
        {name: "异常恢复后可再次触发且关闭后仍拒绝", pass: lanTempMainOpenActionGate(false, false) === true && lanTempMainOpenActionGate(true, false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.972 临时收发辅助弹窗异步按钮门控：弹窗存活且当前无动作时才允许触发。 */
export function lanTempDialogAsyncGate(busy: boolean, alive: boolean): boolean {
    return busy !== true && alive === true;
}

/** 0.6.972 临时收发辅助弹窗异步异常处理：仅存活时恢复按钮并显示错误提示。 */
export function lanTempDialogAsyncFailure(alive: boolean): {resetBusy: boolean; showError: boolean} {
    const live = alive === true;
    return {resetBusy: live, showError: live};
}

/** 测试用：0.6.972 临时收发辅助弹窗异步按钮防重与异常兜底（8 项）。 */
export function lanTempDialogAsyncAction0972ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const failAlive = lanTempDialogAsyncFailure(true);
    const failClosed = lanTempDialogAsyncFailure(false);
    const checks = [
        {name: "空闲且存活时允许辅助弹窗异步动作", pass: lanTempDialogAsyncGate(false, true) === true},
        {name: "动作进行中拒绝辅助弹窗重复触发", pass: lanTempDialogAsyncGate(true, true) === false},
        {name: "弹窗关闭后拒绝辅助弹窗异步动作", pass: lanTempDialogAsyncGate(false, false) === false},
        {name: "动作进行中且已关闭仍拒绝触发", pass: lanTempDialogAsyncGate(true, false) === false},
        {name: "存活时异常可恢复按钮可用", pass: failAlive.resetBusy === true},
        {name: "存活时异常显示错误提示", pass: failAlive.showError === true},
        {name: "关闭后异常不恢复按钮也不提示", pass: failClosed.resetBusy === false && failClosed.showError === false},
        {name: "异常恢复后可再次触发且关闭后仍拒绝", pass: lanTempDialogAsyncGate(false, true) === true && lanTempDialogAsyncGate(false, false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.971 自动打开提示销毁动作：首次销毁才执行底层销毁，仅当前提示弹窗才释放全局状态与倒计时。 */
export function lanTempOpenFileDestroyAction(closed: boolean, activeModal: unknown, modal: unknown, hasTimer: boolean, remaining: number): {destroy: boolean; release: boolean; clearTimer: boolean; remaining: number} {
    const keep = Math.max(0, Number(remaining) || 0);
    if (closed === true) return {destroy: false, release: false, clearTimer: false, remaining: keep};
    const plan = lanTempOpenFileClosePlan(activeModal, modal, hasTimer, keep);
    return {destroy: true, release: plan.release, clearTimer: plan.clearTimer, remaining: plan.remaining};
}

/** 0.6.971 自动打开提示按钮异步动作门控：同一时刻只允许一个动作，且弹窗仍为当前提示。 */
export function lanTempOpenFileActionGate(busy: boolean, activeModal: unknown, modal: unknown): boolean {
    return busy !== true && lanTempOpenFileResultApplies(activeModal, modal);
}

/** 测试用：0.6.971 打开文件提示销毁幂等与按钮异步动作门控（8 项）。 */
export function lanTempOpenFileLifecycle0971ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal: any = {tag: "modal"};
    const other: any = {tag: "other"};
    const first = lanTempOpenFileDestroyAction(false, modal, modal, true, 5);
    const again = lanTempOpenFileDestroyAction(true, null, modal, true, 4);
    const stale = lanTempOpenFileDestroyAction(false, other, modal, true, 3);
    const noTimer = lanTempOpenFileDestroyAction(false, modal, modal, false, 2);
    const checks = [
        {name: "首次销毁当前提示允许执行底层销毁", pass: first.destroy === true},
        {name: "首次销毁当前提示释放状态并清理倒计时", pass: first.release === true && first.clearTimer === true && first.remaining === 0},
        {name: "重复销毁被拒绝且不改剩余时间", pass: again.destroy === false && again.release === false && again.remaining === 4},
        {name: "被替换提示销毁时不释放新提示状态", pass: stale.destroy === true && stale.release === false && stale.clearTimer === false && stale.remaining === 3},
        {name: "当前提示无倒计时销毁仍释放状态", pass: noTimer.destroy === true && noTimer.release === true && noTimer.clearTimer === false && noTimer.remaining === 0},
        {name: "按钮空闲且弹窗为当前提示时允许动作", pass: lanTempOpenFileActionGate(false, modal, modal) === true},
        {name: "按钮动作进行中拒绝重复触发", pass: lanTempOpenFileActionGate(true, modal, modal) === false},
        {name: "弹窗已替换或关闭后拒绝按钮动作", pass: lanTempOpenFileActionGate(false, other, modal) === false && lanTempOpenFileActionGate(false, null, modal) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.935 自检：打开文件提示销毁/替换时清理倒计时与活动状态，并忽略迟到的打开/定位结果。 */
export function lanTempOpenFileLifecycle0935ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    try {
        const modal: any = {tag: "modal"};
        const other: any = {tag: "other"};
        const activeTimer = lanTempOpenFileClosePlan(modal, modal, true, 5);
        add("active_with_timer_releases_and_clears", activeTimer.release === true && activeTimer.clearTimer === true && activeTimer.remaining === 0, activeTimer);
        const activeNoTimer = lanTempOpenFileClosePlan(modal, modal, false, 3);
        add("active_without_timer_still_releases", activeNoTimer.release === true && activeNoTimer.clearTimer === false && activeNoTimer.remaining === 0, activeNoTimer);
        const stale = lanTempOpenFileClosePlan(other, modal, true, 4);
        add("stale_dialog_does_not_touch_active_state", stale.release === false && stale.clearTimer === false && stale.remaining === 4, stale);
        const none = lanTempOpenFileClosePlan(null, modal, true, 4);
        add("missing_active_does_not_release", none.release === false && none.clearTimer === false && none.remaining === 4, none);
        const noModal = lanTempOpenFileClosePlan(modal, null, true, 2);
        add("missing_modal_does_not_release", noModal.release === false && noModal.clearTimer === false && noModal.remaining === 2, noModal);
        add("late_open_result_ignored_after_close", lanTempOpenFileResultApplies(null, modal) === false);
        add("late_folder_result_ignored_after_replacement", lanTempOpenFileResultApplies(other, modal) === false);
        add("current_dialog_accepts_async_result", lanTempOpenFileResultApplies(modal, modal) === true);
    } catch (e: any) {
        add("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.every(c => c.pass), checks};
}

let activeOpenFileDialog: Dialog | null = null;
let activeOpenFileTimer: number | undefined;
let activeOpenFileRemaining = 0;
let activeOpenFileTotal = 5;

function closeActiveOpenFileDialog(): void {
    if (activeOpenFileTimer !== undefined) {
        window.clearInterval(activeOpenFileTimer);
        activeOpenFileTimer = undefined;
    }
    const prev = activeOpenFileDialog;
    activeOpenFileDialog = null;
    activeOpenFileRemaining = 0;
    try { prev?.destroy(); } catch { /* 忽略 */ }
    try { (prev as any)?.element?.remove?.(); } catch { /* 忽略 */ }
}

/**
 * 自动接收完成后的「打开文件」提示弹窗（参考 LocalSend OpenFileDialog）：
 * - 展示刚接收的文件名/路径，提供「打开文件」「打开所在文件夹」（桌面端）或「查看保存路径」（移动端）；
 * - 关闭按钮显示 5 秒倒计时，倒计时结束自动关闭；
 * - 桌面端打开失败时转入「无法打开文件」弹窗（0.6.668），仍可复制路径/定位文件夹/从历史移除。
 */
export function openLanTempOpenFileDialog(data: LanTempAutoOpenPromptData, opts: LanTempOpenFileDialogOptions = {}): Dialog | null {
    if (!data || !data.path) return null;
    closeActiveOpenFileDialog();
    const mobile = isMobileFrontend();
    const targetPath = String(data.path);
    const fileName = String(data.fileName || targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath);
    const fileSize = Math.max(0, Number(data.fileSize) || 0);
    const total = Math.max(1, Math.floor(Number(opts.countdownSec) || 5));
    activeOpenFileTotal = total;
    activeOpenFileRemaining = total;
    let destroyCleanup: (() => void) | null = null;
    const modal = new Dialog({
        title: "打开文件",
        width: "560px",
        height: "360px",
        destroyCallback: () => { try { destroyCleanup?.(); } catch { /* 忽略 */ } },
        content: `<div class="b3-dialog__content syfe-lanopen" data-lan-open-file-dialog="1" data-open-file-id="${esc(String(data.transferId || ""))}" data-open-file-path="${esc(targetPath)}" data-open-file-name="${esc(fileName)}" data-open-file-size="${fileSize}" data-open-file-total="${total}" data-open-file-remaining="${total}" data-open-file-mobile="${mobile ? "1" : "0"}">
            <div class="syfe-lanopen__hint">是否打开刚接收的文件？</div>
            <div class="syfe-lanopen__list">
                <div class="syfe-lanopen__row">
                    <div class="syfe-lanopen__label">文件名</div>
                    <div class="syfe-lanopen__value" data-open-file-value="name">${esc(fileName)}</div>
                </div>
                <div class="syfe-lanopen__row">
                    <div class="syfe-lanopen__label">文件大小</div>
                    <div class="syfe-lanopen__value" data-open-file-value="size">${esc(fileSize > 0 ? fmtSize(fileSize) : "（未知）")}</div>
                </div>
                <div class="syfe-lanopen__row">
                    <div class="syfe-lanopen__label">保存路径</div>
                    <div class="syfe-lanopen__value syfe-lanopen__value--path" data-open-file-value="path">${esc(targetPath)}</div>
                </div>
            </div>
            <div class="syfe-lanopen__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanopen-open">${mobile ? "查看保存路径" : "打开文件"}</button>
                ${mobile ? "" : `<button class="b3-button b3-button--outline" id="syfe-lanopen-folder">打开所在文件夹</button>`}
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lanopen-close">关闭 (${total})</button>
            </div>
        </div>`,
    });
    const stopOpenFilePrompt = (): void => {
        const plan = lanTempOpenFileClosePlan(activeOpenFileDialog, modal, activeOpenFileTimer !== undefined, activeOpenFileRemaining);
        if (!plan.release) return;
        activeOpenFileDialog = null;
        activeOpenFileRemaining = plan.remaining;
        if (plan.clearTimer && activeOpenFileTimer !== undefined) {
            window.clearInterval(activeOpenFileTimer);
            activeOpenFileTimer = undefined;
        }
    };
    destroyCleanup = stopOpenFilePrompt;
    activeOpenFileDialog = modal;
    let openFileClosed = false;
    let actionBusy = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempOpenFileDestroyAction(openFileClosed, activeOpenFileDialog, modal, activeOpenFileTimer !== undefined, activeOpenFileRemaining);
        if (!action.destroy) return;
        openFileClosed = true;
        stopOpenFilePrompt();
        originalDestroy();
    };
    const refreshHistory = (): void => {
        try { opts.onHistoryChanged?.(); } catch { /* 忽略 */ }
        try {
            window.dispatchEvent(new CustomEvent("syfe:lan-temp-changed", {detail: {id: String(data.transferId || ""), kind: "history"}}));
        } catch { /* 忽略 */ }
    };
    const close = (): void => {
        if (!lanTempOpenFileResultApplies(activeOpenFileDialog, modal)) return;
        closeActiveOpenFileDialog();
    };
    const paintCountdown = (): void => {
        const root = modal.element?.querySelector("[data-lan-open-file-dialog]") as HTMLElement | null;
        if (root) root.dataset.openFileRemaining = String(activeOpenFileRemaining);
        const btn = modal.element?.querySelector("#syfe-lanopen-close") as HTMLElement | null;
        if (btn) btn.textContent = `关闭 (${activeOpenFileRemaining})`;
    };
    activeOpenFileTimer = window.setInterval(() => {
        if (activeOpenFileDialog !== modal) return;
        if (activeOpenFileRemaining > 1) {
            activeOpenFileRemaining -= 1;
            paintCountdown();
        } else {
            close();
        }
    }, 1000);
    modal.element.querySelector("#syfe-lanopen-close")?.addEventListener("click", close);
    modal.element.querySelector("#syfe-lanopen-open")?.addEventListener("click", async () => {
        if (!lanTempOpenFileActionGate(actionBusy, activeOpenFileDialog, modal)) return;
        if (mobile) {
            showMessage(`移动端保存路径：${targetPath}`, 3500, "info");
            return;
        }
        actionBusy = true;
        let result: Awaited<ReturnType<typeof openLanTempReceiveFolderResult>>;
        try {
            result = await openLanTempReceiveFolderResult(targetPath, true);
        } catch (e) {
            if (!lanTempOpenFileResultApplies(activeOpenFileDialog, modal)) return;
            actionBusy = false;
            showMessage(`打开文件失败：${(e as Error)?.message || e}`, 3500, "error");
            return;
        }
        if (!lanTempOpenFileResultApplies(activeOpenFileDialog, modal)) return;
        if (result.ok) {
            close();
            showMessage(`已打开文件：${fileName}`, 2400, "info");
            return;
        }
        close();
        openLanTempCannotOpenFileDialog(targetPath, result.error, {
            missing: result.missing,
            entry: data.historyEntry,
            plugin: opts.plugin,
            onHistoryChanged: refreshHistory,
        });
    });
    modal.element.querySelector("#syfe-lanopen-folder")?.addEventListener("click", async () => {
        if (!lanTempOpenFileActionGate(actionBusy, activeOpenFileDialog, modal)) return;
        if (mobile) return;
        actionBusy = true;
        let result: Awaited<ReturnType<typeof openLanTempReceiveFolderResult>>;
        try {
            result = await openLanTempReceiveFolderResult(targetPath, false);
        } catch (e) {
            if (!lanTempOpenFileResultApplies(activeOpenFileDialog, modal)) return;
            actionBusy = false;
            showMessage(`无法打开所在文件夹：${(e as Error)?.message || e}`, 3500, "error");
            return;
        }
        if (!lanTempOpenFileResultApplies(activeOpenFileDialog, modal)) return;
        if (!result.ok) {
            actionBusy = false;
            showMessage(`无法打开所在文件夹：${result.error}`, 3500, "error");
            return;
        }
        close();
        showMessage(`已打开所在文件夹：${fileName}`, 2400, "info");
    });
    return modal;
}

export function readLanTempOpenFileDialogSnapshot(): {open: boolean; id?: string; fileName?: string; path?: string; remaining?: number; total?: number; mobile?: boolean; openLabel?: string; canRemoveOnError?: boolean} {
    const root = activeOpenFileDialog?.element?.querySelector("[data-lan-open-file-dialog]") as HTMLElement | null;
    if (!activeOpenFileDialog || !root || !root.isConnected || !root.closest(".b3-dialog--open")) return {open: false};
    return {
        open: true,
        id: String(root.dataset.openFileId || ""),
        fileName: String(root.dataset.openFileName || ""),
        path: String(root.dataset.openFilePath || ""),
        remaining: Number(root.dataset.openFileRemaining || 0),
        total: Number(root.dataset.openFileTotal || 0),
        mobile: root.dataset.openFileMobile === "1",
        openLabel: String(root.querySelector("#syfe-lanopen-open")?.textContent || ""),
    };
}

let autoOpenPromptListenerPlugin: any = null;
let autoOpenPromptListenerHandler: ((ev: Event) => void) | null = null;
const autoOpenPromptSeenTransferIds = new Set<string>();

function onLanTempAutoOpenCompleted(ev: Event): void {
    const detail = (ev as CustomEvent)?.detail as any;
    if (!detail || detail.kind !== "completed" || !detail.id) return;
    const view = getLanTempTransfer(String(detail.id));
    if (!view) return;
    const key = String(view.id || "");
    if (!key || autoOpenPromptSeenTransferIds.has(key)) return;
    const data = resolveLanTempAutoOpenPrompt(view, autoOpenPromptListenerPlugin);
    if (!data) return;
    autoOpenPromptSeenTransferIds.add(key);
    const opened = openLanTempOpenFileDialog(data, {plugin: autoOpenPromptListenerPlugin});
    if (!opened) autoOpenPromptSeenTransferIds.delete(key);
}

/** 安装自动接收完成监听（参考 LocalSend receive_controller 在快速保存完成后立即弹出 OpenFileDialog）。 */
export function installLanTempAutoOpenPromptListener(plugin: any): void {
    if (autoOpenPromptListenerHandler) return;
    autoOpenPromptListenerPlugin = plugin;
    autoOpenPromptListenerHandler = onLanTempAutoOpenCompleted;
    window.addEventListener("syfe:lan-temp-changed", autoOpenPromptListenerHandler);
}

/** 卸载自动接收完成监听并关闭未关闭的倒计时弹窗（插件卸载/重载时调用）。 */
export function disposeLanTempAutoOpenPromptListener(): void {
    if (autoOpenPromptListenerHandler) {
        window.removeEventListener("syfe:lan-temp-changed", autoOpenPromptListenerHandler);
    }
    autoOpenPromptListenerHandler = null;
    autoOpenPromptListenerPlugin = null;
    autoOpenPromptSeenTransferIds.clear();
    closeActiveOpenFileDialog();
}

export type LanTempNoticeKind = "quickSave" | "quickSaveFavorites" | "encryptionDisabled" | "sendMode";

let activeTempNoticeDialog: Dialog | null = null;
let activeTempNoticeKind = "";

/**
 * 风险/状态提示弹窗（参考 LocalSend QuickSaveNotice / QuickSaveFromFavoritesNotice / EncryptionDisabledNotice）：
 * 开启自动接收或关闭 HTTPS 加密后告知当前暴露面，只有一个「关闭」按钮，不阻断已保存的配置。
 */
export function openLanTempNoticeDialog(kind: LanTempNoticeKind, opts?: {pinSet?: boolean}): Dialog | null {
    closeLanTempNoticeDialog();
    let title = "";
    let content = "";
    if (kind === "quickSave") {
        title = "已开启自动接收";
        content = "自动接受所有文件传输请求。请注意，这会让此网络中的所有人都可以向你发送文件。"
            + (opts?.pinSet ? "当前已设置接收 PIN，发送方仍需填写正确 PIN。" : "建议设置接收 PIN，避免同网段陌生设备直接投递文件。");
    } else if (kind === "quickSaveFavorites") {
        title = "已开启仅自动接收收藏设备";
        content = "当前会自动接受收藏列表中设备的文件请求。其他设备发来的文件请求仍需手动确认。";
    } else if (kind === "encryptionDisabled") {
        title = "加密已关闭";
        content = "正在通过未加密的 HTTP 协议与开启第三方局域网互传兼容的设备通信。要使用 HTTPS 双向加密，请在设置中重新开启「第三方局域网互传 HTTPS（mTLS）」。";
    } else {
        title = "发送模式说明";
        content = "单设备发送（1:1）：一次只发送给一台设备，发送期间窗口锁定，关闭窗口会取消当前发送。"
            + "多设备发送（1:n）：点击设备或「发送」会创建后台发送任务，可连续向多台设备并行发送；关闭窗口后任务继续运行，重新打开窗口可查看进度、取消或移除已结束任务。"
            + "链接分享（1:n）：把已选文件通过网页共享下载提供给同一局域网设备自行拉取，需要桌面端开启临时接收与第三方互传兼容，关闭窗口即停止共享。";
    }
    const modal = new Dialog({
        title,
        width: "460px",
        height: kind === "sendMode" ? "330px" : "240px",
        content: `<div class="b3-dialog__content syfe-lanqsave" data-lan-temp-notice-dialog="${esc(kind)}" data-notice-title="${esc(title)}" data-notice-content="${esc(content)}">
            <div class="syfe-lanqsave__content">${esc(content)}</div>
            <div class="syfe-lanqsave__actions">
                <button class="b3-button b3-button--text" data-notice-close="1" id="syfe-lanqsave-close">关闭</button>
            </div>
        </div>`,
    });
    activeTempNoticeDialog = modal;
    activeTempNoticeKind = kind;
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanTempSimpleDialogDestroyPlan(activeTempNoticeDialog, activeTempNoticeKind, modal, kind);
        if (plan.clearActive) activeTempNoticeDialog = null;
        if (plan.clearKind) activeTempNoticeKind = "";
    };
    let noticeClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(noticeClosed);
        if (!action.cleanup) return;
        noticeClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    modal.element.querySelector("#syfe-lanqsave-close")?.addEventListener("click", () => {
        try { modal.destroy(); } catch { /* 忽略 */ }
    });
    return modal;
}

export function closeLanTempNoticeDialog(kind?: LanTempNoticeKind): void {
    if (!activeTempNoticeDialog) return;
    if (kind && activeTempNoticeKind !== kind) return;
    const prev = activeTempNoticeDialog;
    activeTempNoticeDialog = null;
    activeTempNoticeKind = "";
    try { prev.destroy(); } catch { /* 忽略 */ }
}

export function readLanTempNoticeDialogSnapshot(): {open: boolean; kind?: string; title?: string; content?: string; button?: string} {
    const root = document.querySelector("[data-lan-temp-notice-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    return {
        open: true,
        kind: String(root.dataset.lanTempNoticeDialog || ""),
        title: String(root.dataset.noticeTitle || root.querySelector(".syfe-lanqsave__title")?.textContent || ""),
        content: String(root.dataset.noticeContent || root.querySelector(".syfe-lanqsave__content")?.textContent || ""),
        button: String(root.querySelector("[data-notice-close]")?.textContent || "").trim(),
    };
}

export type LanTempConfirmKind = "historyClear" | "cancelSend" | "cancelReceive" | "externalUri" | "favoriteRemove";

let activeTempConfirmDialog: Dialog | null = null;
let activeTempConfirmKind = "";

/**
 * 二次确认弹窗（参考 LocalSend HistoryClearDialog / CancelSessionDialog）：
 * 清空接收历史、取消正在进行的发送/接收前确认，取消按钮不做任何操作。
 */
export function openLanTempConfirmDialog(
    kind: LanTempConfirmKind,
    opts: {title: string; content: string; confirmText: string; cancelText: string},
    onConfirm: () => void,
): Dialog | null {
    closeLanTempConfirmDialog();
    const modal = new Dialog({
        title: opts.title,
        width: "440px",
        height: "240px",
        content: `<div class="b3-dialog__content syfe-lantempconfirm" data-lan-temp-confirm-dialog="${esc(kind)}" data-confirm-title="${esc(opts.title)}" data-confirm-content="${esc(opts.content)}" data-confirm-ok-text="${esc(opts.confirmText)}" data-confirm-cancel-text="${esc(opts.cancelText)}">
            <div class="syfe-lantempconfirm__content">${esc(opts.content)}</div>
            <div class="syfe-lantempconfirm__actions">
                <button class="b3-button b3-button--outline" data-confirm-cancel="1" id="syfe-lantempconfirm-cancel">${esc(opts.cancelText)}</button>
                <button class="b3-button b3-button--text" data-confirm-ok="1" id="syfe-lantempconfirm-ok">${esc(opts.confirmText)}</button>
            </div>
        </div>`,
    });
    activeTempConfirmDialog = modal;
    activeTempConfirmKind = kind;
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanTempSimpleDialogDestroyPlan(activeTempConfirmDialog, activeTempConfirmKind, modal, kind);
        if (plan.clearActive) activeTempConfirmDialog = null;
        if (plan.clearKind) activeTempConfirmKind = "";
    };
    let confirmClosed = false;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(confirmClosed);
        if (!action.cleanup) return;
        confirmClosed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    const close = (): void => {
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    modal.element.querySelector("#syfe-lantempconfirm-cancel")?.addEventListener("click", close);
    modal.element.querySelector("#syfe-lantempconfirm-ok")?.addEventListener("click", () => {
        close();
        try { onConfirm(); } catch (e) {
            showMessage(`操作失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    });
    return modal;
}

export function closeLanTempConfirmDialog(kind?: LanTempConfirmKind): void {
    if (!activeTempConfirmDialog) return;
    if (kind && activeTempConfirmKind !== kind) return;
    const prev = activeTempConfirmDialog;
    activeTempConfirmDialog = null;
    activeTempConfirmKind = "";
    try { prev.destroy(); } catch { /* 忽略 */ }
}

export function readLanTempConfirmDialogSnapshot(): {open: boolean; kind?: string; title?: string; content?: string; confirmText?: string; cancelText?: string} {
    const root = activeTempConfirmDialog?.element?.querySelector("[data-lan-temp-confirm-dialog]") as HTMLElement | null;
    if (!activeTempConfirmDialog || !root || !root.isConnected || !root.closest(".b3-dialog--open")) return {open: false};
    return {
        open: true,
        kind: String(root.dataset.lanTempConfirmDialog || ""),
        title: String(root.dataset.confirmTitle || ""),
        content: String(root.dataset.confirmContent || ""),
        confirmText: String(root.dataset.confirmOkText || ""),
        cancelText: String(root.dataset.confirmCancelText || ""),
    };
}

function lanTempLinkButtonLabel(info: LanTempMessageLinkInfo | null): string {
    return info && !info.isWeb ? "打开外部链接" : "打开链接";
}

function lanTempLinkButtonTitle(info: LanTempMessageLinkInfo | null): string {
    if (!info) return "";
    return info.isWeb ? "在浏览器打开该链接" : `外部协议 ${info.scheme}:，点击后需确认再交由系统打开`;
}

/**
 * 消息链接打开（参考 LocalSend 1.15.4 任意 URI 视为链接）：
 * http/https 直接交浏览器打开；外部协议先弹二次确认，确认后才调用 onOpen，取消不做任何操作。
 */
function openLanTempMessageLinkUrl(raw: string, onOpen: (info: LanTempMessageLinkInfo) => void): boolean {
    const info = parseLanTempMessageLink(raw);
    if (!info) {
        showMessage("该消息不是可打开的链接", 2500, "info");
        return false;
    }
    if (info.isWeb) {
        onOpen(info);
        return true;
    }
    openLanTempConfirmDialog("externalUri", {
        title: "打开外部链接",
        content: `该消息使用外部协议「${info.scheme}:」，确认后将交由系统打开：\n${info.url}`,
        confirmText: "确认打开",
        cancelText: "取消",
    }, () => onOpen(info));
    return true;
}

let activeTempDestDialog: Dialog | null = null;
let activeTempFileNameDialog: Dialog | null = null;

/** 0.6.942：更改接收目录弹窗异步解析仅在票据最新且弹窗存活时写回。 */
export function lanTempDestAsyncApplies(ticket: number, latestTicket: number, alive: boolean): boolean {
    return Number.isInteger(ticket) && Number.isInteger(latestTicket) && ticket === latestTicket && alive === true;
}

/** 0.6.942：更改接收目录弹窗销毁时作废在途异步并释放活动弹窗引用。 */
export function lanTempDestDialogDestroyPlan(activeDialog: unknown, modal: unknown): {invalidateAsync: boolean; clearActive: boolean} {
    return {
        invalidateAsync: true,
        clearActive: !!modal && activeDialog === modal,
    };
}

/** 0.6.942：按保存结果与弹窗存活状态决定关闭弹窗、通知父面板、提示成功或展示错误。 */
export function lanTempDestSaveResultAction(alive: boolean, ok: boolean): {close: boolean; notifySaved: boolean; showSuccess: boolean; showErr: boolean} {
    const succeeded = ok === true;
    const live = alive === true;
    return {
        close: live && succeeded,
        notifySaved: succeeded,
        showSuccess: live && succeeded,
        showErr: live && !succeeded,
    };
}

/** 测试用：0.6.942 更改接收目录弹窗销毁清理、默认目录异步票据与保存结果门控（8 项）。 */
export function lanTempDestDialogLifecycle0942ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const pActive = lanTempDestDialogDestroyPlan(modal, modal);
    const pOther = lanTempDestDialogDestroyPlan(other, modal);
    const pNull = lanTempDestDialogDestroyPlan(null, modal);
    const okAlive = lanTempDestSaveResultAction(true, true);
    const okClosed = lanTempDestSaveResultAction(false, true);
    const failAlive = lanTempDestSaveResultAction(true, false);
    const failClosed = lanTempDestSaveResultAction(false, false);
    const checks = [
        {name: "当前票据且弹窗存活应写回", pass: lanTempDestAsyncApplies(2, 2, true) === true},
        {name: "过期票据不得写回", pass: lanTempDestAsyncApplies(1, 2, true) === false},
        {name: "弹窗销毁后不得写回", pass: lanTempDestAsyncApplies(2, 2, false) === false},
        {name: "非法票据不得写回", pass: lanTempDestAsyncApplies(NaN, NaN, true) === false && lanTempDestAsyncApplies(1.5, 1.5, true) === false},
        {name: "当前弹窗销毁计划释放活动引用并作废异步", pass: pActive.invalidateAsync === true && pActive.clearActive === true},
        {name: "新弹窗已接管时不清活动引用但仍作废异步", pass: pOther.invalidateAsync === true && pOther.clearActive === false},
        {name: "无活动引用时不清理", pass: pNull.invalidateAsync === true && pNull.clearActive === false},
        {name: "保存结果存活时关窗通知提示且关闭后仅通知父面板", pass: okAlive.close && okAlive.notifySaved && okAlive.showSuccess && !okAlive.showErr && !okClosed.close && okClosed.notifySaved && !okClosed.showSuccess && !okClosed.showErr && failAlive.showErr && !failAlive.close && !failAlive.notifySaved && !failClosed.showErr && !failClosed.close && !failClosed.notifySaved},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/**
 * 单次接收目标目录更改弹窗（参考 LocalSend ReceiveOptionsPage destination 编辑）。
 * 只更改当前待确认请求的保存目录，不修改全局设置；留空恢复默认目录。
 */
export function openLanTempDestinationDialog(
    plugin: Plugin & {config: any},
    transfer: LanTempTransferView,
    onSaved?: (view: LanTempTransferView) => void,
): Dialog | null {
    if (!transfer || transfer.status !== "pending") {
        showMessage("只有待确认请求可以更改接收目录", 2500, "info");
        return null;
    }
    if (activeTempDestDialog) {
        try { activeTempDestDialog.destroy(); } catch { /* 忽略 */ }
        activeTempDestDialog = null;
    }
    const mobile = isMobileFrontend();
    const initialDir = String(transfer.savedDir || transfer.destDir || "").trim();
    // 0.6.707：没有已保存/已指定目录时，先用解析中占位异步求默认目录，避免打开弹窗时同步 realpath 阻塞界面
    const pendingDefaultText = "正在解析默认目录…";
    const currentDir = initialDir || pendingDefaultText;
    const modal = new Dialog({
        title: "更改接收目录",
        width: "560px",
        height: "340px",
        content: `<div class="b3-dialog__content syfe-lantempdest" data-lan-tempdest-dialog="1" data-transfer-id="${esc(transfer.id)}" data-tempdest-mobile="${mobile ? "1" : "0"}">
            <div class="syfe-lantempdest__hint">仅更改本次接收的保存目录，不影响全局设置；留空并保存可恢复默认接收目录。${mobile ? "移动端请填写共享文件夹路径（例如 shared://Download/接收）。" : "桌面端可填写绝对路径、相对工作空间的路径，或点击「选择文件夹…」。"}</div>
            <div class="syfe-lantempdest__current">当前生效目录：<code data-dest-current="1">${esc(currentDir)}</code></div>
            <div class="syfe-lantempdest__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantempdest-input" data-lan-tempdest-input="1" value="${esc(String(transfer.destDir || ""))}" placeholder="${esc("留空 = " + currentDir)}" maxlength="500" autocomplete="off" />
                ${mobile ? "" : `<button class="b3-button b3-button--outline" id="syfe-lantempdest-pick">选择文件夹…</button>`}
            </div>
            <div class="syfe-lantempdest__err" data-dest-err="1" hidden></div>
            <div class="syfe-lantempdest__actions">
                <button class="b3-button b3-button--text" id="syfe-lantempdest-reset">恢复默认</button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lantempdest-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lantempdest-save">保存</button>
            </div>
        </div>`,
    });
    activeTempDestDialog = modal;
    let destAsyncToken = 0;
    let closed = false;
    const isAlive = (): boolean => !closed && activeTempDestDialog === modal && modal.element.isConnected;
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    const input = q<HTMLInputElement>("[data-lan-tempdest-input]");
    const errEl = q<HTMLElement>("[data-dest-err]");
    const currentEl = q<HTMLElement>("[data-dest-current]");
    const close = (): void => {
        if (activeTempDestDialog === modal) activeTempDestDialog = null;
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    if (!initialDir) {
        const ticket = ++destAsyncToken;
        void resolveLanTempReceiveDirAsync(plugin as any).then(actual => {
            if (!lanTempDestAsyncApplies(ticket, destAsyncToken, isAlive())) return;
            const dir = String(actual || "").trim() || "默认接收目录";
            currentEl.textContent = dir;
            if (!input.value.trim()) input.placeholder = `留空 = ${dir}`;
        }).catch(() => {
            if (!lanTempDestAsyncApplies(ticket, destAsyncToken, isAlive())) return;
            currentEl.textContent = "默认接收目录";
            if (!input.value.trim()) input.placeholder = "留空 = 默认接收目录";
        });
    }
    const showErr = (msg: string): void => {
        if (!isAlive()) return;
        errEl.textContent = msg;
        errEl.hidden = !msg;
    };
    const saveBtn = q<HTMLButtonElement>("#syfe-lantempdest-save");
    const resetBtn = q<HTMLButtonElement>("#syfe-lantempdest-reset");
    let applying = false;
    const apply = async (raw: string): Promise<void> => {
        if (applying) return;
        applying = true;
        saveBtn.disabled = true;
        resetBtn.disabled = true;
        try {
            const res = await setLanTempPendingDestinationAsync(plugin as any, transfer.id, raw);
            const action = lanTempDestSaveResultAction(isAlive(), !!res.ok);
            if (!action.notifySaved) {
                if (action.showErr) showErr(res.error || "保存失败");
                return;
            }
            if (action.close) {
                showErr("");
                close();
            }
            if (res.view) onSaved?.(res.view);
            if (action.showSuccess) {
                showMessage(res.view?.destDir
                    ? `本次接收目录已改为：${res.view.savedDir}`
                    : `本次接收已恢复默认目录：${res.view?.savedDir || ""}`, 3200, "info");
            }
        } catch (e) {
            const action = lanTempDestSaveResultAction(isAlive(), false);
            if (action.showErr) showErr(`保存失败：${(e as Error)?.message || e}`);
        } finally {
            applying = false;
            if (isAlive()) {
                saveBtn.disabled = false;
                resetBtn.disabled = false;
            }
        }
    };
    input.addEventListener("input", () => showErr(""));
    q("#syfe-lantempdest-cancel").addEventListener("click", close);
    resetBtn.addEventListener("click", () => {
        input.value = "";
        void apply("");
    });
    saveBtn.addEventListener("click", () => void apply(input.value.trim()));
    const pickBtn = modal.element.querySelector<HTMLButtonElement>("#syfe-lantempdest-pick");
    if (pickBtn) {
        pickBtn.addEventListener("click", async () => {
            try {
                const picked = await pickNativePaths("dir");
                if (!isAlive()) return;
                if (picked[0]) {
                    input.value = picked[0];
                    showErr("");
                }
            } catch (e) {
                showErr(`选择文件夹失败：${(e as Error)?.message || e}`);
            }
        });
    }
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            void apply(input.value.trim());
        }
    });
    const focusTimer = window.setTimeout(() => {
        if (!isAlive()) return;
        try { input.focus(); } catch { /* 忽略 */ }
    }, 60);
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanTempDestDialogDestroyPlan(activeTempDestDialog, modal);
        closed = true;
        if (plan.invalidateAsync) destAsyncToken += 1;
        if (plan.clearActive) activeTempDestDialog = null;
        window.clearTimeout(focusTimer);
    };
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    return modal;
}

export function readLanTempDestinationDialogSnapshot(): {open: boolean; id?: string; input?: string; current?: string; error?: string; mobile?: boolean} {
    const root = document.querySelector(".syfe-lantempdest[data-lan-tempdest-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const input = root.querySelector<HTMLInputElement>("[data-lan-tempdest-input]");
    const errEl = root.querySelector<HTMLElement>("[data-dest-err]");
    return {
        open: true,
        id: String(root.dataset.transferId || ""),
        input: String(input?.value || ""),
        current: String(root.querySelector("[data-dest-current]")?.textContent || ""),
        error: errEl && !errEl.hidden ? String(errEl.textContent || "") : "",
        mobile: root.dataset.tempdestMobile === "1",
    };
}

/**
 * 0.6.707：离屏验证「更改接收目录」弹窗默认目录异步解析：
 * 未指定 savedDir/destDir 时先显示「正在解析默认目录…」并异步解析到 realpath（junction 还原目标），
 * 输入框占位随解析结果更新；已有 savedDir 时直接展示，不经过解析中状态。
 */
export async function lanTempDestDialogFallback0707ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail !== undefined ? {detail} : {})});
    };
    rec("dest_dialog_fallback_api_ready", typeof openLanTempDestinationDialog === "function" && typeof resolveLanTempReceiveDirAsync === "function");
    if (isMobileFrontend()) {
        const reason = "移动端无 Node fs，跳过离屏弹窗真实默认目录解析用例";
        return {skipped: true, skippedReason: reason, reason, checks, ok: checks.every(c => c.pass)};
    }
    const req = getNativeRequire();
    const fs: any = req ? req("fs") : null;
    const pathMod: any = req ? req("path") : null;
    const os: any = req ? req("os") : null;
    if (!fs || !pathMod || !os || typeof fs.promises?.mkdtemp !== "function" || typeof fs.promises?.rm !== "function" || typeof fs.promises?.symlink !== "function") {
        return {skipped: true, skippedReason: "缺少 Node fs/path/os，跳过离屏弹窗真实默认目录解析用例", checks, ok: checks.every(c => c.pass)};
    }
    const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));
    const waitFor = async (fn: () => boolean, timeoutMs = 4000): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            try { if (fn()) return true; } catch { /* 继续轮询 */ }
            await sleep(5);
        }
        try { return !!fn(); } catch { return false; }
    };
    const closeDialog = (id: string): void => {
        try {
            const root = document.querySelector(`.syfe-lantempdest[data-lan-tempdest-dialog][data-transfer-id="${id}"]`);
            const cancel = root?.querySelector("#syfe-lantempdest-cancel") as HTMLElement | null;
            cancel?.dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true}));
        } catch { /* 忽略 */ }
    };
    let root = "";
    try {
        root = await fs.promises.mkdtemp(pathMod.join(os.tmpdir(), "syfe-dest-dialog-0707-"));
        const target = pathMod.join(root, "target");
        const link = pathMod.join(root, "link");
        await fs.promises.mkdir(target, {recursive: true});
        await fs.promises.symlink(target, link, "junction");
        const expected = await fs.promises.realpath(target);
        const plugin: any = {config: {lanTempReceiveDir: link}};
        const transferId = "t-0707";
        openLanTempDestinationDialog(plugin, {id: transferId, status: "pending", savedDir: "", destDir: "", files: []} as any);
        const dialogRoot = document.querySelector(`.syfe-lantempdest[data-lan-tempdest-dialog][data-transfer-id="${transferId}"]`) as HTMLElement | null;
        const currentEl = dialogRoot?.querySelector("[data-dest-current]") as HTMLElement | null;
        const input = dialogRoot?.querySelector("[data-lan-tempdest-input]") as HTMLInputElement | null;
        const currentText = (): string => String(currentEl?.textContent || "");
        const placeholderText = (): string => String(input?.placeholder || "");
        rec("dest_dialog_shows_pending_default", !!dialogRoot && currentText() === "正在解析默认目录…" && placeholderText() === "留空 = 正在解析默认目录…", {
            open: !!dialogRoot,
            current: currentText(),
            placeholder: placeholderText(),
            link,
        });
        const resolved = await waitFor(() => currentText() === expected && placeholderText() === `留空 = ${expected}`, 5000);
        rec("dest_dialog_async_resolves_default", resolved, {
            current: currentText(),
            placeholder: placeholderText(),
            expected,
        });
        closeDialog(transferId);
        const presetId = "t-0707-preset";
        const presetPath = pathMod.join(root, "preset-dir");
        openLanTempDestinationDialog(plugin, {id: presetId, status: "pending", savedDir: presetPath, destDir: "", files: []} as any);
        const presetRoot = document.querySelector(`.syfe-lantempdest[data-lan-tempdest-dialog][data-transfer-id="${presetId}"]`) as HTMLElement | null;
        const presetCurrent = String(presetRoot?.querySelector("[data-dest-current]")?.textContent || "");
        await sleep(30);
        const presetCurrentAfter = String(presetRoot?.querySelector("[data-dest-current]")?.textContent || "");
        rec("dest_dialog_saved_dir_no_pending", !!presetRoot && presetCurrent === presetPath && presetCurrentAfter === presetPath, {
            open: !!presetRoot,
            current: presetCurrent,
            after: presetCurrentAfter,
            presetPath,
        });
        closeDialog(presetId);
    } catch (e) {
        rec("dest_dialog_fallback_runtime", false, String((e as Error)?.message || e));
        closeDialog("t-0707");
        closeDialog("t-0707-preset");
    } finally {
        try { if (root) await fs.promises.rm(root, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/** 待接收单文件改名对话框（参考 LocalSend FileNameInputDialog：仅改文件名、保留扩展名、行内校验）。 */
export function openLanTempFileNameDialog(
    plugin: Plugin & {config: any},
    transfer: LanTempTransferView,
    index: number,
    onSaved?: (view: LanTempTransferView) => void,
): Dialog | null {
    const target = transfer?.files?.[Number(index)];
    if (!transfer || transfer.status !== "pending" || !target) {
        showMessage("只有待确认请求中的文件可以改名", 2500, "info");
        return null;
    }
    if (target.skipped === true) {
        showMessage("已跳过的文件不可重命名，请先重新勾选", 2800, "info");
        return null;
    }
    if (activeTempFileNameDialog) {
        try { activeTempFileNameDialog.destroy(); } catch { /* 忽略 */ }
        activeTempFileNameDialog = null;
    }
    const originalRel = target.originalRel || target.rel;
    const originalBase = originalRel.slice(originalRel.lastIndexOf("/") + 1);
    const currentBase = target.rel.slice(target.rel.lastIndexOf("/") + 1);
    const modal = new Dialog({
        title: "修改文件名",
        width: "520px",
        height: "300px",
        content: `<div class="syfe-lantempname" data-lan-filename-dialog="1" data-transfer-id="${esc(transfer.id)}" data-file-index="${Number(index)}">
            <div class="syfe-lantempname__hint">只修改保存文件名，不改变子目录；输入未包含 <code>.</code> 时会自动沿用原扩展名（${esc(originalBase)}）。</div>
            <div class="syfe-lantempname__orig">原文件名：<code data-name-orig="1">${esc(originalRel)}</code></div>
            <input class="b3-text-field" id="syfe-lanfilename-input" data-lan-filename-input="1" value="${esc(currentBase)}" maxlength="255" spellcheck="false" autocomplete="off" />
            <div class="syfe-lanfilename__err" data-lan-filename-err="1" hidden></div>
            <div class="syfe-lantempname__actions">
                <span class="syfe-lantempname__muted">留空无效；非法字符（\\ / : * ? " &lt; &gt; |）与系统保留名将被拒绝</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lanfilename-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lanfilename-save">保存</button>
            </div>
        </div>`,
    });
    activeTempFileNameDialog = modal;
    modal.element.classList.add("syfe-lantempname-dialog");
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    const input = q<HTMLInputElement>("[data-lan-filename-input]");
    const errEl = q<HTMLElement>("[data-lan-filename-err]");
    let closed = false;
    let focusTimer: number | null = null;
    const isAlive = (): boolean => !closed && activeTempFileNameDialog === modal && modal.element.isConnected;
    const close = (): void => {
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    const showErr = (msg: string): void => {
        errEl.textContent = msg;
        errEl.hidden = !msg;
    };
    const apply = (): void => {
        const res = renameLanTempPendingFile(plugin as any, transfer.id, Number(index), input.value);
        if (!res.ok) {
            showErr(res.error || "文件名无效");
            return;
        }
        showErr("");
        close();
        if (res.view) onSaved?.(res.view);
        const savedBase = (res.rel || "").slice((res.rel || "").lastIndexOf("/") + 1);
        showMessage(res.extended ? `已重命名并保留扩展名：${savedBase}` : `已重命名：${savedBase}`, 2800, "info");
    };
    input.addEventListener("input", () => showErr(""));
    q("#syfe-lanfilename-cancel").addEventListener("click", close);
    q("#syfe-lanfilename-save").addEventListener("click", apply);
    input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            apply();
        }
    });
    focusTimer = window.setTimeout(() => {
        if (!lanTempFilenameFocusApplies(isAlive())) return;
        try {
            input.focus();
            input.select();
        } catch { /* 忽略 */ }
    }, 60);
    let cleanedUp = false;
    const cleanup = (): void => {
        if (cleanedUp) return;
        cleanedUp = true;
        const plan = lanTempFilenameDestroyPlan(activeTempFileNameDialog, modal, focusTimer !== null);
        closed = true;
        if (plan.clearActive) activeTempFileNameDialog = null;
        if (plan.clearTimer && focusTimer !== null) window.clearTimeout(focusTimer);
        focusTimer = null;
    };
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempModalDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalDestroy();
    };
    return modal;
}

export function readLanTempFileNameDialogSnapshot(): {
    open: boolean;
    id?: string;
    index?: number;
    original?: string;
    input?: string;
    error?: string;
} {
    const root = document.querySelector(".syfe-lantempname[data-lan-filename-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const input = root.querySelector<HTMLInputElement>("[data-lan-filename-input]");
    const errEl = root.querySelector<HTMLElement>("[data-lan-filename-err]");
    return {
        open: true,
        id: String(root.dataset.transferId || ""),
        index: Number(root.dataset.fileIndex),
        original: String(root.querySelector("[data-name-orig]")?.textContent || ""),
        input: String(input?.value || ""),
        error: errEl && !errEl.hidden ? String(errEl.textContent || "") : "",
    };
}

/** 0.6.964：快捷重命名弹窗存活且已挂载时允许界面写回与响应操作。 */
export function lanTempQuickRenameUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.964：快捷重命名结果仅在弹窗存活时显示错误、关闭并回调父界面。 */
export function lanTempQuickRenameApplyAction(alive: boolean, ok: boolean): {showError: boolean; close: boolean; notifyParent: boolean} {
    const live = alive === true;
    return {showError: live && ok !== true, close: live && ok === true, notifyParent: live && ok === true};
}

/** 0.6.964：快捷重命名弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanTempQuickRenameDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 0.6.964：主临时传送弹窗关闭后，快捷重命名完成不再重绘父列表或弹提示。 */
export function lanTempQuickRenameParentDoneAction(mainClosed: boolean, message: string): {renderParent: boolean; message: string | null} {
    const live = mainClosed !== true;
    return {renderParent: live, message: live && message ? message : null};
}

/** 测试用：0.6.964 快捷重命名弹窗生命周期与父弹窗完成回调门控（8 项）。 */
export function lanTempQuickRenameLifecycle0964ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanTempQuickRenameApplyAction(true, true);
    const failAlive = lanTempQuickRenameApplyAction(true, false);
    const okClosed = lanTempQuickRenameApplyAction(false, true);
    const firstDestroy = lanTempQuickRenameDestroyAction(false);
    const secondDestroy = lanTempQuickRenameDestroyAction(true);
    const parentAlive = lanTempQuickRenameParentDoneAction(false, "已按计数器重命名 2 个文件");
    const parentClosed = lanTempQuickRenameParentDoneAction(true, "已按计数器重命名 2 个文件");
    const checks = [
        {name: "快捷重命名弹窗存活挂载时允许界面写回", pass: lanTempQuickRenameUiApplies(true) === true && lanTempQuickRenameUiApplies(false) === false},
        {name: "快捷重命名弹窗关闭后更新与错误提示跳过", pass: lanTempQuickRenameUiApplies(false) === false && lanTempQuickRenameApplyAction(false, false).showError === false},
        {name: "快捷重命名成功存活关闭并通知父界面", pass: okAlive.showError === false && okAlive.close === true && okAlive.notifyParent === true},
        {name: "快捷重命名失败存活只报错不关闭不通知", pass: failAlive.showError === true && failAlive.close === false && failAlive.notifyParent === false},
        {name: "快捷重命名关闭后应用不关闭不通知", pass: okClosed.showError === false && okClosed.close === false && okClosed.notifyParent === false},
        {name: "快捷重命名销毁清理幂等且仅首次销毁", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false},
        {name: "主弹窗存活快捷重命名完成重绘并提示", pass: parentAlive.renderParent === true && parentAlive.message === "已按计数器重命名 2 个文件"},
        {name: "主弹窗关闭快捷重命名完成不重绘不提示", pass: parentClosed.renderParent === false && parentClosed.message === null},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 待接收文件快捷重命名对话框（参考 LocalSend QuickActionsDialog：计数器 / 随机 UUID）。 */
function openLanTempQuickRenameDialog(
    plugin: Plugin & {config: any},
    transfer: LanTempTransferView,
    onDone: (message: string) => void,
): void {
    const kept = transfer.files.filter(f => f.skipped !== true);
    const keptCount = kept.length;
    const exampleExt = lanTempRenameExtSuffix(kept[0]?.rel || transfer.files[0]?.rel || "");
    const modal = new Dialog({
        title: "快捷重命名",
        width: "440px",
        height: "460px",
        content: `<div class="b3-dialog__content syfe-lanquick" data-lan-quick-dialog="1" data-quick-transfer-id="${esc(transfer.id)}" data-quick-kept="${keptCount}" data-quick-ext="${esc(exampleExt)}">
            <div class="syfe-lanquick__hint">仅重命名未跳过的 ${keptCount} 个文件，保留目录与扩展名（扩展名大小写不变，隐藏文件前导点属于文件名）。</div>
            <div class="syfe-lanquick__tabs" role="radiogroup" aria-label="快捷重命名方式">
                <label class="syfe-lanquick__tab"><input type="radio" name="syfe-lanquick-mode" value="counter" checked /> 计数器</label>
                <label class="syfe-lanquick__tab"><input type="radio" name="syfe-lanquick-mode" value="random" /> 随机 UUID</label>
            </div>
            <div class="syfe-lanquick__panel" data-lan-quick-panel="counter">
                <label class="syfe-lanquick__field"><span>前缀</span><input class="b3-text-field" id="syfe-lanquick-prefix" data-lan-quick-prefix="1" placeholder="例如 IMG_" maxlength="180" autocomplete="off" /></label>
                <label class="syfe-lanquick__check"><input type="checkbox" id="syfe-lanquick-pad" data-lan-quick-pad="1" /> 以零填充（按文件总数位数）</label>
                <label class="syfe-lanquick__check"><input type="checkbox" id="syfe-lanquick-sort" data-lan-quick-sort="1" /> 事先以字母顺序排序</label>
                <div class="syfe-lanquick__preview" data-lan-quick-preview="1"></div>
            </div>
            <div class="syfe-lanquick__panel" data-lan-quick-panel="random" hidden>
                <div class="syfe-lanquick__hint">为每个未跳过的文件生成独立的随机 UUID v4 文件名（保留扩展名）。</div>
                <div class="syfe-lanquick__preview" data-lan-quick-random-preview="1"></div>
            </div>
            <div class="syfe-lanquick__err" data-lan-quick-err="1"></div>
            <div class="syfe-lanquick__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanquick-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-lanquick-apply">应用</button>
            </div>
        </div>`,
    });
    const q = <T extends HTMLElement = HTMLElement>(sel: string): T => modal.element.querySelector(sel) as T;
    let closed = false;
    const alive = (): boolean => !closed && !!modal.element?.isConnected;
    const originalDestroy = modal.destroy.bind(modal);
    modal.destroy = () => {
        const action = lanTempQuickRenameDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.destroy) originalDestroy();
    };
    const prefixInput = q<HTMLInputElement>("[data-lan-quick-prefix]");
    const padInput = q<HTMLInputElement>("[data-lan-quick-pad]");
    const sortInput = q<HTMLInputElement>("[data-lan-quick-sort]");
    const previewEl = q("[data-lan-quick-preview]");
    const randomPreviewEl = q("[data-lan-quick-random-preview]");
    const errEl = q("[data-lan-quick-err]");
    const currentMode = (): "counter" | "random" => {
        const checked = modal.element.querySelector('input[name="syfe-lanquick-mode"]:checked') as HTMLInputElement | null;
        return checked?.value === "random" ? "random" : "counter";
    };
    const updateView = (): void => {
        if (!lanTempQuickRenameUiApplies(alive())) return;
        const mode = currentMode();
        modal.element.querySelectorAll<HTMLElement>("[data-lan-quick-panel]").forEach(el => {
            el.hidden = el.dataset.lanQuickPanel !== mode;
        });
        previewEl.textContent = `示例：${prefixInput.value}${padInput.checked ? "04" : "4"}${exampleExt}`;
        randomPreviewEl.textContent = `示例：550e8400-e29b-41d4-a716-446655440000${exampleExt}`;
        errEl.textContent = "";
    };
    modal.element.querySelectorAll<HTMLInputElement>('input[name="syfe-lanquick-mode"]').forEach(el => el.addEventListener("change", updateView));
    prefixInput.addEventListener("input", updateView);
    padInput.addEventListener("change", updateView);
    sortInput.addEventListener("change", updateView);
    updateView();
    const close = (): void => {
        try { modal.destroy(); } catch { /* 忽略 */ }
    };
    const applyQuickRename = (): void => {
        if (!lanTempQuickRenameUiApplies(alive())) return;
        const mode = currentMode();
        const res = applyLanTempPendingQuickRename(plugin as any, transfer.id, {
            mode,
            prefix: prefixInput.value,
            padZero: padInput.checked,
            sortBeforehand: sortInput.checked,
        });
        const action = lanTempQuickRenameApplyAction(alive(), res.ok);
        if (!res.ok) {
            if (action.showError) errEl.textContent = res.error || "重命名失败";
            return;
        }
        if (action.close) close();
        if (action.notifyParent) onDone(mode === "random" ? `已随机重命名 ${keptCount} 个文件` : `已按计数器重命名 ${keptCount} 个文件`);
    };
    q("#syfe-lanquick-cancel").addEventListener("click", close);
    q("#syfe-lanquick-apply").addEventListener("click", applyQuickRename);
    // 参考 LocalSend 39584ae2：在文本输入框中按 Enter 直接确认本次修改（IME 组合输入期间不触发）。
    modal.element.addEventListener("keydown", (e) => {
        if (!lanTempQuickRenameUiApplies(alive())) return;
        if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
        const target = e.target as HTMLInputElement | null;
        if (!target || target.tagName !== "INPUT") return;
        if (/^(checkbox|radio|button|submit)$/i.test(target.type || "")) return;
        e.preventDefault();
        applyQuickRename();
    });
}

export function openLanTempDialog(plugin: Plugin & {config: any}, opts: LanTempDialogOptions = {}): Dialog | null {
    if (!lanTempReceiveSupported()) {
        showMessage("临时文件传送需要思源桌面端", 4000, "error");
        return null;
    }
    const releaseUi = acquireLanTempUi();
    let closed = false;
    let timer: number | undefined;
    let dialogClosedObserver: MutationObserver | null = null;
    let activeTab: "send" | "receive" = opts.tab === "receive" ? "receive" : "send";
    let receiveDirDisplay = "";
    let receiveDirSeq = 0;
    let mainOpenActionBusy = false;
    let recvPinSaving = false;
    let webSharePinSaving = false;
    let receiveDirSaving = false;
    let webSharePagesSnapshot: LanTempWebSharePagesSnapshot | null = null;
    let webSharePagesLoadedAt = 0;
    let webSharePagesRequestSeq = 0;
    let webSharePagesInflight = false;
    let selectedTarget: TempTarget | null = null;
    let pendingTarget: TempTarget | null = opts.target?.baseUrl
        ? {
            name: opts.target.name || "局域网设备",
            baseUrl: opts.target.baseUrl,
            token: opts.target.token || "",
            peerId: opts.target.peerId || opts.target.baseUrl,
            pin: opts.target.pin,
            pinRequired: opts.target.pinRequired === true,
            protocol: opts.target.protocol,
            tls: opts.target.tls,
            fingerprint: opts.target.fingerprint,
            download: opts.target.download === true,
        }
        : null;
    let manualTarget: TempTarget | null = null;
    let pickedPaths: string[] = Array.isArray(opts.initialPaths) ? opts.initialPaths.filter(Boolean) : [];
    let autoPickBusy = false;
    let pendingClipboardFiles: Array<{id: string; name: string; mime: string; bytes: Uint8Array; mtimeMs: number}> = [];
    let clipboardSeq = 0;
    let busy = false;
    let sendMode: LanTempSendMode = lanTempSendModeOf(plugin);
    let controller: AbortController | null = null;
    const scanSlot = createLanTempScanSlot();
    let progress: LanTempSendProgress | null = null;
    let sendResult = "";
    let sendError = "";
    let autoFinishInterval: number | undefined;
    let autoFinishRemaining = 0;
    const receiveAutoSeenIds = new Set<string>();
    const receiveAutoHandledIds = new Set<string>();
    let peerCache: Array<TempTarget & {tempEnabled: boolean; address: string; port: number; pinRequired: boolean; version?: string}> = [];
    const startedAt = Date.now();

    const dialog = new Dialog({
        title: "局域网临时传送",
        width: "720px",
        content: `
<div class="b3-dialog__content syfe-lantemp">
    <div class="syfe-lantemp__tabs">
        <button class="b3-button b3-button--text syfe-lantemp__tab" data-temp-tab="send">发送文件</button>
        <button class="b3-button b3-button--text syfe-lantemp__tab" data-temp-tab="receive">接收文件 <span class="syfe-lantemp__badge" id="syfe-lantemp-badge" hidden>0</span></button>
        <span class="fn__flex-1"></span>
        <span class="syfe-lantemp__local" id="syfe-lantemp-local"></span>
    </div>
    <div class="syfe-lantemp__pane" data-pane="send">
        <div class="syfe-lantemp__sec syfe-lantemp__modesec">
            <div class="syfe-lantemp__row">
                <span class="syfe-lantemp__label">发送模式</span>
                <select class="b3-select syfe-lantemp__modesel" id="syfe-lantemp-send-mode" title="发送模式：单设备发送 1:1（前台）/ 多设备发送 1:n（后台并行）">
                    <option value="single">单设备发送（1:1）</option>
                    <option value="multiple">多设备发送（1:n 后台并行）</option>
                </select>
                <button class="b3-button b3-button--text" id="syfe-lantemp-send-mode-help" type="button" title="查看发送模式说明">说明</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-send-link" type="button" title="链接分享：把已选文件通过网页共享下载提供给局域网设备自行拉取（需桌面端开启临时接收与第三方互传兼容）">链接分享</button>
                <span class="syfe-lantemp__muted" id="syfe-lantemp-mode-hint"></span>
            </div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label syfe-lantemp__label--row">
                <span>附近设备（同一局域网，需对方开启临时接收；兼容第三方局域网互传客户端 v2 HTTP/HTTPS）</span>
                <button class="b3-button b3-button--outline syfe-lantemp__scanbtn" id="syfe-lantemp-scan-ls" title="子网回退扫描：对本机每个 IPv4 网卡所在 /24 的其他主机并发发送互传 v2 注册探测（HTTPS 优先，再 HTTP）">扫描互传设备</button>
            </div>
            <div class="syfe-lantemp__peers" id="syfe-lantemp-peers"></div>
            <div class="syfe-lantemp__row" id="syfe-lantemp-verify-row" hidden>
                <span class="syfe-lantemp__muted">已选设备提供 HTTPS 证书指纹，可在发送前核对双方联合指纹</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-verify-target" type="button" title="与对端比对联合证书指纹（参考发送页验证按钮）">验证设备身份</button>
            </div>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-code" placeholder="填对端地址/连接码，或互传识别码（如 #123 探测同网段 .123）" />
                <input class="b3-text-field syfe-lantemp__token" id="syfe-lantemp-token" placeholder="令牌（连接码自带可留空）" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-connect">连接</button>
                <button class="b3-button b3-button--text syfe-lantemp__scanbtn" id="syfe-lantemp-scan-qr" type="button" title="选择二维码图片（连接码、地址或设备 ID 二维码）并识别填入">扫码识图</button>
            </div>
            <div class="syfe-lantemp__recent" id="syfe-lantemp-recent" hidden></div>
            <div class="syfe-lantemp__row syfe-lantemp__pinrow">
                <input class="b3-text-field syfe-lantemp__pin" id="syfe-lantemp-pin" type="password" placeholder="接收 PIN（对端设置了接收 PIN 时填写，可留空）" maxlength="32" autocomplete="off" />
                <button type="button" class="b3-button b3-button--text syfe-lantemp__eyebtn" id="syfe-lantemp-pin-eye" title="显示/隐藏 PIN" aria-label="显示或隐藏 PIN">显示</button>
            </div>
            <div class="syfe-lantemp__hint syfe-lantemp__pinerr" id="syfe-lantemp-pinerr" data-lan-pin-err="1" hidden></div>
            <div class="syfe-lantemp__dl" id="syfe-lantemp-dl" hidden>
                <div class="syfe-lantemp__label">对方共享下载（第三方局域网互传 v2.2 下载接口）</div>
                <div class="syfe-lantemp__row">
                    <button class="b3-button b3-button--outline" id="syfe-lantemp-dl-prepare">查看共享文件</button>
                    <button class="b3-button b3-button--outline" id="syfe-lantemp-dl-all" hidden>全部下载</button>
                    <span class="syfe-lantemp__muted" id="syfe-lantemp-dl-info"></span>
                </div>
                <div class="syfe-lantemp__paths" id="syfe-lantemp-dl-files"></div>
            </div>
            <div class="syfe-lantemp__hint">临时传送不需要配置共享根或同步任务；对端确认接收后直接保存到其接收目录，不写同步基线。</div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">要发送的文件 / 文件夹</div>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-pathinput" placeholder="输入本地文件或文件夹路径，回车添加；也可用右侧选择…" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-addpath">添加</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-pickfile">选择文件…</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-pickdir">选择文件夹…</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-paste-clipboard" title="粘贴剪贴板内容：有文本时加入发送清单，否则读取剪贴板图片并随文件一起发送">粘贴剪贴板</button>
            </div>
            <div class="syfe-lantemp__pathsummary" id="syfe-lantemp-pathsummary" data-lantemp-pick-summary="1" hidden></div>
            <div class="syfe-lantemp__paths" id="syfe-lantemp-paths"></div>
            <div class="syfe-lantemp__hint">支持多文件/文件夹；单文件上限 4GB、总量 16GB，按 4MB 分片传输；同名文件自动改名不覆盖。剪贴板图片以 clipboard_日期_时间.png 命名，与文件一起发送。</div>
            <div class="syfe-lantemp__row">
                <button class="b3-button b3-button--outline" id="syfe-lantemp-share-start" title="把上方选择的文件/文件夹通过第三方局域网互传 v2.2 下载接口共享，供对端客户端拉取；需先在「接收文件」页开启允许临时接收并兼容第三方互传，关闭窗口会停止共享">开始共享下载</button>
                <button class="b3-button b3-button--text" id="syfe-lantemp-share-cancel" hidden title="取消正在进行的共享文件扫描；已开始的旧共享保持不变">取消扫描</button>
                <button class="b3-button b3-button--text" id="syfe-lantemp-share-stop" hidden>停止共享下载</button>
                <span class="syfe-lantemp__muted" id="syfe-lantemp-share-info">未共享下载</span>
            </div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">留言（可选）</div>
            <input class="b3-text-field fn__block" id="syfe-lantemp-msg" placeholder="例如：会议资料，请查收" maxlength="1000" />
            <label class="syfe-lantemp__check" title="文件或文本传送完成后显示 3 秒倒计时并自动关闭本窗口；倒计时期间可点「取消」保持窗口打开"><input type="checkbox" id="syfe-lantemp-auto-finish" /> 传送完成后自动关闭窗口（3 秒倒计时）</label>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">快速发送文本消息（以同名 .txt 文件发送，无需先选择文件）</div>
            <textarea class="b3-text-field fn__block syfe-lantemp__textmsg" id="syfe-lantemp-textmsg" rows="2" placeholder="输入要发送的文本内容，例如一段口令、链接或备忘" maxlength="200000"></textarea>
            <div class="syfe-lantemp__row">
                <button class="b3-button b3-button--outline" id="syfe-lantemp-send-text">发送文本消息</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-add-text" title="把当前文本加入待发送清单，可与文件一起发送，发送前可编辑或移除">加入发送清单</button>
                <span class="syfe-lantemp__muted">支持 v2 文本消息的接收端会直接内联展示（不保存为文件）；思源接收端保存为 message-日期时间.txt，可在接收历史里查看</span>
            </div>
            <div class="syfe-lantemp__textqueue" id="syfe-lantemp-textqueue" data-lantemp-textqueue="1" hidden></div>
        </div>
        <div class="syfe-lantemp__sec" id="syfe-lantemp-jobs-sec">
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__label">后台发送任务</div>
                <span class="syfe-lantemp__muted" id="syfe-lantemp-jobs-info"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lantemp-jobs-clear" type="button" hidden>清空已结束</button>
            </div>
            <div class="syfe-lantemp__jobs" id="syfe-lantemp-jobs"></div>
        </div>
        <div class="syfe-lantemp__progress" id="syfe-lantemp-progress"></div>
    </div>
    <div class="syfe-lantemp__pane" data-pane="receive" hidden>
        <div class="syfe-lantemp__whatsnew" id="syfe-lantemp-whatsnew" hidden>
            <svg><use xlink:href="#iconInfo"></use></svg>
            <span class="syfe-lantemp__whatsnewtext" id="syfe-lantemp-whatsnew-text"></span>
            <button class="b3-button b3-button--text syfe-lantemp__quickbtn" id="syfe-lantemp-whatsnew-open" type="button">查看更新说明</button>
            <button class="b3-button b3-button--text syfe-lantemp__quickbtn" id="syfe-lantemp-whatsnew-dismiss" type="button" title="关闭本版本更新提示" aria-label="关闭本版本更新提示">关闭</button>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">接收设置</div>
            <label class="syfe-lantemp__check"><input type="checkbox" id="syfe-lantemp-recv-enabled" /> 允许附近设备临时发送文件到本机</label>
            <label class="syfe-lantemp__check" title="开启后自动接收所有设备发来的临时文件；与「仅自动接收收藏设备」互斥，开启时会自动关闭后者"><input type="checkbox" id="syfe-lantemp-auto-accept" /> 自动接收（跳过每次确认，直接保存到接收目录）</label>
            <label class="syfe-lantemp__check" title="开启后仅收藏设备发来的临时文件自动接收，其他设备仍需确认；与上方「自动接收」互斥，开启时会自动关闭后者；收藏在侧栏「局域网设备」面板操作"><input type="checkbox" id="syfe-lantemp-auto-accept-favorites" /> 仅自动接收收藏设备（其他设备仍需手动确认）</label>
            <label class="syfe-lantemp__check" title="参考安卓端「允许覆盖已有文件」：开启后收到同名文件直接覆盖接收目录中的已有文件；关闭时自动改名为 (1) 副本；目标同名是文件夹时始终自动改名"><input type="checkbox" id="syfe-lantemp-overwrite" /> 同名文件覆盖已有文件（关闭时自动改名保存副本）</label>
            <label class="syfe-lantemp__check" title="发送端带 SHA-256 时接收端边收边校验，不一致则判定失败并清理损坏文件"><input type="checkbox" id="syfe-lantemp-verify-checksums" /> 接收时校验 SHA-256（发送端提供校验和时）</label>
            <label class="syfe-lantemp__check" title="发送前读取本地文件计算 SHA-256 并随清单发送，会稍增加发送前准备时间"><input type="checkbox" id="syfe-lantemp-create-checksums" /> 发送时生成 SHA-256 校验和</label>
            <label class="syfe-lantemp__check" title="记录已接收文件的来源、大小、时间与保存路径，仅保存在本机，不保存文件内容"><input type="checkbox" id="syfe-lantemp-save-history" /> 保存接收历史</label>
            <label class="syfe-lantemp__check" title="开启后在局域网组播发现支持 v2 HTTP/HTTPS 协议的第三方局域网互传客户端并可互相收发（使用接收 PIN、校验和、历史和自动接收设置；HTTPS 模式使用自签证书双向校验并按对端证书指纹固定）"><input type="checkbox" id="syfe-lantemp-localsend-compat" /> 兼容第三方局域网互传客户端（v2 HTTP/HTTPS 协议收发）</label>
            <div class="syfe-lantemp__row syfe-lantemp__pinrow">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-recv-pin" type="password" placeholder="接收 PIN：留空 = 不需要；设置后对方发送时必须填写" maxlength="32" autocomplete="off" />
                <button type="button" class="b3-button b3-button--text syfe-lantemp__eyebtn" id="syfe-lantemp-recv-pin-eye" title="显示/隐藏 PIN" aria-label="显示或隐藏接收 PIN">显示</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-lantemp-gen-pin" title="生成 6 位不易混淆的随机 PIN">生成 PIN</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-lantemp-save-pin">保存 PIN</button>
            </div>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-dir" placeholder="接收目录：留空默认 电脑端系统下载目录 / 移动端 shared://Download，可填绝对路径或 shared://…" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-savedir">保存目录</button>
            </div>
            <div class="syfe-lantemp__hint" id="syfe-lantemp-dirinfo"></div>
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__code" id="syfe-lantemp-codeinfo"></div>
                <button class="b3-button b3-button--text" id="syfe-lantemp-copycode">复制连接码</button>
            </div>
            <div class="syfe-lantemp__hint">开启后自动启动本机局域网服务并广播“可临时接收”；临时令牌仅在开启接收时随 UDP 局域网发现广播，与服务端同步令牌隔离。</div>
        </div>
        <div class="syfe-lantemp__sec" id="syfe-lantemp-webshare-sec">
            <div class="syfe-lantemp__label">网页互传（同一局域网用浏览器上传 / 下载）</div>
            <label class="syfe-lantemp__check" title="开启后同一局域网设备用浏览器访问本机服务地址即可上传/下载文件；沿用接收 PIN、自动接收、校验和、逐文件跳过/重命名与接收历史；已共享下载时默认进入下载页，否则进入上传页；关闭时页面返回 403"><input type="checkbox" id="syfe-lantemp-webshare" /> 允许浏览器打开本机网页互传入口（默认关闭）</label>
            <label class="syfe-lantemp__check" title="开启后浏览器上传页提交的文件清单会自动接收，无需在待确认列表手动点接受；仍须先通过接收 PIN 校验，普通客户端的自动接收与仅收藏自动接收逻辑保持不变（默认关闭）"><input type="checkbox" id="syfe-lantemp-webshare-auto-accept" /> 网页互传上传自动接收（默认关闭）</label>
            <label class="syfe-lantemp__check" title="关闭时浏览器或第三方客户端请求下载共享文件会先挂起，在本列表等待手动接受或拒绝（5 分钟未确认自动失效）；开启后请求通过 PIN 校验即直接建立下载会话（默认关闭）"><input type="checkbox" id="syfe-lantemp-webshare-download-auto-accept" /> 共享下载自动接受（默认关闭）</label>
            <div class="syfe-lantemp__row syfe-lantemp__pinrow">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-webshare-pin" type="password" placeholder="网页互传独立 PIN：留空沿用接收 PIN；设置后浏览器与第三方 v2 上传/下载必须填写" maxlength="32" autocomplete="off" />
                <button type="button" class="b3-button b3-button--text syfe-lantemp__eyebtn" id="syfe-lantemp-webshare-pin-eye" title="显示/隐藏网页互传独立 PIN" aria-label="显示或隐藏网页互传独立 PIN">显示</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-lantemp-webshare-pin-gen" title="生成 6 位不易混淆的随机网页互传 PIN">生成 PIN</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-lantemp-webshare-pin-save">保存 PIN</button>
            </div>
            <div class="syfe-lantemp__hint" id="syfe-lantemp-webshare-pinhint">独立 PIN 仅作用于网页互传与第三方 v2 上传/下载；留空沿用接收 PIN。附近设备临时接收、连接码与发现仍使用接收 PIN。</div>
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__code" id="syfe-lantemp-weburl">网页互传未开启</div>
                <button class="b3-button b3-button--text" id="syfe-lantemp-webcopy" disabled>复制网页地址</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-webqr" disabled>二维码</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-webzoom" disabled>放大显示</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-webopen" disabled>在浏览器打开</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-webpages-dir" title="打开局域网同步数据目录下的 web 文件夹；可放入 upload.html、download.html、error-403.html 替换内嵌网页，缺失时自动回退内嵌页面">自定义网页目录</button>
            </div>
            <div class="syfe-lantemp__weburls" id="syfe-lantemp-weburls" hidden></div>
            <div class="syfe-lantemp__hint" id="syfe-lantemp-webhint"></div>
            <div class="syfe-lantemp__label">共享下载请求</div>
            <div class="syfe-lantemp__webrequests" id="syfe-lantemp-web-requests"></div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__label">接收历史</div>
                <span class="syfe-lantemp__muted">最近接收的文件记录（仅保存在本机）</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lantemp-open-history-dir">打开接收目录</button>
                <button class="b3-button b3-button--text" id="syfe-lantemp-clear-history">清空接收历史</button>
            </div>
            <div id="syfe-lantemp-history"></div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__label">待确认 / 接收记录</div>
                <span class="syfe-lantemp__muted">待确认时按 Enter 接受、Esc 拒绝</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lantemp-clear">清空已结束记录</button>
            </div>
            <div class="syfe-lantemp__transfers" id="syfe-lantemp-transfers"></div>
        </div>
    </div>
</div>
<div class="b3-dialog__action">
    <span class="syfe-lantemp__autofinish" id="syfe-lantemp-autofinish" data-lantemp-autofinish="1" hidden>
        <span class="syfe-lantemp__autofinishtext" id="syfe-lantemp-autofinish-text" data-temp-autofinish-text="1"></span>
        <button type="button" class="b3-button b3-button--text syfe-lantemp__quickbtn" id="syfe-lantemp-autofinish-cancel" data-temp-autofinish-cancel="1" title="取消自动关闭并保持窗口打开">取消</button>
    </span>
    <button class="b3-button b3-button--cancel" id="syfe-lantemp-close">关闭</button>
    <button class="b3-button b3-button--text" id="syfe-lantemp-cancel" hidden>取消发送</button>
    <button class="b3-button b3-button--text" id="syfe-lantemp-send">发送</button>
</div>`,
    });
    markDialogHost(dialog, "lanTemp", "局域网临时传送");
    decorateDialogHost(plugin, dialog, {title: "局域网临时传送", factoryId: "lanTemp"});

    const root = dialog.element;
    const dropOverlay = createLanDropOverlay();
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const peersEl = q<HTMLElement>("#syfe-lantemp-peers");
    const verifyTargetRowEl = q<HTMLElement>("#syfe-lantemp-verify-row");
    const verifyTargetBtn = q<HTMLButtonElement>("#syfe-lantemp-verify-target");
    // 联合指纹验证需要本机与对端都有 HTTPS 证书身份；移动端暂无本机证书时不展示不可用的验证入口。
    const canVerifyDeviceIdentity = (): boolean => isLanCertificateFingerprint(plugin?.config?.lanTempLocalSendTlsFingerprint);
    verifyTargetBtn.addEventListener("click", () => {
        const fp = verifyTargetBtn.dataset.verifyFingerprint || "";
        if (!fp) return;
        void openLanFingerprintVerifyDialog(fp, verifyTargetBtn.dataset.verifyName || "局域网设备", plugin);
    });
    const badgeEl = q<HTMLElement>("#syfe-lantemp-badge");
    const pathsEl = q<HTMLElement>("#syfe-lantemp-paths");
    const pathSummaryEl = q<HTMLElement>("#syfe-lantemp-pathsummary");
    const pasteClipboardBtn = q<HTMLButtonElement>("#syfe-lantemp-paste-clipboard");
    const progressEl = q<HTMLElement>("#syfe-lantemp-progress");
    const transfersEl = q<HTMLElement>("#syfe-lantemp-transfers");
    const codeInput = q<HTMLInputElement>("#syfe-lantemp-code");
    const tokenInput = q<HTMLInputElement>("#syfe-lantemp-token");
    const pinInput = q<HTMLInputElement>("#syfe-lantemp-pin");
    const pinEyeBtn = q<HTMLButtonElement>("#syfe-lantemp-pin-eye");
    const pinErrEl = q<HTMLElement>("#syfe-lantemp-pinerr");
    const pathInput = q<HTMLInputElement>("#syfe-lantemp-pathinput");
    if (isMobileFrontend()) {
        pathInput.placeholder = "输入共享文件夹中的路径（如 shared://Download/文件 或子文件夹），回车添加";
        q<HTMLButtonElement>("#syfe-lantemp-pickfile").style.display = "none";
        q<HTMLButtonElement>("#syfe-lantemp-pickdir").style.display = "none";
    }
    const msgInput = q<HTMLInputElement>("#syfe-lantemp-msg");
    const recvEnabled = q<HTMLInputElement>("#syfe-lantemp-recv-enabled");
    const autoAccept = q<HTMLInputElement>("#syfe-lantemp-auto-accept");
    const autoAcceptFavorites = q<HTMLInputElement>("#syfe-lantemp-auto-accept-favorites");
    const overwrite = q<HTMLInputElement>("#syfe-lantemp-overwrite");
    const verifyChecksums = q<HTMLInputElement>("#syfe-lantemp-verify-checksums");
    const createChecksums = q<HTMLInputElement>("#syfe-lantemp-create-checksums");
    const saveHistory = q<HTMLInputElement>("#syfe-lantemp-save-history");
    const localSendCompat = q<HTMLInputElement>("#syfe-lantemp-localsend-compat");
    const webShare = q<HTMLInputElement>("#syfe-lantemp-webshare");
    const webShareAutoAccept = q<HTMLInputElement>("#syfe-lantemp-webshare-auto-accept");
    const webShareDownloadAutoAccept = q<HTMLInputElement>("#syfe-lantemp-webshare-download-auto-accept");
    const webReqEl = q<HTMLElement>("#syfe-lantemp-web-requests");
    const webShareSec = q<HTMLElement>("#syfe-lantemp-webshare-sec");
    const webUrlEl = q<HTMLElement>("#syfe-lantemp-weburl");
    const webUrlsEl = q<HTMLElement>("#syfe-lantemp-weburls");
    const webCopyBtn = q<HTMLButtonElement>("#syfe-lantemp-webcopy");
    const webQrBtn = q<HTMLButtonElement>("#syfe-lantemp-webqr");
    const webZoomBtn = q<HTMLButtonElement>("#syfe-lantemp-webzoom");
    const webOpenBtn = q<HTMLButtonElement>("#syfe-lantemp-webopen");
    const webPagesDirBtn = q<HTMLButtonElement>("#syfe-lantemp-webpages-dir");
    const webHintEl = q<HTMLElement>("#syfe-lantemp-webhint");
    const autoFinish = q<HTMLInputElement>("#syfe-lantemp-auto-finish");
    const autoFinishNoteEl = q<HTMLElement>("#syfe-lantemp-autofinish");
    const autoFinishTextEl = q<HTMLElement>("#syfe-lantemp-autofinish-text");
    const autoFinishCancelBtn = q<HTMLButtonElement>("#syfe-lantemp-autofinish-cancel");
    const closeBtn = q<HTMLButtonElement>("#syfe-lantemp-close");
    const textMsgInput = q<HTMLTextAreaElement>("#syfe-lantemp-textmsg");
    const sendTextBtn = q<HTMLButtonElement>("#syfe-lantemp-send-text");
    const recvPinInput = q<HTMLInputElement>("#syfe-lantemp-recv-pin");
    const recvPinEyeBtn = q<HTMLButtonElement>("#syfe-lantemp-recv-pin-eye");
    const genPinBtn = q<HTMLButtonElement>("#syfe-lantemp-gen-pin");
    const webSharePinInput = q<HTMLInputElement>("#syfe-lantemp-webshare-pin");
    const webSharePinEyeBtn = q<HTMLButtonElement>("#syfe-lantemp-webshare-pin-eye");
    const webSharePinGenBtn = q<HTMLButtonElement>("#syfe-lantemp-webshare-pin-gen");
    const webSharePinSaveBtn = q<HTMLButtonElement>("#syfe-lantemp-webshare-pin-save");
    const webSharePinHintEl = q<HTMLElement>("#syfe-lantemp-webshare-pinhint");
    const dirInput = q<HTMLInputElement>("#syfe-lantemp-dir");
    const sendBtn = q<HTMLButtonElement>("#syfe-lantemp-send");
    const cancelBtn = q<HTMLButtonElement>("#syfe-lantemp-cancel");
    const localEl = q<HTMLElement>("#syfe-lantemp-local");
    const codeInfoEl = q<HTMLElement>("#syfe-lantemp-codeinfo");
    const dirInfoEl = q<HTMLElement>("#syfe-lantemp-dirinfo");
    const historyEl = q<HTMLElement>("#syfe-lantemp-history");
    const connectBtn = q<HTMLButtonElement>("#syfe-lantemp-connect");
    // 0.6.926：连接测试请求槽位；输入修改、切换页签、选择设备或关闭窗口时立即中止在途探测。
    const connectSlot = createLanTempScanSlot();
    const dlSecEl = q<HTMLElement>("#syfe-lantemp-dl");
    const dlPrepareBtn = q<HTMLButtonElement>("#syfe-lantemp-dl-prepare");
    const dlAllBtn = q<HTMLButtonElement>("#syfe-lantemp-dl-all");
    const dlInfoEl = q<HTMLElement>("#syfe-lantemp-dl-info");
    const dlFilesEl = q<HTMLElement>("#syfe-lantemp-dl-files");
    const shareStartBtn = q<HTMLButtonElement>("#syfe-lantemp-share-start");
    const shareCancelBtn = q<HTMLButtonElement>("#syfe-lantemp-share-cancel");
    const shareStopBtn = q<HTMLButtonElement>("#syfe-lantemp-share-stop");
    const shareInfoEl = q<HTMLElement>("#syfe-lantemp-share-info");
    let shareScanAbort: AbortController | null = null;
    let shareScanPathChanged = false;
    let shareScanMessage = "";
    const sendModeSelect = q<HTMLSelectElement>("#syfe-lantemp-send-mode");
    const sendModeHelpBtn = q<HTMLButtonElement>("#syfe-lantemp-send-mode-help");
    const sendLinkBtn = q<HTMLButtonElement>("#syfe-lantemp-send-link");
    const modeHintEl = q<HTMLElement>("#syfe-lantemp-mode-hint");
    const jobsSecEl = q<HTMLElement>("#syfe-lantemp-jobs-sec");
    const jobsInfoEl = q<HTMLElement>("#syfe-lantemp-jobs-info");
    const jobsClearBtn = q<HTMLButtonElement>("#syfe-lantemp-jobs-clear");
    const jobsEl = q<HTMLElement>("#syfe-lantemp-jobs");
    const recentEl = q<HTMLElement>("#syfe-lantemp-recent");
    const whatsNewEl = q<HTMLElement>("#syfe-lantemp-whatsnew");
    const whatsNewTextEl = q<HTMLElement>("#syfe-lantemp-whatsnew-text");
    const whatsNewOpenBtn = q<HTMLButtonElement>("#syfe-lantemp-whatsnew-open");
    const whatsNewDismissBtn = q<HTMLButtonElement>("#syfe-lantemp-whatsnew-dismiss");
    const addTextBtn = q<HTMLButtonElement>("#syfe-lantemp-add-text");
    const textQueueEl = q<HTMLElement>("#syfe-lantemp-textqueue");
    let pendingTexts: Array<{id: string; text: string}> = [];
    let editingTextId = "";
    let textSeq = 0;

    // 更新后接收页横幅（参考 LocalSend e843158c）：优先展示本次更新标题，可查看完整说明或关闭本版本提示。
    const bannerVersion = currentPluginVersion(plugin);
    let whatsNewNotes: ReleaseNote[] = [];
    const activeBanner = activeReleaseNotesBanner(bannerVersion);
    if (activeBanner) {
        whatsNewNotes = activeBanner.notes;
        const labels = whatsNewNotes.map(n => String(n.title || `v${n.version}`).trim()).filter(Boolean);
        whatsNewTextEl.textContent = `已更新至 v${bannerVersion}：${labels.join("、") || "查看本次更新内容"}`;
        whatsNewEl.hidden = false;
    }
    whatsNewOpenBtn.addEventListener("click", () => {
        if (!whatsNewNotes.length) return;
        const notes = whatsNewNotes.slice();
        clearReleaseNotesBanner();
        whatsNewEl.hidden = true;
        whatsNewNotes = [];
        openReleaseNotesDialog(plugin, notes, {updateOnly: true});
    });
    whatsNewDismissBtn.addEventListener("click", () => {
        dismissReleaseNotesBanner(bannerVersion);
        whatsNewEl.hidden = true;
        whatsNewNotes = [];
        showMessage("已关闭本版本更新提示", 2200, "info");
    });

    const renderTextQueue = (): void => {
        if (!pendingTexts.length) {
            textQueueEl.hidden = true;
            textQueueEl.innerHTML = "";
            return;
        }
        textQueueEl.hidden = false;
        textQueueEl.innerHTML = `<div class="syfe-lantemp__textqueuehead">
                <span class="syfe-lantemp__label">发送清单中的文本消息（${pendingTexts.length}）</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-text-clear="1" title="清空清单中的全部文本消息">清空文本</button>
            </div>` + pendingTexts.map(item => {
            if (editingTextId === item.id) {
                return `<div class="syfe-lantemp__textitem syfe-lantemp__textitem--editing" data-temp-text-item="${esc(item.id)}">
                    <textarea class="b3-text-field fn__block syfe-lantemp__textmsg" id="syfe-lantemp-textqueue-edit" rows="2" maxlength="200000">${esc(item.text)}</textarea>
                    <div class="syfe-lantemp__row">
                        <button class="b3-button b3-button--outline" data-temp-text-save="${esc(item.id)}">保存</button>
                        <button class="b3-button b3-button--text" data-temp-text-cancel="1">取消</button>
                        <span class="syfe-lantemp__muted">保存后随文件一起发送；单条文本发给第三方互传客户端时会内联展示</span>
                    </div>
                </div>`;
            }
            const preview = buildLanTempMessageLabel(item.text).replace(/\s+/g, " ").trim();
            const tooltip = buildLanTempMessageTooltip(item.text);
            return `<div class="syfe-lantemp__textitem" data-temp-text-item="${esc(item.id)}">
                <span class="syfe-lantemp__pathkind syfe-lantemp__pathkind--text" title="文本消息将以 message-日期时间.txt 发送">文本</span>
                <span class="syfe-lantemp__textpreview" title="${esc(tooltip)}">${esc(preview)}</span>
                <span class="syfe-lantemp__muted">${esc(fmtSize(new TextEncoder().encode(item.text).length))}</span>
                <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-text-edit="${esc(item.id)}" title="编辑这条文本消息">编辑</button>
                <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-text-remove="${esc(item.id)}" title="从发送清单移除这条文本消息">移除</button>
            </div>`;
        }).join("");
    };

    const renderRecentDevices = (): void => {
        const list = listLanTempRecentDevices();
        if (!list.length) {
            recentEl.hidden = true;
            recentEl.innerHTML = "";
            return;
        }
        recentEl.hidden = false;
        recentEl.innerHTML = `<span class="syfe-lantemp__muted">最近连接：</span>` + list.map(d => `
            <button class="b3-button b3-button--text syfe-lantemp__recentitem" data-temp-recent-url="${esc(d.baseUrl)}" title="重新连接 ${esc(d.name)}（${esc(d.baseUrl)}）">${esc(d.name)} <span class="syfe-lantemp__muted">${esc(d.baseUrl.replace(/^https?:\/\//, ""))}</span></button>
        `).join("") + `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-recent-clear="1" title="清空最近连接的设备">清空</button>`;
    };

    let lastJobsHtml = "";
    const renderJobs = (): void => {
        const jobs = listLanTempOutgoingJobs();
        const running = jobs.filter(j => j.status === "running").length;
        jobsSecEl.hidden = sendMode !== "multiple" && !jobs.length;
        if (jobsSecEl.hidden) {
            lastJobsHtml = "";
            return;
        }
        jobsInfoEl.textContent = jobs.length
            ? `进行中 ${running} / 共 ${jobs.length}`
            : "多设备发送已开启：点击设备或「发送」即创建后台任务，可连续发送给多台设备，关闭窗口后继续运行";
        jobsClearBtn.hidden = !jobs.some(j => j.status !== "running");
        const html = jobs.length ? jobs.map((job: LanTempOutgoingJob) => {
            const p = job.progress || {stage: "scanning", message: "", current: 0, total: 0, bytesDone: 0, bytesTotal: 0};
            const pct = job.status === "done"
                ? 100
                : (Number(p.bytesTotal) > 0 ? Math.min(100, Math.round((Number(p.bytesDone) || 0) / Number(p.bytesTotal) * 100)) : 0);
            const statusText = job.status === "running"
                ? (p.message || "准备发送…")
                : job.status === "done"
                    ? (job.resultText || `发送完成：${job.sentFiles} 个文件（${fmtSize(job.totalBytes)}）`)
                    : job.status === "cancelled"
                        ? "已取消发送"
                        : (job.error || "发送失败");
            const proto = job.protocol === "localsend" ? `第三方 v2${job.tls ? " HTTPS" : ""}` : "思源设备";
            const jobFiles = Array.isArray(job.files) ? job.files : [];
            const doneCount = jobFiles.filter(f => f.status === "done").length;
            const skippedCount = jobFiles.filter(f => f.status === "skipped").length;
            const failedCount = jobFiles.filter(f => f.status === "failed").length;
            const cancelledCount = jobFiles.filter(f => f.status === "cancelled").length;
            const failedRetryCount = Math.max(0, Number(job.retryableFailedFiles) || 0);
            const statusLabelOf = (status: string): string => status === "done"
                ? "完成"
                : status === "skipped"
                    ? "跳过"
                    : status === "failed"
                        ? "失败"
                        : status === "cancelled"
                            ? "已取消"
                            : status === "sending"
                                ? "发送中"
                                : "待发送";
            const filesHtml = jobFiles.length ? `<div class="syfe-lantemp__jobfiles">${jobFiles.slice(0, 50).map((f, idx) => {
                const detail = f.status === "failed" && f.error
                    ? f.error
                    : f.status === "cancelled" && f.size > 0 && (Number(f.bytesDone) || 0) > 0
                        ? `已发送 ${fmtSize(f.bytesDone || 0)} / ${fmtSize(f.size)}`
                        : f.status === "sending" && f.size > 0
                            ? `${Math.min(100, Math.round(((Number(f.bytesDone) || 0) / f.size) * 100))}% · ${fmtSize(f.bytesDone || 0)} / ${fmtSize(f.size)}`
                            : f.size > 0
                                ? fmtSize(f.size)
                                : "";
                return `<div class="syfe-lantemp__jobfile syfe-lantemp__jobfile--${esc(f.status)}" data-job-file-index="${idx}" data-job-file-status="${esc(f.status)}" title="${esc(f.rel)}${f.error ? ` · ${esc(f.error)}` : ""}">
                    <span class="syfe-lantemp__jobfilestate">${esc(statusLabelOf(f.status))}</span>
                    <span class="syfe-lantemp__jobfilename">${esc(f.rel)}</span>
                    <span class="syfe-lantemp__jobfiledetail">${esc(detail)}</span>
                </div>`;
            }).join("")}${jobFiles.length > 50 ? `<div class="syfe-lantemp__jobfilesmore">另有 ${jobFiles.length - 50} 个文件未展开</div>` : ""}</div>` : "";
            const fileSummary = jobFiles.length
                ? `<div class="syfe-lantemp__jobfilesum" data-job-files-total="${jobFiles.length}" data-job-files-done="${doneCount}" data-job-files-skipped="${skippedCount}" data-job-files-failed="${failedCount}" data-job-files-cancelled="${cancelledCount}">${esc(formatLanTempOutgoingFileSummary(jobFiles))}</div>`
                : "";
            return `<div class="syfe-lantemp__job syfe-lantemp__job--${job.status}" data-job-id="${esc(job.id)}" data-job-status="${job.status}">
                <div class="syfe-lantemp__jobhead">
                    <span class="syfe-lantemp__jobtarget" title="${esc(job.targetBaseUrl)}">${esc(job.targetName)}</span>
                    <span class="syfe-lantemp__jobproto">${esc(proto)}</span>
                    <span class="syfe-lantemp__jobstatus">${esc(statusText)}</span>
                    <span class="fn__flex-1"></span>
                    ${job.status === "error" && failedRetryCount > 0
                        ? `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-job-retry-failed="${esc(job.id)}" type="button" title="仅对未送达的文件创建新的后台发送任务（保留相对路径）">重试失败文件 (${failedRetryCount})</button>` : ""}
                    ${job.status === "error" && job.retryable
                        ? `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-job-retry="${esc(job.id)}" type="button" title="沿用原目标和发送清单重新创建后台发送任务">重试</button>` : ""}
                    ${job.status === "running"
                        ? `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-job-cancel="${esc(job.id)}" type="button">取消</button>`
                        : `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-job-dismiss="${esc(job.id)}" type="button">移除</button>`}
                </div>
                ${fileSummary}
                ${job.status === "running" ? `<div class="syfe-lantemp__jobbar"><span class="syfe-lantemp__jobfill" style="width:${pct}%"></span></div>
                <div class="syfe-lantemp__jobmeta">${esc(p.message || "")}${pct ? ` · ${pct}%` : ""}</div>` : ""}
                ${filesHtml}
            </div>`;
        }).join("") : `<div class="syfe-lantemp__jobs-empty">暂无后台发送任务。选择文件后点击附近设备、最近连接或「发送」即可创建 1:n 后台任务。</div>`;
        if (html !== lastJobsHtml) {
            lastJobsHtml = html;
            jobsEl.innerHTML = html;
        }
    };

    const syncSendModeControls = (): void => {
        if (sendModeSelect.value !== sendMode) sendModeSelect.value = sendMode;
        modeHintEl.textContent = sendMode === "multiple" ? "多设备后台并行 · 关闭窗口继续发送" : "单设备前台发送 · 关闭窗口会取消当前发送";
        renderJobs();
    };

    let lastPeersHtml = "";
    let lastTransfersHtml = "";
    let lastProgressHtml = "";
    let lastHistoryHtml = "";
    let lastWebReqHtml = "";
    let lastDlHtml = "";
    let dlBusy = false;
    let dlInfo = "";
    let dlPrepared: {key: string; sessionId: string; files: LanTempDownloadFileView[]} | null = null;
    // 0.6.928：共享下载获取列表与下载共用请求槽位；切换设备、修改 PIN（仅取消列表请求）或关闭窗口时立即中止旧请求。
    const dlSlot = createLanTempScanSlot();
    let dlOp: "" | "prepare" | "download" = "";
    /** 接收进度速率样本（每请求缓存上一轮字节与时间；参考 LocalSend ProgressPage measureSpeed）。 */
    const tempRateCache = new Map<string, {t: number; bytes: number; speedBps: number}>();
    let sendStartedAt = 0;

    const cancelActiveScan = (): void => {
        if (!scanSlot.abort()) return;
        const btn = root.querySelector<HTMLButtonElement>("#syfe-lantemp-scan-ls");
        if (btn) {
            btn.disabled = false;
            btn.textContent = "扫描互传设备";
        }
    };

    const cancelTempConnect = (): boolean => {
        const active = connectSlot.abort();
        if (active) {
            connectBtn.disabled = false;
            connectBtn.textContent = "连接";
        }
        return active;
    };
    const onConnectInputChanged = (): void => { cancelTempConnect(); };
    codeInput.addEventListener("input", onConnectInputChanged);
    tokenInput.addEventListener("input", onConnectInputChanged);

    const setTab = (tab: "send" | "receive"): void => {
        if (tab !== "send") {
            cancelActiveScan();
            cancelTempConnect();
        }
        activeTab = tab;
        root.querySelectorAll<HTMLElement>("[data-temp-tab]").forEach(el => {
            el.classList.toggle("syfe-lantemp__tab--active", el.dataset.tempTab === tab);
        });
        root.querySelectorAll<HTMLElement>("[data-pane]").forEach(el => {
            el.hidden = el.dataset.pane !== tab;
        });
        const rect = root.querySelector<HTMLElement>(".b3-dialog__action");
        if (rect) rect.dataset.tab = tab;
        sendBtn.style.display = tab === "send" ? "" : "none";
        cancelBtn.hidden = !(tab === "send" && busy);
        if (tab === "receive") {
            syncReceiveControls();
            renderTransfers(true);
            renderHistory(true);
            renderWebDownloadRequests(true);
        } else {
            renderPeers(true);
            renderSendProgress(true);
        }
    };

    const syncPinVisibilityLabel = (input: HTMLInputElement, btn: HTMLButtonElement): void => {
        btn.textContent = input.type === "password" ? "显示" : "隐藏";
        btn.setAttribute("aria-pressed", input.type === "password" ? "false" : "true");
    };
    const hidePinError = (): void => {
        pinErrEl.hidden = true;
        pinErrEl.textContent = "";
    };
    const showPinError = (msg: string): void => {
        pinErrEl.textContent = msg;
        pinErrEl.hidden = !msg;
    };
    const syncPinHint = (): void => {
        const need = selectedTarget?.pinRequired === true || manualTarget?.pinRequired === true;
        pinInput.classList.toggle("syfe-lantemp__pin--need", need);
        pinInput.placeholder = need
            ? "对端设置了接收 PIN：请填写后发送"
            : "接收 PIN（对端设置了接收 PIN 时填写，可留空）";
    };

    const renderWebShareControls = (): void => {
        const enabled = plugin.config?.lanTempWebShareEnabled === true;
        webShare.checked = enabled;
        webShareAutoAccept.checked = plugin.config?.lanTempWebShareAutoAccept === true;
        webShareDownloadAutoAccept.checked = plugin.config?.lanTempWebShareDownloadAutoAccept === true;
        const independentWebPin = lanTempWebShareHasIndependentPin(plugin);
        const webPinRequired = lanTempWebSharePinRequired(plugin);
        if (document.activeElement !== webSharePinInput) webSharePinInput.value = String(plugin.config?.lanTempWebSharePin || "");
        syncPinVisibilityLabel(webSharePinInput, webSharePinEyeBtn);
        webSharePinHintEl.textContent = independentWebPin
            ? "独立 PIN 仅作用于网页互传与第三方 v2 上传/下载；附近设备临时接收、连接码与发现仍使用接收 PIN。留空并保存可关闭独立 PIN、改回沿用接收 PIN。"
            : (webPinRequired
                ? "未设置独立 PIN，当前网页互传与第三方 v2 上传/下载沿用接收 PIN；填写并保存后立即切换为独立 PIN，附近设备临时接收仍使用接收 PIN。"
                : "未设置接收 PIN 或独立 PIN，当前网页互传与第三方 v2 上传/下载无需 PIN；填写并保存后浏览器与第三方 v2 上传/下载必须填写该独立 PIN，附近设备临时接收仍保持免 PIN。");
        const url = enabled ? lanTempWebShareUrl(plugin) : "";
        const urls = enabled ? lanTempWebShareUrls(plugin) : [];
        const httpsUrl = enabled ? lanTempWebShareHttpsUrl(plugin) : "";
        const httpsUrls = enabled ? lanTempWebShareHttpsUrls(plugin) : [];
        webUrlEl.textContent = enabled ? (url || "正在生成网页地址…") : "网页互传未开启";
        webUrlEl.title = url || "";
        // 参考 LocalSend WebSharePage：按本机可用网卡/地址逐条展示入口，每条均可复制/二维码/放大
        const urlEntries = enabled
            ? [
                ...urls.map((u, i) => ({url: u, kind: i === 0 ? "HTTP 主地址" : "HTTP 其他网卡"})),
                ...httpsUrls.map(u => ({url: u, kind: "HTTPS 旁路"})),
            ]
            : [];
        if (urlEntries.length > 1) {
            webUrlsEl.hidden = false;
            webUrlsEl.innerHTML = `<div class="syfe-lantemp__weburls-title">本机可用地址（${urlEntries.length} 个，按网卡逐一列出）</div>`
                + urlEntries.map(entry => `<div class="syfe-lantemp__weburlrow" data-weburl="${esc(entry.url)}">
                    <span class="syfe-lantemp__weburlkind">${esc(entry.kind)}</span>
                    <span class="syfe-lantemp__weburltext" title="${esc(entry.url)}">${esc(entry.url)}</span>
                    <span class="syfe-lantemp__weburlops">
                        <button type="button" class="b3-button b3-button--text" data-webcopy-url="${esc(entry.url)}">复制</button>
                        <button type="button" class="b3-button b3-button--text" data-webqr-url="${esc(entry.url)}">二维码</button>
                        <button type="button" class="b3-button b3-button--text" data-webzoom-url="${esc(entry.url)}">放大</button>
                    </span>
                </div>`).join("");
        } else {
            webUrlsEl.hidden = true;
            webUrlsEl.innerHTML = "";
        }
        const pages: LanTempWebSharePagesSnapshot = webSharePagesSnapshot || {
            desktop: !isMobileFrontend(),
            dir: resolveLanTempWebSharePagesDir(plugin),
            files: [],
            loaded: [],
            missing: [],
            errors: [],
        };
        webCopyBtn.disabled = !url;
        webQrBtn.disabled = !(url || httpsUrl);
        webZoomBtn.disabled = !(url || httpsUrl);
        webOpenBtn.disabled = !url;
        webPagesDirBtn.disabled = !(pages.desktop && pages.dir);
        const recvOn = plugin.config?.lanTempReceiveEnabled === true;
        const shareActive = isLanTempDownloadShareActive();
        const snap = getLanTempDownloadShareSnapshot(plugin);
        let hint = "";
        if (enabled) {
            if (shareActive) {
                hint = `浏览器打开该地址进入下载页（已共享 ${snap ? snap.fileCount : 0} 个文件）；如需上传可改用 ${lanTempWebShareUrl(plugin, "upload")}${recvOn ? "" : "（需先开启允许临时接收）"}。页面使用${independentWebPin ? "独立网页 PIN" : "接收 PIN"}、自动接收、校验和、逐文件跳过/重命名与接收历史。`;
            } else if (recvOn) {
                hint = `浏览器打开该地址进入上传页；点击「开始共享下载」后同一地址自动切换为下载页。也可追加 ?mode=upload 或 ?mode=download 强制指定；使用${independentWebPin ? "独立网页 PIN" : "接收 PIN"}、自动接收、校验和与接收历史。`;
            } else {
                hint = "网页互传已开启，但尚未开启「允许附近设备临时发送文件到本机」，也没有共享下载；开启任一项后浏览器即可上传或下载。请确认防火墙放行本机局域网服务端口。";
            }
            if (!isLanSyncServerRunning() && !isMobileFrontend()) {
                hint += " 当前局域网服务未运行：请开启「允许附近设备临时发送文件到本机」或点击「开始共享下载」以启动服务。";
            }
            if (httpsUrl) {
                hint += ` HTTPS 旁路也可打开：${httpsUrl}（浏览器需先信任自签证书，无需客户端证书）。`;
            }
            if (urlEntries.length > 1) {
                hint += ` 本机检测到 ${urls.length} 个 HTTP 地址${httpsUrls.length ? `、${httpsUrls.length} 个 HTTPS 地址` : ""}，可在下方地址列表逐条复制、查看二维码或放大显示。`;
            }
            if (plugin.config?.lanTempWebShareAutoAccept === true) {
                hint += " 网页上传已设为自动接收（仍需 PIN 校验，接收记录标注「网页互传」）。";
            }
            if (plugin.config?.lanTempWebShareDownloadAutoAccept === true) {
                hint += " 共享下载已设为自动接受（请求通过 PIN 校验后直接建立下载会话）。";
            }
        } else {
            hint = "默认关闭：开启后同一局域网的电脑/手机浏览器访问该地址即可上传或下载文件；沿用接收 PIN、自动接收、校验和、逐文件跳过/重命名与接收历史。关闭时网页与 /i18n.json 返回 403。";
        }
        if (pages.desktop && pages.dir) {
            if (pages.loaded.length) {
                hint += ` 自定义网页已加载：${pages.loaded.join("、")}（模板目录 ${pages.dir}）。`;
            } else {
                hint += ` 自定义网页模板目录：${pages.dir}（可放入 upload.html、download.html、error-403.html 替换对应内嵌页面，缺失时自动回退内嵌页面）。`;
            }
            if (pages.errors.length) hint += ` 模板读取异常：${pages.errors.join("；")}。`;
        } else if (!pages.desktop) {
            hint += " 自定义网页模板仅桌面端生效，当前端使用内嵌页面。";
        } else {
            hint += " 未找到工作空间下的局域网同步数据目录，无法读取自定义网页模板，使用内嵌页面。";
        }
        webHintEl.textContent = hint;
    };

    // 0.6.693：模板快照异步缓存，避免 800ms 定时刷新每次同步 stat/readFileSync 读取模板文件。
    const ensureWebSharePagesLoaded = (forceReload = false): void => {
        if (closed) return;
        const now = Date.now();
        if (!forceReload) {
            if (webSharePagesInflight) return;
            if (webSharePagesSnapshot && now - webSharePagesLoadedAt < 5000) return;
        }
        const seq = ++webSharePagesRequestSeq;
        webSharePagesInflight = true;
        void getLanTempWebSharePagesSnapshotAsync(plugin).then((pages) => {
            if (closed || seq !== webSharePagesRequestSeq) return;
            webSharePagesInflight = false;
            webSharePagesSnapshot = pages;
            webSharePagesLoadedAt = Date.now();
            renderWebShareControls();
        }).catch(() => {
            if (closed || seq !== webSharePagesRequestSeq) return;
            webSharePagesInflight = false;
        });
    };

    const syncWebShareControls = (forceReload = false): void => {
        ensureWebSharePagesLoaded(forceReload);
        renderWebShareControls();
    };

    const renderWebDownloadRequests = (force = false): void => {
        const active = isLanTempDownloadShareActive();
        const reqs = active ? listLanTempWebDownloadRequests() : [];
        const snap = getLanTempDownloadShareSnapshot(plugin);
        let html = "";
        if (!active) {
            html = `<div class="syfe-lantemp__empty">当前未共享下载；点击「开始共享下载」后，浏览器或第三方客户端发出的下载请求会显示在这里等待确认。</div>`;
        } else if (!reqs.length) {
            const autoOn = plugin.config?.lanTempWebShareDownloadAutoAccept === true;
            html = `<div class="syfe-lantemp__empty">暂无共享下载请求${autoOn ? "（已开启自动接受，新请求将直接建立下载会话）" : "；对方请求下载后会在本列表等待接受或拒绝"}。</div>`;
        } else {
            html = reqs.map(req => {
                const pending = req.status === "pending";
                const label = req.deviceInfo || "浏览器/局域网客户端";
                return `<div class="syfe-lantemp__transfer syfe-lantemp__transfer--${pending ? "pending" : "completed"}" data-webdl-id="${esc(req.id)}">
                    <div class="syfe-lantemp__transferhead">
                        <b title="${esc(label)}">${esc(label.length > 48 ? label.slice(0, 48) + "…" : label)}</b>
                        <span class="syfe-lantemp__muted">${fmtTime(req.createdAt)} · ${esc(req.ip || "")}</span>
                        <span class="fn__flex-1"></span>
                        <span class="syfe-lantemp__status">${pending ? "等待确认" : "已接受"}</span>
                    </div>
                    <div class="syfe-lantemp__transfermeta">请求下载本机共享的 ${snap ? snap.fileCount : 0} 个文件（${snap ? fmtSize(snap.totalBytes) : "0 B"}）</div>
                    ${pending ? `<div class="syfe-lantemp__actions">
                        <button class="b3-button b3-button--outline" data-webdl-accept="${esc(req.id)}">接受下载</button>
                        <button class="b3-button b3-button--text" data-webdl-decline="${esc(req.id)}">拒绝</button>
                    </div>` : ""}
                </div>`;
            }).join("");
        }
        if (!force && html === lastWebReqHtml) return;
        lastWebReqHtml = html;
        webReqEl.innerHTML = html;
    };

    const renderShareControls = (): void => {
        const snap = getLanTempDownloadShareSnapshot(plugin);
        const scanning = shareScanAbort !== null;
        shareStartBtn.hidden = !!snap || scanning;
        shareStartBtn.disabled = !!snap || scanning;
        if (sendLinkBtn) sendLinkBtn.disabled = scanning;
        shareCancelBtn.hidden = !scanning;
        shareCancelBtn.disabled = false;
        shareStopBtn.hidden = !snap;
        const pendingDl = snap?.pendingDownloads || 0;
        shareInfoEl.textContent = scanning
            ? `${shareScanMessage || "正在扫描共享文件…"}（点击「取消扫描」停止）`
            : snap
                ? `共享中：${snap.fileCount} 个文件 · ${fmtSize(snap.totalBytes)}${snap.pinRequired ? " · 需要 PIN" : ""}${Array.isArray(snap.skippedSymlinks) && snap.skippedSymlinks.length ? ` · 已跳过 ${snap.skippedSymlinks.length} 个符号链接` : ""}${pendingDl > 0 ? ` · ${pendingDl} 个下载请求等待确认` : ""}${snap.autoAcceptDownloads ? " · 下载自动接受" : ""}（关闭窗口即停止）`
                : "未共享下载";
        syncWebShareControls();
        renderWebDownloadRequests(true);
    };

    const stopShareIfPathChanged = (): void => {
        // 0.6.927：不仅是已生效的共享，进行中的共享扫描也绑定当前文件清单；清单变化时立即取消旧扫描，避免移除文件后仍按旧快照发布共享。
        const effect = lanTempShareSelectionChange(!!shareScanAbort, isLanTempDownloadShareActive());
        if (!effect.cancelScan && !effect.stopShare) return;
        if (effect.cancelScan && shareScanAbort) {
            shareScanPathChanged = true;
            shareScanMessage = "正在取消扫描…";
            try { shareScanAbort.abort(); } catch { /* 忽略 */ }
        }
        if (effect.stopShare) {
            stopLanTempDownloadShare();
            refreshLanDiscovery();
        }
        renderShareControls();
        if (effect.message) showMessage(effect.message, 2500, "info");
    };

    const dlKeyForTarget = (): string => {
        if (!selectedTarget || selectedTarget.protocol !== "localsend") return "";
        return `${selectedTarget.baseUrl}|${normalizeLanTempPin(pinInput.value)}|${selectedTarget.fingerprint || ""}`;
    };

    const renderDownloadSection = (force = false): void => {
        const isLocalSend = selectedTarget?.protocol === "localsend";
        if (!selectedTarget || !isLocalSend) {
            dlPrepared = null;
            dlInfo = "";
        } else if (dlPrepared && dlPrepared.key !== dlKeyForTarget()) {
            dlPrepared = null;
            dlInfo = "";
        }
        const shown = !!selectedTarget && isLocalSend;
        const key = dlKeyForTarget();
        const prepared = dlPrepared && dlPrepared.key === key ? dlPrepared : null;
        const total = prepared ? prepared.files.reduce((sum, f) => sum + f.size, 0) : 0;
        const defaultInfo = prepared
            ? (prepared.files.length ? `已获取 ${prepared.files.length} 个共享文件 · ${fmtSize(total)} · 保存到 ${receiveDirDisplay || "默认接收目录"}` : "对方共享列表为空")
            : (selectedTarget?.download ? "对方公告支持共享下载；点击「查看共享文件」获取列表。" : "点击「查看共享文件」探测对方是否开启共享下载（v2.2）。");
        const infoText = dlInfo || defaultInfo;
        const rows = prepared?.files.length
            ? prepared.files.slice(0, 50).map((f, i) => `
                <div class="syfe-lantemp__pathitem" title="${esc(f.fileName)}">
                    <span class="syfe-lantemp__pathname">${esc(f.fileName)}</span>
                    <span class="syfe-lantemp__muted">${fmtSize(f.size)}</span>
                    <button class="b3-button b3-button--text" data-dl-file="${i}"${dlBusy || busy ? " disabled" : ""}>下载</button>
                </div>`).join("")
                + (prepared.files.length > 50 ? `<div class="syfe-lantemp__muted">… 其余 ${prepared.files.length - 50} 个文件可用「全部下载」</div>` : "")
            : "";
        const html = shown ? `${esc(infoText)}|${rows}|${prepared?.files.length ? prepared.files.length : 0}` : "";
        if (!force && html === lastDlHtml) return;
        lastDlHtml = html;
        dlSecEl.hidden = !shown;
        if (!shown) {
            dlFilesEl.innerHTML = "";
            return;
        }
        dlPrepareBtn.disabled = dlBusy || busy;
        dlPrepareBtn.textContent = dlBusy ? "获取中…" : "查看共享文件";
        dlAllBtn.hidden = !prepared?.files.length;
        dlAllBtn.disabled = dlBusy || busy;
        dlAllBtn.textContent = dlBusy ? "处理中…" : "全部下载";
        dlInfoEl.textContent = infoText;
        dlFilesEl.innerHTML = rows;
    };

    const cancelDownloadOp = (notice = "", scope: "all" | "prepare" = "all"): boolean => {
        if (scope === "prepare" && dlOp !== "prepare") return false;
        if (!dlSlot.abort()) return false;
        dlOp = "";
        dlBusy = false;
        dlInfo = "";
        dlPrepared = null;
        if (!closed) {
            renderDownloadSection(true);
            if (notice) showMessage(notice, 2500, "info");
        }
        return true;
    };

    const syncReceiveControls = (): void => {
        recvEnabled.checked = plugin.config?.lanTempReceiveEnabled === true;
        autoAccept.checked = plugin.config?.lanTempAutoAccept === true && plugin.config?.lanTempAutoAcceptFavoritesOnly !== true;
        autoAcceptFavorites.checked = plugin.config?.lanTempAutoAcceptFavoritesOnly === true;
        overwrite.checked = plugin.config?.lanTempOverwrite === true;
        verifyChecksums.checked = plugin.config?.lanTempVerifyChecksums !== false;
        createChecksums.checked = plugin.config?.lanTempCreateChecksums === true;
        saveHistory.checked = plugin.config?.lanTempSaveHistory !== false;
        localSendCompat.checked = plugin.config?.lanTempLocalSendCompat !== false;
        webShare.checked = plugin.config?.lanTempWebShareEnabled === true;
        webShareAutoAccept.checked = plugin.config?.lanTempWebShareAutoAccept === true;
        if (isMobileFrontend()) {
            // LocalSend v2 直连接收依赖电脑端内置 HTTP 服务；手机端没有本地监听端口，不展示该选项
            const compatLabel = localSendCompat.closest(".syfe-lantemp__check") as HTMLElement | null;
            if (compatLabel) {
                compatLabel.hidden = true;
                compatLabel.style.display = "none";
            }
            if (webShareSec) {
                webShareSec.hidden = true;
                webShareSec.style.display = "none";
            }
        } else if (webShareSec) {
            webShareSec.hidden = false;
            webShareSec.style.display = "";
        }
        autoFinish.checked = plugin.config?.lanTempAutoFinish === true;
        if (document.activeElement !== recvPinInput) recvPinInput.value = String(plugin.config?.lanTempReceivePin || "");
        syncPinVisibilityLabel(recvPinInput, recvPinEyeBtn);
        if (document.activeElement !== dirInput) dirInput.value = String(plugin.config?.lanTempReceiveDir || "");
        dirInfoEl.textContent = `实际保存位置：${receiveDirDisplay || "正在解析…"}`;
        const code = lanTempConnectionString(plugin);
        codeInfoEl.textContent = code || (recvEnabled.checked ? "正在生成连接码…" : "开启临时接收后生成连接码");
        const ips = lanLocalIPv4(plugin);
        const visualHashtags = buildLanTempVisualHashtags(ips);
        const visualText = visualHashtags.join(" ");
        localEl.textContent = `${lanDeviceDisplayName(plugin)}${visualText ? ` · ${visualText}` : ""}${ips.length ? ` · ${ips[0]}` : ""}`;
        localEl.title = ips.length
            ? `本机地址：${ips.join("、")}${visualText ? `\n局域网互传识别码：${visualText}（对端在地址框输入末位数字即可探测同网段主机）` : ""}`
            : "未检测到可用的局域网 IPv4 地址；临时接收仍可通过连接码访问";
        localEl.setAttribute("data-lantemp-hashtags", visualText);
        syncPinHint();
        syncWebShareControls();
    };

    const refreshReceiveDirDisplay = async (): Promise<string> => {
        const seq = ++receiveDirSeq;
        let dir = "";
        try {
            dir = String(await resolveLanTempReceiveDirAsync(plugin) || "");
        } catch {
            dir = "";
        }
        if (!closed && seq === receiveDirSeq) {
            receiveDirDisplay = dir;
            syncReceiveControls();
            renderDownloadSection(true);
            if (activeTab === "receive") renderTransfers(true);
        }
        return dir || receiveDirDisplay;
    };

    // 发送清单图片缩略图（参考 LocalSend SmartFileThumbnail）：仅桌面端读取本机栅格图片生成 Blob URL，
    // 限制单张大小与总数避免阻塞界面/占用内存；超限、非图片、读取失败、移动端均回退现有类型徽标。
    const LAN_TEMP_THUMB_MAX_BYTES = 8 * 1024 * 1024;
    const LAN_TEMP_THUMB_MAX_COUNT = 24;
    const LAN_TEMP_THUMB_MIME: Record<string, string> = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg",
        ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".avif": "image/avif",
        ".ico": "image/x-icon", ".svg": "image/svg+xml",
    };
    const tempThumbUrls = new Map<string, string>();
    let tempThumbCreated = 0;
    const tempThumbPending = new Set<string>();
    const pickedPathInfoCache = new Map<string, {isDir: boolean; missing: boolean; size?: number}>();
    const pickedPathInfoPending = new Set<string>();

    const revokeTempThumbUrls = (): void => {
        for (const u of tempThumbUrls.values()) {
            if (!u) continue;
            try { URL.revokeObjectURL(u); } catch { /* 忽略 */ }
        }
        tempThumbUrls.clear();
        tempThumbPending.clear();
        tempThumbCreated = 0;
    };

    const getClipboardThumbUrl = (f: {id: string; mime: string; bytes: Uint8Array}): string => {
        if (isMobileFrontend()) return "";
        const key = `clip:${f.id}:${f.bytes.length}`;
        if (tempThumbUrls.has(key)) return tempThumbUrls.get(key) || "";
        if (tempThumbCreated >= LAN_TEMP_THUMB_MAX_COUNT || f.bytes.length <= 0 || f.bytes.length > LAN_TEMP_THUMB_MAX_BYTES) {
            tempThumbUrls.set(key, "");
            return "";
        }
        try {
            const blob = new Blob([f.bytes as any], {type: f.mime || "image/png"});
            const url = URL.createObjectURL(blob);
            tempThumbUrls.set(key, url);
            tempThumbCreated++;
            return url;
        } catch {
            tempThumbUrls.set(key, "");
            return "";
        }
    };

    const getPathThumbUrl = (p: string, size?: number): string => {
        if (isMobileFrontend()) return "";
        const mime = LAN_TEMP_THUMB_MIME[lanTempExtSuffix(p)];
        if (!mime) return "";
        const knownSize = typeof size === "number" ? size : -1;
        const key = `path:${p}:${knownSize}`;
        if (tempThumbUrls.has(key)) return tempThumbUrls.get(key) || "";
        if (tempThumbCreated >= LAN_TEMP_THUMB_MAX_COUNT || (knownSize >= 0 && (knownSize <= 0 || knownSize > LAN_TEMP_THUMB_MAX_BYTES))) {
            tempThumbUrls.set(key, "");
            return "";
        }
        if (!getNativeRequire()) return "";
        if (tempThumbPending.has(key)) return "";
        // 0.6.694：缩略图读取改为异步（优先 fs.promises），首次返回占位，完成后重绘界面。
        tempThumbPending.add(key);
        void readLanTempPickedThumbAsync(p, {mime, maxBytes: LAN_TEMP_THUMB_MAX_BYTES}).then(res => {
            tempThumbPending.delete(key);
            if (closed) return;
            if (!res.bytes || !res.bytes.length || tempThumbCreated >= LAN_TEMP_THUMB_MAX_COUNT) {
                tempThumbUrls.set(key, "");
                return;
            }
            try {
                const blob = new Blob([res.bytes as any], {type: res.mime || mime});
                const url = URL.createObjectURL(blob);
                tempThumbUrls.set(key, url);
                tempThumbCreated++;
                if (pickedPaths.includes(p)) {
                    renderPaths();
                    if (typeof renderSendProgress === "function") renderSendProgress();
                }
            } catch {
                tempThumbUrls.set(key, "");
            }
        }).catch(() => {
            tempThumbPending.delete(key);
            if (!closed) tempThumbUrls.set(key, "");
        });
        return "";
    };

    const bindTempThumbFallbacks = (container: HTMLElement): void => {
        container.querySelectorAll<HTMLImageElement>("img[data-temp-thumb-img]").forEach(img => {
            if (img.dataset.tempThumbBound === "1") return;
            img.dataset.tempThumbBound = "1";
            img.addEventListener("error", () => {
                const wrap = img.closest("[data-temp-thumb-wrap]") as HTMLElement | null;
                if (!wrap) return;
                if (wrap.dataset.tempThumbKind === "row") {
                    const span = document.createElement("span");
                    const cat = wrap.dataset.fallbackCat || "file";
                    span.className = `syfe-lantemp__pathkind syfe-lantemp__pathkind--${cat}`;
                    span.title = wrap.dataset.fallbackTitle || "";
                    span.textContent = wrap.dataset.fallbackLabel || "文件";
                    wrap.replaceWith(span);
                } else {
                    wrap.remove();
                }
            });
        });
    };

    const describePickedPath = (p: string): {isDir: boolean; missing: boolean; size?: number; pending?: boolean} => {
        if (/[\\/]$/.test(p)) return {isDir: true, missing: false};
        if (isMobileFrontend()) return {isDir: false, missing: false};
        const cached = pickedPathInfoCache.get(p);
        if (cached) return cached;
        if (!getNativeRequire()) return {isDir: false, missing: false};
        if (pickedPathInfoPending.has(p)) return {isDir: false, missing: false, pending: true};
        // 0.6.694：路径元信息异步 stat 并缓存，避免每次重绘/定时刷新同步阻塞界面。
        pickedPathInfoPending.add(p);
        void describeLanTempPickedPathAsync(p).then(info => {
            pickedPathInfoPending.delete(p);
            if (closed) return;
            pickedPathInfoCache.set(p, info);
            if (pickedPaths.includes(p)) renderPaths();
        }).catch(() => {
            pickedPathInfoPending.delete(p);
            if (!closed) {
                const fallback = {isDir: false, missing: true};
                pickedPathInfoCache.set(p, fallback);
                if (pickedPaths.includes(p)) renderPaths();
            }
        });
        return {isDir: false, missing: false, pending: true};
    };

    const renderPaths = (): void => {
        if (!pickedPaths.length && !pendingClipboardFiles.length) {
            pathSummaryEl.hidden = true;
            pathSummaryEl.innerHTML = "";
            replaceHtmlPreservingScroll(pathsEl, `<div class="syfe-lantemp__empty">还没有选择文件或文件夹</div>`);
            return;
        }
        const mobile = isMobileFrontend();
        const infos = pickedPaths.map(describePickedPath);
        const summary = summarizeLanTempPickItems(infos);
        const hasPendingInfo = infos.some(info => info.pending);
        const clipboardBytes = pendingClipboardFiles.reduce((n, f) => n + f.bytes.length, 0);
        const countBits: string[] = [];
        if (summary.fileCount > 0) countBits.push(`${summary.fileCount} 个文件`);
        if (summary.dirCount > 0) countBits.push(`${summary.dirCount} 个文件夹`);
        if (pendingClipboardFiles.length > 0) countBits.push(`${pendingClipboardFiles.length} 张剪贴板图片`);
        if (summary.missingCount > 0) countBits.push(`${summary.missingCount} 项不可用`);
        const bits: string[] = [];
        if (hasPendingInfo) bits.push("正在读取文件信息…");
        else if (summary.fileCount > 0) bits.push(`文件合计 ${fmtSize(summary.fileBytes)}`);
        if (summary.dirCount > 0) bits.push(`${summary.dirCount} 个文件夹发送前扫描`);
        if (pendingClipboardFiles.length > 0) bits.push(`剪贴板图片 ${fmtSize(clipboardBytes)}`);
        if (summary.missingCount > 0) bits.push(`${summary.missingCount} 项路径不可用`);
        const totalCount = summary.pathCount + pendingClipboardFiles.length;
        pathSummaryEl.hidden = false;
        pathSummaryEl.innerHTML = `<span class="syfe-lantemp__pathcount" data-pick-count="1">已选择 ${totalCount} 项：${countBits.join(" · ") || "0 个文件"}</span>
            <span class="syfe-lantemp__muted" data-pick-size="1">${esc(bits.length ? bits.join(" · ") : "文件大小将在发送前统计")}</span>
            <span class="fn__flex-1"></span>
            <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-clear-paths="1" title="清空全部已选文件/文件夹与剪贴板图片">清空全部</button>`;
        const pathRows = pickedPaths.map((p, i) => {
            const info = infos[i];
            const kind = getLanTempFileKindInfo(p, info.isDir);
            const meta = info.pending ? "正在读取…" : (info.missing ? "路径不可用" : (info.isDir ? "文件夹" : (typeof info.size === "number" ? fmtSize(info.size) : "")));
            const thumbUrl = !mobile && !info.isDir && !info.missing && !info.pending && kind.category === "image" ? getPathThumbUrl(p, info.size) : "";
            const kindBadge = `<span class="syfe-lantemp__pathkind syfe-lantemp__pathkind--${kind.category}" title="${esc(kind.title)}">${esc(kind.label)}</span>`;
            const kindHtml = thumbUrl
                ? `<span class="syfe-lantemp__paththumb" data-temp-thumb-wrap="1" data-temp-thumb-kind="row" data-temp-path-thumb="${i}" data-fallback-cat="${esc(kind.category)}" data-fallback-title="${esc(kind.title)}" data-fallback-label="${esc(kind.label)}"><img data-temp-thumb-img="1" src="${esc(thumbUrl)}" alt="${esc(kind.title)}" /></span>`
                : kindBadge;
            return `
            <div class="syfe-lantemp__pathitem${info.missing ? " is-missing" : ""}" data-path-row="${i}" title="${esc(p)}">
                ${kindHtml}
                <span class="syfe-lantemp__pathname">${esc(p)}</span>
                <span class="syfe-lantemp__muted">${esc(meta)}</span>
                ${mobile ? "" : `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-open-path="${i}" title="用默认应用打开文件或文件夹">打开</button>`}
                <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-remove-path="${i}">移除</button>
            </div>`;
        }).join("");
        const clipRows = pendingClipboardFiles.map((f, i) => {
            const thumbUrl = getClipboardThumbUrl(f);
            const kindHtml = thumbUrl
                ? `<span class="syfe-lantemp__paththumb" data-temp-thumb-wrap="1" data-temp-thumb-kind="row" data-temp-clip-thumb="${i}" data-fallback-cat="image" data-fallback-title="来自剪贴板的图片" data-fallback-label="图片"><img data-temp-thumb-img="1" src="${esc(thumbUrl)}" alt="来自剪贴板的图片" /></span>`
                : `<span class="syfe-lantemp__pathkind syfe-lantemp__pathkind--image" title="来自剪贴板的图片">图片</span>`;
            return `
            <div class="syfe-lantemp__pathitem" data-clipboard-row="${i}" title="${esc(f.name)}（来自剪贴板的图片）">
                ${kindHtml}
                <span class="syfe-lantemp__pathname">${esc(f.name)}</span>
                <span class="syfe-lantemp__muted">${esc(fmtSize(f.bytes.length))} · 剪贴板</span>
                <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-remove-clipboard="${i}" title="从发送清单移除这张剪贴板图片">移除</button>
            </div>`;
        }).join("");
        replaceHtmlPreservingScroll(pathsEl, pathRows + clipRows);
        bindTempThumbFallbacks(pathsEl);
    };

    const addPaths = (paths: string[]): {added: number; duplicates: number} => {
        let added = 0;
        let duplicates = 0;
        for (const raw of paths) {
            const p = String(raw || "").trim();
            if (!p) continue;
            if (pickedPaths.includes(p)) {
                duplicates++;
                continue;
            }
            pickedPaths.push(p);
            pickedPathInfoCache.delete(p);
            added++;
        }
        if (added) {
            renderPaths();
            stopShareIfPathChanged();
        }
        return {added, duplicates};
    };

    const hasSendSelection = (): boolean => pickedPaths.length > 0 || pendingTexts.length > 0 || pendingClipboardFiles.length > 0;
    const autoPickFilesIfEmpty = async (onlyFiles = false): Promise<void> => {
        const hasSelection = onlyFiles ? pickedPaths.length > 0 : hasSendSelection();
        if (closed || !shouldLanTempAutoPickBeforeAction0620(hasSelection, isMobileFrontend(), autoPickBusy)) return;
        autoPickBusy = true;
        try {
            // 桌面端无已选内容时先弹出文件选择器，取消或无结果时保持原流程（参考 LocalSend fba682ff / 6192d439）
            const paths = await pickNativePaths("file");
            if (!closed && paths.length) addPaths(paths);
        } catch {
            // 选择器异常按取消处理，不阻断后续提示
        } finally {
            autoPickBusy = false;
        }
    };
    const autoPickForTarget = async (targetName?: string): Promise<void> => {
        const before = pickedPaths.length;
        await autoPickFilesIfEmpty(false);
        if (closed) return;
        const added = pickedPaths.length - before;
        if (added > 0) {
            showMessage(`已选择 ${added} 项文件或文件夹，点击「发送」发送给 ${targetName || selectedTarget?.name || "当前设备"}`, 3200, "info");
        }
    };

    const renderPeers = (force = false): void => {
        const peers = listLanPeers();
        const favList = listLanTempFavorites();
        const cache: typeof peerCache = [];
        for (const p of peers) {
            if (!p.address || !p.port) continue;
            const senderId = String(p.tempSenderId || "");
            const fav = favList.find(f => f.deviceId === p.deviceId || (!!senderId && (f.senderId === senderId || f.deviceId === senderId)));
            const isLocalSend = p.protocol === "localsend";
            const rawTls = isLocalSend && (p.tls === true || !!p.certFingerprint);
            const fallbackBase = `${rawTls ? "https" : "http"}://${formatLanHostForUrl(p.address)}:${p.port}`;
            const fallbackFp = isLocalSend ? String(rawTls ? (p.certFingerprint || p.tempSenderId || "") : (p.tempSenderId || "")) : "";
            const preferred = resolveLanPreferredBaseUrl(p.deviceId, fallbackBase, fallbackFp);
            const tls = isLocalSend ? (preferred?.source === "channel" ? preferred.protocol === "https" : rawTls) : false;
            cache.push({
                name: fav?.customAlias ? (fav.name || p.name || "局域网设备") : (p.name || (isLocalSend ? "局域网互传设备" : "SiYuan 设备")),
                baseUrl: preferred?.baseUrl || fallbackBase,
                token: p.tempToken || "",
                peerId: p.deviceId,
                protocol: isLocalSend ? "localsend" : undefined,
                tls: tls || undefined,
                fingerprint: resolveLanLocalSendPinnedFingerprint({
                    localSend: isLocalSend,
                    tls,
                    fallbackFingerprint: fallbackFp,
                    channelFingerprint: preferred?.source === "channel" ? preferred.fingerprint : undefined,
                }),
                version: isLocalSend ? String(p.version || "") : undefined,
                tempEnabled: isLocalSend ? p.tempEnabled !== false : (p.tempEnabled === true && !!p.tempToken),
                address: p.address,
                port: p.port,
                pinRequired: p.tempPinRequired === true,
                favorite: isLanTempFavorite(p.deviceId) || (!!senderId && isLanTempFavorite(senderId)),
                download: isLocalSend && p.hasDownload === true,
            });
        }
        // 收藏设备即使离线（或不在同一网段）也保留在列表中，可用保存的令牌/地址与指纹直达发送
        for (const fav of listLanTempFavorites()) {
            if (!fav.address || !fav.port) continue;
            const already = cache.some(p => p.peerId === fav.deviceId
                || (!!fav.senderId && p.peerId === fav.senderId)
                || (!!fav.tempToken && p.token === fav.tempToken));
            if (already) continue;
            const isLocalSend = fav.protocol === "localsend" || String(fav.deviceId || "").startsWith("localsend:");
            const rawFavTls = isLocalSend && fav.tls === true;
            const favFallbackBase = `${rawFavTls ? "https" : "http"}://${formatLanHostForUrl(fav.address)}:${fav.port}`;
            const favFallbackFp = isLocalSend ? String(fav.fingerprint || "") : "";
            const favPreferred = resolveLanPreferredBaseUrl(fav.deviceId, favFallbackBase, favFallbackFp);
            const favTls = isLocalSend ? (favPreferred?.source === "channel" ? favPreferred.protocol === "https" : rawFavTls) : false;
            cache.push({
                name: fav.name || "局域网设备",
                baseUrl: favPreferred?.baseUrl || favFallbackBase,
                token: fav.tempToken || "",
                peerId: fav.deviceId,
                protocol: isLocalSend ? "localsend" : undefined,
                tls: favTls || undefined,
                fingerprint: resolveLanLocalSendPinnedFingerprint({
                    localSend: isLocalSend,
                    tls: favTls,
                    fallbackFingerprint: favFallbackFp,
                    channelFingerprint: favPreferred?.source === "channel" ? favPreferred.fingerprint : undefined,
                }),
                version: isLocalSend ? String(fav.version || "") : undefined,
                tempEnabled: isLocalSend ? true : !!fav.tempToken,
                address: fav.address,
                port: fav.port,
                pinRequired: fav.pinRequired === true,
                favorite: true,
                offline: true,
            });
        }
        peerCache = cache;
        if (!selectedTarget && pendingTarget) {
            selectedTarget = pendingTarget;
            manualTarget = manualTarget || {...pendingTarget};
            pendingTarget = null;
        }
        if (!selectedTarget) {
            const first = cache.find(p => p.tempEnabled);
            if (first) {
                selectedTarget = {
                    name: first.name,
                    baseUrl: first.baseUrl,
                    token: first.token,
                    peerId: first.peerId,
                    pinRequired: first.pinRequired === true,
                    protocol: first.protocol,
                    tls: first.tls,
                    fingerprint: first.fingerprint,
                    download: first.download === true,
                };
            }
        }
        const cards: typeof peerCache = [...cache];
        if (manualTarget && !cards.some(p => p.peerId === manualTarget!.peerId)) {
            cards.push({...manualTarget, tempEnabled: true, address: "", port: 0, pinRequired: manualTarget.pinRequired === true});
        }
        const selectedKey = selectedTarget ? `${selectedTarget.peerId}|${selectedTarget.baseUrl}` : "";
        const verifyFp = canVerifyDeviceIdentity() && canVerifyLanTempTargetIdentity(selectedTarget) ? String(selectedTarget?.fingerprint || "") : "";
        verifyTargetRowEl.hidden = !verifyFp;
        verifyTargetBtn.disabled = !verifyFp;
        if (verifyFp) {
            verifyTargetBtn.dataset.verifyFingerprint = verifyFp;
            verifyTargetBtn.dataset.verifyName = String(selectedTarget?.name || "局域网设备");
        } else {
            delete verifyTargetBtn.dataset.verifyFingerprint;
            delete verifyTargetBtn.dataset.verifyName;
        }
        const html = cards.length ? cards.map(p => {
            const key = `${p.peerId}|${p.baseUrl}`;
            const on = key === selectedKey;
            const clickable = p.tempEnabled;
            const addr = p.address ? `${formatLanHostForDisplay(p.address)}:${p.port}` : p.baseUrl;
            const protoBadge = lanProtocolBadgeHtml(p.protocol, p.tls);
            const tags = [
                p.protocol === "localsend" ? `第三方互传 v2${p.version ? " · " + p.version : ""}` : "",
                p.download ? "可共享下载" : "",
                p.favorite ? (p.offline ? "收藏设备 · 离线缓存" : "收藏设备") : "",
                p.pinRequired && p.tempEnabled ? "需要 PIN" : "",
            ].filter(Boolean).join(" · ");
            const meta = p.tempEnabled
                ? `${tags ? tags + " · " : ""}${addr}`
                : `${addr} · 未开启临时接收`;
            return `<button class="syfe-lantemp__peer${on ? " syfe-lantemp__peer--on" : ""}${clickable ? "" : " syfe-lantemp__peer--off"}" data-peer-id="${esc(p.peerId)}" data-peer-url="${esc(p.baseUrl)}"${clickable ? "" : " disabled"}>
                <span class="syfe-lantemp__peericon"><svg><use xlink:href="#iconLink"></use></svg></span>
                <span class="syfe-lantemp__peerbody">
                    <span class="syfe-lantemp__peertop"><span class="syfe-lantemp__peername">${esc(p.name)}</span>${protoBadge}</span>
                    <span class="syfe-lantemp__peermeta">${esc(meta)}</span>
                </span>
                ${on ? `<span class="syfe-lantemp__peercheck">已选择</span>` : ""}
            </button>`;
        }).join("") : `<div class="syfe-lantemp__empty">暂未发现设备：请确认两台设备在同一 Wi-Fi/热点，或使用下方手动连接码。</div>`;
        syncPinHint();
        renderDownloadSection();
        if (!force && html === lastPeersHtml) return;
        lastPeersHtml = html;
        peersEl.innerHTML = html;
    };

    const renderSendThumbs = (): string => {
        if (isMobileFrontend()) return "";
        const out: string[] = [];
        for (const p of pickedPaths) {
            if (out.length >= 8) break;
            const info = describePickedPath(p);
            if (info.isDir || info.missing || info.pending || getLanTempFileKindInfo(p, false).category !== "image") continue;
            const url = getPathThumbUrl(p, info.size);
            if (url) out.push(`<span class="syfe-lantemp__sendthumb" data-temp-thumb-wrap="1" data-temp-thumb-kind="strip" title="${esc(p)}"><img data-temp-thumb-img="1" src="${esc(url)}" alt="" /></span>`);
        }
        for (const f of pendingClipboardFiles) {
            if (out.length >= 8) break;
            const url = getClipboardThumbUrl(f);
            if (url) out.push(`<span class="syfe-lantemp__sendthumb" data-temp-thumb-wrap="1" data-temp-thumb-kind="strip" title="${esc(f.name)}"><img data-temp-thumb-img="1" src="${esc(url)}" alt="" /></span>`);
        }
        return out.join("");
    };

    const renderSendProgress = (force = false): void => {
        let html = "";
        if (progress) {
            const pct = progress.bytesTotal > 0 ? Math.min(100, Math.round(progress.bytesDone / progress.bytesTotal * 100)) : (progress.stage === "waiting" ? 0 : 100);
            const sendThumbs = renderSendThumbs();
            if (sendThumbs) html += `<div class="syfe-lantemp__sendthumbs" data-send-thumbs="1">${sendThumbs}</div>`;
            html += `<div class="syfe-lantemp__bar"><i style="width:${pct}%"></i></div>`;
            let statsText = "";
            if (progress.bytesTotal > 0 && progress.stage !== "done" && busy && sendStartedAt > 0) {
                // 参考 LocalSend 8e999736：不足 500 KiB 或起止同毫秒时不显示速度与剩余时间。
                const speed = measureLanTempSpeed(sendStartedAt, null, progress.bytesDone) ?? 0;
                const remaining = Math.max(0, progress.bytesTotal - progress.bytesDone);
                const eta = speed > 0 ? Math.ceil(remaining / speed) : null;
                if (speed > 0) statsText = ` · 速度 ${formatLanTempSpeed(speed)}${eta !== null ? ` · 剩余约 ${formatLanTempDuration(eta)}` : ""}`;
            }
            html += `<div class="syfe-lantemp__msg">${esc(progress.message)}${progress.bytesTotal > 0 ? ` · ${fmtSize(progress.bytesDone)} / ${fmtSize(progress.bytesTotal)}` : ""}${statsText}</div>`;
        }
        if (sendResult) html += `<div class="syfe-lantemp__ok">${esc(sendResult)}</div>`;
        if (sendError) html += `<div class="syfe-lantemp__err">${esc(sendError)}</div>`;
        if (!html) html = `<div class="syfe-lantemp__hint">选择附近设备与文件后点「发送」，对方确认后开始传输。</div>`;
        if (!force && html === lastProgressHtml) return;
        lastProgressHtml = html;
        progressEl.innerHTML = html;
        bindTempThumbFallbacks(progressEl);
        sendBtn.disabled = busy;
        sendBtn.textContent = busy ? "发送中…" : "发送";
        cancelBtn.hidden = !busy;
    };

    const renderTransfers = (force = false): void => {
        const ae = document.activeElement as HTMLElement | null;
        if (!force && ae && transfersEl.contains(ae) && /^(INPUT|TEXTAREA)$/.test(ae.tagName || "")) return;
        snapshots = listLanTempTransfers();
        const now = Date.now();
        // 参考 LocalSend ProgressPage：接收会话完成后按 autoFinish 设置进入 3 秒自动关闭倒计时。
        let receiveJustCompleted = false;
        for (const t of snapshots) {
            if (t.status === "pending" || t.status === "accepted" || t.status === "receiving") {
                receiveAutoSeenIds.add(t.id);
            } else if (t.status === "completed" && receiveAutoSeenIds.has(t.id) && !receiveAutoHandledIds.has(t.id)) {
                receiveAutoHandledIds.add(t.id);
                receiveJustCompleted = true;
            }
        }
        const hasInFlightReceive = snapshots.some(t => t.status === "pending" || t.status === "accepted" || t.status === "receiving");
        if (receiveJustCompleted && !hasInFlightReceive && plugin.config?.lanTempAutoFinish === true && !closed) {
            scheduleAutoFinish("接收");
        }
        const liveIds = new Set(snapshots.map(t => t.id));
        for (const id of Array.from(tempRateCache.keys())) {
            if (!liveIds.has(id)) tempRateCache.delete(id);
        }
        const pendingCount = snapshots.filter(t => t.status === "pending").length;
        badgeEl.hidden = pendingCount <= 0;
        badgeEl.textContent = String(pendingCount);
        if (!snapshots.length) {
            const empty = `<div class="syfe-lantemp__empty">暂无临时接收请求。开启上方「允许临时接收」后，同一局域网设备即可看到本机。</div>`;
            if (!force && empty === lastTransfersHtml) return;
            lastTransfersHtml = empty;
            replaceHtmlPreservingScroll(transfersEl, empty);
            return;
        }
        const order: Record<string, number> = {pending: 0, accepted: 1, receiving: 2, completed: 3, failed: 4, rejected: 5, cancelled: 6, expired: 7};
        const sorted = [...snapshots].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.createdAt - a.createdAt);
        const html = sorted.map(t => {
            const active = t.status === "accepted" || t.status === "receiving";
            let stats: ReturnType<typeof computeLanTempProgressStats> | null = null;
            if (active) {
                const prev = tempRateCache.get(t.id) || null;
                stats = computeLanTempProgressStats(t, prev, now);
                tempRateCache.set(t.id, {t: now, bytes: Math.max(0, Number(t.receivedBytes) || 0), speedBps: stats.speedBps});
            }
            const pct = stats ? stats.percent : (t.totalBytes > 0 ? Math.min(100, Math.round(t.receivedBytes / t.totalBytes * 100)) : (t.status === "completed" ? 100 : 0));
            const isMessage = typeof t.messagePreview === "string" && t.messagePreview.length > 0;
            const messageText = isMessage ? String(t.messagePreview || "") : "";
            const messageLinkInfo = isMessage ? parseLanTempMessageLink(messageText) : null;
            const messageLink = !!messageLinkInfo;
            let filePreview = "";
            if (isMessage) {
                filePreview = `<div class="syfe-lantemp__msgpreview">${esc(messageText)}</div>`;
            } else if (t.status === "pending") {
                const shown = t.files.slice(0, 60).map((f, i) => {
                    const orig = f.originalRel || f.rel;
                    const statusText = f.skipped ? "已跳过" : (f.rel !== orig ? "已重命名" : "原名");
                    const statusCls = f.skipped ? " is-skipped" : (f.rel !== orig ? " is-renamed" : "");
                    return `
                    <li class="syfe-lantemp__fileedit${f.skipped ? " is-skipped" : ""}" data-temp-file-row="${i}">
                        <input type="checkbox" data-temp-keep-index="${i}" ${f.skipped ? "" : "checked"} title="取消勾选跳过该文件" />
                        <input class="b3-text-field" data-temp-rename-index="${i}" value="${esc(f.rel)}" ${f.skipped ? "disabled" : ""} title="可直接修改保存文件名（含子目录，回车或失焦确认），或点「改名」逐文件编辑" />
                        <span class="syfe-lantemp__filestat${statusCls}" data-temp-file-status="${i}">${statusText}</span>
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-file-edit="${i}" ${f.skipped ? "disabled" : ""} title="打开单文件改名对话框（保留目录与原扩展名）">改名</button>
                        <span class="syfe-lantemp__muted">${fmtSize(f.size)}</span>
                    </li>`;
                }).join("") + (t.files.length > 60 ? `<li class="syfe-lantemp__muted">… 其余 ${t.files.length - 60} 个文件保持原名，不提供逐项编辑</li>` : "");
                filePreview = `<ul class="syfe-lantemp__files syfe-lantemp__files--edit" data-temp-edit-list>${shown}</ul>
                    <div class="syfe-lantemp__hint syfe-lantemp__hint--quick">
                        <span>确认前可取消勾选跳过文件、修改保存文件名，或使用快捷重命名</span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-quick-open="${esc(t.id)}" title="批量计数器或随机 UUID 重命名待接收文件">快捷重命名</button>
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-quick-reset="${esc(t.id)}" title="恢复全部原始文件名并重新勾选">重置</button>
                    </div>`;
            } else {
                const fBytes = Array.isArray(t.fileReceivedBytes) ? t.fileReceivedBytes : [];
                const fDone = Array.isArray(t.fileDone) ? t.fileDone : [];
                filePreview = t.files.slice(0, 12).map((f, i) => {
                    const skipped = f.skipped === true;
                    const done = !skipped && fDone[i] === true;
                    const rec = Math.max(0, Number(fBytes[i]) || 0);
                    const fpct = skipped ? 0 : (f.size > 0 ? Math.min(100, Math.floor(rec / f.size * 100)) : (done ? 100 : 0));
                    let stateText: string;
                    if (skipped) stateText = "已跳过";
                    else if (done) stateText = "已完成";
                    else if (active) stateText = `${fmtSize(rec)} / ${fmtSize(f.size)} · ${fpct}%`;
                    else stateText = fmtSize(f.size);
                    return `<li class="syfe-lantemp__filestate${skipped ? " is-skipped" : ""}" title="${esc(f.rel)}"><span class="syfe-lantemp__filename">${esc(f.rel)}</span><span class="syfe-lantemp__muted">${stateText}</span></li>`;
                }).join("") + (t.files.length > 12 ? `<li class="syfe-lantemp__muted">… 共 ${t.files.length} 个文件</li>` : "");
            }
            const destRow = t.status === "pending"
                ? `<div class="syfe-lantemp__destrow" data-temp-dest-row="1">
                    <span class="syfe-lantemp__muted">接收目录：</span>
                    <span class="syfe-lantemp__destpath" title="${esc(t.savedDir || receiveDirDisplay || "默认接收目录")}">${esc(t.savedDir || receiveDirDisplay || "默认接收目录")}${t.destDir ? "（仅本次）" : "（默认）"}</span>
                    <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-temp-dest-open="${esc(t.id)}" title="仅更改本次接收的保存目录">更改目录</button>
                </div>`
                : "";
            let progressMeta = "";
            if (stats) {
                const speedText = stats.speedBps > 0
                    ? `速度 ${formatLanTempSpeed(stats.speedBps)}${stats.etaSec !== null ? ` · 剩余约 ${formatLanTempDuration(stats.etaSec)}` : ""}`
                    : "正在计算速度…";
                progressMeta = `<div class="syfe-lantemp__progressmeta" data-temp-progress-meta="1">
                    <span data-temp-progress-bytes="1">${fmtSize(t.receivedBytes)} / ${fmtSize(t.totalBytes)}（${stats.percent}%）</span>
                    <span data-temp-progress-speed="1">${speedText}</span>
                    <span data-temp-progress-files="1">已完成 ${stats.finishedFiles}/${stats.totalFiles} 个文件</span>
                </div>`;
            }
            const skippedCount = isMessage ? 0 : t.files.filter(f => f.skipped === true).length;
            const verifiedCount = t.savedFiles.filter(f => f.verified === true).length;
            const savedPreview = isMessage
                ? (t.status === "completed" ? `<div class="syfe-lantemp__saved">文本消息已展示并记入接收历史（不保存为文件）</div>` : "")
                : (t.savedFiles.length
                    ? `<div class="syfe-lantemp__saved">已保存到 ${esc(t.savedDir)}：${t.savedFiles.slice(0, 6).map(f => `${esc(f.rel)}${f.verified ? "（已校验）" : ""}`).join("、")}${t.savedFiles.length > 6 ? ` 等 ${t.savedFiles.length} 个` : ""}${verifiedCount ? ` · SHA-256 校验通过 ${verifiedCount} 个` : ""}</div>`
                    : "");
            let actions = "";
            const verifySenderAction = canVerifyDeviceIdentity() && isLanCertificateFingerprint(t.senderFingerprint)
                ? `<button class="b3-button b3-button--outline" data-temp-verify-sender="${esc(t.id)}" title="与发送方比对联合证书指纹（仅 HTTPS 已验证的发送方证书可用；参考互传协议 接收页验证按钮）">验证发送方</button>`
                : "";
            if (isMessage) {
                const copyAction = `<button class="b3-button b3-button--text" data-temp-msg-copy="${esc(t.id)}">复制文本</button>`;
                const openLinkAction = messageLink
                    ? `<button class="b3-button b3-button--outline" data-temp-msg-open="${esc(t.id)}" data-open-link-kind="${messageLinkInfo && !messageLinkInfo.isWeb ? "external" : "web"}" data-open-link-scheme="${esc(messageLinkInfo?.scheme || "")}" title="${esc(lanTempLinkButtonTitle(messageLinkInfo))}">${esc(lanTempLinkButtonLabel(messageLinkInfo))}</button>`
                    : "";
                if (t.status === "pending") {
                    actions = `${copyAction}${openLinkAction}${verifySenderAction}<button class="b3-button b3-button--outline" data-temp-accept="${esc(t.id)}">接受</button>
                    <button class="b3-button b3-button--text" data-temp-reject="${esc(t.id)}">拒绝</button>`;
                } else if (t.status === "completed") {
                    actions = `${copyAction}${openLinkAction}`;
                } else if (t.status === "accepted" || t.status === "receiving") {
                    actions = `<button class="b3-button b3-button--text" data-temp-cancel="${esc(t.id)}">取消接收</button>`;
                }
            } else if (t.status === "pending") {
                actions = `${verifySenderAction}<button class="b3-button b3-button--outline" data-temp-accept="${esc(t.id)}">接受</button>
                    <button class="b3-button b3-button--text" data-temp-reject="${esc(t.id)}">拒绝</button>`;
            } else if (t.status === "accepted" || t.status === "receiving") {
                actions = `<button class="b3-button b3-button--text" data-temp-cancel="${esc(t.id)}">取消接收</button>`;
            } else if (t.status === "completed") {
                actions = `<button class="b3-button b3-button--text" data-temp-open="${esc(t.id)}">打开接收文件夹</button>`;
            }
            const filesBlock = isMessage ? filePreview : `<ul class="syfe-lantemp__files">${filePreview}</ul>`;
            const elapsedText = t.status === "completed" && !isMessage
                ? ` · 用时 ${formatLanTempDuration(Math.max(0, (t.updatedAt - t.createdAt) / 1000))}`
                : "";
            const metaLine = isMessage
                ? `文本消息 · ${fmtSize(t.totalBytes)}${t.receivedBytes > 0 ? ` · 已收 ${fmtSize(t.receivedBytes)}` : ""}`
                : `${t.files.length} 个文件${skippedCount ? `（跳过 ${skippedCount} 个）` : ""} · 共 ${fmtSize(t.totalBytes)}${t.receivedBytes > 0 ? ` · 已收 ${fmtSize(t.receivedBytes)}` : ""}${elapsedText}`;
            return `<div class="syfe-lantemp__transfer syfe-lantemp__transfer--${t.status}" data-temp-id="${esc(t.id)}">
                <div class="syfe-lantemp__transferhead">
                    <b>${esc(t.senderName || "局域网设备")}</b>
                    <span class="syfe-lantemp__muted">${fmtTime(t.createdAt)}${t.autoAccepted ? (t.autoAcceptedFromWebShare ? " · 自动接收（网页互传）" : t.autoAcceptedFromFavorite ? " · 自动接收（收藏设备）" : " · 自动接收") : ""}</span>
                    <span class="fn__flex-1"></span>
                    <span class="syfe-lantemp__status">${esc(statusText(t.status))}</span>
                </div>
                ${t.message ? `<div class="syfe-lantemp__message">${esc(t.message)}</div>` : ""}
                ${filesBlock}
                ${destRow}
                <div class="syfe-lantemp__transfermeta">${metaLine}</div>
                ${active ? `<div class="syfe-lantemp__bar"><i style="width:${pct}%"></i></div>${progressMeta}` : ""}
                ${t.error ? `<div class="syfe-lantemp__err">${esc(t.error)}</div>` : ""}
                ${savedPreview}
                ${actions ? `<div class="syfe-lantemp__actions">${actions}</div>` : ""}
            </div>`;
        }).join("");
        if (!force && html === lastTransfersHtml) return;
        lastTransfersHtml = html;
        replaceHtmlPreservingScroll(transfersEl, html);
    };

    const renderHistory = (force = false): void => {
        const list = listLanTempHistory(60, plugin);
        let html = "";
        if (!list.length) {
            html = `<div class="syfe-lantemp__empty">暂无接收历史；收到文件后会记录文件名、来源、大小与保存位置（仅保存在本机）。</div>`;
        } else {
            html = `<div class="syfe-lantemp__histlist">` + list.map(h => {
                const isMessage = h.isMessage === true;
                const messageLinkInfo = isMessage ? parseLanTempMessageLink(h.fileName) : null;
                const messageLink = !!messageLinkInfo;
                return `
                <div class="syfe-lantemp__histitem" data-history-id="${esc(h.id)}">
                    <div class="syfe-lantemp__histhead">
                        <span class="syfe-lantemp__histname" title="${esc(isMessage ? "文本消息" : (h.path || h.fileName))}">${isMessage ? "文本消息" : esc(h.fileName)}</span>
                        <span class="syfe-lantemp__muted">${esc(fmtDateTime(h.timestamp))} · ${fmtSize(h.fileSize)}${isMessage ? " · 文本消息" : ""}${h.verified ? " · 已校验" : ""}</span>
                        <span class="fn__flex-1"></span>
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-info="${esc(h.id)}">详情</button>
                        ${isMessage
                            ? (messageLink ? `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-openlink="${esc(h.id)}" data-open-link-kind="${messageLinkInfo && !messageLinkInfo.isWeb ? "external" : "web"}" data-open-link-scheme="${esc(messageLinkInfo?.scheme || "")}" title="${esc(lanTempLinkButtonTitle(messageLinkInfo))}">${esc(lanTempLinkButtonLabel(messageLinkInfo))}</button>` : "")
                            : `${isMobileFrontend() ? "" : `<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-openfile="${esc(h.id)}" title="用默认应用打开已接收文件">打开文件</button>`}<button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-open="${esc(h.id)}">打开位置</button>`}
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-copy="${esc(h.id)}">${isMessage ? "复制文本" : "复制路径"}</button>
                        <button class="b3-button b3-button--text syfe-lantemp__quickbtn" data-history-remove="${esc(h.id)}">移除</button>
                    </div>
                    ${isMessage ? `<div class="syfe-lantemp__msgpreview" title="${esc(h.fileName)}">${esc(h.fileName)}</div>` : ""}
                    <div class="syfe-lantemp__histmeta" title="${esc(h.path)}">${esc(h.senderName || "局域网设备")}${h.message ? `：${esc(h.message)}` : ""}${isMessage ? "" : ` · ${esc(h.path || h.savedDir || "")}`}</div>
                </div>`;
            }).join("") + `</div>`;
        }
        if (!force && html === lastHistoryHtml) return;
        lastHistoryHtml = html;
        replaceHtmlPreservingScroll(historyEl, html);
    };
    let snapshots: LanTempTransferView[] = [];

    const onTempChanged = (): void => {
        renderTransfers(true);
        renderHistory(true);
        syncReceiveControls();
        renderWebDownloadRequests(true);
        syncWebShareControls();
        renderJobs();
    };
    window.addEventListener("syfe:lan-temp-changed", onTempChanged);

    const cancelAutoFinish = (): void => {
        if (autoFinishInterval !== undefined) {
            window.clearInterval(autoFinishInterval);
            autoFinishInterval = undefined;
        }
        autoFinishRemaining = 0;
        if (autoFinishNoteEl) {
            autoFinishNoteEl.hidden = true;
        }
        if (autoFinishTextEl) autoFinishTextEl.textContent = "";
        if (closeBtn) closeBtn.textContent = "关闭";
    };
    const cleanup = (): void => {
        cancelAutoFinish();
        if (closed) return;
        closed = true;
        if (shareScanAbort) {
            try { shareScanAbort.abort(); } catch { /* 忽略 */ }
            shareScanAbort = null;
        }
        cancelActiveScan();
        cancelTempConnect();
        cancelDownloadOp("", "all");
        if (controller) {
            try { controller.abort(); } catch { /* 忽略 */ }
            controller = null;
        }
        busy = false;
        if (isLanTempDownloadShareActive()) {
            try {
                stopLanTempDownloadShare();
                refreshLanDiscovery();
            } catch { /* 忽略 */ }
        }
        if (timer !== undefined) {
            window.clearInterval(timer);
            timer = undefined;
        }
        try { dialogClosedObserver?.disconnect(); } catch { /* 忽略 */ }
        dialogClosedObserver = null;
        window.removeEventListener("syfe:lan-temp-changed", onTempChanged);
        try { dropOverlay.destroy(); } catch { /* 忽略 */ }
        try { closeLanTempNoticeDialog(); } catch { /* 忽略 */ }
        try { closeLanTempConfirmDialog(); } catch { /* 忽略 */ }
        revokeTempThumbUrls();
        releaseUi();
    };
    // 参考 LocalSend ProgressPage 的 3 秒自动关闭倒计时：期间可点「取消」保持窗口，点「关闭」立即关闭。
    const scheduleAutoFinish = (label: "发送" | "接收"): void => {
        if (closed || plugin.config?.lanTempAutoFinish !== true) return;
        cancelAutoFinish();
        autoFinishRemaining = 3;
        const paint = (): void => {
            if (autoFinishNoteEl) autoFinishNoteEl.hidden = false;
            if (autoFinishTextEl) autoFinishTextEl.textContent = `${label}完成，${autoFinishRemaining} 秒后自动关闭`;
            if (closeBtn) closeBtn.textContent = `关闭 (${autoFinishRemaining})`;
        };
        paint();
        autoFinishInterval = window.setInterval(() => {
            if (closed) {
                cancelAutoFinish();
                return;
            }
            autoFinishRemaining -= 1;
            if (autoFinishRemaining <= 0) {
                cancelAutoFinish();
                if (!closed) {
                    cleanup();
                    dialog.destroy();
                }
                return;
            }
            paint();
        }, 1000);
    };
    // MutationObserver cleanup
    if (typeof MutationObserver !== "undefined") {
        dialogClosedObserver = new MutationObserver(() => {
            if (!closed && !dialog.element.isConnected) cleanup();
        });
        dialogClosedObserver.observe(document.body, {childList: true, subtree: true});
    }

    root.querySelectorAll<HTMLElement>("[data-temp-tab]").forEach(el => {
        el.addEventListener("click", () => setTab(el.dataset.tempTab === "receive" ? "receive" : "send"));
    });

    peersEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-peer-id]") as HTMLButtonElement | null;
        if (!btn || btn.disabled) return;
        const peerId = String(btn.dataset.peerId || "");
        const url = String(btn.dataset.peerUrl || "");
        const hit = peerCache.find(p => p.peerId === peerId && p.baseUrl === url);
        if (!hit) return;
        if (!hit.tempEnabled || (hit.protocol !== "localsend" && !hit.token)) {
            showMessage(hit.protocol === "localsend" ? "该局域网互传设备暂不可发送" : "该设备未开启临时接收", 2500, "info");
            return;
        }
        cancelTempConnect();
        cancelDownloadOp("已切换设备，已取消共享下载");
        selectedTarget = {
            name: hit.name,
            baseUrl: hit.baseUrl,
            token: hit.token,
            peerId: hit.peerId,
            pinRequired: hit.pinRequired === true,
            favorite: hit.favorite === true,
            offline: hit.offline === true,
            protocol: hit.protocol,
            tls: hit.tls,
            fingerprint: hit.fingerprint,
            download: hit.download === true,
        };
        renderPeers(true);
        if (!hasSendSelection()) {
            void autoPickForTarget(hit.name).then(() => {
                if (closed || sendMode !== "multiple" || !hasSendSelection()) return;
                const autoTarget = ensureSendTarget();
                if (autoTarget) startBackgroundSend(autoTarget);
            });
            return;
        }
        if (sendMode === "multiple" && hasSendSelection()) {
            const autoTarget = ensureSendTarget();
            if (autoTarget) startBackgroundSend(autoTarget);
        }
    });

    const scanLsBtn = q<HTMLButtonElement>("#syfe-lantemp-scan-ls");
    scanLsBtn.addEventListener("click", async () => {
        if (scanLsBtn.disabled) return;
        const startPlan = lanTempScanLsLifecyclePlan(closed, "start");
        if (!startPlan.proceed) return;
        const handle = scanSlot.begin();
        scanLsBtn.disabled = true;
        scanLsBtn.textContent = "扫描中…";
        try {
            const res = await startLanLocalSendStagedScan({plugin: plugin as any, signal: handle.signal});
            const resultPlan = lanTempScanLsLifecyclePlan(closed, "result", {
                activeTabSend: activeTab === "send",
                aborted: handle.signal.aborted,
                canceled: res?.canceled === true,
            });
            if (!resultPlan.proceed) return;
            if (resultPlan.renderPeers) renderPeers(true);
            if (!resultPlan.showResult) return;
            if (res.found > 0) {
                if (res.escalated) showMessage(`发现 ${res.found} 台局域网互传设备`, 3000, "info");
                else showMessage(`快速发现已确认 ${res.found} 台局域网互传设备（已跳过 /24 子网扫描）`, 3000, "info");
            } else if (!res.escalated) {
                showMessage("快速发现未确认局域网互传设备（已检查公告与收藏设备，已跳过 /24 子网扫描）", 3500, "info");
            } else if (res.interfaces.length) {
                showMessage(`已探测 ${res.scannedInterfaces.length || res.interfaces.length} 个网卡的 /24 子网，未发现局域网互传设备`, 3500, "info");
            } else showMessage("未检测到可扫描的 IPv4 网卡，请检查网络接口白名单/黑名单", 3500, "info");
        } catch (e) {
            const errorPlan = lanTempScanLsLifecyclePlan(closed, "error", {
                activeTabSend: activeTab === "send",
                aborted: handle.signal.aborted,
            });
            if (errorPlan.showError) showMessage(`扫描失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            const stillCurrent = scanSlot.finish(handle);
            const finishPlan = lanTempScanLsLifecyclePlan(closed, "finish");
            if (stillCurrent && finishPlan.resetButton) {
                scanLsBtn.disabled = false;
                scanLsBtn.textContent = "扫描互传设备";
            }
        }
    });

    const applyLocalSendTarget = (lsPing: any, baseUrl: string, prev?: {pinRequired?: boolean; fingerprint?: string}): void => {
        cancelDownloadOp("已切换设备，已取消共享下载");
        const base = String(lsPing?.baseUrl || baseUrl);
        const fp = String(lsPing?.fingerprint || prev?.fingerprint || "");
        manualTarget = {
            name: String(lsPing?.name || base.replace(/^https?:\/\//, "")),
            baseUrl: base,
            token: "",
            peerId: fp ? "localsend:" + fp : "manual:" + base,
            pinRequired: prev?.pinRequired === true,
            protocol: "localsend",
            tls: lsPing?.tls === true,
            fingerprint: fp || undefined,
            download: lsPing?.download === true,
        };
        selectedTarget = manualTarget;
        recordLanTempRecentDevice({
            name: manualTarget.name,
            baseUrl: base,
            protocol: "localsend",
            tls: lsPing?.tls === true,
            fingerprint: fp || undefined,
            pinRequired: manualTarget.pinRequired === true,
        });
        renderPeers(true);
        renderRecentDevices();
        showMessage(`已连接：${manualTarget.name}（第三方互传 v2 接收端${lsPing?.tls ? " · HTTPS" : ""}${lsPing?.version ? " · v" + lsPing.version : ""}，可直接发送）`, 3500, "info");
        void autoPickForTarget(manualTarget.name);
    };

    const connectLocalSendBase = async (baseUrl: string, prev?: {pinRequired?: boolean; fingerprint?: string}): Promise<void> => {
        const handle = connectSlot.begin();
        const reqSnapshot = {code: codeInput.value, token: tokenInput.value};
        connectBtn.disabled = true;
        connectBtn.textContent = "连接中…";
        try {
            // 最近设备/收藏带已保存指纹时固定拨号：HTTPS 固定证书，HTTP 核对声明指纹（参考 LocalSend 179ac170）
            const expectedFingerprint = resolveLanLocalSendPinnedFingerprint({
                localSend: true,
                tls: /^https:/i.test(baseUrl),
                fallbackFingerprint: prev?.fingerprint,
            });
            const lsPing = await lanTempLocalSendProbe(baseUrl, 6000, handle.signal, expectedFingerprint);
            if (handle.signal.aborted || closed || !lanTempConnectStillApplies(reqSnapshot, {code: codeInput.value, token: tokenInput.value})) return;
            applyLocalSendTarget(lsPing, baseUrl, prev);
        } catch (e) {
            if (handle.signal.aborted || closed || (e as any)?.name === "AbortError") return;
            showMessage(`连接失败：${(e as Error)?.message || e}（若对方是 SiYuan 临时接收，请填写连接码或临时令牌；第三方互传 HTTPS 会自动校验对方证书）`, 6000, "error");
        } finally {
            if (connectSlot.finish(handle) && !closed) {
                connectBtn.disabled = false;
                connectBtn.textContent = "连接";
            }
        }
    };

    const connectHashtag = async (code: number): Promise<void> => {
        const hosts = buildLanTempHashtagHosts(code);
        if (!hosts.length) {
            showMessage("未检测到可探测的 IPv4 网卡，请检查网络接口白名单/黑名单", 3500, "error");
            return;
        }
        const handle = connectSlot.begin();
        const reqSnapshot = {code: codeInput.value, token: tokenInput.value};
        connectBtn.disabled = true;
        connectBtn.textContent = "探测中…";
        try {
            const attempts: string[] = [];
            for (const host of hosts) {
                attempts.push(`http://${host}:${LOCALSEND_DEFAULT_PORT}`, `https://${host}:${LOCALSEND_DEFAULT_PORT}`);
            }
            const settled = await Promise.allSettled(attempts.map(async url => ({url, res: await lanTempLocalSendProbe(url, 1500, handle.signal)})));
            if (handle.signal.aborted || closed || !lanTempConnectStillApplies(reqSnapshot, {code: codeInput.value, token: tokenInput.value})) return;
            const hit = settled.find((r): r is PromiseFulfilledResult<{url: string; res: any}> => r.status === "fulfilled");
            if (!hit) {
                showMessage(`在本地网段未找到末位为 ${code} 的第三方互传设备（默认端口 ${LOCALSEND_DEFAULT_PORT}）；请确认对端已开启互传并处于同一 Wi-Fi/热点`, 5000, "error");
                return;
            }
            applyLocalSendTarget(hit.value.res, hit.value.url);
        } catch (e) {
            if (!handle.signal.aborted && !closed && (e as any)?.name !== "AbortError") {
                showMessage(`连接失败：${(e as Error)?.message || e}`, 5000, "error");
            }
        } finally {
            if (connectSlot.finish(handle) && !closed) {
                connectBtn.disabled = false;
                connectBtn.textContent = "连接";
            }
        }
    };

    recentEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        if (target.closest("[data-temp-recent-clear]")) {
            clearLanTempRecentDevices();
            renderRecentDevices();
            return;
        }
        const btn = target.closest("[data-temp-recent-url]") as HTMLElement | null;
        if (!btn || connectBtn.disabled) return;
        const url = String(btn.dataset.tempRecentUrl || "");
        const hit = listLanTempRecentDevices().find(d => d.baseUrl === url);
        if (!hit) return;
        void connectLocalSendBase(hit.baseUrl, hit);
    });

    connectBtn.addEventListener("click", async () => {
        const raw = codeInput.value.trim();
        if (!raw) {
            showMessage("先填写对端地址或粘贴连接码", 2500, "error");
            return;
        }
        const hashtagCode = tokenInput.value.trim() ? null : parseLanTempHashtagCode(raw);
        if (hashtagCode !== null) {
            await connectHashtag(hashtagCode);
            return;
        }
        const parsed = parseLanTempConnectionString(raw, tokenInput.value.trim());
        if (!parsed) {
            showMessage("无法识别连接码或地址", 3000, "error");
            return;
        }
        if (!parsed.token) {
            if (/^syfe-(?:temp|lan):\/\//i.test(raw)) {
                showMessage("缺少临时令牌：请粘贴完整 syfe-temp:// 连接码，或在右侧填写临时令牌", 4000, "error");
                return;
            }
            const lsAddr = parseLanTempLocalSendAddress(raw);
            if (!lsAddr) {
                showMessage("无法识别地址：请填写 192.168.1.5:39099（SiYuan 连接码）、192.168.1.5[:53317]（第三方互传 v2 地址），或 1–254 末位数字", 4000, "error");
                return;
            }
            await connectLocalSendBase(lsAddr.baseUrl);
            return;
        }
        const handle = connectSlot.begin();
        const reqSnapshot = {code: codeInput.value, token: tokenInput.value};
        connectBtn.disabled = true;
        connectBtn.textContent = "连接中…";
        try {
            const ping = await lanTempPing(parsed, 6000, handle.signal);
            if (handle.signal.aborted || closed || !lanTempConnectStillApplies(reqSnapshot, {code: codeInput.value, token: tokenInput.value})) return;
            cancelDownloadOp("已切换设备，已取消共享下载");
            manualTarget = {
                name: String(ping?.name || parsed.baseUrl.replace(/^https?:\/\//, "")),
                baseUrl: parsed.baseUrl,
                token: parsed.token,
                peerId: "manual:" + parsed.baseUrl,
                pinRequired: ping?.pinRequired === true,
            };
            selectedTarget = manualTarget;
            renderPeers(true);
            if (manualTarget.pinRequired) {
                showMessage(`已连接：${manualTarget.name}（需要接收 PIN，请填写后发送）`, 3500, "info");
                pinInput.focus();
            } else {
                showMessage(`已连接：${manualTarget.name}（临时接收已开启）`, 3000, "info");
            }
            void autoPickForTarget(manualTarget.name);
        } catch (e) {
            if (handle.signal.aborted || closed || (e as any)?.name === "AbortError") return;
            showMessage(`连接失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            if (connectSlot.finish(handle) && !closed) {
                connectBtn.disabled = false;
                connectBtn.textContent = "连接";
            }
        }
    });

    let qrScanBusy = false;
    q<HTMLButtonElement>("#syfe-lantemp-scan-qr").addEventListener("click", () => {
        if (!lanTempQrScanActionPlan(closed, qrScanBusy, "pending").allowed) return;
        qrScanBusy = true;
        cancelTempConnect();
        void (async () => {
            try {
                const text = await pickAndDecodeLanQrImage();
                if (!lanTempQrScanActionPlan(closed, false, "empty").allowed) return;
                if (!text) return;
                const parsed = parseLanScannedQrPayload(text, plugin);
                if (!parsed) {
                    if (lanTempQrScanActionPlan(closed, false, "invalid").showMessage) showMessage("图片中未识别到有效二维码，或内容不是连接码/地址/设备 ID", 4000, "error");
                    return;
                }
                if (parsed.kind === "device" && !parsed.baseUrl) {
                    if (lanTempQrScanActionPlan(closed, false, "needsBase").showMessage) showMessage(parsed.resolvedFrom === "self"
                        ? "这是本机设备 ID 二维码；发送时请扫描对端设备 ID 二维码或对端连接码"
                        : "识别到设备 ID，但当前局域网未发现该设备；请确认对方在线且已开启临时接收", 4500, "error");
                    return;
                }
                const fill = lanTempQrScanActionPlan(closed, false, "fill");
                if (!fill.apply) return;
                if (parsed.kind === "connection") {
                    codeInput.value = parsed.raw;
                } else if (parsed.kind === "http" || parsed.kind === "device") {
                    codeInput.value = parsed.baseUrl;
                }
                if (parsed.token) tokenInput.value = parsed.token;
                if (parsed.pin && parsed.pin !== "*") pinInput.value = parsed.pin;
                if (parsed.peerName) {
                    if (fill.showMessage) showMessage(`已识别二维码：${parsed.peerName}，请点击连接`, 3000, "info");
                } else if (parsed.pin === "*") {
                    if (fill.showMessage) showMessage("已识别二维码；对端需要接收 PIN，请填写 PIN 后点击连接", 3500, "info");
                } else {
                    if (fill.showMessage) showMessage("已识别二维码并填入，请点击连接", 2500, "info");
                }
            } catch (e) {
                if (lanTempQrScanActionPlan(closed, false, "error").showMessage) showMessage(`识图失败：${(e as Error)?.message || e}`, 3500, "error");
            } finally {
                if (lanTempQrScanActionPlan(closed, false, "pending").resetBusy) qrScanBusy = false;
            }
        })();
    });

    const downloadSharedFiles = async (files: LanTempDownloadFileView[]): Promise<void> => {
        const target = selectedTarget;
        const prepared = dlPrepared;
        if (!target || target.protocol !== "localsend" || !prepared || dlBusy) return;
        if (busy) {
            showMessage("正在发送文件，请稍候再下载", 2500, "info");
            return;
        }
        const items = files.filter(f => prepared.files.some(x => x.id === f.id));
        if (!items.length) return;
        const handle = dlSlot.begin();
        dlOp = "download";
        dlBusy = true;
        let done = 0;
        let savedDir = "";
        const errors: string[] = [];
        try {
            for (let i = 0; i < items.length; i++) {
                if (handle.signal.aborted || closed) break;
                const f = items[i];
                dlInfo = `正在下载 ${i + 1}/${items.length}：${f.fileName}…`;
                renderDownloadSection(true);
                try {
                    // 参考 LocalSend 02e478ec / 22d6f2b7：共享下载高频分片进度最多 50 次/秒刷新，完成字节帧直通。
                    const dlProgressSampler = createLanTempProgressSampler<number>((n) => {
                        if (handle.signal.aborted || closed) return;
                        dlInfo = `正在下载 ${i + 1}/${items.length}：${f.fileName}（${fmtSize(n)} / ${fmtSize(f.size)}）`;
                        if (dlInfoEl.textContent !== dlInfo) dlInfoEl.textContent = dlInfo;
                    }, {immediate: (n) => {
                        const total = Number(f.size) || 0;
                        return total > 0 && n >= total;
                    }});
                    const res = await lanTempLocalSendDownloadFile(target.baseUrl, {
                        sessionId: prepared.sessionId,
                        fileId: f.id,
                        fileName: f.fileName,
                        size: f.size,
                        sha256: f.sha256,
                        mtimeMs: f.mtimeMs,
                        mtimeNs: f.mtimeNs,
                        atimeMs: f.atimeMs,
                        atimeNs: f.atimeNs,
                        fingerprint: target.fingerprint,
                        timeoutMs: 20000,
                        signal: handle.signal,
                        onProgress: (n) => { dlProgressSampler.push(n); },
                    });
                    done++;
                    savedDir = res.savedDir;
                } catch (e) {
                    if ((e as any)?.name === "AbortError" || handle.signal.aborted || closed) break;
                    errors.push(`${f.fileName}：${(e as Error)?.message || e}`);
                }
            }
        } finally {
            // 0.6.982：下载阶段结束，忙碌清理延后到收尾读取接收目录之后，避免并发第二次下载覆盖收尾状态。
        }
        try {
            let finishDir = savedDir || receiveDirDisplay;
            const finish = lanTempDownloadFinishPlan(closed, handle.signal.aborted, errors.length > 0, !!finishDir);
            if (finish.resolveDir) {
                try {
                    finishDir = await resolveLanTempReceiveDirAsync(plugin);
                } catch (e) {
                    if (lanTempMainAsyncUiApplies(closed)) {
                        dlInfo = `已下载 ${done} 个文件（保存位置读取失败）`;
                        showMessage(`已下载 ${done} 个文件，但读取保存位置失败：${(e as Error)?.message || e}`, 5000, "error");
                        renderHistory(true);
                        renderDownloadSection(true);
                    }
                    return;
                }
            }
            if (!lanTempMainAsyncUiApplies(closed)) return;
            if (finish.showFailure) {
                dlInfo = `下载完成 ${done}/${items.length} 个文件${errors.length ? `，失败 ${errors.length} 个` : ""}`;
                showMessage(`共享下载失败：${errors[0]}`, 6000, "error");
            } else if (finish.showSuccess) {
                dlInfo = `已下载 ${done} 个文件到 ${finishDir || "接收目录"}`;
                showMessage(dlInfo, 3500, "info");
            }
            if (finish.renderUi) {
                renderHistory(true);
                renderDownloadSection(true);
            }
        } finally {
            if (dlSlot.finish(handle)) {
                dlOp = "";
                dlBusy = false;
            }
        }
    };

    dlPrepareBtn.addEventListener("click", async () => {
        if (!selectedTarget || selectedTarget.protocol !== "localsend" || dlBusy) return;
        if (busy) {
            showMessage("正在发送文件，请稍候", 2500, "info");
            return;
        }
        const target = selectedTarget;
        const key = dlKeyForTarget();
        const reqSnapshot = {baseUrl: target.baseUrl, pin: normalizeLanTempPin(pinInput.value), fingerprint: target.fingerprint || ""};
        const handle = dlSlot.begin();
        dlOp = "prepare";
        dlBusy = true;
        dlInfo = "正在向对方请求共享文件列表…";
        renderDownloadSection(true);
        try {
            const res = await lanTempLocalSendPrepareDownload(target.baseUrl, {
                pin: normalizeLanTempPin(pinInput.value) || undefined,
                fingerprint: target.fingerprint,
                timeoutMs: 15000,
                signal: handle.signal,
            });
            const nowSnapshot = {baseUrl: selectedTarget?.baseUrl || "", pin: normalizeLanTempPin(pinInput.value), fingerprint: selectedTarget?.fingerprint || ""};
            if (handle.signal.aborted || closed || selectedTarget !== target || !lanTempDownloadStillApplies(reqSnapshot, nowSnapshot)) {
                dlInfo = "";
                return;
            }
            dlPrepared = {key, sessionId: res.sessionId, files: res.files};
            dlInfo = "";
        } catch (e) {
            if (handle.signal.aborted || closed || (e as any)?.name === "AbortError") return;
            if (selectedTarget === target) {
                dlPrepared = null;
                dlInfo = `获取共享文件失败：${(e as Error)?.message || e}`;
                showMessage(`获取共享文件失败：${(e as Error)?.message || e}`, 5000, "error");
            }
        } finally {
            if (dlSlot.finish(handle)) {
                dlOp = "";
                dlBusy = false;
                if (!closed) renderDownloadSection(true);
            }
        }
    });
    dlAllBtn.addEventListener("click", () => {
        if (dlPrepared) void downloadSharedFiles(dlPrepared.files);
    });
    dlFilesEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-dl-file]") as HTMLElement | null;
        if (!btn || btn.hasAttribute("disabled") || !dlPrepared) return;
        const idx = Number(btn.dataset.dlFile);
        if (Number.isInteger(idx) && idx >= 0 && idx < dlPrepared.files.length) {
            void downloadSharedFiles([dlPrepared.files[idx]]);
        }
    });
    pinInput.addEventListener("input", () => {
        hidePinError();
        cancelDownloadOp("", "prepare");
        if (dlPrepared) {
            dlPrepared = null;
            dlInfo = "";
        }
        renderDownloadSection(true);
    });
    pinEyeBtn.addEventListener("click", () => {
        pinInput.type = pinInput.type === "password" ? "text" : "password";
        syncPinVisibilityLabel(pinInput, pinEyeBtn);
        try { pinInput.focus(); } catch { /* 忽略 */ }
    });
    recvPinEyeBtn.addEventListener("click", () => {
        recvPinInput.type = recvPinInput.type === "password" ? "text" : "password";
        syncPinVisibilityLabel(recvPinInput, recvPinEyeBtn);
        try { recvPinInput.focus(); } catch { /* 忽略 */ }
    });
    genPinBtn.addEventListener("click", () => {
        recvPinInput.value = generateLanTempPin(6);
        recvPinInput.type = "text";
        syncPinVisibilityLabel(recvPinInput, recvPinEyeBtn);
        try { recvPinInput.focus(); } catch { /* 忽略 */ }
        showMessage("已生成 6 位随机 PIN，点击「保存 PIN」后生效", 3000, "info");
    });
    webSharePinEyeBtn.addEventListener("click", () => {
        webSharePinInput.type = webSharePinInput.type === "password" ? "text" : "password";
        syncPinVisibilityLabel(webSharePinInput, webSharePinEyeBtn);
        try { webSharePinInput.focus(); } catch { /* 忽略 */ }
    });
    webSharePinGenBtn.addEventListener("click", () => {
        webSharePinInput.value = generateLanTempPin(6);
        webSharePinInput.type = "text";
        syncPinVisibilityLabel(webSharePinInput, webSharePinEyeBtn);
        try { webSharePinInput.focus(); } catch { /* 忽略 */ }
        showMessage("已生成 6 位随机网页互传 PIN，点击「保存 PIN」后生效", 3000, "info");
    });
    let shareStartBusy = false;
    const startShareDownload = async (source: "share" | "link" = "share"): Promise<void> => {
        if (shareScanAbort) return;
        const gate = lanTempShareStartPlan(closed, shareStartBusy, pickedPaths.length > 0, false);
        if (!gate.allow) return;
        if (isMobileFrontend()) {
            showMessage("共享下载需要思源桌面端", 3000, "error");
            return;
        }
        if (plugin.config?.lanTempReceiveEnabled !== true) {
            showMessage("请先到「接收文件」页开启允许临时接收（用于启动本机局域网服务）", 4000, "error");
            setTab("receive");
            return;
        }
        if (plugin.config?.lanTempLocalSendCompat === false) {
            showMessage("请先到「接收文件」页开启兼容第三方局域网互传客户端", 4000, "error");
            setTab("receive");
            return;
        }
        shareStartBusy = true;
        let scanAbort: AbortController | null = null;
        try {
            if (gate.needPick) {
                try {
                    await autoPickFilesIfEmpty(true);
                } catch (e) {
                    const ui = lanTempShareStartUiPlan(closed, "error", false);
                    if (ui.showError) showMessage(`选择共享文件失败：${(e as Error)?.message || e}`, 3500, "error");
                    return;
                }
                const after = lanTempShareStartPlan(closed, false, pickedPaths.length > 0, true);
                if (!after.proceed) {
                    if (after.showMissing) {
                        showMessage(source === "link"
                            ? "请先选择要链接分享的文件或文件夹（文本消息请使用「发送」）"
                            : "请先选择要共享下载的文件或文件夹", 3500, "error");
                    }
                    return;
                }
            }
            if (!lanTempMainAsyncUiApplies(closed)) return;
            scanAbort = new AbortController();
            const myAbort = scanAbort;
            shareScanAbort = myAbort;
            shareScanPathChanged = false;
            shareScanMessage = "正在扫描共享文件…";
            renderShareControls();
            try {
                const snap = await startLanTempDownloadShare(plugin, pickedPaths, {
                    signal: myAbort.signal,
                    onProgress: (p) => {
                        if (closed || shareScanAbort !== myAbort) return;
                        shareScanMessage = String(p?.message || "正在扫描共享文件…");
                        if (!myAbort.signal.aborted) {
                            shareInfoEl.textContent = `${shareScanMessage}（点击「取消扫描」停止）`;
                        }
                    },
                });
                const ui = lanTempShareStartUiPlan(closed, "ok", shareScanPathChanged);
                if (ui.apply) refreshLanDiscovery();
                if (ui.showSuccess) showMessage(`已开始共享下载：${snap.fileCount} 个文件（${fmtSize(snap.totalBytes)}）${lanTempSendSymlinkSkipSuffix(snap)}${snap.pinRequired ? `，对端拉取需填写${lanTempWebShareHasIndependentPin(plugin) ? "网页互传独立 PIN" : "接收 PIN"}` : ""}`, 4000, "info");
            } catch (e) {
                const aborted = (e as any)?.name === "AbortError";
                const ui = lanTempShareStartUiPlan(closed, aborted ? "abort" : "error", shareScanPathChanged);
                if (ui.showAbort) {
                    showMessage("已取消共享下载扫描", 3000, "info");
                } else if (ui.showError) {
                    showMessage(`开始共享下载失败：${(e as Error)?.message || e}`, 5000, "error");
                }
            }
        } finally {
            if (scanAbort && shareScanAbort === scanAbort) {
                shareScanAbort = null;
                shareScanPathChanged = false;
                shareScanMessage = "";
            }
            shareStartBusy = false;
            if (!closed) renderShareControls();
        }
    };
    shareStartBtn.addEventListener("click", () => { void startShareDownload("share"); });
    sendLinkBtn.addEventListener("click", () => {
        void startShareDownload("link");
    });
    shareCancelBtn.addEventListener("click", () => {
        const ctrl = shareScanAbort;
        if (!ctrl) return;
        shareScanMessage = "正在取消扫描…";
        shareInfoEl.textContent = "正在取消扫描…";
        shareCancelBtn.disabled = true;
        try { ctrl.abort(); } catch { /* 忽略 */ }
    });
    shareStopBtn.addEventListener("click", () => {
        stopLanTempDownloadShare();
        refreshLanDiscovery();
        renderShareControls();
        showMessage("已停止共享下载", 2500, "info");
    });

    q<HTMLButtonElement>("#syfe-lantemp-addpath").addEventListener("click", () => {
        if (!pathInput.value.trim()) return;
        addPaths([pathInput.value]);
        pathInput.value = "";
    });
    pathInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
            e.preventDefault();
            if (!pathInput.value.trim()) return;
            addPaths([pathInput.value]);
            pathInput.value = "";
        }
    });
    let pathPickBusy = false;
    const pickPathsFromUi = async (kind: "file" | "dir"): Promise<void> => {
        if (!lanTempPickPathsPlan(closed, pathPickBusy, 0, false).allow) return;
        pathPickBusy = true;
        try {
            const paths = await pickNativePaths(kind);
            const plan = lanTempPickPathsPlan(closed, false, paths.length, false);
            if (plan.applyPaths) addPaths(paths);
        } catch (e) {
            const plan = lanTempPickPathsPlan(closed, false, 0, true);
            if (plan.showError) showMessage(`选择${kind === "dir" ? "文件夹" : "文件"}失败：${(e as Error)?.message || e}`, 3500, "error");
        } finally {
            if (lanTempPickPathsPlan(closed, false, 0, false).resetBusy) pathPickBusy = false;
        }
    };
    q<HTMLButtonElement>("#syfe-lantemp-pickfile").addEventListener("click", () => {
        void pickPathsFromUi("file");
    });
    q<HTMLButtonElement>("#syfe-lantemp-pickdir").addEventListener("click", () => {
        void pickPathsFromUi("dir");
    });

    // 参考 LocalSend file_picker.dart _pickClipboard：优先读取剪贴板文本加入文本清单；文本为空时读取图片作为发送附件。
    const readClipboardPayload = async (): Promise<{text: string; image: {mime: string; bytes: Uint8Array} | null; supported: boolean; permissionError: boolean}> => {
        let text = "";
        let supported = false;
        let permissionError = false;
        let nativeClip: any = null;
        let nativeOk = false;
        const req = getNativeRequire();
        if (req) {
            try {
                nativeClip = req("electron")?.clipboard || null;
            } catch { /* 忽略 */ }
        }
        const webClip: any = typeof navigator !== "undefined" ? (navigator as any).clipboard : null;
        if (webClip && typeof webClip.readText === "function") {
            supported = true;
            try {
                text = String(await webClip.readText() || "");
            } catch (e: any) {
                if (e?.name === "NotAllowedError" || e?.name === "SecurityError") permissionError = true;
            }
        }
        if (!text && nativeClip && typeof nativeClip.readText === "function") {
            supported = true;
            try {
                text = String(nativeClip.readText() || "");
                nativeOk = true;
            } catch { /* 忽略 */ }
        }
        if (text) return {text, image: null, supported: true, permissionError: false};
        // 桌面端优先使用 Electron 原生剪贴板读取图片（无需浏览器权限）；移动端/浏览器回退到异步剪贴板 API。
        if (nativeClip && typeof nativeClip.readImage === "function") {
            supported = true;
            try {
                const img = nativeClip.readImage();
                if (img && (typeof img.isEmpty !== "function" || !img.isEmpty()) && typeof img.toPNG === "function") {
                    const png = img.toPNG();
                    if (png && png.length) {
                        const bytes = new Uint8Array(png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength));
                        if (bytes.length) {
                            return {text: "", image: {mime: "image/png", bytes}, supported: true, permissionError: false};
                        }
                    }
                }
            } catch { /* 忽略 */ }
        }
        if (webClip && typeof webClip.read === "function") {
            supported = true;
            try {
                const items = await webClip.read();
                const preferred = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"];
                for (const item of Array.from(items || []) as any[]) {
                    const types = Array.from(item?.types || []) as string[];
                    const type = preferred.find(m => types.includes(m)) || types.find(t => String(t).startsWith("image/"));
                    if (!type) continue;
                    const blob = await item.getType(type);
                    const bytes = new Uint8Array(await blob.arrayBuffer());
                    if (bytes.length) {
                        return {text: "", image: {mime: type, bytes}, supported: true, permissionError: false};
                    }
                }
            } catch (e: any) {
                if (e?.name === "NotAllowedError" || e?.name === "SecurityError") permissionError = true;
            }
        }
        return {text: "", image: null, supported, permissionError: permissionError && !nativeOk};
    };

    pasteClipboardBtn.addEventListener("click", async () => {
        if (closed || busy || pasteClipboardBtn.disabled) return;
        pasteClipboardBtn.disabled = true;
        try {
            const payload = await readClipboardPayload();
            const text = String(payload.text || "").trim();
            if (text) {
                if (text.length > 200000) {
                    if (lanTempPasteUiPlan(closed, "notice").showMessage) showMessage("剪贴板文本过长（超过 20 万字符），请精简后再加入发送清单", 3500, "error");
                    return;
                }
                const plan = lanTempPasteUiPlan(closed, "text");
                if (!plan.applySelection) return;
                pendingTexts.push({id: `t${++textSeq}`, text});
                editingTextId = "";
                renderTextQueue();
                if (plan.showMessage) showMessage(`已从剪贴板加入文本到发送清单（共 ${pendingTexts.length} 条），可继续添加文件后一起发送`, 2800, "info");
                return;
            }
            if (payload.image && payload.image.bytes.length) {
                const plan = lanTempPasteUiPlan(closed, "image");
                if (!plan.applySelection) return;
                const base = buildLanTempClipboardFileName(new Date(), payload.image.mime);
                let name = base;
                let seq = 2;
                while (pendingClipboardFiles.some(f => f.name === name)) {
                    const dot = base.lastIndexOf(".");
                    name = `${dot > 0 ? base.slice(0, dot) : base}(${seq++})${dot > 0 ? base.slice(dot) : ""}`;
                }
                const item = {
                    id: `c${++clipboardSeq}`,
                    name,
                    mime: payload.image.mime,
                    bytes: payload.image.bytes,
                    mtimeMs: Date.now(),
                };
                pendingClipboardFiles.push(item);
                renderPaths();
                if (plan.showMessage) showMessage(`已从剪贴板加入图片 ${item.name}（${fmtSize(item.bytes.length)}），可继续添加文件后一起发送`, 2800, "info");
                return;
            }
            if (!lanTempPasteUiPlan(closed, "notice").showMessage) return;
            if (payload.permissionError) {
                showMessage("无法读取剪贴板：请允许剪贴板访问权限后重试", 3500, "error");
            } else if (!payload.supported) {
                showMessage("当前环境不支持读取剪贴板，请直接选择文件或输入文本", 3200, "error");
            } else {
                showMessage("剪贴板没有可发送的文本或图片", 2800, "info");
            }
        } catch (e) {
            const plan = lanTempPasteUiPlan(closed, "error");
            if (plan.showMessage) showMessage(`读取剪贴板失败：${(e as Error)?.message || e}`, 3500, "error");
        } finally {
            if (lanTempPasteUiPlan(closed, "notice").resetButton) pasteClipboardBtn.disabled = false;
        }
    });

    // 参考 LocalSend 主页面 DropTarget：拖入文件/文件夹（可混合）到对话框任意位置，松开即加入发送清单并切到发送页签。
    let dropDepth = 0;
    const hideDropOverlay = (): void => {
        dropDepth = 0;
        dropOverlay.hide();
    };
    const showDropOverlay = (): void => {
        if (closed || busy) return;
        // dialog.element 是思源 Dialog 的外层占位 div（自身高度可能为 0）；优先覆盖实际可见的对话框容器/内容区。
        const host = (root.querySelector(".b3-dialog__container") as HTMLElement | null)
            || (root.closest(".b3-dialog__container") as HTMLElement | null)
            || (root.querySelector(".syfe-lantemp") as HTMLElement | null)
            || root;
        const rect = host.getBoundingClientRect();
        dropOverlay.show(rect, "松开鼠标，添加到发送清单", "支持同时拖入多个文件或文件夹（可混合拖入）；松开后自动切到「发送文件」并加入清单");
    };
    const onFileDragEnter = (e: DragEvent): void => {
        if (!isLanFileDragData(e.dataTransfer)) return;
        e.preventDefault();
        e.stopPropagation();
        if (closed || busy) {
            try { if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; } catch { /* 忽略 */ }
            return;
        }
        dropDepth++;
        showDropOverlay();
        try { if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; } catch { /* 忽略 */ }
    };
    const onFileDragOver = (e: DragEvent): void => {
        if (!isLanFileDragData(e.dataTransfer)) return;
        e.preventDefault();
        e.stopPropagation();
        try { if (e.dataTransfer) e.dataTransfer.dropEffect = closed || busy ? "none" : "copy"; } catch { /* 忽略 */ }
        if (!closed && !busy && dropDepth > 0) showDropOverlay();
    };
    const onFileDragLeave = (e: DragEvent): void => {
        if (!isLanFileDragData(e.dataTransfer) || dropDepth <= 0) return;
        dropDepth--;
        if (dropDepth === 0) dropOverlay.hide();
    };
    const onFileDrop = (e: DragEvent): void => {
        if (!isLanFileDragData(e.dataTransfer)) return;
        e.preventDefault();
        e.stopPropagation();
        hideDropOverlay();
        if (closed) return;
        if (busy) {
            showMessage("正在发送中，发送完成后再添加文件", 2800, "info");
            return;
        }
        const dropped = resolveLanDropFilePaths(e.dataTransfer);
        if (!dropped.paths.length) {
            showMessage(dropped.skipped > 0
                ? `未识别到本机文件路径（跳过 ${dropped.skipped} 项）；请改用「选择文件…」`
                : "未识别到本机文件路径；请改用「选择文件…」", 3500, "error");
            return;
        }
        const res = addPaths(dropped.paths);
        if (!res.added) {
            setTab("send");
            showMessage(res.duplicates > 0 ? "拖入的文件/文件夹已在发送清单中" : "未添加任何文件或文件夹", 2500, "info");
            return;
        }
        setTab("send");
        const dupNote = res.duplicates > 0 ? `（${res.duplicates} 项已在清单中）` : "";
        const skippedNote = dropped.skipped > 0 ? `，跳过 ${dropped.skipped} 项无法读取路径的拖入项` : "";
        showMessage(`已添加 ${res.added} 项到发送清单${dupNote}${skippedNote}`, 2800, "info");
    };
    dialog.element.addEventListener("dragenter", onFileDragEnter);
    dialog.element.addEventListener("dragover", onFileDragOver);
    dialog.element.addEventListener("dragleave", onFileDragLeave);
    dialog.element.addEventListener("drop", onFileDrop);

    pathsEl.addEventListener("click", async (e) => {
        const target = e.target as HTMLElement;
        const clipBtn = target.closest("[data-temp-remove-clipboard]") as HTMLElement | null;
        if (clipBtn) {
            const idx = Number(clipBtn.dataset.tempRemoveClipboard);
            if (Number.isInteger(idx) && idx >= 0 && idx < pendingClipboardFiles.length) {
                pendingClipboardFiles.splice(idx, 1);
                renderPaths();
            }
            return;
        }
        const openBtn = target.closest("[data-temp-open-path]") as HTMLElement | null;
        if (openBtn) {
            const idx = Number(openBtn.dataset.tempOpenPath);
            const p = Number.isInteger(idx) ? pickedPaths[idx] : "";
            if (p && !isMobileFrontend()) {
                if (!lanTempPickedOpenPlan(closed, mainOpenActionBusy, "gate").allow) return;
                mainOpenActionBusy = true;
                try {
                    const result = await openLanTempReceiveFolderResult(p, true);
                    const ui = lanTempPickedOpenPlan(closed, false, result.ok ? "ok" : "fail");
                    if (!ui.applyUi) return;
                    if (ui.openCannotOpen) {
                        openLanTempCannotOpenFileDialog(p, result.error, {
                            missing: result.missing,
                            title: "无法打开所选项目",
                            subject: "文件或文件夹",
                        });
                    }
                } catch (err) {
                    const ui = lanTempPickedOpenPlan(closed, false, "error");
                    if (ui.showError) showMessage(`无法打开所选项目：${(err as Error)?.message || err}`, 3500, "error");
                } finally {
                    if (lanTempPickedOpenPlan(closed, false, "ok").resetBusy) mainOpenActionBusy = false;
                }
            }
            return;
        }
        const btn = target.closest("[data-temp-remove-path]") as HTMLElement | null;
        if (!btn) return;
        const idx = Number(btn.dataset.tempRemovePath);
        if (Number.isInteger(idx) && idx >= 0 && idx < pickedPaths.length) {
            pickedPaths.splice(idx, 1);
            renderPaths();
            stopShareIfPathChanged();
        }
    });
    pathSummaryEl.addEventListener("click", (e) => {
        const clearBtn = (e.target as HTMLElement).closest("[data-temp-clear-paths]") as HTMLElement | null;
        if (!clearBtn || (!pickedPaths.length && !pendingClipboardFiles.length)) return;
        pickedPaths.length = 0;
        pendingClipboardFiles = [];
        renderPaths();
        stopShareIfPathChanged();
        showMessage("已清空全部已选路径与剪贴板图片", 1800, "info");
    });

    const savingMainToggleKeys = new Set<string>();
    const saveMainToggleSetting = async (
        control: HTMLInputElement,
        key: string,
        keys: string[],
        label: string,
        mutate: () => void,
        onSaved: (alive: boolean) => void,
    ): Promise<void> => {
        const gate = lanTempMainToggleSaveDecision(closed, savingMainToggleKeys.has(key));
        if (!gate.allowed) {
            if (!closed && gate.resetControl) {
                control.checked = plugin.config?.[key] === true;
                syncReceiveControls();
                syncWebShareControls();
                renderShareControls();
            }
            return;
        }
        savingMainToggleKeys.add(key);
        const prev: Record<string, any> = {};
        for (const k of keys) prev[k] = plugin.config?.[k];
        try {
            try {
                mutate();
                await saveConfig(plugin as any, plugin.config);
            } catch (e) {
                const action = lanTempMainToggleSaveApply(plugin.config as any, prev, keys, false, closed);
                if (action.refreshUi) {
                    control.checked = plugin.config?.[key] === true;
                    syncReceiveControls();
                    syncWebShareControls();
                    renderShareControls();
                    if (action.showError) showMessage(`${label}失败：${(e as Error)?.message || e}`, 4500, "error");
                }
                return;
            }
            onSaved(lanTempMainAsyncUiApplies(closed));
        } finally {
            savingMainToggleKeys.delete(key);
        }
    };
    recvEnabled.addEventListener("change", async () => {
        const want = recvEnabled.checked;
        let shareDisableMsg = "";
        let saved = false;
        recvEnabled.disabled = true;
        try {
            if (want) {
                ensureLanTempToken(plugin);
                void cleanupStaleLanTempArtifacts(plugin as any).catch(() => undefined);
                plugin.config.lanTempReceiveEnabled = true;
                if (!isMobileFrontend() && !isLanSyncServerRunning()) {
                    const starter = (plugin as any).startLanSync;
                    if (typeof starter === "function") await starter.call(plugin);
                    else throw new Error("当前插件版本不支持启动局域网服务");
                }
            } else {
                plugin.config.lanTempReceiveEnabled = false;
                cancelActiveLanTempTransfers(plugin as any, "接收方已关闭临时接收");
                // 0.6.931：关闭临时接收时，共享下载扫描同样立即取消，避免关闭后旧扫描完成仍发布共享。
                const disablePlan = lanTempShareFeatureDisable(!!shareScanAbort, isLanTempDownloadShareActive(), "receive");
                if (disablePlan.cancelScan && shareScanAbort) {
                    shareScanPathChanged = true;
                    shareScanMessage = "正在取消扫描…";
                    try { shareScanAbort.abort(); } catch { /* 忽略 */ }
                }
                if (disablePlan.stopShare) stopLanTempDownloadShare();
                shareDisableMsg = disablePlan.message;
                if (disablePlan.cancelScan) renderShareControls();
            }
            await saveConfig(plugin as any, plugin.config);
            saved = true;
            let postSaveError: unknown = null;
            try { refreshLanDiscovery(); } catch (e) { postSaveError = postSaveError || e; }
            try { refreshLanSyncAgentRegistration(plugin as any); } catch (e) { postSaveError = postSaveError || e; }
            if (!want && plugin.config.lanSyncEnabled !== true && !isMobileFrontend()) {
                try {
                    const stopper = (plugin as any).stopLanSync;
                    if (typeof stopper === "function") stopper.call(plugin);
                } catch (e) { postSaveError = postSaveError || e; }
            }
            if (postSaveError) {
                const plan = lanTempRecvEnabledPlan(want, closed, "postSave", true);
                if (plan.keepSaved) plugin.config.lanTempReceiveEnabled = want;
                if (plan.showWarning) showMessage(`临时接收设置已保存，但刷新局域网状态失败：${(postSaveError as Error)?.message || postSaveError}`, 5000, "error");
                return;
            }
            if (want) {
                const token = String(plugin.config?.lanTempToken || "");
                if (lanTempMainAsyncUiApplies(closed)) {
                    if (token) {
                        const copyBtn = q<HTMLButtonElement>("#syfe-lantemp-copycode");
                        if (copyBtn) copyBtn.disabled = false;
                    }
                    showMessage(isMobileFrontend() ? "已开启临时接收（通过已连接的电脑端转发）" : "已开启临时接收，正在局域网广播本机", 2500, "info");
                }
            } else if (lanTempMainAsyncUiApplies(closed)) {
                showMessage(shareDisableMsg || "已关闭临时接收", 2000, "info");
            }
        } catch (e) {
            const plan = lanTempRecvEnabledPlan(want, closed, saved ? "postSave" : "preSave", true);
            if (plan.rollback) plugin.config.lanTempReceiveEnabled = plan.rollbackTo;
            if (plan.showWarning) showMessage(`临时接收设置已保存，但刷新局域网状态失败：${(e as Error)?.message || e}`, 5000, "error");
            else if (plan.showError) showMessage(`切换临时接收失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            if (lanTempRecvEnabledPlan(want, closed, "postSave", false).refreshEnabled) {
                recvEnabled.disabled = false;
                recvEnabled.checked = plugin.config.lanTempReceiveEnabled === true;
                syncReceiveControls();
                renderShareControls();
            }
        }
    });
    autoAccept.addEventListener("change", async () => {
        const want = autoAccept.checked;
        await saveMainToggleSetting(autoAccept, "lanTempAutoAccept", ["lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly"], "保存自动接收设置", () => {
            if (want) {
                plugin.config.lanTempAutoAccept = true;
                plugin.config.lanTempAutoAcceptFavoritesOnly = false;
            } else {
                plugin.config.lanTempAutoAccept = false;
            }
        }, alive => {
            if (!alive) return;
            syncReceiveControls();
            showMessage(want ? "已开启自动接收：所有设备发来的临时文件都会自动保存" : "已关闭自动接收，新请求需手动确认", 2800, "info");
            if (want) openLanTempNoticeDialog("quickSave", {pinSet: !!lanTempReceivePin(plugin)});
        });
    });
    autoAcceptFavorites.addEventListener("change", async () => {
        const want = autoAcceptFavorites.checked;
        await saveMainToggleSetting(autoAcceptFavorites, "lanTempAutoAcceptFavoritesOnly", ["lanTempAutoAccept", "lanTempAutoAcceptFavoritesOnly"], "保存仅自动接收收藏设备设置", () => {
            if (want) {
                plugin.config.lanTempAutoAccept = false;
                plugin.config.lanTempAutoAcceptFavoritesOnly = true;
            } else {
                plugin.config.lanTempAutoAcceptFavoritesOnly = false;
            }
        }, alive => {
            if (!alive) return;
            syncReceiveControls();
            showMessage(want ? "已开启仅自动接收收藏设备：其他设备仍需手动确认" : "已关闭仅自动接收收藏设备", 3000, "info");
            if (want) openLanTempNoticeDialog("quickSaveFavorites");
        });
    });
    overwrite.addEventListener("change", async () => {
        const want = overwrite.checked;
        await saveMainToggleSetting(overwrite, "lanTempOverwrite", ["lanTempOverwrite"], "保存同名覆盖设置", () => {
            plugin.config.lanTempOverwrite = want;
        }, alive => {
            if (!alive) return;
            showMessage(want ? "已开启同名覆盖：收到同名文件会直接覆盖已有文件" : "已关闭同名覆盖：同名文件自动改名为副本", 3000, "info");
        });
    });
    verifyChecksums.addEventListener("change", async () => {
        const want = verifyChecksums.checked;
        await saveMainToggleSetting(verifyChecksums, "lanTempVerifyChecksums", ["lanTempVerifyChecksums"], "保存接收时校验设置", () => {
            plugin.config.lanTempVerifyChecksums = want;
        }, alive => {
            if (!alive) return;
            showMessage(want ? "已开启接收时 SHA-256 校验：发送端提供校验和时逐文件校验" : "已关闭接收时 SHA-256 校验", 2800, "info");
        });
    });
    createChecksums.addEventListener("change", async () => {
        const want = createChecksums.checked;
        await saveMainToggleSetting(createChecksums, "lanTempCreateChecksums", ["lanTempCreateChecksums"], "保存发送时校验设置", () => {
            plugin.config.lanTempCreateChecksums = want;
        }, alive => {
            if (!alive) return;
            showMessage(want ? "已开启发送时生成 SHA-256 校验和（发送前会先读取文件计算）" : "已关闭发送时生成 SHA-256 校验和", 3000, "info");
        });
    });
    saveHistory.addEventListener("change", async () => {
        const want = saveHistory.checked;
        await saveMainToggleSetting(saveHistory, "lanTempSaveHistory", ["lanTempSaveHistory"], "保存接收历史设置", () => {
            plugin.config.lanTempSaveHistory = want;
        }, alive => {
            if (!alive) return;
            showMessage(want ? "已开启保存接收历史" : "已关闭保存接收历史（已有历史仍保留，可手动清空）", 2800, "info");
        });
    });
    localSendCompat.addEventListener("change", async () => {
        const want = localSendCompat.checked;
        let shareDisableMsg = "";
        await saveMainToggleSetting(localSendCompat, "lanTempLocalSendCompat", ["lanTempLocalSendCompat"], "保存第三方互传兼容设置", () => {
            plugin.config.lanTempLocalSendCompat = want;
            shareDisableMsg = "";
            if (!want) {
                // 0.6.931：关闭第三方互传兼容时，进行中的共享下载扫描也要立即取消，避免关闭后仍发布共享。
                const disablePlan = lanTempShareFeatureDisable(!!shareScanAbort, isLanTempDownloadShareActive(), "compat");
                if (disablePlan.cancelScan && shareScanAbort) {
                    shareScanPathChanged = true;
                    shareScanMessage = "正在取消扫描…";
                    try { shareScanAbort.abort(); } catch { /* 忽略 */ }
                }
                if (disablePlan.stopShare) stopLanTempDownloadShare();
                shareDisableMsg = disablePlan.message;
                if (disablePlan.cancelScan || disablePlan.stopShare) renderShareControls();
            }
        }, alive => {
            refreshLanDiscovery();
            if (!alive) return;
            showMessage(want ? "已开启第三方局域网互传客户端兼容（v2 HTTP/HTTPS 协议）：可组播发现并互相收发" : (shareDisableMsg || "已关闭第三方局域网互传客户端兼容（v2 HTTP/HTTPS 协议）"), 3200, "info");
        });
    });
    webShare.addEventListener("change", async () => {
        const want = webShare.checked;
        await saveMainToggleSetting(webShare, "lanTempWebShareEnabled", ["lanTempWebShareEnabled"], "保存网页互传设置", () => {
            plugin.config.lanTempWebShareEnabled = want;
        }, alive => {
            if (!alive) return;
            syncReceiveControls();
            showMessage(want ? "已开启网页互传：浏览器访问对话框中的网页地址即可上传/下载（沿用接收 PIN 与自动接收设置）" : "已关闭网页互传：网页与 /i18n.json 返回 403", 3200, "info");
        });
    });
    webShareAutoAccept.addEventListener("change", async () => {
        const want = webShareAutoAccept.checked;
        await saveMainToggleSetting(webShareAutoAccept, "lanTempWebShareAutoAccept", ["lanTempWebShareAutoAccept"], "保存网页互传上传自动接收设置", () => {
            plugin.config.lanTempWebShareAutoAccept = want;
        }, alive => {
            if (!alive) return;
            syncWebShareControls();
            showMessage(want ? "已开启网页互传上传自动接收：浏览器上传通过 PIN 校验后直接接收" : "已关闭网页互传上传自动接收：浏览器上传将在待确认列表等待人工确认", 3200, "info");
        });
    });
    webShareDownloadAutoAccept.addEventListener("change", async () => {
        const want = webShareDownloadAutoAccept.checked;
        await saveMainToggleSetting(webShareDownloadAutoAccept, "lanTempWebShareDownloadAutoAccept", ["lanTempWebShareDownloadAutoAccept"], "保存共享下载自动接受设置", () => {
            plugin.config.lanTempWebShareDownloadAutoAccept = want;
        }, alive => {
            if (!alive) return;
            syncWebShareControls();
            renderShareControls();
            showMessage(want ? "已开启共享下载自动接受：浏览器/客户端请求通过 PIN 校验后直接建立下载会话" : "已关闭共享下载自动接受：下载请求需在「共享下载请求」列表手动接受或拒绝", 3200, "info");
        });
    });
    webReqEl.addEventListener("click", async (e) => {
        const target = e.target as HTMLElement;
        const acceptBtn = target.closest("[data-webdl-accept]") as HTMLElement | null;
        const declineBtn = target.closest("[data-webdl-decline]") as HTMLElement | null;
        if (!acceptBtn && !declineBtn) return;
        const id = String(acceptBtn?.dataset.webdlAccept || declineBtn?.dataset.webdlDecline || "");
        if (!id) return;
        try {
            if (acceptBtn) {
                const view = acceptLanTempWebDownloadRequest(id, plugin);
                showMessage(view && view.status === "accepted" ? "已接受共享下载请求，对方可开始下载" : "该共享下载请求已失效", 2800, "info");
            } else {
                const ok = declineLanTempWebDownloadRequest(id, plugin);
                showMessage(ok ? "已拒绝共享下载请求" : "该共享下载请求已失效", 2400, "info");
            }
        } catch (err) {
            showMessage(`处理共享下载请求失败：${(err as Error)?.message || err}`, 3500, "error");
        }
        renderShareControls();
    });
    // 多网卡地址列表：每条地址独立提供复制 / 二维码 / 放大显示（参考 LocalSend WebSharePage 逐 IP 操作）
    webUrlsEl.addEventListener("click", async (ev) => {
        const target = ev.target as HTMLElement;
        const copyBtn = target.closest("[data-webcopy-url]") as HTMLElement | null;
        const qrBtn = target.closest("[data-webqr-url]") as HTMLElement | null;
        const zoomBtn = target.closest("[data-webzoom-url]") as HTMLElement | null;
        const url = String(copyBtn?.dataset.webcopyUrl || qrBtn?.dataset.webqrUrl || zoomBtn?.dataset.webzoomUrl || "");
        if (!url) return;
        ev.stopPropagation();
        const activeDownloadShare = isLanTempDownloadShareActive();
        const pin = lanTempWebSharePin(plugin);
        if (copyBtn) {
            try {
                await navigator.clipboard.writeText(url);
                const action = lanTempMainCopyAction(closed, true);
                if (action.showOk) showMessage(`已复制网页互传地址：${url}`, 2400, "info");
            } catch {
                const action = lanTempMainCopyAction(closed, false);
                if (action.showFallback) showMessage("复制失败，请手动选择网页地址复制", 2500, "error");
            }
            return;
        }
        if (qrBtn) {
            openLanQrCodeDialog(
                url,
                "网页互传二维码（指定网卡地址）",
                `用同一局域网手机扫描该地址打开网页互传${url.startsWith("https://") ? "（HTTPS 为自签证书，浏览器需先信任或继续访问）" : ""}。`
                    + (activeDownloadShare ? " 当前已共享下载，默认进入下载页。" : " 当前进入上传页。")
                    + (pin ? " 二维码已内嵌 PIN，扫码后会自动填入。" : ""),
                "复制该网页地址",
                "已复制网页互传地址",
                plugin,
                {pin, watchPendingDownloads: activeDownloadShare},
            );
            return;
        }
        if (zoomBtn) {
            openLanTextZoomDialog(url, "网页地址放大显示（指定网卡地址）", plugin, {pin, watchPendingDownloads: activeDownloadShare});
        }
    });
    webCopyBtn.addEventListener("click", async () => {
        const url = lanTempWebShareUrl(plugin);
        if (!url) {
            showMessage("请先开启网页互传", 2000, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(url);
            const action = lanTempMainCopyAction(closed, true);
            if (action.showOk) showMessage("已复制网页互传地址", 2000, "info");
        } catch (e) {
            const action = lanTempMainCopyAction(closed, false);
            if (action.showFallback) showMessage("复制失败，请手动选择网页地址复制", 2500, "error");
        }
    });
    webOpenBtn.addEventListener("click", () => {
        const url = lanTempWebShareUrl(plugin);
        if (!url) {
            showMessage("请先开启网页互传", 2000, "info");
            return;
        }
        // 参考 Syncthing 9da9c11ef magic token：需要网页互传 PIN 时使用 10 秒一次性免 PIN 登录链接，
        // 服务端消费后签发会话 Cookie 并 307 去掉地址栏 token；无需 PIN 或签发失败时回退普通地址。
        openExternalUrl(createLanTempWebShareLoginUrl(plugin, url) || url);
    });
    webPagesDirBtn.addEventListener("click", async () => {
        if (!lanTempMainOpenActionGate(closed, mainOpenActionBusy)) return;
        mainOpenActionBusy = true;
        try {
            const dir = await ensureLanTempWebSharePagesDirAsync(plugin);
            if (!lanTempMainAsyncUiApplies(closed)) return;
            if (!dir) {
                showMessage(isMobileFrontend() ? "自定义网页模板仅桌面端生效" : "无法定位工作空间下的局域网同步数据目录", 3200, "error");
                return;
            }
            const openResult = await openLanTempReceiveFolderResult(dir, true);
            if (!lanTempMainAsyncUiApplies(closed)) return;
            if (!openResult.ok) showMessage(`无法打开自定义网页模板目录：${openResult.error}`, 3500, "error");
            syncWebShareControls(true);
        } catch (e) {
            const failure = lanTempMainOpenActionFailure(closed);
            if (failure.showError) showMessage(`无法打开自定义网页模板目录：${(e as Error)?.message || e}`, 3500, "error");
        } finally {
            if (lanTempMainOpenActionFailure(closed).resetBusy) mainOpenActionBusy = false;
        }
    });
    webQrBtn.addEventListener("click", () => {
        const url = lanTempWebShareUrl(plugin);
        const httpsUrl = lanTempWebShareHttpsUrl(plugin);
        const qrText = url || httpsUrl;
        if (!qrText) {
            showMessage("请先开启网页互传", 2000, "info");
            return;
        }
        const activeDownloadShare = isLanTempDownloadShareActive();
        const pin = lanTempWebSharePin(plugin);
        openLanQrCodeDialog(
            qrText,
            "网页互传二维码",
            (activeDownloadShare
                ? "用同一局域网的手机扫描二维码打开共享下载页；如需上传可复制下方地址并把 ?mode=download 改为 ?mode=upload。"
                : "用同一局域网的手机扫描二维码打开网页互传页面（上传/下载）；也可在浏览器地址栏直接输入下方地址。")
                + (pin ? " 二维码已内嵌 PIN，扫码后会自动填入。" : ""),
            "复制网页地址",
            "已复制网页互传地址",
            plugin,
            {pin, watchPendingDownloads: activeDownloadShare},
        );
    });
    webZoomBtn.addEventListener("click", () => {
        const url = lanTempWebShareUrl(plugin);
        const httpsUrl = lanTempWebShareHttpsUrl(plugin);
        const zoomText = url || httpsUrl;
        if (!zoomText) {
            showMessage("请先开启网页互传", 2000, "info");
            return;
        }
        const activeDownloadShare = isLanTempDownloadShareActive();
        const pin = lanTempWebSharePin(plugin);
        openLanTextZoomDialog(zoomText, "网页地址放大显示", plugin, {pin, watchPendingDownloads: activeDownloadShare});
    });
    autoFinish.addEventListener("change", async () => {
        const want = autoFinish.checked;
        await saveMainToggleSetting(autoFinish, "lanTempAutoFinish", ["lanTempAutoFinish"], "保存自动关闭窗口设置", () => {
            plugin.config.lanTempAutoFinish = want;
            if (!want) cancelAutoFinish();
        }, alive => {
            if (!alive) return;
            showMessage(want ? "已开启传送完成后自动关闭窗口（3 秒倒计时）" : "已关闭传送完成后自动关闭窗口", 2500, "info");
        });
    });
    autoFinishCancelBtn.addEventListener("click", () => {
        cancelAutoFinish();
        showMessage("已取消自动关闭窗口", 2000, "info");
    });
    q<HTMLButtonElement>("#syfe-lantemp-save-pin").addEventListener("click", async () => {
        if (!lanTempMainSettingSaveGate(closed, recvPinSaving)) return;
        recvPinSaving = true;
        const prevPin = plugin.config.lanTempReceivePin;
        const pin = normalizeLanTempPin(recvPinInput.value);
        plugin.config.lanTempReceivePin = pin;
        try {
            await saveConfig(plugin as any, plugin.config);
            refreshLanDiscovery();
            refreshLanSyncAgentRegistration(plugin as any);
            const result = lanTempMainSettingSaveResult(closed, true);
            if (!lanTempMainAsyncUiApplies(closed)) return;
            syncReceiveControls();
            if (result.showSuccess) showMessage(pin ? "接收 PIN 已保存：附近设备发送到本机时需要填写该 PIN（同一 IP 连续 3 次错误会被暂时限制）" : "已关闭接收 PIN：发送到本机不再需要 PIN", pin ? 4000 : 2600, "info");
        } catch (e) {
            const result = lanTempMainSettingSaveResult(closed, false);
            if (result.rollback) plugin.config.lanTempReceivePin = prevPin;
            if (result.showError) showMessage(`保存接收 PIN 失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            if (lanTempMainSettingSaveResult(closed, true).resetBusy) recvPinSaving = false;
        }
    });
    webSharePinSaveBtn.addEventListener("click", async () => {
        if (!lanTempMainSettingSaveGate(closed, webSharePinSaving)) return;
        webSharePinSaving = true;
        const prevPin = plugin.config.lanTempWebSharePin;
        const pin = normalizeLanTempPin(webSharePinInput.value);
        plugin.config.lanTempWebSharePin = pin;
        try {
            await saveConfig(plugin as any, plugin.config);
            refreshLanDiscovery();
            const result = lanTempMainSettingSaveResult(closed, true);
            if (!lanTempMainAsyncUiApplies(closed)) return;
            syncWebShareControls();
            const enabled = plugin.config?.lanTempWebShareEnabled === true;
            if (!result.showSuccess) return;
            if (!pin) {
                showMessage("已清空网页互传独立 PIN：网页互传与第三方 v2 上传/下载沿用接收 PIN", 3200, "info");
            } else if (!enabled) {
                showMessage("网页互传独立 PIN 已保存；当前网页互传未开启，开启后立即生效", 3600, "info");
            } else {
                showMessage("网页互传独立 PIN 已保存：浏览器与第三方 v2 上传/下载需填写该 PIN（同一 IP 连续 3 次错误会被暂时限制）；附近设备临时接收仍使用接收 PIN", 4500, "info");
            }
        } catch (e) {
            const result = lanTempMainSettingSaveResult(closed, false);
            if (result.rollback) plugin.config.lanTempWebSharePin = prevPin;
            if (result.showError) showMessage(`保存网页互传独立 PIN 失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            if (lanTempMainSettingSaveResult(closed, true).resetBusy) webSharePinSaving = false;
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-open-history-dir").addEventListener("click", async () => {
        if (!lanTempMainOpenActionGate(closed, mainOpenActionBusy)) return;
        mainOpenActionBusy = true;
        try {
            const dir = await refreshReceiveDirDisplay();
            if (!lanTempMainAsyncUiApplies(closed)) return;
            if (isMobileFrontend()) {
                showMessage(`接收目录：${dir}`, 3500, "info");
                return;
            }
            const result = await openLanTempReceiveFolderResult(dir, true);
            if (lanTempMainOpenErrorAction(closed, result.ok).showError) showMessage(`无法打开接收目录：${result.error}`, 3500, "error");
        } catch (e) {
            const failure = lanTempMainOpenActionFailure(closed);
            if (failure.showError) showMessage(`无法打开接收目录：${(e as Error)?.message || e}`, 3500, "error");
        } finally {
            if (lanTempMainOpenActionFailure(closed).resetBusy) mainOpenActionBusy = false;
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-clear-history").addEventListener("click", () => {
        const count = listLanTempHistory(0, plugin).length;
        if (!count) {
            showMessage("接收历史已为空", 1800, "info");
            return;
        }
        openLanTempConfirmDialog("historyClear", {
            title: "清空接收历史",
            content: `确定要清空全部 ${count} 条接收历史吗？只删除本机历史记录，不会删除已接收的文件。`,
            confirmText: "删除",
            cancelText: "取消",
        }, () => {
            const execution = lanTempMainConfirmExecutionPlan(closed, "historyClear");
            if (!execution.proceed) return;
            if (execution.mutateData) clearLanTempHistory();
            if (execution.render) renderHistory(true);
            if (execution.notify) showMessage("已清空接收历史（已接收文件未删除）", 2500, "info");
        });
    });
    historyEl.addEventListener("click", async (e) => {
        const target = e.target as HTMLElement;
        const infoEl = target.closest("[data-history-info]") as HTMLElement | null;
        const openEl = target.closest("[data-history-open]") as HTMLElement | null;
        const openFileEl = target.closest("[data-history-openfile]") as HTMLElement | null;
        const openLinkEl = target.closest("[data-history-openlink]") as HTMLElement | null;
        const copyEl = target.closest("[data-history-copy]") as HTMLElement | null;
        const removeEl = target.closest("[data-history-remove]") as HTMLElement | null;
        const actionEl = infoEl || openEl || openFileEl || openLinkEl || copyEl || removeEl;
        if (!actionEl) return;
        const id = String(actionEl.getAttribute("data-history-info")
            || actionEl.getAttribute("data-history-open")
            || actionEl.getAttribute("data-history-openfile")
            || actionEl.getAttribute("data-history-openlink")
            || actionEl.getAttribute("data-history-copy")
            || actionEl.getAttribute("data-history-remove")
            || "");
        const entry: LanTempHistoryEntry | undefined = listLanTempHistory(0, plugin).find(item => item.id === id);
        if (!entry) {
            showMessage("历史记录不存在", 2000, "error");
            renderHistory(true);
            return;
        }
        if (infoEl) {
            e.preventDefault();
            openLanTempHistoryInfoDialog(entry, {plugin, onHistoryChanged: () => renderHistory(true)});
            return;
        }
        if (openLinkEl) {
            e.preventDefault();
            openLanTempMessageLinkUrl(String(entry.fileName || ""), info => openExternalUrl(info.url));
            return;
        }
        if (openFileEl) {
            e.preventDefault();
            if (!lanTempMainOpenActionGate(closed, mainOpenActionBusy)) return;
            if (isMobileFrontend()) {
                showMessage(`移动端保存路径：${entry.path || entry.savedDir}`, 3500, "info");
                return;
            }
            if (!entry.path) {
                showMessage("该历史条目没有保存路径", 2500, "info");
                return;
            }
            mainOpenActionBusy = true;
            try {
                const result = await openLanTempReceiveFolderResult(entry.path, true);
                if (!lanTempMainAsyncUiApplies(closed)) return;
                if (!result.ok) {
                    openLanTempCannotOpenFileDialog(entry.path, result.error, {
                        missing: result.missing,
                        entry,
                        plugin,
                        onHistoryChanged: () => renderHistory(true),
                    });
                }
            } catch (err) {
                const failure = lanTempMainOpenActionFailure(closed);
                if (failure.showError) showMessage(`无法打开文件：${(err as Error)?.message || err}`, 3500, "error");
            } finally {
                if (lanTempMainOpenActionFailure(closed).resetBusy) mainOpenActionBusy = false;
            }
            return;
        }
        if (openEl) {
            e.preventDefault();
            if (!lanTempMainOpenActionGate(closed, mainOpenActionBusy)) return;
            if (isMobileFrontend()) {
                showMessage(`移动端保存路径：${entry.path || entry.savedDir}`, 3500, "info");
                return;
            }
            mainOpenActionBusy = true;
            try {
                const result = await openLanTempReceiveFolderResult(entry.path || entry.savedDir);
                if (lanTempMainOpenErrorAction(closed, result.ok).showError) showMessage(`无法打开接收目录：${result.error}`, 3500, "error");
            } catch (err) {
                const failure = lanTempMainOpenActionFailure(closed);
                if (failure.showError) showMessage(`无法打开接收目录：${(err as Error)?.message || err}`, 3500, "error");
            } finally {
                if (lanTempMainOpenActionFailure(closed).resetBusy) mainOpenActionBusy = false;
            }
            return;
        }
        if (copyEl) {
            e.preventDefault();
            const copyText = entry.isMessage ? entry.fileName : (entry.path || entry.savedDir || "");
            try {
                await navigator.clipboard.writeText(copyText);
                const action = lanTempMainCopyAction(closed, true);
                if (action.showOk) showMessage(entry.isMessage ? "已复制文本消息" : "已复制文件路径", 2000, "info");
            } catch {
                const action = lanTempMainCopyAction(closed, false);
                if (action.showFallback) showMessage(entry.isMessage ? `文本消息：${copyText}` : `路径：${copyText}`, 4000, "info");
            }
            return;
        }
        if (removeEl) {
            e.preventDefault();
            removeLanTempHistoryEntry(id, plugin);
            renderHistory(true);
            showMessage("已从接收历史移除（文件未删除）", 2200, "info");
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-savedir").addEventListener("click", async () => {
        if (!lanTempMainSettingSaveGate(closed, receiveDirSaving)) return;
        receiveDirSaving = true;
        const prevDir = plugin.config.lanTempReceiveDir;
        const nextDir = dirInput.value.trim();
        plugin.config.lanTempReceiveDir = nextDir;
        try {
            await saveConfig(plugin as any, plugin.config);
            const result = lanTempMainSettingSaveResult(closed, true);
            if (!lanTempMainAsyncUiApplies(closed)) return;
            const savedDir = await refreshReceiveDirDisplay();
            if (!lanTempMainAsyncUiApplies(closed)) return;
            syncReceiveControls();
            if (result.showSuccess) showMessage(`接收目录已保存：${savedDir}`, 3500, "info");
        } catch (e) {
            const result = lanTempMainSettingSaveResult(closed, false);
            if (result.rollback) plugin.config.lanTempReceiveDir = prevDir;
            if (result.showError) showMessage(`保存接收目录失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            if (lanTempMainSettingSaveResult(closed, true).resetBusy) receiveDirSaving = false;
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-copycode").addEventListener("click", async () => {
        const code = lanTempConnectionString(plugin);
        if (!code) {
            showMessage("请先开启「允许附近设备临时发送文件到本机」生成连接码", 3000, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(code);
            const action = lanTempMainCopyAction(closed, true);
            if (action.showOk) showMessage("临时传送连接码已复制", 2500, "info");
        } catch {
            const action = lanTempMainCopyAction(closed, false);
            if (action.showFallback) showMessage(`连接码：${code}`, 5000, "info");
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-clear").addEventListener("click", () => {
        clearFinishedLanTempTransfers();
        renderTransfers(true);
    });

    transfersEl.addEventListener("keydown", (e) => {
        const target = e.target as HTMLInputElement | null;
        if (!target || typeof target.matches !== "function" || !target.matches("[data-temp-rename-index]")) return;
        // 回车直接提交行内改名（失焦触发既有 change 校验与重绘）；输入法组合输入期间不拦截确认键。
        if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        target.blur();
    });

    transfersEl.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement;
        const card = target.closest("[data-temp-id]") as HTMLElement | null;
        if (!card) return;
        const id = String(card.dataset.tempId || "");
        if (target.matches("[data-temp-keep-index]")) {
            const idx = Number(target.dataset.tempKeepIndex);
            const res = updateLanTempPendingSelection(plugin as any, id, idx, {keep: target.checked});
            if (!res.ok) {
                showMessage(res.error || "修改失败", 3000, "error");
            }
            renderTransfers(true);
            return;
        }
        if (target.matches("[data-temp-rename-index]")) {
            const idx = Number(target.dataset.tempRenameIndex);
            const res = updateLanTempPendingSelection(plugin as any, id, idx, {rel: target.value});
            if (!res.ok) {
                showMessage(res.error || "文件名无效", 3500, "error");
            } else {
                target.value = res.view?.files?.[idx]?.rel || target.value;
            }
            target.blur();
            renderTransfers(true);
        }
    });

    transfersEl.addEventListener("click", async (e) => {
        const target = e.target as HTMLElement;
        const fileEditEl = target.closest("[data-temp-file-edit]") as HTMLElement | null;
        if (fileEditEl) {
            const card = fileEditEl.closest("[data-temp-id]") as HTMLElement | null;
            const id = String(card?.dataset.tempId || "");
            const idx = Number(fileEditEl.dataset.tempFileEdit);
            const view = getLanTempTransfer(id);
            if (!view || view.status !== "pending") {
                showMessage("该请求已不在待确认状态", 2500, "info");
                renderTransfers(true);
                return;
            }
            openLanTempFileNameDialog(plugin, view, idx, () => {
                renderTransfers(true);
            });
            return;
        }
        const destOpenEl = target.closest("[data-temp-dest-open]") as HTMLElement | null;
        if (destOpenEl) {
            const view = getLanTempTransfer(String(destOpenEl.dataset.tempDestOpen || ""));
            if (!view || view.status !== "pending") {
                showMessage("该请求已不在待确认状态", 2500, "info");
                renderTransfers(true);
                return;
            }
            openLanTempDestinationDialog(plugin, view, () => {
                renderTransfers(true);
            });
            return;
        }
        const quickOpenEl = target.closest("[data-temp-quick-open]") as HTMLElement | null;
        if (quickOpenEl) {
            const view = getLanTempTransfer(String(quickOpenEl.dataset.tempQuickOpen || ""));
            if (!view || view.status !== "pending") {
                showMessage("该请求已不在待确认状态", 2500, "info");
                renderTransfers(true);
                return;
            }
            if (!view.files.some(f => f.skipped !== true)) {
                showMessage("请先勾选至少一个文件再重命名", 2500, "info");
                return;
            }
            openLanTempQuickRenameDialog(plugin, view, (msg) => {
                const action = lanTempQuickRenameParentDoneAction(closed, msg);
                if (!action.renderParent) return;
                renderTransfers(true);
                if (action.message) showMessage(action.message, 2400, "info");
            });
            return;
        }
        const quickResetEl = target.closest("[data-temp-quick-reset]") as HTMLElement | null;
        if (quickResetEl) {
            const res = resetLanTempPendingSelection(plugin as any, String(quickResetEl.dataset.tempQuickReset || ""));
            if (!res.ok) showMessage(res.error || "重置失败", 3000, "error");
            else showMessage("已恢复全部原始文件名并重新勾选", 2200, "info");
            renderTransfers(true);
            return;
        }
        const msgCopyEl = target.closest("[data-temp-msg-copy]") as HTMLElement | null;
        if (msgCopyEl) {
            const id = String(msgCopyEl.dataset.tempMsgCopy || "");
            const view = getLanTempTransfer(id) || snapshots.find(t => t.id === id);
            const text = String(view?.messagePreview || "");
            if (!text) {
                showMessage("该文本消息内容已不可用", 2500, "info");
                return;
            }
            const wasPending = view?.status === "pending";
            await runReceiveAction(id, wasPending ? "复制文本消息并记入接收历史" : "复制文本消息", async () => {
                await copyLanTempText(text, wasPending ? "已复制文本消息并记入接收历史" : "已复制文本消息", "文本消息", () => !closed);
                const afterCopy = lanTempMessageDeferredPlan(closed, "copy-after-copy", wasPending);
                if (!afterCopy.proceed) return;
                if (afterCopy.acceptPending) await acceptLanTempTransferAsync(plugin as any, id);
            });
            if (!lanTempMainAsyncUiApplies(closed)) return;
            renderTransfers(true);
            renderHistory(true);
            return;
        }
        const msgOpenEl = target.closest("[data-temp-msg-open]") as HTMLElement | null;
        if (msgOpenEl) {
            const id = String(msgOpenEl.dataset.tempMsgOpen || "");
            const view = getLanTempTransfer(id) || snapshots.find(t => t.id === id);
            const text = String(view?.messagePreview || "");
            const wasPending = view?.status === "pending";
            // 外部协议需用户在确认弹窗点「确认打开」后才接收待确认请求并打开；取消时不接收、不记入历史。
            openLanTempMessageLinkUrl(text, async (info) => {
                const done = await runReceiveAction(id, wasPending ? "确认打开外部链接并记入接收历史" : "打开外部链接", async () => {
                    if (wasPending) await acceptLanTempTransferAsync(plugin as any, id);
                    const afterAccept = lanTempMessageDeferredPlan(closed, "open-after-accept", wasPending);
                    if (!afterAccept.proceed || !afterAccept.openExternal) return;
                    openExternalUrl(info.url);
                });
                if (!done || !lanTempMainAsyncUiApplies(closed)) return;
                const doneText = info.isWeb
                    ? (wasPending ? "已打开链接并记入接收历史" : "已在浏览器打开链接")
                    : (wasPending ? "已确认并打开外部链接，同时记入接收历史" : "已确认并交由系统打开外部链接");
                showMessage(doneText, 2400, "info");
                renderTransfers(true);
                renderHistory(true);
            });
            return;
        }
        const verifySenderEl = target.closest("[data-temp-verify-sender]") as HTMLElement | null;
        if (verifySenderEl) {
            const id = String(verifySenderEl.dataset.tempVerifySender || "");
            const view = getLanTempTransfer(id) || snapshots.find(t => t.id === id);
            if (!view?.senderFingerprint) {
                showMessage("该请求没有可用的发送方证书指纹", 2600, "info");
                return;
            }
            void openLanFingerprintVerifyDialog(view.senderFingerprint, view.senderName || "局域网设备", plugin);
            return;
        }
        const acceptEl = target.closest("[data-temp-accept]") as HTMLElement | null;
        if (acceptEl) {
            const id = String(acceptEl.dataset.tempAccept || "");
            await runReceiveAction(id, "接受请求", async () => {
                const view = await acceptLanTempTransferAsync(plugin as any, id);
                if (!lanTempMainAsyncUiApplies(closed)) return;
                if (view?.status === "failed") showMessage(view.error || "创建接收目录失败", 5000, "error");
                else if (view?.status === "completed" && view.files.length > 0 && view.files.every(f => f.skipped === true)) {
                    showMessage("已接受请求，但跳过了全部文件", 3000, "info");
                }
            });
            if (!lanTempMainAsyncUiApplies(closed)) return;
            renderTransfers(true);
            return;
        }
        const rejectEl = target.closest("[data-temp-reject]") as HTMLElement | null;
        if (rejectEl) {
            rejectLanTempTransfer(plugin as any, String(rejectEl.dataset.tempReject || ""));
            renderTransfers(true);
            return;
        }
        const cancelEl = target.closest("[data-temp-cancel]") as HTMLElement | null;
        if (cancelEl) {
            const id = String(cancelEl.dataset.tempCancel || "");
            const view = snapshots.find(t => t.id === id) || getLanTempTransfer(id);
            if (!view) return;
            const fileCount = Math.max(0, view.files?.length || 0);
            const content = fileCount > 0
                ? `要取消接收「${view.senderName || "局域网设备"}」发来的 ${fileCount} 个文件吗？会通知对方停止发送，已接收的部分文件会保留。`
                : `要取消接收「${view.senderName || "局域网设备"}」的文本消息吗？会通知对方停止发送。`;
            openLanTempConfirmDialog("cancelReceive", {
                title: "取消接收",
                content,
                confirmText: "取消接收",
                cancelText: "继续接收",
            }, () => {
                const execution = lanTempMainConfirmExecutionPlan(closed, "cancelReceive");
                if (!execution.proceed) return;
                if (execution.mutateData) cancelLanTempTransfer(plugin as any, id);
                if (execution.render) renderTransfers(true);
                if (execution.notify) showMessage("已取消接收", 2200, "info");
            });
            return;
        }
        const openEl = target.closest("[data-temp-open]") as HTMLElement | null;
        if (openEl) {
            const view = snapshots.find(t => t.id === String(openEl.dataset.tempOpen || ""));
            if (view) {
                if (!lanTempMainOpenActionGate(closed, mainOpenActionBusy)) return;
                mainOpenActionBusy = true;
                try {
                    const openResult = await openLanTempReceiveFolderResult(view.savedDir);
                    if (lanTempMainOpenErrorAction(closed, openResult.ok).showError) showMessage(`无法打开接收目录：${openResult.error}`, 3500, "error");
                } catch (err) {
                    const failure = lanTempMainOpenActionFailure(closed);
                    if (failure.showError) showMessage(`无法打开接收目录：${(err as Error)?.message || err}`, 3500, "error");
                } finally {
                    if (lanTempMainOpenActionFailure(closed).resetBusy) mainOpenActionBusy = false;
                }
            }
            return;
        }
    });

    const receivingActionKeys = new Set<string>();
    const runReceiveAction = async (id: string, label: string, action: () => Promise<void>): Promise<boolean> => {
        if (!lanTempReceiveActionPlan(closed, receivingActionKeys.has(id), false).allowed) return false;
        receivingActionKeys.add(id);
        try {
            await action();
            return true;
        } catch (e) {
            const failure = lanTempReceiveActionPlan(closed, false, true);
            if (failure.showError) showMessage(`${label}失败：${(e as Error)?.message || e}`, 4500, "error");
            if (failure.renderList) renderTransfers(true);
            return false;
        } finally {
            receivingActionKeys.delete(id);
        }
    };
    const ensureSendTarget = (): TempTarget | null => {
        if (!selectedTarget) {
            showMessage("请先选择附近设备，或填写连接码连接对端", 3000, "error");
            return null;
        }
        if (!selectedTarget.token && selectedTarget.protocol !== "localsend") {
            showMessage("目标设备未提供临时传送令牌，请重新选择或使用连接码", 3500, "error");
            return null;
        }
        const pin = normalizeLanTempPin(pinInput.value);
        if (selectedTarget.pinRequired && !pin) {
            showMessage("该设备设置了接收 PIN，请先填写接收 PIN 再发送", 3500, "error");
            showPinError("该设备设置了接收 PIN，请先在下方填写后再发送");
            syncPinHint();
            pinInput.focus();
            return null;
        }
        return {...selectedTarget, pin: pin || undefined};
    };

    const startBackgroundSend = (sendTarget: TempTarget, text?: string): boolean => {
        try {
            cancelAutoFinish();
            const job = startLanTempOutgoingJob(plugin, {
                target: sendTarget,
                paths: text === undefined ? pickedPaths.slice() : [],
                texts: text === undefined ? pendingTexts.map(t => t.text) : [],
                ...(text === undefined && pendingClipboardFiles.length ? {binaryFiles: pendingClipboardFiles.map(f => ({rel: f.name, bytes: new Uint8Array(f.bytes), mtimeMs: f.mtimeMs}))} : {}),
                ...(text !== undefined ? {singleText: text} : {}),
                message: String(msgInput.value || ""),
                ...(sendTarget.pin ? {pin: sendTarget.pin} : {}),
            });
            lastJobsHtml = "";
            renderJobs();
            showMessage(`已开始后台发送：${job.targetName}${sendMode === "multiple" ? "（多设备发送，可继续发送给其他设备）" : ""}`, 3000, "info");
            return true;
        } catch (e) {
            showMessage(`开始后台发送失败：${(e as Error)?.message || e}`, 4500, "error");
            return false;
        }
    };

    const executeSend = async (sendTarget: TempTarget, text?: string): Promise<void> => {
        if (busy) return;
        cancelAutoFinish();
        busy = true;
        controller = new AbortController();
        progress = {stage: "scanning", message: text === undefined ? "准备发送…" : "准备发送文本消息…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0};
        sendResult = "";
        sendError = "";
        sendStartedAt = Date.now();
        hidePinError();
        renderSendProgress(true);
        // 参考 LocalSend 02e478ec / 22d6f2b7：两路并发上传按 4MB 分片高频回报，界面重绘限为最多 50 次/秒；
        // 阶段切换与整体完成帧直通，避免最后 100% 状态被节流丢弃。
        const sendProgressSampler = createLanTempProgressSampler<LanTempSendProgress>(() => {
            renderSendProgress(true);
            renderTransfers();
        }, {immediate: isLanTempSendProgressKeyFrame});
        let sendAborted = false;
        try {
            const opts = {
                message: msgInput.value,
                signal: controller.signal,
                onProgress: (p: LanTempSendProgress) => {
                    progress = p;
                    sendProgressSampler.push(p);
                },
            };
            if (text !== undefined) {
                const res = await lanTempSendText(sendTarget, text, opts);
                const skipped = res.skippedFiles?.length || 0;
                const via = sendTarget.protocol === "localsend" ? ` · 第三方互传 v2${sendTarget.tls ? "（HTTPS）" : ""}` : "";
                sendResult = res.inlineMessage === true
                    ? `文本消息发送完成（${fmtSize(res.totalBytes)}，已内联送达，接收端不保存为文件）${lanTempSendSymlinkSkipSuffix(res)}${via}`
                    : `文本消息发送完成（${fmtSize(res.totalBytes)}，接收端保存为 ${res.tempFileName}${skipped ? `，对方跳过 ${skipped} 个文件` : ""}）${lanTempSendSymlinkSkipSuffix(res)}${via}${plugin.config?.lanTempCreateChecksums === true ? "，已发送 SHA-256 校验和" : ""}`;
            } else if (pendingTexts.length || pendingClipboardFiles.length) {
                // 参考 LocalSend SelectedFilesPage：文本消息与剪贴板图片作为清单条目和普通文件一起发送；仅单条文本时保留 v2 内联 preview。
                const virtualFiles = pendingTexts.length ? buildLanTempMessageVirtualFiles(pendingTexts.map(t => t.text)) : [];
                const extraVirtualFiles = [
                    ...virtualFiles.map(v => ({rel: v.rel, bytes: v.bytes, mtimeMs: v.mtimeMs})),
                    ...pendingClipboardFiles.map(f => ({rel: f.name, bytes: f.bytes, mtimeMs: f.mtimeMs})),
                ];
                const preview = virtualFiles.length ? lanTempBatchMessagePreview(virtualFiles, pickedPaths.length + pendingClipboardFiles.length) : undefined;
                const res = await lanTempSendPaths(sendTarget, pickedPaths, {
                    ...opts,
                    ...(preview !== undefined ? {messagePreview: preview} : {}),
                    extraVirtualFiles,
                });
                const skipped = res.skippedFiles?.length || 0;
                const via = sendTarget.protocol === "localsend" ? ` · 第三方互传 v2${sendTarget.tls ? "（HTTPS）" : ""}` : "";
                if (!pickedPaths.length && !pendingClipboardFiles.length && virtualFiles.length === 1) {
                    sendResult = res.inlineMessage === true
                        ? `文本消息发送完成（${fmtSize(res.totalBytes)}，已内联送达，接收端不保存为文件）${lanTempSendSymlinkSkipSuffix(res)}${via}`
                        : `文本消息发送完成（${fmtSize(res.totalBytes)}，接收端保存为 ${virtualFiles[0].rel}${skipped ? `，对方跳过 ${skipped} 个文件` : ""}）${lanTempSendSymlinkSkipSuffix(res)}${via}${plugin.config?.lanTempCreateChecksums === true ? "，已发送 SHA-256 校验和" : ""}`;
                } else {
                    const extraParts: string[] = [];
                    if (virtualFiles.length) extraParts.push(`${virtualFiles.length} 条文本消息`);
                    if (pendingClipboardFiles.length) extraParts.push(`${pendingClipboardFiles.length} 张剪贴板图片`);
                    sendResult = `发送完成：${res.sentFiles.length} 个文件（${fmtSize(res.totalBytes)}${extraParts.length ? `，含 ${extraParts.join("、")}` : ""}）${skipped ? `，对方跳过 ${skipped} 个文件` : ""}${lanTempSendSymlinkSkipSuffix(res)}${via}${plugin.config?.lanTempCreateChecksums === true ? "，已发送 SHA-256 校验和" : ""}`;
                }
            } else {
                const res = await lanTempSendPaths(sendTarget, pickedPaths, opts);
                const skipped = res.skippedFiles?.length || 0;
                const via = sendTarget.protocol === "localsend" ? ` · 第三方互传 v2${sendTarget.tls ? "（HTTPS）" : ""}` : "";
                sendResult = `发送完成：${res.sentFiles.length} 个文件（${fmtSize(res.totalBytes)}）${skipped ? `，对方跳过 ${skipped} 个文件` : ""}${lanTempSendSymlinkSkipSuffix(res)}${via}${plugin.config?.lanTempCreateChecksums === true ? "，已随文件发送 SHA-256 校验和" : ""}`;
            }
            if (lanTempSendCompletionUiAction(closed, "ok").showSuccess) showMessage(sendResult, 3500, "info");
        } catch (e) {
            const err = e as any;
            if (err?.name === "AbortError") {
                sendAborted = true;
                sendError = "已取消发送";
            } else {
                sendError = `发送失败：${err?.message || err}`;
                const rawMsg = String(err?.message || err || "");
                const failure = lanTempSendCompletionUiAction(closed, "error");
                if (failure.showFailure && (err?.status === 401 || err?.status === 429 || err?.data?.pinRequired === true || rawMsg.includes("PIN"))) {
                    if (selectedTarget) selectedTarget.pinRequired = true;
                    showPinError(err?.status === 429
                        ? "PIN 错误次数过多，请稍后再试"
                        : "接收 PIN 错误或未通过验证，请检查后重试");
                    syncPinHint();
                    if (failure.focusPin) pinInput.focus();
                }
            }
        } finally {
            closeLanTempConfirmDialog("cancelSend");
            busy = false;
            controller = null;
            const finish = lanTempSendCompletionUiAction(closed, sendAborted ? "aborted" : sendError ? "error" : "ok");
            if (finish.renderProgress) {
                renderSendProgress(true);
                renderTransfers(true);
            }
        }
        if (!sendError && plugin.config?.lanTempAutoFinish === true && !closed) {
            // 参考 LocalSend ProgressPage autoFinish：发送成功后显示 3 秒倒计时，可取消自动关闭
            scheduleAutoFinish("发送");
        }
    };

    let sendStarting = false;
    sendBtn.addEventListener("click", async () => {
        const gate = lanTempSendStartPlan(closed, busy || sendStarting, dlBusy, hasSendSelection(), false);
        if (!gate.allow) {
            if (gate.showDownloadBusy) showMessage("正在下载共享文件，请稍候", 2500, "info");
            return;
        }
        const sendTarget = ensureSendTarget();
        if (!sendTarget) return;
        if (gate.needPick) {
            sendStarting = true;
            try {
                await autoPickFilesIfEmpty(false);
            } catch (e) {
                if (lanTempMainAsyncUiApplies(closed)) showMessage(`选择要发送的文件失败：${(e as Error)?.message || e}`, 3500, "error");
                return;
            } finally {
                sendStarting = false;
            }
            const after = lanTempSendStartPlan(closed, false, false, hasSendSelection(), true);
            if (!after.proceed) {
                if (after.showMissing) showMessage("请先添加要发送的文件、文件夹、剪贴板图片，或把文本消息加入发送清单", 3500, "error");
                return;
            }
        }
        if (sendMode === "multiple") {
            startBackgroundSend(sendTarget);
            return;
        }
        await executeSend(sendTarget);
    });

    addTextBtn.addEventListener("click", () => {
        const text = String(textMsgInput.value || "").trim();
        if (!text) {
            showMessage("请先输入要加入清单的文本内容", 2500, "error");
            textMsgInput.focus();
            return;
        }
        if (text.length > 200000) {
            showMessage("文本内容过长，请控制在 20 万字符以内", 3000, "error");
            return;
        }
        pendingTexts.push({id: `t${++textSeq}`, text});
        textMsgInput.value = "";
        editingTextId = "";
        renderTextQueue();
        showMessage(`已加入发送清单（共 ${pendingTexts.length} 条文本消息），可继续添加文件后一起发送`, 2500, "info");
    });

    textQueueEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const saveEl = target.closest("[data-temp-text-save]") as HTMLElement | null;
        if (saveEl) {
            const id = String(saveEl.dataset.tempTextSave || "");
            const input = q<HTMLTextAreaElement>("#syfe-lantemp-textqueue-edit");
            const next = String(input?.value || "").trim();
            if (!next) {
                showMessage("文本消息不能为空", 2500, "error");
                input?.focus();
                return;
            }
            if (next.length > 200000) {
                showMessage("文本内容过长，请控制在 20 万字符以内", 3000, "error");
                input?.focus();
                return;
            }
            const item = pendingTexts.find(t => t.id === id);
            if (item) item.text = next;
            editingTextId = "";
            renderTextQueue();
            showMessage("已更新发送清单中的文本消息", 2000, "info");
            return;
        }
        if (target.closest("[data-temp-text-cancel]")) {
            editingTextId = "";
            renderTextQueue();
            return;
        }
        if (target.closest("[data-temp-text-clear]")) {
            pendingTexts = [];
            editingTextId = "";
            renderTextQueue();
            return;
        }
        const editEl = target.closest("[data-temp-text-edit]") as HTMLElement | null;
        if (editEl) {
            editingTextId = String(editEl.dataset.tempTextEdit || "");
            renderTextQueue();
            const input = q<HTMLTextAreaElement>("#syfe-lantemp-textqueue-edit");
            input?.focus();
            try { input?.setSelectionRange(input.value.length, input.value.length); } catch { /* 忽略 */ }
            return;
        }
        const removeEl = target.closest("[data-temp-text-remove]") as HTMLElement | null;
        if (removeEl) {
            const id = String(removeEl.dataset.tempTextRemove || "");
            pendingTexts = pendingTexts.filter(t => t.id !== id);
            if (editingTextId === id) editingTextId = "";
            renderTextQueue();
        }
    });

    textQueueEl.addEventListener("keydown", (e) => {
        if (!editingTextId || e.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            editingTextId = "";
            renderTextQueue();
        } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            const save = textQueueEl.querySelector("[data-temp-text-save]") as HTMLElement | null;
            save?.click();
        }
    });

    root.addEventListener("keydown", async (e) => {
        const target = e.target as HTMLElement | null;
        const pending = snapshots.find(t => t.status === "pending");
        const interactive = !!target && typeof target.closest === "function"
            && !!target.closest('button, a[href], summary, [role="button"], [role="link"], [role="tab"]');
        const action = resolveLanTempReceiveShortcut({
            key: e.key,
            defaultPrevented: e.defaultPrevented,
            isComposing: e.isComposing,
            altKey: e.altKey,
            ctrlKey: e.ctrlKey,
            metaKey: e.metaKey,
            shiftKey: e.shiftKey,
            activeTab,
            confirmDialogOpen: !!document.querySelector("[data-lan-temp-confirm-dialog]"),
            hasPending: !!pending,
            targetTag: target?.tagName || "",
            targetEditable: !!target?.isContentEditable,
            targetInteractive: interactive,
        });
        if (!action || !pending) return;
        e.preventDefault();
        e.stopPropagation();
        if (action === "accept") {
            const pendingId = pending.id;
            await runReceiveAction(pendingId, "接受请求", async () => {
                const view = await acceptLanTempTransferAsync(plugin as any, pendingId);
                if (!lanTempMainAsyncUiApplies(closed)) return;
                if (view?.status === "failed") showMessage(view.error || "创建接收目录失败", 5000, "error");
            });
        } else {
            rejectLanTempTransfer(plugin as any, pending.id);
        }
        if (!lanTempMainAsyncUiApplies(closed)) return;
        renderTransfers(true);
    });

    sendTextBtn.addEventListener("click", async () => {
        if (busy || sendStarting) return;
        if (dlBusy) {
            showMessage("正在下载共享文件，请稍候", 2500, "info");
            return;
        }
        const text = String(textMsgInput.value || "").trim();
        if (!text) {
            showMessage("请先输入要发送的文本内容", 3000, "error");
            textMsgInput.focus();
            return;
        }
        if (text.length > 200000) {
            showMessage("文本内容过长，请控制在 20 万字符以内", 3000, "error");
            return;
        }
        const sendTarget = ensureSendTarget();
        if (!sendTarget) return;
        if (sendMode === "multiple") {
            startBackgroundSend(sendTarget, text);
            return;
        }
        await executeSend(sendTarget, text);
    });
    cancelBtn.addEventListener("click", () => {
        if (!controller) return;
        openLanTempConfirmDialog("cancelSend", {
            title: "取消发送",
            content: "要取消当前发送吗？取消后会通知对方，已发送的部分不会继续传输。",
            confirmText: "取消发送",
            cancelText: "继续发送",
        }, () => {
            const execution = lanTempMainConfirmExecutionPlan(closed, "cancelSend");
            if (!execution.proceed || !execution.mutateData) return;
            if (controller) {
                controller.abort();
                if (execution.notify) showMessage("正在取消发送…", 2000, "info");
            }
        });
    });

    closeBtn.addEventListener("click", () => {
        cancelAutoFinish();
        if (controller) controller.abort();
        cleanup();
        dialog.destroy();
    });

    sendModeHelpBtn.addEventListener("click", () => {
        openLanTempNoticeDialog("sendMode");
    });
    let sendModeSaving = false;
    sendModeSelect.addEventListener("change", async () => {
        const prevMode = sendMode;
        const next = normalizeLanTempSendMode(sendModeSelect.value);
        if (next === prevMode) return;
        if (!lanTempMainSettingSaveGate(closed, sendModeSaving)) {
            if (!closed) sendModeSelect.value = prevMode;
            return;
        }
        sendModeSaving = true;
        sendMode = next;
        plugin.config.lanTempSendMode = next;
        let saved = false;
        let saveErr: any = null;
        try {
            await saveConfig(plugin as any, plugin.config);
            saved = true;
        } catch (e) {
            saveErr = e;
        }
        const plan = lanTempSendModeSavePlan(prevMode, next, saved, closed);
        sendMode = plan.mode;
        plugin.config.lanTempSendMode = plan.mode;
        if (plan.clearJobs) {
            const cleared = clearLanTempOutgoingJobs();
            if (cleared > 0 && plan.showSwitched) showMessage(`已切换为单设备发送，已取消并清除 ${cleared} 个后台发送任务`, 3000, "info");
        }
        if (plan.refreshUi) {
            lastJobsHtml = "";
            sendModeSelect.value = plan.mode;
            syncSendModeControls();
        }
        if (plan.showError) showMessage(`保存发送模式失败：${(saveErr as Error)?.message || saveErr}`, 4000, "error");
        if (plan.showSwitched) showMessage(plan.mode === "multiple" ? "已切换为多设备发送（1:n 后台并行）" : "已切换为单设备发送（1:1 前台）", 2500, "info");
        if (plan.resetBusy) sendModeSaving = false;
    });
    jobsClearBtn.addEventListener("click", () => {
        const n = clearFinishedLanTempOutgoingJobs();
        lastJobsHtml = "";
        renderJobs();
        if (n > 0) showMessage(`已清除 ${n} 个已结束的后台发送任务`, 2500, "info");
    });
    jobsEl.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        const cancelEl = target.closest("[data-job-cancel]") as HTMLElement | null;
        if (cancelEl) {
            const id = String(cancelEl.dataset.jobCancel || "");
            if (id && cancelLanTempOutgoingJob(id)) {
                lastJobsHtml = "";
                renderJobs();
                showMessage("已取消该后台发送任务", 2500, "info");
            }
            return;
        }
        const retryFailedEl = target.closest("[data-job-retry-failed]") as HTMLElement | null;
        if (retryFailedEl) {
            const id = String(retryFailedEl.dataset.jobRetryFailed || "");
            if (id) {
                try {
                    const next = retryLanTempOutgoingFailedFiles(plugin, id);
                    if (next) {
                        lastJobsHtml = "";
                        renderJobs();
                        const n = Array.isArray(next.files) ? next.files.length : 0;
                        showMessage(`已重试 ${n} 个失败文件：${next.targetName}`, 2800, "info");
                    } else {
                        showMessage("该任务当前没有可重试的失败文件", 2500, "info");
                    }
                } catch (e) {
                    showMessage(`重试失败文件失败：${(e as Error)?.message || e}`, 4000, "error");
                }
            }
            return;
        }
        const retryEl = target.closest("[data-job-retry]") as HTMLElement | null;
        if (retryEl) {
            const id = String(retryEl.dataset.jobRetry || "");
            if (id) {
                try {
                    const next = retryLanTempOutgoingJob(plugin, id);
                    if (next) {
                        lastJobsHtml = "";
                        renderJobs();
                        showMessage(`已重试发送：${next.targetName}`, 2500, "info");
                    } else {
                        showMessage("该任务当前不可重试", 2500, "info");
                    }
                } catch (e) {
                    showMessage(`重试发送失败：${(e as Error)?.message || e}`, 4000, "error");
                }
            }
            return;
        }
        const dismissEl = target.closest("[data-job-dismiss]") as HTMLElement | null;
        if (dismissEl) {
            const id = String(dismissEl.dataset.jobDismiss || "");
            if (id && dismissLanTempOutgoingJob(id)) {
                lastJobsHtml = "";
                renderJobs();
            }
        }
    });

    renderPaths();
    renderTextQueue();
    renderRecentDevices();
    renderShareControls();
    syncReceiveControls();
    syncSendModeControls();
    void refreshReceiveDirDisplay();
    setTab(activeTab);
    timer = window.setInterval(() => {
        if (closed) return;
        if (!document.body.contains(dialog.element) && !dialog.element.isConnected) {
            cleanup();
            return;
        }
        syncReceiveControls();
        renderJobs();
        if (activeTab === "send") {
            renderPeers();
            renderSendProgress();
        } else {
            renderTransfers();
            renderHistory();
            renderWebDownloadRequests();
        }
        void startedAt;
    }, 800);
    let mainDialogDestroyed = false;
    const originalMainDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanTempModalDestroyAction(mainDialogDestroyed);
        if (!action.cleanup) return;
        mainDialogDestroyed = true;
        if (action.cleanup) cleanup();
        if (action.destroy) originalMainDestroy();
    };
    return dialog;
}

/** 证书指纹：大写十六进制按字节加冒号显示（复制仍保留无分隔原始指纹）。 */
function formatLanIdentityFingerprint(raw: string): string {
    const clean = String(raw || "").replace(/[^0-9a-f]/gi, "").toUpperCase();
    if (!clean) return "";
    const pairs = clean.match(/.{2}/g) || [];
    return pairs.join(":");
}

export interface LanTempIdentityDialogSnapshot {
    open: boolean;
    available?: boolean;
    fingerprint?: string;
    fingerprintDisplay?: string;
    source?: string;
    custom?: boolean;
    customConfigured?: boolean;
    customError?: string;
    httpsEnabled?: boolean;
    httpsPort?: number;
    configuredPort?: number;
    httpsError?: string;
    detailsText?: string;
    certText?: string;
    publicKeyText?: string;
    privateKeyVisible?: boolean;
    privateKeyText?: string;
    certInput?: string;
    keyInput?: string;
    resultKind?: string;
    resultText?: string;
    checks?: Array<{status: string; text: string}>;
    armed?: string;
    busy?: boolean;
}

/** 读取证书身份弹窗当前状态（供真实界面验证使用）。 */
export function readLanTempIdentityDialogSnapshot(): LanTempIdentityDialogSnapshot {
    const root = document.querySelector("[data-lan-temp-identity-dialog]") as HTMLElement | null;
    if (!root) return {open: false};
    const q = <T extends HTMLElement>(sel: string): T | null => root.querySelector(sel) as T | null;
    const result = q<HTMLElement>("#syfe-ls-identity-result");
    const checks = Array.from(root.querySelectorAll<HTMLElement>("[data-identity-check-status]")).map(el => ({
        status: String(el.dataset.identityCheckStatus || ""),
        text: String(el.textContent || "").trim(),
    }));
    return {
        open: true,
        available: root.dataset.identityAvailable === "1",
        fingerprint: String(root.dataset.identityFingerprint || ""),
        fingerprintDisplay: String(q<HTMLElement>("#syfe-ls-identity-fingerprint")?.textContent || "").trim(),
        source: String(root.dataset.identitySource || ""),
        custom: root.dataset.identityCustom === "1",
        customConfigured: root.dataset.identityCustomConfigured === "1",
        customError: String(root.dataset.identityCustomError || ""),
        httpsEnabled: root.dataset.identityHttpsEnabled === "1",
        httpsPort: Number(root.dataset.identityHttpsPort || 0),
        configuredPort: Number(root.dataset.identityConfiguredPort || 0),
        httpsError: String(root.dataset.identityHttpsError || ""),
        detailsText: String(q<HTMLElement>("#syfe-ls-identity-details")?.textContent || "").trim(),
        certText: String(q<HTMLTextAreaElement>("#syfe-ls-identity-cert-pem")?.value || ""),
        publicKeyText: String(q<HTMLTextAreaElement>("#syfe-ls-identity-public-pem")?.value || ""),
        privateKeyVisible: q<HTMLElement>("#syfe-ls-identity-private-wrap")?.hidden === false,
        privateKeyText: String(q<HTMLTextAreaElement>("#syfe-ls-identity-private-pem")?.value || ""),
        certInput: String(q<HTMLTextAreaElement>("#syfe-ls-identity-cert-input")?.value || ""),
        keyInput: String(q<HTMLTextAreaElement>("#syfe-ls-identity-key-input")?.value || ""),
        resultKind: String(result?.dataset.kind || ""),
        resultText: String(result?.textContent || "").trim(),
        checks,
        armed: String(root.dataset.armed || ""),
        busy: root.dataset.busy === "1",
    };
}

let activeTempIdentityDialog: Dialog | null = null;

/** 0.6.938：异步身份/私钥结果仅在请求仍为最新且弹窗仍存活时写回界面。 */
export function lanTempIdentityAsyncApplies(seq: number, latestSeq: number, alive: boolean): boolean {
    return Number.isInteger(seq) && Number.isInteger(latestSeq) && seq === latestSeq && alive === true;
}

/** 0.6.938：弹窗销毁时统一清理二次确认定时器、作废迟到异步结果并释放活动弹窗引用。 */
export function lanTempIdentityDestroyPlan(activeDialog: unknown, modal: unknown, hasArmTimer: boolean): {clearTimer: boolean; invalidateAsync: boolean; clearActive: boolean} {
    return {
        clearTimer: hasArmTimer === true,
        invalidateAsync: true,
        clearActive: !!modal && activeDialog === modal,
    };
}

/** 测试用：0.6.938 证书身份弹窗销毁清理与异步结果门控（8 项）。 */
export function lanTempIdentityLifecycle0938ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const modal = {};
    const other = {};
    const p1 = lanTempIdentityDestroyPlan(modal, modal, true);
    const p2 = lanTempIdentityDestroyPlan(modal, modal, false);
    const p3 = lanTempIdentityDestroyPlan(other, modal, true);
    const p4 = lanTempIdentityDestroyPlan(null, modal, false);
    const checks = [
        {name: "当前请求且弹窗存活应写回", pass: lanTempIdentityAsyncApplies(3, 3, true)},
        {name: "过期请求不得写回", pass: !lanTempIdentityAsyncApplies(2, 3, true)},
        {name: "弹窗销毁后不得写回", pass: !lanTempIdentityAsyncApplies(3, 3, false)},
        {name: "非法序号不得写回", pass: !lanTempIdentityAsyncApplies(NaN, NaN, true) && !lanTempIdentityAsyncApplies(1.5, 1.5, true)},
        {name: "销毁计划清理定时器并作废异步与活动引用", pass: p1.clearTimer && p1.invalidateAsync && p1.clearActive},
        {name: "无定时器时不作废清理标志但作废异步", pass: p2.clearTimer === false && p2.invalidateAsync && p2.clearActive},
        {name: "已切换新弹窗时不清理活动引用", pass: p3.clearTimer && p3.invalidateAsync && p3.clearActive === false},
        {name: "无活动弹窗时不清理引用", pass: p4.clearTimer === false && p4.invalidateAsync && p4.clearActive === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/**
 * 局域网互传证书身份管理与安全信息弹窗（参考 LocalSend SecurityDebugPage / VerifyPage
 * 与 Syncthing Android 证书变更重启校验）：
 * - 展示当前 HTTPS 身份来源、指纹、主体/签发者/有效期/序列号/公钥类型与 HTTPS 旁路状态；
 * - 查看/复制证书与公钥、按需显示私钥；
 * - 粘贴自定义证书与未加密私钥，先校验再二次确认应用，重启 HTTPS 旁路并在失败时回滚；
 * - 恢复自动生成身份。
 */
export function openLanTempIdentityDialog(plugin: any): Dialog | null {
    if (!plugin) return null;
    if (activeTempIdentityDialog && activeTempIdentityDialog.element?.isConnected) {
        try { activeTempIdentityDialog.destroy(); } catch { /* 忽略 */ }
    }
    activeTempIdentityDialog = null;
    let destroyCleanup: (() => void) | null = null;
    const dialog = openPluginDialog(plugin, {
        title: "局域网互传证书身份",
        width: "720px",
        height: "82vh",
        factoryId: "lanTempIdentity",
        className: "syfe-ls-identity-dialog",
        content: `<div class="syfe-ls-identity" data-lan-temp-identity-dialog="1" data-identity-available="0">
            <div class="syfe-ls-identity__section">
                <div class="syfe-ls-identity__section-title">当前生效身份</div>
                <div class="syfe-ls-identity__summary" id="syfe-ls-identity-details">
                    <div class="syfe-ls-identity__source-row">
                        <span class="syfe-ls-identity__badge" id="syfe-ls-identity-source">读取中…</span>
                        <span class="syfe-ls-identity__hint" id="syfe-ls-identity-https-status"></span>
                    </div>
                    <div class="syfe-ls-identity__fp">
                        <div class="syfe-ls-identity__label">证书 SHA-256 指纹</div>
                        <div class="syfe-ls-identity__fingerprint" id="syfe-ls-identity-fingerprint" title="证书 SHA-256 指纹"></div>
                    </div>
                    <div class="syfe-ls-identity__grid" id="syfe-ls-identity-meta"></div>
                    <div class="syfe-ls-identity__warn" id="syfe-ls-identity-custom-error" hidden></div>
                </div>
                <div class="syfe-ls-identity__actions">
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-copy-fp" data-identity-action="copy-fingerprint">复制指纹</button>
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-copy-cert" data-identity-action="copy-cert">复制证书</button>
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-copy-pub" data-identity-action="copy-public-key">复制公钥</button>
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-toggle-key" data-identity-action="toggle-private-key">显示私钥</button>
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-copy-key" data-identity-action="copy-private-key" disabled>复制私钥</button>
                </div>
                <div class="syfe-ls-identity__pem-block">
                    <div class="syfe-ls-identity__label">证书 PEM</div>
                    <textarea class="b3-text-field syfe-ls-identity__pem" id="syfe-ls-identity-cert-pem" readonly spellcheck="false"></textarea>
                </div>
                <div class="syfe-ls-identity__pem-block">
                    <div class="syfe-ls-identity__label">公钥 PEM</div>
                    <textarea class="b3-text-field syfe-ls-identity__pem" id="syfe-ls-identity-public-pem" readonly spellcheck="false"></textarea>
                </div>
                <div class="syfe-ls-identity__pem-block" id="syfe-ls-identity-private-wrap" hidden>
                    <div class="syfe-ls-identity__label">私钥 PEM（仅本机显示，请勿泄露）</div>
                    <textarea class="b3-text-field syfe-ls-identity__pem" id="syfe-ls-identity-private-pem" readonly spellcheck="false"></textarea>
                </div>
            </div>
            <div class="syfe-ls-identity__section">
                <div class="syfe-ls-identity__section-title">导入自定义身份</div>
                <div class="syfe-ls-identity__hint">支持证书 PEM / Base64 DER 与未加密私钥（PKCS#8 / PKCS#1 / SEC1），证书与私钥必须配对。应用后会更换本机证书指纹并重启 HTTPS 互传旁路；新证书无法启动时会自动回滚上一份身份。已固定旧指纹的设备需要重新确认。</div>
                <div class="syfe-ls-identity__pem-block">
                    <div class="syfe-ls-identity__label">自定义证书</div>
                    <textarea class="b3-text-field syfe-ls-identity__pem" id="syfe-ls-identity-cert-input" placeholder="粘贴证书 PEM（-----BEGIN CERTIFICATE-----）或 Base64 DER" spellcheck="false"></textarea>
                </div>
                <div class="syfe-ls-identity__pem-block">
                    <div class="syfe-ls-identity__label">自定义私钥</div>
                    <textarea class="b3-text-field syfe-ls-identity__pem" id="syfe-ls-identity-key-input" placeholder="粘贴未加密私钥 PEM（-----BEGIN PRIVATE KEY-----）或 Base64 DER" spellcheck="false"></textarea>
                </div>
                <div class="syfe-ls-identity__actions">
                    <button class="b3-button b3-button--outline" id="syfe-ls-identity-validate" data-identity-action="validate">校验</button>
                    <button class="b3-button b3-button--text" id="syfe-ls-identity-apply" data-identity-action="apply">应用自定义身份</button>
                    <button class="b3-button b3-button--cancel" id="syfe-ls-identity-reset" data-identity-action="reset">恢复自动生成身份</button>
                </div>
                <div class="syfe-ls-identity__result" id="syfe-ls-identity-result" data-kind=""></div>
            </div>
        </div>`,
        onMount: (modal) => {
            activeTempIdentityDialog = modal;
            const root = modal.element.querySelector("[data-lan-temp-identity-dialog]") as HTMLElement | null;
            if (!root) return;
            let mountAlive = true;
            const isAlive = (): boolean => mountAlive && root.isConnected;
            const q = <T extends HTMLElement>(sel: string): T | null => root.querySelector(sel) as T | null;
            const sourceEl = q<HTMLElement>("#syfe-ls-identity-source");
            const httpsEl = q<HTMLElement>("#syfe-ls-identity-https-status");
            const fpEl = q<HTMLElement>("#syfe-ls-identity-fingerprint");
            const metaEl = q<HTMLElement>("#syfe-ls-identity-meta");
            const customErrEl = q<HTMLElement>("#syfe-ls-identity-custom-error");
            const certPem = q<HTMLTextAreaElement>("#syfe-ls-identity-cert-pem");
            const publicPem = q<HTMLTextAreaElement>("#syfe-ls-identity-public-pem");
            const privateWrap = q<HTMLElement>("#syfe-ls-identity-private-wrap");
            const privatePem = q<HTMLTextAreaElement>("#syfe-ls-identity-private-pem");
            const certInput = q<HTMLTextAreaElement>("#syfe-ls-identity-cert-input");
            const keyInput = q<HTMLTextAreaElement>("#syfe-ls-identity-key-input");
            const resultEl = q<HTMLElement>("#syfe-ls-identity-result");
            const copyFpBtn = q<HTMLButtonElement>("#syfe-ls-identity-copy-fp");
            const copyCertBtn = q<HTMLButtonElement>("#syfe-ls-identity-copy-cert");
            const copyPubBtn = q<HTMLButtonElement>("#syfe-ls-identity-copy-pub");
            const toggleKeyBtn = q<HTMLButtonElement>("#syfe-ls-identity-toggle-key");
            const copyKeyBtn = q<HTMLButtonElement>("#syfe-ls-identity-copy-key");
            const validateBtn = q<HTMLButtonElement>("#syfe-ls-identity-validate");
            const applyBtn = q<HTMLButtonElement>("#syfe-ls-identity-apply");
            const resetBtn = q<HTMLButtonElement>("#syfe-ls-identity-reset");
            if (!sourceEl || !httpsEl || !fpEl || !metaEl || !customErrEl || !certPem || !publicPem || !privateWrap || !privatePem || !certInput || !keyInput || !resultEl || !copyFpBtn || !copyCertBtn || !copyPubBtn || !toggleKeyBtn || !copyKeyBtn || !validateBtn || !applyBtn || !resetBtn) return;

            let privateVisible = false;
            let applyArmed = false;
            let resetArmed = false;
            let busy = false;
            let armTimer: number | undefined;

            const clearArmTimer = (): void => {
                if (armTimer !== undefined) {
                    window.clearTimeout(armTimer);
                    armTimer = undefined;
                }
            };
            const disarm = (): void => {
                clearArmTimer();
                applyArmed = false;
                resetArmed = false;
                if (!isAlive()) return;
                applyBtn.textContent = "应用自定义身份";
                resetBtn.textContent = "恢复自动生成身份";
                root.dataset.armed = "";
            };
            const setBusy = (next: boolean): void => {
                busy = next;
                if (!isAlive()) return;
                root.dataset.busy = next ? "1" : "0";
                validateBtn.disabled = next;
                applyBtn.disabled = next;
                resetBtn.disabled = next;
            };
            const showResultHtml = (kind: string, html: string): void => {
                if (!isAlive()) return;
                resultEl.dataset.kind = kind;
                resultEl.innerHTML = html;
            };
            const showPlainResult = (kind: string, message: string): void => {
                showResultHtml(kind, `<div class="syfe-ls-identity__result-title">${esc(message)}</div>`);
            };
            const checksHtml = (validation: LocalSendCustomIdentityValidation): string => {
                const checks = Array.isArray(validation.checks) ? validation.checks : [];
                if (!checks.length) return "";
                return `<div class="syfe-ls-identity__checks">${checks.map(c => {
                    const status = c.status === "pass" ? "pass" : c.status === "warn" ? "warn" : "fail";
                    const badge = status === "pass" ? "通过" : status === "warn" ? "警告" : "失败";
                    return `<div class="syfe-ls-identity__check syfe-ls-identity__check--${status}" data-identity-check-status="${status}">
                        <span class="syfe-ls-identity__check-badge">${badge}</span>
                        <span class="syfe-ls-identity__check-text">${esc(c.label)}：${esc(c.message)}</span>
                    </div>`;
                }).join("")}</div>`;
            };
            const renderValidation = (validation: LocalSendCustomIdentityValidation): void => {
                const kind = !validation.ok ? "fail" : (validation.warnings?.length ? "warn" : "pass");
                const fp = validation.fingerprint ? `<div class="syfe-ls-identity__result-meta">证书指纹：${esc(formatLanIdentityFingerprint(validation.fingerprint))}</div>` : "";
                const warning = validation.ok && validation.warnings?.length ? `<div class="syfe-ls-identity__result-meta">警告：${esc(validation.warnings.join("；"))}</div>` : "";
                const title = validation.ok
                    ? (validation.warnings?.length ? "校验通过（存在警告）" : "校验通过")
                    : `校验未通过：${validation.error || "证书或私钥无效"}`;
                showResultHtml(kind, `<div class="syfe-ls-identity__result-title">${esc(title)}</div>${fp}${warning}${checksHtml(validation)}`);
            };
            let privateToggleSeq = 0;
            const setPrivateVisible = async (visible: boolean): Promise<void> => {
                const seq = ++privateToggleSeq;
                if (visible) {
                    const identity = await getLocalSendIdentityAsync(plugin);
                    if (!lanTempIdentityAsyncApplies(seq, privateToggleSeq, isAlive())) return;
                    const key = String(identity?.keyPem || "");
                    if (!key) {
                        showMessage("无法读取当前私钥", 2500, "error");
                        return;
                    }
                    privatePem.value = key;
                    privateVisible = true;
                    privateWrap.hidden = false;
                    toggleKeyBtn.textContent = "隐藏私钥";
                    copyKeyBtn.disabled = false;
                } else {
                    privatePem.value = "";
                    privateVisible = false;
                    privateWrap.hidden = true;
                    toggleKeyBtn.textContent = "显示私钥";
                    copyKeyBtn.disabled = true;
                }
            };
            let identityRenderSeq = 0;
            const renderIdentity = async (): Promise<void> => {
                if (!isAlive()) return;
                const seq = ++identityRenderSeq;
                root.dataset.identityLoading = "1";
                const details = await getLocalSendIdentityDetailsAsync(plugin);
                if (!lanTempIdentityAsyncApplies(seq, identityRenderSeq, isAlive())) return;
                root.dataset.identityLoading = "0";
                if (!details) {
                    root.dataset.identityAvailable = "0";
                    sourceEl.textContent = "当前环境不可用";
                    httpsEl.textContent = "证书身份详情需要思源桌面端";
                    fpEl.textContent = "";
                    metaEl.innerHTML = "";
                    customErrEl.hidden = true;
                    certPem.value = "";
                    publicPem.value = "";
                    copyFpBtn.disabled = true;
                    copyCertBtn.disabled = true;
                    copyPubBtn.disabled = true;
                    toggleKeyBtn.disabled = true;
                    copyKeyBtn.disabled = true;
                    validateBtn.disabled = true;
                    applyBtn.disabled = true;
                    resetBtn.disabled = true;
                    root.dataset.identityFingerprint = "";
                    root.dataset.identitySource = "";
                    root.dataset.identityCustom = "";
                    return;
                }
                root.dataset.identityAvailable = "1";
                const fallback = !details.custom && details.customConfigured && !!details.customError;
                const source = details.custom ? "custom" : (fallback ? "fallback" : "auto");
                const sourceLabel = details.custom ? "自定义导入身份" : (fallback ? "自动生成（自定义身份无效，已回退）" : "自动生成身份");
                const httpsLabel = details.httpsEnabled
                    ? (details.httpsPort > 0
                        ? `HTTPS 互传旁路：已监听端口 ${details.httpsPort}`
                        : `HTTPS 互传旁路：已启用，配置端口 ${details.configuredPort}，当前未监听`)
                    : "HTTPS 互传旁路：已关闭";
                sourceEl.textContent = sourceLabel;
                httpsEl.textContent = details.httpsError ? `${httpsLabel}（${details.httpsError}）` : httpsLabel;
                fpEl.textContent = formatLanIdentityFingerprint(details.fingerprint);
                certPem.value = details.certPem || "";
                publicPem.value = details.publicKeyPem || "";
                metaEl.innerHTML = [
                    ["证书主体", details.subject || "（无）"],
                    ["签发者", details.issuer || "（无）"],
                    ["有效期", `${details.validFrom || "未知"} 至 ${details.validTo || "未知"}`],
                    ["序列号", details.serialNumber || "（无）"],
                    ["公钥算法", details.publicKeyType || "（未知）"],
                    ["配置端口", String(details.configuredPort || "")],
                ].map(([label, value]) => `<div class="syfe-ls-identity__meta-row"><span class="syfe-ls-identity__meta-label">${esc(label)}</span><span class="syfe-ls-identity__meta-value">${esc(value)}</span></div>`).join("");
                if (details.customError) {
                    customErrEl.hidden = false;
                    customErrEl.textContent = `自定义证书无效，已回退自动生成身份：${details.customError}`;
                } else {
                    customErrEl.hidden = true;
                    customErrEl.textContent = "";
                }
                root.dataset.identityFingerprint = details.fingerprint || "";
                root.dataset.identitySource = source;
                root.dataset.identityCustom = details.custom ? "1" : "0";
                root.dataset.identityCustomConfigured = details.customConfigured ? "1" : "0";
                root.dataset.identityCustomError = details.customError || "";
                root.dataset.identityHttpsEnabled = details.httpsEnabled ? "1" : "0";
                root.dataset.identityHttpsPort = String(details.httpsPort || 0);
                root.dataset.identityConfiguredPort = String(details.configuredPort || 0);
                root.dataset.identityHttpsError = details.httpsError || "";
                copyFpBtn.disabled = !details.fingerprint;
                copyCertBtn.disabled = !details.certPem;
                copyPubBtn.disabled = !details.publicKeyPem;
                toggleKeyBtn.disabled = false;
                void setPrivateVisible(false);
            };
            const armAction = (kind: "apply" | "reset"): void => {
                clearArmTimer();
                if (kind === "apply") {
                    applyArmed = true;
                    resetArmed = false;
                    applyBtn.textContent = "确认应用自定义身份";
                    resetBtn.textContent = "恢复自动生成身份";
                } else {
                    resetArmed = true;
                    applyArmed = false;
                    resetBtn.textContent = "确认恢复自动身份";
                    applyBtn.textContent = "应用自定义身份";
                }
                root.dataset.armed = kind;
                armTimer = window.setTimeout(() => disarm(), 5000);
            };

            copyFpBtn.addEventListener("click", () => {
                const fp = String(root.dataset.identityFingerprint || "");
                if (!fp) return;
                void copyLanTempText(fp, "已复制证书指纹", "证书指纹", isAlive);
            });
            copyCertBtn.addEventListener("click", () => {
                if (!certPem.value) return;
                void copyLanTempText(certPem.value, "已复制证书 PEM", "证书 PEM", isAlive);
            });
            copyPubBtn.addEventListener("click", () => {
                if (!publicPem.value) return;
                void copyLanTempText(publicPem.value, "已复制公钥 PEM", "公钥 PEM", isAlive);
            });
            toggleKeyBtn.addEventListener("click", () => { void setPrivateVisible(!privateVisible); });
            copyKeyBtn.addEventListener("click", () => {
                if (!privateVisible || !privatePem.value) return;
                void copyLanTempText(privatePem.value, "已复制私钥 PEM", "私钥 PEM", isAlive);
            });

            validateBtn.addEventListener("click", () => {
                if (busy) return;
                disarm();
                const checked = validateCustomLocalSendIdentity(certInput.value, keyInput.value);
                renderValidation(checked);
            });

            applyBtn.addEventListener("click", () => {
                if (busy) return;
                const certRaw = certInput.value;
                const keyRaw = keyInput.value;
                const checked = validateCustomLocalSendIdentity(certRaw, keyRaw);
                if (!checked.ok) {
                    disarm();
                    renderValidation(checked);
                    return;
                }
                if (!applyArmed) {
                    renderValidation(checked);
                    armAction("apply");
                    resultEl.insertAdjacentHTML("afterbegin", `<div class="syfe-ls-identity__result-note" data-identity-confirm-note="apply">将更换本机证书身份并重启 HTTPS 互传服务；已固定旧指纹的设备需要重新确认。请在 5 秒内再次点击「确认应用自定义身份」。</div>`);
                    return;
                }
                disarm();
                void (async () => {
                    setBusy(true);
                    showPlainResult("pending", "正在应用自定义证书并重启 HTTPS 互传服务…");
                    try {
                        const applied = await applyCustomLocalSendIdentity(plugin, certRaw, keyRaw);
                        if (!applied.ok) {
                            setBusy(false);
                            showPlainResult("fail", `应用失败：${applied.error || "自定义证书无效"}`);
                            void renderIdentity();
                            return;
                        }
                        const restarted = await restartLocalSendHttpsServer(plugin, {expectedFingerprint: applied.fingerprint || ""});
                        refreshLanDiscovery();
                        if (restarted.error || restarted.rolledBack) {
                            setBusy(false);
                            const suffix = restarted.rolledBack ? "，已恢复原证书身份" : "";
                            showPlainResult("fail", `HTTPS 互传服务重启失败${suffix}：${restarted.error || "未知错误"}`);
                            void renderIdentity();
                            return;
                        }
                        if (isAlive()) {
                            certInput.value = "";
                            keyInput.value = "";
                        }
                        setBusy(false);
                        void renderIdentity();
                        const checks = checked.checks || [];
                        const fp = applied.fingerprint ? `<div class="syfe-ls-identity__result-meta">证书指纹：${esc(formatLanIdentityFingerprint(applied.fingerprint))}</div>` : "";
                        const msg = restarted.port > 0
                            ? `已应用自定义证书身份并重启 HTTPS 互传服务（监听端口 ${restarted.port}）`
                            : "已应用自定义证书身份；HTTPS 互传服务当前未监听，下次启动时生效";
                        showResultHtml("pass", `<div class="syfe-ls-identity__result-title">${esc(msg)}</div>${fp}${checksHtml({checks} as LocalSendCustomIdentityValidation)}`);
                    } catch (e) {
                        setBusy(false);
                        showPlainResult("fail", `应用失败：${String((e as Error)?.message || e).slice(0, 240)}`);
                        void renderIdentity();
                    }
                })();
            });

            resetBtn.addEventListener("click", () => {
                if (busy) return;
                if (!resetArmed) {
                    armAction("reset");
                    showResultHtml("warn", `<div class="syfe-ls-identity__result-title">恢复自动生成身份会清除已导入的自定义证书与私钥、更换证书指纹并重启 HTTPS 互传服务。请在 5 秒内再次点击「确认恢复自动身份」。</div>`);
                    return;
                }
                disarm();
                void (async () => {
                    setBusy(true);
                    showPlainResult("pending", "正在恢复自动生成证书身份并重启 HTTPS 互传服务…");
                    try {
                        const reset = await resetLocalSendIdentity(plugin);
                        if (!reset.ok) {
                            setBusy(false);
                            showPlainResult("fail", `恢复失败：${reset.error || "未知错误"}`);
                            return;
                        }
                        const restarted = await restartLocalSendHttpsServer(plugin, {expectedFingerprint: reset.fingerprint || "", identityKind: "auto"});
                        refreshLanDiscovery();
                        if (isAlive()) {
                            certInput.value = "";
                            keyInput.value = "";
                        }
                        setBusy(false);
                        void renderIdentity();
                        if (restarted.error || restarted.rolledBack) {
                            showPlainResult("fail", `已生成新的自动身份，但 HTTPS 互传服务重启失败：${restarted.error || "未知错误"}`);
                            return;
                        }
                        const msg = restarted.port > 0
                            ? `已恢复自动生成身份并重启 HTTPS 互传服务（监听端口 ${restarted.port}）`
                            : "已恢复自动生成身份；HTTPS 互传服务当前未监听，下次启动时生效";
                        const fp = reset.fingerprint ? `<div class="syfe-ls-identity__result-meta">证书指纹：${esc(formatLanIdentityFingerprint(reset.fingerprint))}</div>` : "";
                        showResultHtml("pass", `<div class="syfe-ls-identity__result-title">${esc(msg)}</div>${fp}`);
                    } catch (e) {
                        setBusy(false);
                        showPlainResult("fail", `恢复失败：${String((e as Error)?.message || e).slice(0, 240)}`);
                        void renderIdentity();
                    }
                })();
            });

            destroyCleanup = () => {
                const plan = lanTempIdentityDestroyPlan(activeTempIdentityDialog, modal, armTimer !== undefined);
                mountAlive = false;
                applyArmed = false;
                resetArmed = false;
                if (plan.clearTimer) clearArmTimer();
                if (plan.invalidateAsync) {
                    privateToggleSeq += 1;
                    identityRenderSeq += 1;
                }
                if (plan.clearActive) activeTempIdentityDialog = null;
                privateVisible = false;
                privatePem.value = "";
                privateWrap.hidden = true;
                toggleKeyBtn.textContent = "显示私钥";
                copyKeyBtn.disabled = true;
            };
            root.dataset.busy = "0";
            root.dataset.armed = "";
            void renderIdentity();
        },
    });
    let identityDialogClosed = false;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanTempModalDestroyAction(identityDialogClosed);
        if (!action.cleanup) return;
        identityDialogClosed = true;
        const cleanup = destroyCleanup;
        destroyCleanup = null;
        if (action.cleanup) { try { cleanup?.(); } catch { /* 忽略 */ } }
        if (action.destroy) originalDestroy();
    };
    return dialog;
}