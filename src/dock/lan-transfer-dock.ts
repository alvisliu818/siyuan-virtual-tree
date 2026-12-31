// 侧栏「局域网收发」面板（常驻侧栏）。
//
// 发送侧：可添加任意文件/文件夹作为监控来源，面板定时扫描并感知文件是否修改；
// 每个文件单独记录发送状态（未发送 / 已发送 / 已修改·待重发），发送成功后落盘记录，
// 文件之后若再被改动会自动变成「已修改·待重发」。
// 接收侧：打开/关闭临时接收、自动接收、接收目录、连接码，以及待确认/接收中的传输。
import {showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {LAN_TRANSFER_DOCK_TYPE} from "../constants";
import {isLanSyncServerRunning} from "../api/lan-sync";
import {
    acceptLanTempTransferAsync,
    cancelActiveLanTempTransfers,
    cancelLanTempTransfer,
    cleanupStaleLanTempArtifacts,
    clearFinishedLanTempTransfers,
    ensureLanTempToken,
    lanTempAutoAcceptMode,
    lanTempConnectionString,
    normalizeLanTempAutoAcceptSettings,
    lanTempSendPaths,
    lanTempReceiveSupported,
    listLanTempTransfers,
    openLanTempReceiveFolderResult,
    parseLanTempConnectionString,
    rejectLanTempTransfer,
    resolveLanTempReceiveDirAsync,
    type LanTempConnection,
    type LanTempTransferView,
} from "../api/lan-sync-temp";
import {
    addLanTransferSource,
    emptyLanTransferState,
    formatLanTransferSize,
    loadLanTransferState,
    recordLanTransferSent,
    removeLanTransferSource,
    saveLanTransferState,
    scanLanTransferFilesAsync,
    sourceDisplayName,
    type LanTransferConnection,
    type LanTransferFileView,
    type LanTransferTrackState,
} from "../api/lan-transfer-watch";
import {formatLanHostForUrl, lanDeviceDisplayName, listLanPeers, refreshLanDiscovery} from "../api/lan-sync-discovery";
import {refreshLanSyncAgentRegistration} from "../api/lan-sync-agent";
import {isMobileFrontend} from "../utils/platform";
import {saveConfig} from "../utils/config";
import {getNativeRequire} from "../utils/native-require";
import {showOpenDialog} from "../utils/open-dialog";
import {
    createLanDropOverlay,
    isLanFileDragData,
    openLanTempDestinationDialog,
    openLanTempDialog,
    resolveLanDropFilePaths,
    type LanDropOverlayHandle,
} from "../components/lan-sync-temp-dialog";
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";

// 侧栏「局域网收发」专属图标：两端设备节点 + 上下双向箭头，表示同一局域网内互发/互收文件。
// 24×24 描边风格与思源内置图标一致，在 16~22px 的侧栏/标题栏尺寸下仍然清晰。
export const LAN_TRANSFER_ICON_ID = "iconSyfeLanTransfer";
export const LAN_TRANSFER_ICON_SVG = `<symbol id="${LAN_TRANSFER_ICON_ID}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
  <circle cx="4.2" cy="12" r="2"/>
  <circle cx="19.8" cy="12" r="2"/>
  <path d="M7.8 9.1h8.4"/>
  <path d="M13.8 6.8 16.2 9.1l-2.4 2.3"/>
  <path d="M16.2 14.9H7.8"/>
  <path d="M10.2 12.6 7.8 14.9l2.4 2.3"/>
</symbol>`;

export interface IPluginForLanTransfer extends Plugin {
    app: any;
    name: string;
    config: any;
}

interface LanTransferDockInstance {
    element: HTMLElement;
    _clickHandler?: (e: MouseEvent) => void;
    _changeHandler?: (e: Event) => void;
    _tempHandler?: () => void;
    _dragHandlers?: {
        enter: (e: DragEvent) => void;
        over: (e: DragEvent) => void;
        leave: (e: DragEvent) => void;
        drop: (e: DragEvent) => void;
    };
    _dropOverlay?: LanDropOverlayHandle;
    _timer?: number;
    _toolbar?: PanelToolbarHandle;
    _dispose?: () => void;
}


function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(ts: number): string {
    if (!ts) return "";
    try {
        const d = new Date(ts);
        const now = new Date();
        const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
        return sameDay
            ? d.toLocaleTimeString("zh-CN", {hour12: false})
            : d.toLocaleString("zh-CN", {hour12: false});
    } catch {
        return "";
    }
}

function fmtMetaTime(ts: number): string {
    if (!ts) return "";
    try {
        const d = new Date(ts);
        const pad = (n: number): string => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } catch {
        return "";
    }
}

function transferStatusText(status: LanTempTransferView["status"]): string {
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

async function pickNativePaths(kind: "file" | "dir"): Promise<string[]> {
    const req = getNativeRequire();
    if (req) {
        try {
            const {ipcRenderer} = req("electron");
            const properties = kind === "dir" ? ["openDirectory"] : ["openFile", "multiSelections"];
            const res = await ipcRenderer.invoke("siyuan-get", {
                cmd: "showOpenDialog",
                properties,
                filters: [],
                title: kind === "dir" ? "选择要添加到局域网收发的文件夹" : "选择要添加到局域网收发的文件（可多选）",
            });
            const paths = Array.isArray(res?.filePaths) ? res.filePaths.map((p: any) => String(p)).filter(Boolean) : [];
            if (paths.length) return paths;
            return [];
        } catch {
            // 回退到通用封装
        }
    }
    const one = await showOpenDialog({properties: [kind === "dir" ? "openDirectory" : "openFile"], title: kind === "dir" ? "选择文件夹" : "选择文件"});
    return one ? [one] : [];
}

/** 0.6.988 侧栏局域网收发设置开关保存计划：保存前失败回滚，保存后成功或失败均保留已保存值；保存后失败仅存活提示警告；面板销毁后静默且不恢复控件。 */
export function lanTransferSettingSavePlan(disposed: boolean, phase: "preSave" | "postSave", failed: boolean): {rollback: boolean; keepSaved: boolean; applyUi: boolean; showError: boolean; showWarning: boolean; resetDisabled: boolean} {
    const rollback = failed === true && phase === "preSave";
    const alive = disposed !== true;
    return {
        rollback,
        keepSaved: !rollback,
        applyUi: alive,
        showError: failed === true && phase === "preSave" && alive,
        showWarning: failed === true && phase === "postSave" && alive,
        resetDisabled: alive,
    };
}

/** 测试用：0.6.988 侧栏局域网收发设置开关保存前后失败处理、已保存值保留与销毁后静默（8 项）。 */
export function lanTransferSettingSave0988ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const preOk = lanTransferSettingSavePlan(false, "preSave", false);
    const preFail = lanTransferSettingSavePlan(false, "preSave", true);
    const postFail = lanTransferSettingSavePlan(false, "postSave", true);
    const postOk = lanTransferSettingSavePlan(false, "postSave", false);
    const disposedPreFail = lanTransferSettingSavePlan(true, "preSave", true);
    const disposedPostFail = lanTransferSettingSavePlan(true, "postSave", true);
    const disposedPostOk = lanTransferSettingSavePlan(true, "postSave", false);
    const checks = [
        {name: "保存前成功保留新值不回滚", pass: preOk.rollback === false && preOk.keepSaved === true && preOk.showError === false && preOk.showWarning === false},
        {name: "保存前失败回滚旧值", pass: preFail.rollback === true && preFail.keepSaved === false},
        {name: "保存前失败存活提示错误", pass: preFail.applyUi === true && preFail.showError === true && preFail.showWarning === false && preFail.resetDisabled === true},
        {name: "保存后失败不回滚且存活提示警告", pass: postFail.rollback === false && postFail.keepSaved === true && postFail.showWarning === true && postFail.showError === false},
        {name: "保存后成功保留已保存值且不提示异常", pass: postOk.rollback === false && postOk.keepSaved === true && postOk.showWarning === false && postOk.showError === false},
        {name: "面板销毁后保存前失败仍回滚但静默", pass: disposedPreFail.rollback === true && disposedPreFail.keepSaved === false && disposedPreFail.applyUi === false && disposedPreFail.showError === false && disposedPreFail.showWarning === false},
        {name: "面板销毁后保存后失败不回滚且静默", pass: disposedPostFail.rollback === false && disposedPostFail.keepSaved === true && disposedPostFail.applyUi === false && disposedPostFail.showError === false && disposedPostFail.showWarning === false},
        {name: "存活允许恢复控件并刷新界面销毁后不刷新", pass: postOk.applyUi === true && postOk.resetDisabled === true && disposedPostOk.applyUi === false && disposedPostOk.resetDisabled === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.998 侧栏待处理传输更改目录弹窗计划：面板销毁后不打开弹窗且保存回调不刷新列表；存活仅对待处理传输打开弹窗，保存回调仅刷新列表。 */
export function lanTransferDestDialogPlan(disposed: boolean, phase: "open" | "saved", pending: boolean): {proceed: boolean; openDialog: boolean; renderUi: boolean; showInfo: boolean} {
    if (disposed === true) return {proceed: false, openDialog: false, renderUi: false, showInfo: false};
    if (phase === "open") return {proceed: pending === true, openDialog: pending === true, renderUi: false, showInfo: false};
    return {proceed: true, openDialog: false, renderUi: true, showInfo: false};
}

/** 测试用：0.6.998 侧栏更改目录弹窗打开条件、保存回调刷新与销毁静默（8 项）。 */
export function lanTransferDestDialog0998ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const openOk = lanTransferDestDialogPlan(false, "open", true);
    const openNo = lanTransferDestDialogPlan(false, "open", false);
    const dOpen = lanTransferDestDialogPlan(true, "open", true);
    const dOpenNo = lanTransferDestDialogPlan(true, "open", false);
    const saved = lanTransferDestDialogPlan(false, "saved", false);
    const dSaved = lanTransferDestDialogPlan(true, "saved", false);
    const savedPending = lanTransferDestDialogPlan(false, "saved", true);
    const dSavedPending = lanTransferDestDialogPlan(true, "saved", true);
    const checks = [
        {name: "存活待处理打开更改目录弹窗", pass: openOk.proceed === true && openOk.openDialog === true && openOk.showInfo === false},
        {name: "存活待处理打开弹窗时不刷新列表", pass: openOk.renderUi === false && openOk.openDialog === true},
        {name: "存活非待处理不打开弹窗不刷新", pass: openNo.proceed === false && openNo.openDialog === false && openNo.renderUi === false && openNo.showInfo === false},
        {name: "面板销毁后打开阶段不弹窗不刷新不提示", pass: dOpen.proceed === false && dOpen.openDialog === false && dOpen.renderUi === false && dOpen.showInfo === false},
        {name: "存活保存回调刷新列表", pass: saved.proceed === true && saved.renderUi === true},
        {name: "存活保存回调不打开弹窗不提示", pass: saved.openDialog === false && saved.showInfo === false && savedPending.renderUi === true && savedPending.openDialog === false},
        {name: "面板销毁后保存回调不刷新不弹窗", pass: dSaved.proceed === false && dSaved.renderUi === false && dSaved.openDialog === false && dSaved.showInfo === false},
        {name: "面板销毁后任意待处理状态均静默", pass: dOpenNo.proceed === false && dOpenNo.openDialog === false && dOpenNo.renderUi === false && dSavedPending.proceed === false && dSavedPending.renderUi === false && dSavedPending.showInfo === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.997 侧栏手动输入路径添加计划：面板销毁后阻止添加且不提示不清空输入；忙碌或空路径仅提示信息不执行；存活成功允许应用界面并清空输入；存活异常仅提示错误且不清空输入。 */
export function lanTransferAddPathPlan(disposed: boolean, phase: "busy" | "empty" | "ok" | "error"): {proceed: boolean; applyUi: boolean; showInfo: boolean; showError: boolean; clearInput: boolean} {
    if (disposed === true) return {proceed: false, applyUi: false, showInfo: false, showError: false, clearInput: false};
    if (phase === "busy" || phase === "empty") return {proceed: false, applyUi: false, showInfo: true, showError: false, clearInput: false};
    if (phase === "ok") return {proceed: true, applyUi: true, showInfo: false, showError: false, clearInput: true};
    return {proceed: true, applyUi: true, showInfo: false, showError: true, clearInput: false};
}

/** 测试用：0.6.997 侧栏手动输入路径添加防重、空路径拦截、异常提示与销毁静默（8 项）。 */
export function lanTransferAddPath0997ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const busy = lanTransferAddPathPlan(false, "busy");
    const empty = lanTransferAddPathPlan(false, "empty");
    const ok = lanTransferAddPathPlan(false, "ok");
    const error = lanTransferAddPathPlan(false, "error");
    const dBusy = lanTransferAddPathPlan(true, "busy");
    const dEmpty = lanTransferAddPathPlan(true, "empty");
    const dOk = lanTransferAddPathPlan(true, "ok");
    const dError = lanTransferAddPathPlan(true, "error");
    const checks = [
        {name: "存活忙碌阻止添加并提示稍候", pass: busy.proceed === false && busy.applyUi === false && busy.showInfo === true && busy.showError === false && busy.clearInput === false},
        {name: "存活空路径阻止添加并提示", pass: empty.proceed === false && empty.applyUi === false && empty.showInfo === true && empty.showError === false && empty.clearInput === false},
        {name: "存活允许添加且结果允许清空输入", pass: ok.proceed === true && ok.applyUi === true && ok.clearInput === true},
        {name: "存活结果允许应用界面且不重复提示", pass: ok.showInfo === false && ok.showError === false && ok.applyUi === true},
        {name: "存活异常提示错误但不清空输入", pass: error.proceed === true && error.applyUi === true && error.showError === true && error.showInfo === false && error.clearInput === false},
        {name: "面板销毁后忙碌与空路径不提示", pass: dBusy.proceed === false && dBusy.showInfo === false && dBusy.applyUi === false && dEmpty.proceed === false && dEmpty.showInfo === false && dEmpty.applyUi === false},
        {name: "面板销毁后成功结果不清空输入不应用界面", pass: dOk.proceed === false && dOk.applyUi === false && dOk.clearInput === false && dOk.showInfo === false && dOk.showError === false},
        {name: "面板销毁后异常不提示不应用界面不清空输入", pass: dError.proceed === false && dError.applyUi === false && dError.showError === false && dError.clearInput === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.996 侧栏复制连接码结果计划：面板销毁后静默且不写界面；复制中提示稍候不重复执行不重置忙碌；存活成功提示已复制；无连接码与剪贴板失败提示信息；异常只提示错误；成功结果均重置忙碌。 */
export function lanTransferCopyCodePlan(disposed: boolean, busy: boolean, outcome: "ok" | "fallback" | "empty" | "error"): {proceed: boolean; applyUi: boolean; showInfo: boolean; showSuccess: boolean; showError: boolean; resetBusy: boolean} {
    if (disposed === true) return {proceed: false, applyUi: false, showInfo: false, showSuccess: false, showError: false, resetBusy: false};
    if (busy === true) return {proceed: false, applyUi: false, showInfo: true, showSuccess: false, showError: false, resetBusy: false};
    if (outcome === "ok") return {proceed: true, applyUi: true, showInfo: false, showSuccess: true, showError: false, resetBusy: true};
    if (outcome === "fallback" || outcome === "empty") return {proceed: true, applyUi: true, showInfo: true, showSuccess: false, showError: false, resetBusy: true};
    return {proceed: true, applyUi: true, showInfo: false, showSuccess: false, showError: true, resetBusy: true};
}

/** 测试用：0.6.996 侧栏复制连接码成功/剪贴板失败/无码/异常/忙碌防重与销毁静默（8 项）。 */
export function lanTransferCopyCode0996ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okPlan = lanTransferCopyCodePlan(false, false, "ok");
    const fallbackPlan = lanTransferCopyCodePlan(false, false, "fallback");
    const emptyPlan = lanTransferCopyCodePlan(false, false, "empty");
    const errorPlan = lanTransferCopyCodePlan(false, false, "error");
    const busyPlan = lanTransferCopyCodePlan(false, true, "ok");
    const dOk = lanTransferCopyCodePlan(true, false, "ok");
    const dFallback = lanTransferCopyCodePlan(true, false, "fallback");
    const dEmpty = lanTransferCopyCodePlan(true, false, "empty");
    const dError = lanTransferCopyCodePlan(true, false, "error");
    const checks = [
        {name: "存活复制成功允许执行提示已复制并重置忙碌", pass: okPlan.proceed === true && okPlan.applyUi === true && okPlan.showSuccess === true && okPlan.showInfo === false && okPlan.showError === false && okPlan.resetBusy === true},
        {name: "存活剪贴板失败允许执行提示连接码并重置忙碌", pass: fallbackPlan.proceed === true && fallbackPlan.applyUi === true && fallbackPlan.showInfo === true && fallbackPlan.showSuccess === false && fallbackPlan.showError === false && fallbackPlan.resetBusy === true},
        {name: "存活无连接码允许执行提示开启并重置忙碌", pass: emptyPlan.proceed === true && emptyPlan.applyUi === true && emptyPlan.showInfo === true && emptyPlan.showSuccess === false && emptyPlan.showError === false && emptyPlan.resetBusy === true},
        {name: "存活异常允许执行只提示错误不提示信息", pass: errorPlan.proceed === true && errorPlan.applyUi === true && errorPlan.showError === true && errorPlan.showInfo === false && errorPlan.showSuccess === false && errorPlan.resetBusy === true},
        {name: "忙碌时提示稍候且不重复执行", pass: busyPlan.proceed === false && busyPlan.applyUi === false && busyPlan.showInfo === true && busyPlan.showSuccess === false && busyPlan.showError === false},
        {name: "面板销毁后复制成功静默不应用界面", pass: dOk.proceed === false && dOk.applyUi === false && dOk.showSuccess === false && dOk.showInfo === false && dOk.showError === false && dOk.resetBusy === false},
        {name: "面板销毁后剪贴板失败与无码静默", pass: dFallback.proceed === false && dFallback.showInfo === false && dFallback.applyUi === false && dEmpty.proceed === false && dEmpty.showInfo === false && dEmpty.applyUi === false},
        {name: "面板销毁后异常静默且不重置忙碌", pass: dError.proceed === false && dError.showError === false && dError.applyUi === false && dError.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.995 侧栏发送临时文件结果计划：面板销毁后阻止发送且不提示不写界面；忙碌/无路径/无目标仅提示信息不执行；成功与失败结果仅存活应用界面并只弹出对应提示，发送记录落盘不受影响。 */
export function lanTransferSendPlan(disposed: boolean, phase: "busy" | "noPaths" | "noTarget" | "ok" | "error"): {proceed: boolean; applyUi: boolean; showInfo: boolean; showSuccess: boolean; showError: boolean} {
    if (disposed === true) return {proceed: false, applyUi: false, showInfo: false, showSuccess: false, showError: false};
    if (phase === "busy" || phase === "noPaths" || phase === "noTarget") return {proceed: false, applyUi: false, showInfo: true, showSuccess: false, showError: false};
    if (phase === "ok") return {proceed: true, applyUi: true, showInfo: false, showSuccess: true, showError: false};
    return {proceed: true, applyUi: true, showInfo: false, showSuccess: false, showError: true};
}

/** 测试用：0.6.995 侧栏发送临时文件门控与成功/失败结果及销毁静默（8 项）。 */
export function lanTransferSend0995ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const busy = lanTransferSendPlan(false, "busy");
    const noPaths = lanTransferSendPlan(false, "noPaths");
    const noTarget = lanTransferSendPlan(false, "noTarget");
    const ok = lanTransferSendPlan(false, "ok");
    const error = lanTransferSendPlan(false, "error");
    const dOk = lanTransferSendPlan(true, "ok");
    const dError = lanTransferSendPlan(true, "error");
    const dBusy = lanTransferSendPlan(true, "busy");
    const checks = [
        {name: "存活忙碌阻止发送并提示稍候", pass: busy.proceed === false && busy.applyUi === false && busy.showInfo === true && busy.showSuccess === false && busy.showError === false},
        {name: "存活无路径阻止发送并提示", pass: noPaths.proceed === false && noPaths.applyUi === false && noPaths.showInfo === true && noPaths.showSuccess === false && noPaths.showError === false},
        {name: "存活无目标阻止发送并提示", pass: noTarget.proceed === false && noTarget.applyUi === false && noTarget.showInfo === true && noTarget.showSuccess === false && noTarget.showError === false},
        {name: "存活发送成功应用界面提示成功", pass: ok.proceed === true && ok.applyUi === true && ok.showSuccess === true && ok.showError === false && ok.showInfo === false},
        {name: "存活发送失败应用界面只提示错误", pass: error.proceed === true && error.applyUi === true && error.showError === true && error.showSuccess === false && error.showInfo === false},
        {name: "面板销毁后成功结果不提示不应用界面", pass: dOk.proceed === false && dOk.applyUi === false && dOk.showSuccess === false && dOk.showError === false && dOk.showInfo === false},
        {name: "面板销毁后失败结果不提示不应用界面", pass: dError.proceed === false && dError.applyUi === false && dError.showError === false && dError.showSuccess === false && dError.showInfo === false},
        {name: "面板销毁后阻止发送且不提示", pass: dBusy.proceed === false && dBusy.applyUi === false && dBusy.showInfo === false && dBusy.showSuccess === false && dBusy.showError === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.994 侧栏打开接收目录结果计划：面板销毁后静默；同一传输打开中提示稍候且不重复执行不重置忙碌；存活成功不提示错误；失败或异常仅存活提示错误并重置忙碌。 */
export function lanTransferOpenFolderPlan(disposed: boolean, busy: boolean, outcome: "ok" | "failed" | "error"): {proceed: boolean; showInfo: boolean; showError: boolean; resetBusy: boolean} {
    if (disposed === true) return {proceed: false, showInfo: false, showError: false, resetBusy: false};
    if (busy === true) return {proceed: false, showInfo: true, showError: false, resetBusy: false};
    if (outcome === "ok") return {proceed: true, showInfo: false, showError: false, resetBusy: true};
    return {proceed: true, showInfo: false, showError: true, resetBusy: true};
}

/** 测试用：0.6.994 侧栏打开接收目录成功/失败/异常/忙碌防重与销毁静默（8 项）。 */
export function lanTransferOpenFolder0994ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okPlan = lanTransferOpenFolderPlan(false, false, "ok");
    const failedPlan = lanTransferOpenFolderPlan(false, false, "failed");
    const errorPlan = lanTransferOpenFolderPlan(false, false, "error");
    const busyPlan = lanTransferOpenFolderPlan(false, true, "ok");
    const disposedOk = lanTransferOpenFolderPlan(true, false, "ok");
    const disposedFail = lanTransferOpenFolderPlan(true, false, "failed");
    const disposedError = lanTransferOpenFolderPlan(true, false, "error");
    const checks = [
        {name: "存活打开成功允许执行不提示错误且重置忙碌", pass: okPlan.proceed === true && okPlan.showError === false && okPlan.showInfo === false && okPlan.resetBusy === true},
        {name: "存活打开失败允许执行提示错误并重置忙碌", pass: failedPlan.proceed === true && failedPlan.showError === true && failedPlan.showInfo === false && failedPlan.resetBusy === true},
        {name: "存活打开异常允许执行提示错误并重置忙碌", pass: errorPlan.proceed === true && errorPlan.showError === true && errorPlan.showInfo === false && errorPlan.resetBusy === true},
        {name: "忙碌时提示稍候且不重复执行", pass: busyPlan.proceed === false && busyPlan.showInfo === true && busyPlan.showError === false},
        {name: "忙碌时不提示错误不重置忙碌", pass: busyPlan.showError === false && busyPlan.resetBusy === false && busyPlan.showInfo === true},
        {name: "面板销毁后打开成功静默", pass: disposedOk.proceed === false && disposedOk.showInfo === false && disposedOk.showError === false && disposedOk.resetBusy === false},
        {name: "面板销毁后打开失败与异常静默", pass: disposedFail.proceed === false && disposedFail.showError === false && disposedError.proceed === false && disposedError.showError === false && disposedError.resetBusy === false},
        {name: "存活打开成功与失败均不提示提示信息", pass: okPlan.showInfo === false && failedPlan.showInfo === false && errorPlan.showInfo === false && disposedOk.showInfo === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.993 侧栏接受临时传输结果计划：面板销毁后静默；同一会话忙碌时提示稍候且不重复执行不刷新；存活正常接受刷新并重置忙碌且不提示；失败视图或异常提示错误并刷新。 */
export function lanTransferAcceptPlan(disposed: boolean, busy: boolean, outcome: "ok" | "failed" | "error"): {proceed: boolean; showInfo: boolean; showError: boolean; refreshUi: boolean; resetBusy: boolean} {
    if (disposed === true) return {proceed: false, showInfo: false, showError: false, refreshUi: false, resetBusy: false};
    if (busy === true) return {proceed: false, showInfo: true, showError: false, refreshUi: false, resetBusy: false};
    if (outcome === "ok") return {proceed: true, showInfo: false, showError: false, refreshUi: true, resetBusy: true};
    return {proceed: true, showInfo: false, showError: true, refreshUi: true, resetBusy: true};
}

/** 测试用：0.6.993 侧栏接受临时传输成功/失败/异常/忙碌防重与销毁静默（8 项）。 */
export function lanTransferAccept0993ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const okPlan = lanTransferAcceptPlan(false, false, "ok");
    const failedPlan = lanTransferAcceptPlan(false, false, "failed");
    const errorPlan = lanTransferAcceptPlan(false, false, "error");
    const busyPlan = lanTransferAcceptPlan(false, true, "ok");
    const disposedOk = lanTransferAcceptPlan(true, false, "ok");
    const disposedFail = lanTransferAcceptPlan(true, false, "failed");
    const disposedError = lanTransferAcceptPlan(true, false, "error");
    const checks = [
        {name: "存活正常接受允许执行并刷新重置忙碌", pass: okPlan.proceed === true && okPlan.refreshUi === true && okPlan.resetBusy === true && okPlan.showError === false && okPlan.showInfo === false},
        {name: "存活失败结果允许执行提示错误并刷新", pass: failedPlan.proceed === true && failedPlan.showError === true && failedPlan.refreshUi === true && failedPlan.resetBusy === true && failedPlan.showInfo === false},
        {name: "存活异常结果允许执行提示错误并刷新", pass: errorPlan.proceed === true && errorPlan.showError === true && errorPlan.refreshUi === true && errorPlan.resetBusy === true && errorPlan.showInfo === false},
        {name: "忙碌时提示稍候且不重复执行", pass: busyPlan.proceed === false && busyPlan.showInfo === true && busyPlan.showError === false},
        {name: "忙碌时提示不刷新不重置忙碌", pass: busyPlan.refreshUi === false && busyPlan.resetBusy === false && busyPlan.showError === false},
        {name: "面板销毁后正常接受静默", pass: disposedOk.proceed === false && disposedOk.showInfo === false && disposedOk.showError === false && disposedOk.refreshUi === false && disposedOk.resetBusy === false},
        {name: "面板销毁后失败与异常静默", pass: disposedFail.proceed === false && disposedFail.showError === false && disposedError.proceed === false && disposedError.showError === false && disposedError.refreshUi === false},
        {name: "存活正常接受不提示提示或错误", pass: okPlan.showInfo === false && okPlan.showError === false && disposedError.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export type LanTransferAddPathsPhase = "before-add" | "after-stat" | "after-add";

/** 0.6.1014：侧栏批量添加发送来源生命周期计划。面板销毁后添加前与路径检查完成后均不写入来源、不保存状态，添加后立即中断剩余路径循环。 */
export function lanTransferAddPathsLifecyclePlan(disposed: boolean, phase: LanTransferAddPathsPhase): {proceed: boolean; addPath: boolean; saveState: boolean; breakLoop: boolean} {
    const alive = disposed !== true;
    if (!alive) {
        if (phase === "before-add" || phase === "after-stat" || phase === "after-add") {
            return {proceed: false, addPath: false, saveState: false, breakLoop: true};
        }
        return {proceed: false, addPath: false, saveState: false, breakLoop: false};
    }
    if (phase === "before-add") return {proceed: true, addPath: true, saveState: false, breakLoop: false};
    if (phase === "after-stat") return {proceed: true, addPath: true, saveState: true, breakLoop: false};
    if (phase === "after-add") return {proceed: true, addPath: false, saveState: false, breakLoop: false};
    return {proceed: false, addPath: false, saveState: false, breakLoop: false};
}

/** 测试用：0.6.1014 侧栏批量添加来源在面板销毁后停止写入与保存并中断循环（8 项）。 */
export function lanTransferAddPathsLifecycle1014ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const beforeAlive = lanTransferAddPathsLifecyclePlan(false, "before-add");
    const statAlive = lanTransferAddPathsLifecyclePlan(false, "after-stat");
    const afterAlive = lanTransferAddPathsLifecyclePlan(false, "after-add");
    const beforeDisposed = lanTransferAddPathsLifecyclePlan(true, "before-add");
    const statDisposed = lanTransferAddPathsLifecyclePlan(true, "after-stat");
    const afterDisposed = lanTransferAddPathsLifecyclePlan(true, "after-add");
    const unknownAlive = lanTransferAddPathsLifecyclePlan(false, "unknown" as LanTransferAddPathsPhase);
    const unknownDisposed = lanTransferAddPathsLifecyclePlan(true, "unknown" as LanTransferAddPathsPhase);
    const checks = [
        {name: "面板存活添加前允许添加当前路径不保存", pass: beforeAlive.proceed === true && beforeAlive.addPath === true && beforeAlive.saveState === false && beforeAlive.breakLoop === false},
        {name: "面板存活路径检查完成后允许写入来源并保存", pass: statAlive.proceed === true && statAlive.addPath === true && statAlive.saveState === true && statAlive.breakLoop === false},
        {name: "面板存活单路径添加完成后继续后续路径但不重复添加", pass: afterAlive.proceed === true && afterAlive.addPath === false && afterAlive.saveState === false && afterAlive.breakLoop === false},
        {name: "面板销毁后添加前立即停止且不添加不保存", pass: beforeDisposed.proceed === false && beforeDisposed.addPath === false && beforeDisposed.saveState === false && beforeDisposed.breakLoop === true},
        {name: "面板销毁后路径检查完成不写入不保存并中断", pass: statDisposed.proceed === false && statDisposed.addPath === false && statDisposed.saveState === false && statDisposed.breakLoop === true},
        {name: "面板销毁后单路径添加完成立即中断批量循环", pass: afterDisposed.proceed === false && afterDisposed.addPath === false && afterDisposed.saveState === false && afterDisposed.breakLoop === true},
        {name: "面板销毁后各阶段均不允许写入保存及继续", pass: [beforeDisposed, statDisposed, afterDisposed].every(p => p.proceed === false && p.addPath === false && p.saveState === false && p.breakLoop === true)},
        {name: "批量添加来源未知阶段一律拒绝且不中断循环", pass: [unknownAlive, unknownDisposed].every(p => p.proceed === false && p.addPath === false && p.saveState === false && p.breakLoop === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1032：侧栏局域网收发扫描与发送进度写回生命周期计划。
 * 面板销毁后扫描启动、进度、结果返回、取消/失败收尾、发送进度与发送收尾一律不再写回已脱离界面的进度/按钮/重绘。 */
export type LanTransferProgressStage = "scan-start" | "scan-progress" | "scan-after" | "scan-abort" | "scan-error" | "scan-finish" | "send-progress" | "send-finish";
export function lanTransferDockProgressLifecyclePlan(disposed: boolean, stage: LanTransferProgressStage): {proceed: boolean; updateUi: boolean; renderSummary: boolean; resetScanUi: boolean} {
    if (disposed === true) return {proceed: false, updateUi: false, renderSummary: false, resetScanUi: false};
    if (stage === "scan-start") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: true};
    if (stage === "scan-progress") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: false};
    if (stage === "scan-after") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: false};
    if (stage === "scan-abort" || stage === "scan-error") return {proceed: true, updateUi: true, renderSummary: true, resetScanUi: false};
    if (stage === "scan-finish") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: true};
    if (stage === "send-progress") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: false};
    if (stage === "send-finish") return {proceed: true, updateUi: true, renderSummary: false, resetScanUi: false};
    return {proceed: false, updateUi: false, renderSummary: false, resetScanUi: false};
}

/** 测试用：0.6.1032 侧栏局域网收发扫描收尾与发送进度在面板销毁后不写界面、不重绘（8 项）。 */
export function lanTransferDockProgressLifecycle1032ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const aliveStart = lanTransferDockProgressLifecyclePlan(false, "scan-start");
    const deadStart = lanTransferDockProgressLifecyclePlan(true, "scan-start");
    const aliveProgress = lanTransferDockProgressLifecyclePlan(false, "scan-progress");
    const aliveAfter = lanTransferDockProgressLifecyclePlan(false, "scan-after");
    const deadProgress = lanTransferDockProgressLifecyclePlan(true, "scan-progress");
    const deadAfter = lanTransferDockProgressLifecyclePlan(true, "scan-after");
    const aliveAbort = lanTransferDockProgressLifecyclePlan(false, "scan-abort");
    const aliveError = lanTransferDockProgressLifecyclePlan(false, "scan-error");
    const deadAbort = lanTransferDockProgressLifecyclePlan(true, "scan-abort");
    const deadError = lanTransferDockProgressLifecyclePlan(true, "scan-error");
    const aliveFinish = lanTransferDockProgressLifecyclePlan(false, "scan-finish");
    const deadFinish = lanTransferDockProgressLifecyclePlan(true, "scan-finish");
    const aliveSend = lanTransferDockProgressLifecyclePlan(false, "send-progress");
    const deadSend = lanTransferDockProgressLifecyclePlan(true, "send-progress");
    const aliveSendDone = lanTransferDockProgressLifecyclePlan(false, "send-finish");
    const deadSendDone = lanTransferDockProgressLifecyclePlan(true, "send-finish");
    const unknownAlive = lanTransferDockProgressLifecyclePlan(false, "unknown" as LanTransferProgressStage);
    const unknownDead = lanTransferDockProgressLifecyclePlan(true, "unknown" as LanTransferProgressStage);
    const checks = [
        {name: "面板存活允许扫描启动并收起取消按钮", pass: aliveStart.proceed === true && aliveStart.updateUi === true && aliveStart.resetScanUi === true && aliveStart.renderSummary === false},
        {name: "面板销毁后扫描启动被拒绝且不写界面", pass: deadStart.proceed === false && deadStart.updateUi === false && deadStart.resetScanUi === false},
        {name: "扫描进度与结果返回仅面板存活时写回界面", pass: aliveProgress.proceed === true && aliveProgress.updateUi === true && aliveAfter.proceed === true && aliveAfter.updateUi === true && deadProgress.proceed === false && deadProgress.updateUi === false && deadAfter.proceed === false && deadAfter.updateUi === false},
        {name: "面板销毁后扫描取消与失败收尾不写界面不重绘", pass: aliveAbort.renderSummary === true && aliveError.renderSummary === true && aliveAbort.updateUi === true && aliveError.updateUi === true && deadAbort.updateUi === false && deadAbort.renderSummary === false && deadError.updateUi === false && deadError.renderSummary === false},
        {name: "扫描收尾仅面板存活时恢复取消按钮与进度提示", pass: aliveFinish.proceed === true && aliveFinish.updateUi === true && aliveFinish.resetScanUi === true && deadFinish.proceed === false && deadFinish.updateUi === false && deadFinish.resetScanUi === false},
        {name: "发送进度回调仅面板存活时写回界面", pass: aliveSend.proceed === true && aliveSend.updateUi === true && deadSend.proceed === false && deadSend.updateUi === false},
        {name: "发送收尾仅面板存活时重绘进度并刷新选中态", pass: aliveSendDone.proceed === true && aliveSendDone.updateUi === true && deadSendDone.proceed === false && deadSendDone.updateUi === false},
        {name: "扫描与发送未知阶段一律拒绝且不写界面不重绘", pass: [unknownAlive, unknownDead].every(p => p.proceed === false && p.updateUi === false && p.renderSummary === false && p.resetScanUi === false)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.1036：侧栏局域网收发异步初始化与接收目录解析宿主脱离门控计划。面板销毁或宿主脱离文档后，初始化读取完成即停止、不续扫不回填选择，接收目录解析结果不写回。 */
export type LanTransferHostStage = "receive-dir" | "init-state" | "init-after-scan" | "init-select";
export function lanTransferHostLifecyclePlan(present: boolean, stage: LanTransferHostStage, current = true): {proceed: boolean; applyUi: boolean} {
    const empty = {proceed: false, applyUi: false};
    if (present !== true) return empty;
    if (stage === "receive-dir") return {proceed: true, applyUi: current === true};
    if (stage === "init-state" || stage === "init-after-scan") return {proceed: true, applyUi: false};
    if (stage === "init-select") return {proceed: true, applyUi: true};
    return empty;
}

/** 测试用：0.6.1036 侧栏局域网收发异步初始化与接收目录解析在面板销毁或宿主脱离后静默（8 项）。 */
export function lanTransferHostLifecycle1036ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const dirLive = lanTransferHostLifecyclePlan(true, "receive-dir", true);
    const dirStale = lanTransferHostLifecyclePlan(true, "receive-dir", false);
    const dirDead = lanTransferHostLifecyclePlan(false, "receive-dir", true);
    const stateLive = lanTransferHostLifecyclePlan(true, "init-state");
    const stateDead = lanTransferHostLifecyclePlan(false, "init-state");
    const afterLive = lanTransferHostLifecyclePlan(true, "init-after-scan");
    const afterDead = lanTransferHostLifecyclePlan(false, "init-after-scan");
    const selectLive = lanTransferHostLifecyclePlan(true, "init-select");
    const selectDead = lanTransferHostLifecyclePlan(false, "init-select");
    const unknownLive = lanTransferHostLifecyclePlan(true, "unknown" as LanTransferHostStage);
    const unknownDead = lanTransferHostLifecyclePlan(false, "unknown" as LanTransferHostStage);
    const quiet = (p: any): boolean => p.proceed === false && p.applyUi === false;
    const checks = [
        {name: "存活且最新时异步接收目录解析允许写回界面", pass: dirLive.proceed === true && dirLive.applyUi === true},
        {name: "过期序号的结果即使面板存活也不写回接收目录", pass: dirStale.proceed === true && dirStale.applyUi === false},
        {name: "面板销毁或脱离后接收目录解析结果静默", pass: quiet(dirDead)},
        {name: "存活允许异步初始化读取状态后继续扫描", pass: stateLive.proceed === true && stateLive.applyUi === false},
        {name: "销毁或脱离后异步初始化读取状态后停止", pass: quiet(stateDead)},
        {name: "扫描收尾仍存活才允许继续回填设备选择", pass: afterLive.proceed === true && afterLive.applyUi === false && quiet(afterDead)},
        {name: "设备选择回填仅存活时写界面", pass: selectLive.proceed === true && selectLive.applyUi === true && quiet(selectDead)},
        {name: "初始化与接收目录未知阶段一律拒绝且不写界面", pass: quiet(unknownLive) && quiet(unknownDead)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.992 侧栏选择路径添加结果计划：面板销毁后不允许添加且静默；选择取消不提示；选择失败只提示错误；添加阶段失败提示警告；选择成功且有路径才允许继续添加。 */
export function lanTransferPickPathsPlan(disposed: boolean, phase: "pick" | "add", failed: boolean, pickedCount: number): {applyUi: boolean; allowAdd: boolean; showError: boolean; showWarning: boolean; resetBusy: boolean} {
    if (disposed === true) return {applyUi: false, allowAdd: false, showError: false, showWarning: false, resetBusy: false};
    if (phase === "pick") {
        if (failed === true) return {applyUi: true, allowAdd: false, showError: true, showWarning: false, resetBusy: true};
        return {applyUi: true, allowAdd: pickedCount > 0, showError: false, showWarning: false, resetBusy: true};
    }
    if (failed === true) return {applyUi: true, allowAdd: false, showError: false, showWarning: true, resetBusy: true};
    return {applyUi: true, allowAdd: false, showError: false, showWarning: false, resetBusy: true};
}

/** 测试用：0.6.992 侧栏选择路径取消/失败/添加失败与销毁静默（8 项）。 */
export function lanTransferPickPaths0992ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const alivePicked = lanTransferPickPathsPlan(false, "pick", false, 2);
    const aliveCancel = lanTransferPickPathsPlan(false, "pick", false, 0);
    const pickFail = lanTransferPickPathsPlan(false, "pick", true, 0);
    const addFail = lanTransferPickPathsPlan(false, "add", true, 1);
    const disposedPicked = lanTransferPickPathsPlan(true, "pick", false, 2);
    const disposedFail = lanTransferPickPathsPlan(true, "pick", true, 0);
    const addOk = lanTransferPickPathsPlan(false, "add", false, 1);
    const disposedAddFail = lanTransferPickPathsPlan(true, "add", true, 1);
    const checks = [
        {name: "存活选择成功且有路径允许添加", pass: alivePicked.applyUi === true && alivePicked.allowAdd === true && alivePicked.showError === false && alivePicked.showWarning === false && alivePicked.resetBusy === true},
        {name: "存活选择取消不允许添加不提示", pass: aliveCancel.applyUi === true && aliveCancel.allowAdd === false && aliveCancel.showError === false && aliveCancel.showWarning === false && aliveCancel.resetBusy === true},
        {name: "存活选择失败提示错误不允许添加", pass: pickFail.applyUi === true && pickFail.allowAdd === false && pickFail.showError === true && pickFail.showWarning === false && pickFail.resetBusy === true},
        {name: "存活添加阶段失败提示警告", pass: addFail.applyUi === true && addFail.allowAdd === false && addFail.showWarning === true && addFail.showError === false && addFail.resetBusy === true},
        {name: "面板销毁后选择成功不允许添加并静默", pass: disposedPicked.applyUi === false && disposedPicked.allowAdd === false && disposedPicked.showError === false && disposedPicked.showWarning === false},
        {name: "面板销毁后选择失败静默", pass: disposedFail.applyUi === false && disposedFail.allowAdd === false && disposedFail.showError === false && disposedFail.showWarning === false},
        {name: "存活添加阶段成功不重复提示且重置忙碌", pass: addOk.applyUi === true && addOk.allowAdd === false && addOk.showError === false && addOk.showWarning === false && addOk.resetBusy === true},
        {name: "销毁后不应用界面不提示不重置忙碌", pass: disposedAddFail.applyUi === false && disposedAddFail.allowAdd === false && disposedAddFail.showError === false && disposedAddFail.showWarning === false && disposedAddFail.resetBusy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.991 侧栏移除发送来源结果计划：面板销毁后全部静默；移除阶段失败只提示错误；刷新阶段失败提示警告；成功且确实移除时提示已移除；来源不存在时静默。 */
export function lanTransferRemoveSourcePlan(disposed: boolean, phase: "remove" | "refresh", failed: boolean, removed: boolean): {applyUi: boolean; showSuccess: boolean; showWarning: boolean; showError: boolean} {
    if (disposed === true) return {applyUi: false, showSuccess: false, showWarning: false, showError: false};
    if (phase === "remove") {
        if (failed === true) return {applyUi: true, showSuccess: false, showWarning: false, showError: true};
        return {applyUi: true, showSuccess: removed === true, showWarning: false, showError: false};
    }
    if (failed === true) return {applyUi: true, showSuccess: false, showWarning: true, showError: false};
    return {applyUi: true, showSuccess: removed === true, showWarning: false, showError: false};
}

/** 测试用：0.6.991 侧栏移除发送来源成功/失败/刷新警告互斥与销毁静默（8 项）。 */
export function lanTransferRemoveSource0991ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const ok = lanTransferRemoveSourcePlan(false, "remove", false, true);
    const missing = lanTransferRemoveSourcePlan(false, "remove", false, false);
    const removeFail = lanTransferRemoveSourcePlan(false, "remove", true, false);
    const refreshFail = lanTransferRemoveSourcePlan(false, "refresh", true, true);
    const disposedOk = lanTransferRemoveSourcePlan(true, "remove", false, true);
    const disposedFail = lanTransferRemoveSourcePlan(true, "remove", true, false);
    const refreshOk = lanTransferRemoveSourcePlan(false, "refresh", false, true);
    const checks = [
        {name: "存活移除成功提示已移除", pass: ok.applyUi === true && ok.showSuccess === true && ok.showWarning === false && ok.showError === false},
        {name: "存活来源不存在不提示", pass: missing.applyUi === true && missing.showSuccess === false && missing.showWarning === false && missing.showError === false},
        {name: "存活移除失败只提示错误", pass: removeFail.applyUi === true && removeFail.showError === true && removeFail.showSuccess === false && removeFail.showWarning === false},
        {name: "存活刷新失败提示警告不提示错误", pass: refreshFail.applyUi === true && refreshFail.showWarning === true && refreshFail.showError === false && refreshFail.showSuccess === false},
        {name: "面板销毁后移除成功静默", pass: disposedOk.applyUi === false && disposedOk.showSuccess === false && disposedOk.showWarning === false && disposedOk.showError === false},
        {name: "面板销毁后移除失败静默", pass: disposedFail.applyUi === false && disposedFail.showError === false && disposedFail.showWarning === false && disposedFail.showSuccess === false},
        {name: "存活结果允许应用界面", pass: ok.applyUi === true && missing.applyUi === true && removeFail.applyUi === true && refreshFail.applyUi === true},
        {name: "销毁后不应用界面且不提示任何类型", pass: disposedOk.applyUi === false && disposedFail.applyUi === false && disposedOk.showSuccess === false && disposedFail.showError === false && disposedFail.showWarning === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.990 侧栏保存接收目录结果计划：保存前失败回滚旧值；保存后成功或失败均保留已保存值；仅存活且为最新请求时应用界面与提示；保存前失败仅存活提示错误，保存后失败仅存活且最新时提示警告。 */
export function lanTransferDirSavePlan(disposed: boolean, phase: "preSave" | "postSave", failed: boolean, latest = true): {rollback: boolean; keepSaved: boolean; applyUi: boolean; showError: boolean; showWarning: boolean; showSuccess: boolean; refreshUi: boolean} {
    const alive = disposed !== true;
    if (phase === "preSave") {
        const rollback = failed === true;
        return {
            rollback,
            keepSaved: !rollback,
            applyUi: alive,
            showError: rollback && alive,
            showWarning: false,
            showSuccess: false,
            refreshUi: alive,
        };
    }
    const applyUi = alive && latest !== false;
    return {
        rollback: false,
        keepSaved: true,
        applyUi,
        showError: false,
        showWarning: failed === true && applyUi,
        showSuccess: failed !== true && applyUi,
        refreshUi: applyUi,
    };
}

/** 测试用：0.6.990 侧栏保存接收目录失败回滚、已保存值保留、过期请求与销毁静默（8 项）。 */
export function lanTransferDirSave0990ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const preOk = lanTransferDirSavePlan(false, "preSave", false);
    const preFail = lanTransferDirSavePlan(false, "preSave", true);
    const postFail = lanTransferDirSavePlan(false, "postSave", true, true);
    const postOk = lanTransferDirSavePlan(false, "postSave", false, true);
    const staleOk = lanTransferDirSavePlan(false, "postSave", false, false);
    const disposedPreFail = lanTransferDirSavePlan(true, "preSave", true);
    const disposedPostOk = lanTransferDirSavePlan(true, "postSave", false, true);
    const disposedPostFail = lanTransferDirSavePlan(true, "postSave", true, true);
    const checks = [
        {name: "保存前成功保留新值并允许刷新界面", pass: preOk.rollback === false && preOk.keepSaved === true && preOk.applyUi === true && preOk.refreshUi === true && preOk.showError === false},
        {name: "保存前失败需要回滚旧值", pass: preFail.rollback === true && preFail.keepSaved === false},
        {name: "保存前失败仅存活提示错误", pass: preFail.applyUi === true && preFail.showError === true && preFail.showWarning === false && preFail.showSuccess === false},
        {name: "保存后失败不回滚且存活提示警告", pass: postFail.rollback === false && postFail.keepSaved === true && postFail.showWarning === true && postFail.showError === false && postFail.showSuccess === false},
        {name: "保存后成功且仍是最新请求提示成功", pass: postOk.applyUi === true && postOk.showSuccess === true && postOk.showWarning === false && postOk.refreshUi === true},
        {name: "保存后成功但已被更新请求取代不提示不刷新", pass: staleOk.applyUi === false && staleOk.showSuccess === false && staleOk.showWarning === false && staleOk.refreshUi === false},
        {name: "面板销毁后保存前失败仍回滚但静默不刷新", pass: disposedPreFail.rollback === true && disposedPreFail.applyUi === false && disposedPreFail.showError === false && disposedPreFail.refreshUi === false},
        {name: "面板销毁后保存后成功或失败均静默不刷新", pass: disposedPostOk.applyUi === false && disposedPostOk.showSuccess === false && disposedPostOk.refreshUi === false && disposedPostFail.applyUi === false && disposedPostFail.showWarning === false && disposedPostFail.rollback === false && disposedPostFail.keepSaved === true},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.989 侧栏添加发送来源结果提示计划：面板销毁后静默；有错误只提示失败；无新增提示已在清单；有不可读跳过项合并提示；否则提示已添加。 */
export function lanTransferAddResultPlan(disposed: boolean, lastErr: string, added: number, skipped: number): {applyUi: boolean; showError: boolean; showAdded: boolean; showSkipped: boolean; showDuplicate: boolean} {
    if (disposed === true) return {applyUi: false, showError: false, showAdded: false, showSkipped: false, showDuplicate: false};
    if (String(lastErr || "")) return {applyUi: true, showError: true, showAdded: false, showSkipped: false, showDuplicate: false};
    if (!(Number(added) > 0)) return {applyUi: true, showError: false, showAdded: false, showSkipped: false, showDuplicate: true};
    if (Number(skipped) > 0) return {applyUi: true, showError: false, showAdded: false, showSkipped: true, showDuplicate: false};
    return {applyUi: true, showError: false, showAdded: true, showSkipped: false, showDuplicate: false};
}

/** 测试用：0.6.989 侧栏添加发送来源结果提示互斥、跳过合并与销毁后静默（8 项）。 */
export function lanTransferAddResult0989ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const added = lanTransferAddResultPlan(false, "", 2, 0);
    const error = lanTransferAddResultPlan(false, "路径不存在", 1, 0);
    const skipped = lanTransferAddResultPlan(false, "", 2, 1);
    const duplicate = lanTransferAddResultPlan(false, "", 0, 0);
    const disposedOk = lanTransferAddResultPlan(true, "", 2, 0);
    const disposedErr = lanTransferAddResultPlan(true, "路径不存在", 1, 0);
    const disposedSkip = lanTransferAddResultPlan(true, "", 2, 1);
    const checks = [
        {name: "存活添加成功提示已添加", pass: added.applyUi === true && added.showAdded === true && added.showError === false && added.showSkipped === false && added.showDuplicate === false},
        {name: "存活部分失败只提示错误不提示已添加", pass: error.applyUi === true && error.showError === true && error.showAdded === false && error.showSkipped === false && error.showDuplicate === false},
        {name: "存活存在跳过项时合并提示跳过数量", pass: skipped.applyUi === true && skipped.showSkipped === true && skipped.showAdded === false && skipped.showError === false && skipped.showDuplicate === false},
        {name: "存活无新增时提示已在发送清单", pass: duplicate.applyUi === true && duplicate.showDuplicate === true && duplicate.showAdded === false && duplicate.showSkipped === false && duplicate.showError === false},
        {name: "面板销毁后添加成功静默", pass: disposedOk.applyUi === false && disposedOk.showAdded === false && disposedOk.showError === false && disposedOk.showSkipped === false && disposedOk.showDuplicate === false},
        {name: "面板销毁后添加失败静默", pass: disposedErr.applyUi === false && disposedErr.showError === false && disposedErr.showAdded === false && disposedErr.showSkipped === false && disposedErr.showDuplicate === false},
        {name: "面板销毁后跳过提示静默", pass: disposedSkip.applyUi === false && disposedSkip.showSkipped === false && disposedSkip.showAdded === false && disposedSkip.showError === false},
        {name: "各类结果提示严格互斥", pass: [added, error, skipped, duplicate].every(p => [p.showError, p.showAdded, p.showSkipped, p.showDuplicate].filter(Boolean).length === 1)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function createLanTransferDockConfig(plugin: IPluginForLanTransfer) {
    return {
        type: LAN_TRANSFER_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 300, height: 0},
            icon: LAN_TRANSFER_ICON_ID,
            title: "局域网收发",
            hotkey: "",
            show: false,
            // 与其余侧栏面板 index 错开
            index: 9,
        },
        data: {},
        init(this: LanTransferDockInstance) {
            const self = this;
            this.element.classList.add("syfe-lantransfer", "syfe-odsync", "fn__flex-column");
            this.element.innerHTML = `
                ${renderPanelToolbar({
                    logo: {icon: LAN_TRANSFER_ICON_ID, text: "局域网收发"},
                    className: "syfe-odsync__toolbar syfe-lantransfer__toolbar",
                    buttons: `
                    <span class="block__icon ariaLabel" data-action="open-temp" aria-label="打开局域网临时传送对话框" data-position="north">
                        <svg><use xlink:href="#iconUpload"></use></svg>
                    </span>
                    <span class="block__icon ariaLabel" data-action="refresh" aria-label="扫描文件并刷新" data-position="north">
                        <svg><use xlink:href="#iconRefresh"></use></svg>
                    </span>`,
                })}
                <div class="syfe-lantransfer__summary"></div>
                <div class="syfe-odsync__scroll syfe-lantransfer__scroll">
                    <div class="syfe-lantransfer__sec">
                        <div class="syfe-lantransfer__sechead">
                            <span>发送清单</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn" data-action="add-files">＋文件</button>
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn" data-action="add-dir">＋文件夹</button>
                        </div>
                        <div class="syfe-lantransfer__addrow">
                            <input type="text" class="b3-text-field syfe-lantransfer__input" id="syfe-lantransfer-addpath" placeholder="输入文件或文件夹绝对路径" />
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn" data-action="add-path">添加</button>
                        </div>
                        <div class="syfe-lantransfer__sources" id="syfe-lantransfer-sources"></div>
                        <div class="syfe-lantransfer__target">
                            <select class="b3-select syfe-lantransfer__select" id="syfe-lantransfer-peer" title="选择接收设备"></select>
                        </div>
                        <div class="syfe-lantransfer__connectrow">
                            <input type="text" class="b3-text-field syfe-lantransfer__input" id="syfe-lantransfer-code" placeholder="或粘贴连接码 syfe-temp://IP:端口?token=…" />
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn" data-action="connect">连接</button>
                        </div>
                        <div class="syfe-lantransfer__sendbar">
                            <label class="syfe-lantransfer__check"><input type="checkbox" id="syfe-lantransfer-selectall" checked /> 全选</label>
                            <span class="syfe-lantransfer__muted" id="syfe-lantransfer-selected">0/0</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn syfe-lantransfer__sendbtn" data-action="send-selected" id="syfe-lantransfer-send">发送选中</button>
                        </div>
                        <div class="syfe-lantransfer__progressrow">
                            <div class="syfe-lantransfer__progress" id="syfe-lantransfer-progress"></div>
                            <button class="b3-button b3-button--text syfe-lantransfer__btn syfe-lantransfer__scancancel" id="syfe-lantransfer-scan-cancel" data-action="cancel-scan" title="取消正在进行的发送来源扫描" style="display:none">取消扫描</button>
                        </div>
                        <div class="syfe-lantransfer__files" id="syfe-lantransfer-files"></div>
                    </div>
                    <div class="syfe-lantransfer__sec">
                        <div class="syfe-lantransfer__sechead">
                            <span>接收文件</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--text syfe-lantransfer__btn" data-action="open-temp">完整设置…</button>
                        </div>
                        <label class="syfe-lantransfer__check"><input type="checkbox" id="syfe-lantransfer-recv-enabled" /> 允许附近设备发送文件到本机</label>
                        <label class="syfe-lantransfer__check" title="开启后自动接收所有设备发来的临时文件；与「仅自动接收收藏设备」互斥，开启时会自动关闭后者"><input type="checkbox" id="syfe-lantransfer-auto-accept" /> 自动接收（无需逐个确认）</label>
                        <label class="syfe-lantransfer__check" title="参考安卓端「允许覆盖已有文件」：开启后收到同名文件直接覆盖接收目录中的已有文件；关闭时自动改名为 (1) 副本；目标同名是文件夹时始终自动改名"><input type="checkbox" id="syfe-lantransfer-overwrite" /> 同名文件覆盖已有文件</label>
                        <div class="syfe-lantransfer__addrow">
                            <input type="text" class="b3-text-field syfe-lantransfer__input" id="syfe-lantransfer-dir" placeholder="留空默认下载目录 / shared://Download" />
                            <button class="b3-button b3-button--outline syfe-lantransfer__btn" data-action="save-dir">保存目录</button>
                        </div>
                        <div class="syfe-lantransfer__muted" id="syfe-lantransfer-dirinfo"></div>
                        <div class="syfe-lantransfer__coderow">
                            <span class="syfe-lantransfer__code" id="syfe-lantransfer-codeinfo"></span>
                            <button class="b3-button b3-button--text syfe-lantransfer__btn" data-action="copy-code">复制</button>
                        </div>
                        <div class="syfe-lantransfer__transfers" id="syfe-lantransfer-transfers"></div>
                        <div class="syfe-lantransfer__footrow">
                            <button class="b3-button b3-button--text syfe-lantransfer__btn" data-action="clear-transfers">清空已结束记录</button>
                        </div>
                    </div>
                </div>`;

            const q = <T extends HTMLElement>(sel: string): T => this.element.querySelector(sel) as T;
            const summaryEl = q<HTMLElement>(".syfe-lantransfer__summary");
            const toolbarEl = q<HTMLElement>(".syfe-lantransfer__toolbar");
            this._toolbar = mountPanelToolbar(toolbarEl);
            const sourcesEl = q<HTMLElement>("#syfe-lantransfer-sources");
            const peerSelect = q<HTMLSelectElement>("#syfe-lantransfer-peer");
            const filesEl = q<HTMLElement>("#syfe-lantransfer-files");
            const progressEl = q<HTMLElement>("#syfe-lantransfer-progress");
            const scanCancelBtn = q<HTMLButtonElement>("#syfe-lantransfer-scan-cancel");
            const selectedEl = q<HTMLElement>("#syfe-lantransfer-selected");
            const selectAllEl = q<HTMLInputElement>("#syfe-lantransfer-selectall");
            const sendBtn = q<HTMLButtonElement>("#syfe-lantransfer-send");
            const addPathInput = q<HTMLInputElement>("#syfe-lantransfer-addpath");
            const codeInput = q<HTMLInputElement>("#syfe-lantransfer-code");
            const recvEnabledEl = q<HTMLInputElement>("#syfe-lantransfer-recv-enabled");
            const autoAcceptEl = q<HTMLInputElement>("#syfe-lantransfer-auto-accept");
            const overwriteEl = q<HTMLInputElement>("#syfe-lantransfer-overwrite");
            const dirInput = q<HTMLInputElement>("#syfe-lantransfer-dir");
            const dirInfoEl = q<HTMLElement>("#syfe-lantransfer-dirinfo");
            const codeInfoEl = q<HTMLElement>("#syfe-lantransfer-codeinfo");
            const transfersEl = q<HTMLElement>("#syfe-lantransfer-transfers");

            let state: LanTransferTrackState = emptyLanTransferState();
            let files: LanTransferFileView[] = [];
            let scanErrors: Array<{sourceId: string; path: string; error: string}> = [];
            const selected = new Set<string>();
            const knownPaths = new Set<string>();
            let scanning = false;
            let sending = false;
            let lastFileSig = "";
            let lastPeerSig = "";
            let lastTransferSig = "";
            let progressText = "";
            let scanStatusText = "";
            let lastError = "";
            let disposed = false;
            let everConnected = !!this.element?.isConnected;
            const hostPresent = (): boolean => {
                if (disposed) return false;
                if (this.element?.isConnected) {
                    everConnected = true;
                    return true;
                }
                // 离屏自检实例从未挂载过文档，保持其可运行；真实面板一旦挂载过，脱离文档即视为不再写界面。
                return !everConnected;
            };
            let scanController: AbortController | null = null;
            let scanPaused = false;
            let scanNotice = "";
            // 0.6.706：接收目录的实际路径异步解析并缓存，避免打开/刷新侧栏时在网络盘或慢磁盘上同步 realpath 卡界面
            let receiveDirResolvedKey: string | null = null;
            let receiveDirResolvedPath = "";
            let receiveDirSeq = 0;

            const isLivePeer = (peer: any): boolean => !!(peer && peer.tempEnabled && peer.tempToken && peer.address && Number(peer.port) > 0);
            const peerBaseUrl = (peer: any): string => `http://${formatLanHostForUrl(peer.address)}:${peer.port}`;
            const livePeerById = (peerId: string): any => {
                if (!peerId) return null;
                return listLanPeers().find(p => p.deviceId === peerId && isLivePeer(p)) || null;
            };
            const persistConnection = (conn: LanTransferConnection | null): void => {
                state.connection = conn;
                void saveLanTransferState(plugin, state);
            };
            // 已保存的附近设备重新广播后，自动刷新其地址/令牌，保证下次离线也能用最新连接信息。
            const syncSavedPeerConnection = (): void => {
                const conn = state.connection;
                if (!conn || conn.kind !== "peer" || !conn.peerId) return;
                const peer = livePeerById(conn.peerId);
                if (!peer) return;
                const baseUrl = peerBaseUrl(peer);
                const name = peer.name || peer.address;
                const token = String(peer.tempToken);
                if (conn.baseUrl === baseUrl && conn.token === token && conn.name === name) return;
                state.connection = {...conn, name, baseUrl, token, updatedAt: Date.now()};
                void saveLanTransferState(plugin, state);
            };

            const renderSummary = (): void => {
                const sent = files.filter(f => f.status === "sent").length;
                const modified = files.filter(f => f.status === "modified").length;
                const unsent = files.length - sent - modified;
                const parts = [
                    `来源 ${state.sources.length}`,
                    `文件 ${files.length}`,
                    `已发送 ${sent}`,
                    `待重发/有修改 ${modified}`,
                    `未发送 ${unsent}`,
                ];
                let text = parts.join(" · ");
                if (sending) text += " · 正在发送…";
                if (scanErrors.length) text += ` · ${scanErrors.length} 个来源读取失败`;
                summaryEl.textContent = text;
                summaryEl.title = scanErrors.map(e => `${e.path}: ${e.error}`).join("\n") + (lastError ? `\n${lastError}` : "");
            };

            const updateSelectedUi = (): void => {
                const total = files.length;
                let count = 0;
                for (const f of files) if (selected.has(f.path)) count++;
                selectedEl.textContent = `${count}/${total}`;
                selectAllEl.checked = total > 0 && count === total;
                selectAllEl.indeterminate = count > 0 && count < total;
                sendBtn.disabled = sending || count === 0;
                sendBtn.textContent = sending ? "发送中…" : `发送选中 (${count})`;
            };

            const statusBadge = (f: LanTransferFileView): string => {
                if (f.status === "sent") return `<span class="syfe-lantransfer__badge syfe-lantransfer__badge--sent">已发送</span>`;
                if (f.status === "modified") {
                    return `<span class="syfe-lantransfer__badge syfe-lantransfer__badge--mod">${f.sentBefore ? "已修改·待重发" : "已修改·未发送"}</span>`;
                }
                return `<span class="syfe-lantransfer__badge syfe-lantransfer__badge--unsent">未发送</span>`;
            };

            const renderSources = (): void => {
                if (!state.sources.length) {
                    sourcesEl.innerHTML = `<div class="syfe-lantransfer__empty">还没有添加文件或文件夹：点上方「＋文件 / ＋文件夹」，或粘贴路径后点「添加」。</div>`;
                    return;
                }
                const counts = new Map<string, {total: number; changed: number}>();
                for (const f of files) {
                    const c = counts.get(f.sourceId) || {total: 0, changed: 0};
                    c.total++;
                    if (f.status !== "sent") c.changed++;
                    counts.set(f.sourceId, c);
                }
                sourcesEl.innerHTML = state.sources.map(src => {
                    const c = counts.get(src.id) || {total: 0, changed: 0};
                    const err = scanErrors.find(e => e.sourceId === src.id);
                    return `<div class="syfe-lantransfer__source" title="${esc(src.path)}">
                        <svg class="syfe-lantransfer__srcicon"><use xlink:href="#iconFolder"></use></svg>
                        <div class="syfe-lantransfer__srcmain">
                            <div class="syfe-lantransfer__srcname">${esc(sourceDisplayName(src.path))}</div>
                            <div class="syfe-lantransfer__srcpath">${esc(src.path)}</div>
                        </div>
                        <span class="syfe-lantransfer__muted">${c.total} 个${c.changed ? ` · ${c.changed} 待发送` : ""}${err ? " · 读取失败" : ""}</span>
                        <span class="b3-button b3-button--text syfe-lantransfer__srcrm" data-source-remove="${esc(src.id)}" title="移除来源">×</span>
                    </div>`;
                }).join("");
            };

            const renderFiles = (): void => {
                if (!files.length) {
                    filesEl.innerHTML = `<div class="syfe-lantransfer__empty">没有可显示的文件。</div>`;
                    updateSelectedUi();
                    return;
                }
                filesEl.innerHTML = files.map(f => {
                    const checked = selected.has(f.path) ? " checked" : "";
                    const sentInfo = f.sentAt
                        ? `<div class="syfe-lantransfer__meta">${f.status === "sent" ? "上次发送" : "上次发送"}：${esc(fmtTime(f.sentAt))}${f.sentDeviceName ? ` → ${esc(f.sentDeviceName)}` : ""}</div>`
                        : "";
                    const relInfo = f.rel && f.rel !== f.fileName ? ` · 来源内路径 ${esc(f.rel)}` : "";
                    return `<div class="syfe-lantransfer__file" data-file-path="${esc(f.path)}" data-file-status="${esc(f.status)}" data-file-revision="${esc(f.revision)}">
                        <input type="checkbox" class="syfe-lantransfer__filecheck" data-file-check="${esc(f.path)}"${checked} />
                        <div class="syfe-lantransfer__filemain" title="${esc(f.path)}">
                            <div class="syfe-lantransfer__filename">${esc(f.fileName)}</div>
                            <div class="syfe-lantransfer__filepath">路径：${esc(f.path)}</div>
                            <div class="syfe-lantransfer__meta">${esc(f.kind)} · ${formatLanTransferSize(f.size)} · 修改于 ${esc(fmtMetaTime(f.mtimeMs))}${relInfo}</div>
                            <div class="syfe-lantransfer__meta">来源：${esc(sourceDisplayName(f.sourcePath))}${f.status === "modified" && f.changedAt ? ` · 检测到更新 ${esc(fmtTime(f.changedAt))}` : ""}</div>
                            ${sentInfo}
                        </div>
                        <div class="syfe-lantransfer__fileright">
                            ${statusBadge(f)}
                            <button class="b3-button b3-button--text syfe-lantransfer__filebtn" data-send-one="${esc(f.path)}"${sending ? " disabled" : ""}>发送</button>
                        </div>
                    </div>`;
                }).join("");
                updateSelectedUi();
            };

            const syncSelection = (): void => {
                const exists = new Set(files.map(f => f.path));
                for (const p of Array.from(selected)) if (!exists.has(p)) selected.delete(p);
                for (const f of files) {
                    if (!knownPaths.has(f.path)) {
                        knownPaths.add(f.path);
                        selected.add(f.path);
                    }
                }
            };

            const peerOptions = (): Array<{value: string; label: string}> => {
                const out: Array<{value: string; label: string}> = [];
                const discoveredIds = new Set<string>();
                for (const peer of listLanPeers()) {
                    if (!isLivePeer(peer)) continue;
                    discoveredIds.add(peer.deviceId);
                    out.push({
                        value: `peer:${peer.deviceId}`,
                        label: `${peer.name || peer.address}（${peer.address}:${peer.port}）`,
                    });
                }
                const conn = state.connection;
                if (conn) {
                    if (conn.kind === "manual") {
                        out.push({value: "saved", label: `${conn.name}（连接码）`});
                    } else if (conn.peerId && !discoveredIds.has(conn.peerId)) {
                        const host = conn.baseUrl.replace(/^https?:\/\//, "");
                        out.push({value: "saved", label: `${conn.name}（已保存连接 · ${host}）`});
                    }
                }
                return out;
            };

            // 当前保存的连接应优先选中的下拉项：在线设备选 peer:<id>，离线/手动连接选 saved。
            const savedSelectionValue = (opts: Array<{value: string; label: string}>): string => {
                const conn = state.connection;
                if (!conn) return "";
                if (conn.kind === "peer" && conn.peerId && opts.some(o => o.value === `peer:${conn.peerId}`)) {
                    return `peer:${conn.peerId}`;
                }
                if (opts.some(o => o.value === "saved")) return "saved";
                return "";
            };

            const renderPeers = (): void => {
                syncSavedPeerConnection();
                const opts = peerOptions();
                const sig = opts.map(o => o.value + "|" + o.label).join("||");
                if (sig === lastPeerSig) return;
                lastPeerSig = sig;
                const prev = peerSelect.value;
                if (!opts.length) {
                    peerSelect.innerHTML = `<option value="">未发现开启临时接收的设备</option>`;
                    peerSelect.value = "";
                    return;
                }
                peerSelect.innerHTML = opts.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
                if (prev && opts.some(o => o.value === prev)) peerSelect.value = prev;
                else {
                    const restored = savedSelectionValue(opts);
                    if (restored) peerSelect.value = restored;
                }
            };

            const renderReceiveControls = (): void => {
                recvEnabledEl.checked = plugin.config?.lanTempReceiveEnabled === true;
                const autoMode = lanTempAutoAcceptMode(plugin);
                autoAcceptEl.checked = autoMode === "on";
                const autoLabel = autoAcceptEl.closest("label") as HTMLElement | null;
                if (autoLabel) {
                    autoLabel.title = autoMode === "favorites"
                        ? "当前为仅自动接收收藏设备模式；勾选此处会改为自动接收所有设备，并关闭仅自动接收收藏设备"
                        : "开启后自动接收所有设备发来的临时文件；与「仅自动接收收藏设备」互斥，开启时会自动关闭后者";
                }
                overwriteEl.checked = plugin.config?.lanTempOverwrite === true;
                if (document.activeElement !== dirInput) dirInput.value = String(plugin.config?.lanTempReceiveDir || "");
                const rawReceiveDir = String(plugin.config?.lanTempReceiveDir || "");
                if (receiveDirResolvedKey === rawReceiveDir && receiveDirResolvedPath) {
                    dirInfoEl.textContent = `实际接收目录：${receiveDirResolvedPath}`;
                    dirInfoEl.title = dirInfoEl.textContent;
                } else {
                    dirInfoEl.textContent = "实际接收目录：正在解析…";
                    dirInfoEl.title = "正在异步解析实际接收目录，不阻塞界面";
                    const seq = ++receiveDirSeq;
                    void resolveLanTempReceiveDirAsync(plugin).then(actual => {
                        const plan = lanTransferHostLifecyclePlan(hostPresent(), "receive-dir", seq === receiveDirSeq);
                        if (!plan.proceed || !plan.applyUi) return;
                        if (String(plugin.config?.lanTempReceiveDir || "") !== rawReceiveDir) return;
                        receiveDirResolvedKey = rawReceiveDir;
                        receiveDirResolvedPath = actual;
                        dirInfoEl.textContent = `实际接收目录：${actual}`;
                        dirInfoEl.title = dirInfoEl.textContent;
                    }).catch(e => {
                        const plan = lanTransferHostLifecyclePlan(hostPresent(), "receive-dir", seq === receiveDirSeq);
                        if (!plan.proceed || !plan.applyUi) return;
                        dirInfoEl.textContent = `实际接收目录：解析失败（${(e as Error)?.message || String(e)}）`;
                        dirInfoEl.title = dirInfoEl.textContent;
                    });
                }
                const code = lanTempConnectionString(plugin);
                codeInfoEl.textContent = code || "开启临时接收后生成连接码";
                codeInfoEl.title = code || "";
            };

            const renderTransfers = (force = false): void => {
                if (disposed) return;
                let list: LanTempTransferView[] = [];
                try {
                    list = listLanTempTransfers();
                } catch { /* 忽略 */ }
                const shown = list.slice(0, 20);
                const sig = shown.map(t => `${t.id}:${t.status}:${t.receivedBytes}:${t.totalBytes}:${t.error}:${t.destDir || ""}:${t.savedDir || ""}`).join("|") + `|${plugin.config?.lanTempReceiveEnabled === true}`;
                if (!force && sig === lastTransferSig) return;
                lastTransferSig = sig;
                if (!shown.length) {
                    transfersEl.innerHTML = `<div class="syfe-lantransfer__empty">暂无接收请求。开启接收后，附近设备发来的文件会显示在这里。</div>`;
                    return;
                }
                transfersEl.innerHTML = shown.map(t => {
                    const pct = t.totalBytes > 0 ? Math.max(0, Math.min(100, Math.round(t.receivedBytes / t.totalBytes * 100))) : (t.status === "completed" ? 100 : 0);
                    const actions: string[] = [];
                    if (t.status === "pending") {
                        actions.push(`<button class="b3-button b3-button--outline syfe-lantransfer__btn" data-tf-accept="${esc(t.id)}">接受</button>`);
                        actions.push(`<button class="b3-button b3-button--text syfe-lantransfer__btn" data-tf-dest="${esc(t.id)}" title="仅更改本次接收的保存目录">更改目录</button>`);
                        actions.push(`<button class="b3-button b3-button--text syfe-lantransfer__btn" data-tf-reject="${esc(t.id)}">拒绝</button>`);
                    } else if (t.status === "accepted" || t.status === "receiving") {
                        actions.push(`<button class="b3-button b3-button--text syfe-lantransfer__btn" data-tf-cancel="${esc(t.id)}">取消接收</button>`);
                    } else if (t.status === "completed") {
                        actions.push(`<button class="b3-button b3-button--text syfe-lantransfer__btn" data-tf-open="${esc(t.id)}">打开文件夹</button>`);
                    }
                    const fileNames = t.files.slice(0, 3).map(f => f.rel).join("、") + (t.files.length > 3 ? ` 等 ${t.files.length} 个` : "");
                    return `<div class="syfe-lantransfer__transfer" data-transfer-id="${esc(t.id)}">
                        <div class="syfe-lantransfer__transferhead">
                            <span class="syfe-lantransfer__sendername">${esc(t.senderName || "未知设备")}</span>
                            <span class="syfe-lantransfer__badge syfe-lantransfer__badge--${esc(t.status)}">${transferStatusText(t.status)}</span>
                        </div>
                        <div class="syfe-lantransfer__meta">${t.files.length} 个文件 · ${formatLanTransferSize(t.totalBytes)}${t.message ? ` · ${esc(t.message)}` : ""}</div>
                        <div class="syfe-lantransfer__meta" title="${esc(fileNames)}">${esc(fileNames)}</div>
                        ${(t.status === "receiving" || t.status === "accepted") ? `<div class="syfe-lantransfer__bar"><span style="width:${pct}%"></span></div><div class="syfe-lantransfer__meta">${formatLanTransferSize(t.receivedBytes)} / ${formatLanTransferSize(t.totalBytes)}（${pct}%）</div>` : ""}
                        ${t.error ? `<div class="syfe-lantransfer__err">${esc(t.error)}</div>` : ""}
                        <div class="syfe-lantransfer__transferbar">${actions.join("")}</div>
                    </div>`;
                }).join("");
            };

            const renderAll = (): void => {
                renderSummary();
                renderSources();
                renderFiles();
                renderPeers();
                renderReceiveControls();
                renderTransfers(true);
                const display = progressText || scanStatusText;
                progressEl.textContent = display;
                progressEl.style.display = display ? "" : "none";
            };

            const setScanCancelVisible = (visible: boolean): void => {
                if (!scanCancelBtn) return;
                scanCancelBtn.style.display = visible ? "" : "none";
                if (!visible) {
                    scanCancelBtn.disabled = false;
                    scanCancelBtn.textContent = "取消扫描";
                }
            };

            const scanAndRender = async (force = false): Promise<void> => {
                if (!hostPresent() || scanning) return;
                const startPlan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-start");
                if (!startPlan.proceed) return;
                if (!force && scanPaused) return;
                if (force) {
                    scanPaused = false;
                    if (scanNotice) {
                        scanNotice = "";
                        scanStatusText = "";
                        renderProgress();
                    }
                }
                scanning = true;
                const controller = new AbortController();
                scanController = controller;
                if (startPlan.resetScanUi) setScanCancelVisible(false);
                try {
                    // 0.6.701：异步扫描并让出事件循环，避免文件夹来源/网络盘文件多时卡住侧栏界面
                    // 0.6.704：参考 LocalSend 导入文件进度提示，扫描大目录时显示已检查项/发现文件数
                    // 0.6.705：扫描时可点击「取消扫描」中止并暂停周期扫描，刷新后恢复
                    const result = await scanLanTransferFilesAsync(state, {
                        signal: controller.signal,
                        onProgress: p => {
                            if (!lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-progress").updateUi) return;
                            scanStatusText = `正在扫描发送来源 ${p.sourcesDone}/${p.sourcesTotal}：已检查 ${p.entries} 项，发现 ${p.files} 个文件`;
                            if (p.entries > 0 || p.files > 0) {
                                setScanCancelVisible(true);
                                if (!progressText) {
                                    progressEl.textContent = scanStatusText;
                                    progressEl.style.display = "";
                                }
                            }
                        },
                    });
                    const afterScan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-after");
                    if (!afterScan.proceed) return;
                    files = result.files;
                    scanErrors = result.errors;
                    syncSelection();
                    if (result.dirty) await saveLanTransferState(plugin, state);
                    if (!lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-after").proceed) return;
                    const sig = files.map(f => `${f.path}:${f.status}:${f.revision}:${f.sentAt}:${f.changedAt}`).join("|") + `||${state.sources.map(s => s.id + ":" + s.path).join(",")}||${scanErrors.map(e => e.sourceId + ":" + e.error).join(",")}`;
                    if (force || sig !== lastFileSig) {
                        lastFileSig = sig;
                        renderAll();
                    } else {
                        renderSummary();
                        updateSelectedUi();
                        renderPeers();
                        renderTransfers(false);
                    }
                } catch (e) {
                    if ((e as any)?.name === "AbortError" || controller.signal.aborted) {
                        const abortPlan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-abort");
                        if (!abortPlan.updateUi) return;
                        scanPaused = true;
                        scanNotice = "已取消扫描，点击工具栏刷新可重新扫描";
                        scanStatusText = scanNotice;
                        lastError = "";
                        if (!progressText) {
                            progressEl.textContent = scanNotice;
                            progressEl.style.display = "";
                        }
                        if (abortPlan.renderSummary) renderSummary();
                        return;
                    }
                    const errPlan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-error");
                    if (!errPlan.updateUi) return;
                    lastError = (e as Error)?.message || String(e);
                    if (errPlan.renderSummary) renderSummary();
                } finally {
                    if (scanController === controller) scanController = null;
                    scanning = false;
                    const finishPlan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "scan-finish");
                    if (finishPlan.resetScanUi) setScanCancelVisible(false);
                    if (finishPlan.updateUi) {
                        scanStatusText = scanNotice;
                        if (!progressText) {
                            progressEl.textContent = scanNotice;
                            progressEl.style.display = scanNotice ? "" : "none";
                        }
                    }
                }
            };

            const renderProgress = (): void => {
                const display = progressText || scanStatusText;
                progressEl.textContent = display;
                progressEl.style.display = display ? "" : "none";
            };

            let addPathsChain: Promise<void> = Promise.resolve();
            let saveDirBusy = false;
            const removingSourceIds = new Set<string>();
            const acceptingIds = new Set<string>();
            const openingFolderIds = new Set<string>();
            let pickingPaths = false;
            let copyingCode = false;
            let addingPath = false;
            const addPathsCore = async (paths: string[], skipped = 0): Promise<{added: number; lastErr: string}> => {
                let added = 0;
                let lastErr = "";
                try {
                    for (const raw of paths) {
                        if (!lanTransferAddPathsLifecyclePlan(disposed, "before-add").proceed) break;
                        if (!String(raw || "").trim()) continue;
                        try {
                            const before = state.sources.length;
                            await addLanTransferSource(plugin, state, raw, {isCancelled: () => !lanTransferAddPathsLifecyclePlan(disposed, "after-stat").proceed});
                            if (state.sources.length > before) added++;
                        } catch (e) {
                            lastErr = (e as Error)?.message || String(e);
                        }
                        if (!lanTransferAddPathsLifecyclePlan(disposed, "after-add").proceed) break;
                    }
                    if (lanTransferAddPathsLifecyclePlan(disposed, "after-add").proceed) {
                        try {
                            await scanAndRender(true);
                        } catch (e) {
                            lastErr = lastErr || (e as Error)?.message || String(e);
                        }
                    }
                } catch (e) {
                    lastErr = lastErr || (e as Error)?.message || String(e);
                }
                const plan = lanTransferAddResultPlan(disposed, lastErr, added, skipped);
                if (plan.applyUi) {
                    if (plan.showError) showMessage(`添加失败：${lastErr}`, 4000, "error");
                    else if (plan.showSkipped) showMessage(`已添加 ${added} 个来源，跳过 ${skipped} 项无法读取路径的拖入项`, 3000, "info");
                    else if (plan.showAdded) showMessage(`已添加 ${added} 个来源`, 2500, "info");
                    else if (plan.showDuplicate) showMessage("已在发送清单中", 2600, "info");
                }
                return {added, lastErr};
            };
            const addPaths = (paths: string[], skipped = 0): Promise<{added: number; lastErr: string}> => {
                const run = addPathsChain.then(() => addPathsCore(paths, skipped));
                addPathsChain = run.then(() => undefined, () => undefined);
                return run;
            };

            const currentTarget = (): {conn: LanTempConnection; name: string} | null => {
                const conn = state.connection;
                const savedTarget = conn
                    ? {conn: {baseUrl: conn.baseUrl, token: conn.token}, name: conn.name}
                    : null;
                const value = peerSelect.value;
                if (value === "saved" && savedTarget) return savedTarget;
                if (value.startsWith("peer:")) {
                    const id = value.slice(5);
                    const peer = livePeerById(id);
                    if (peer) {
                        return {
                            conn: {baseUrl: peerBaseUrl(peer), token: String(peer.tempToken)},
                            name: peer.name || peer.address,
                        };
                    }
                    if (conn?.kind === "peer" && conn.peerId === id && savedTarget) return savedTarget;
                }
                if (!value && savedTarget) return savedTarget;
                return null;
            };

            const doSend = async (paths: string[]): Promise<void> => {
                if (sending) {
                    if (lanTransferSendPlan(disposed, "busy").showInfo) showMessage("正在发送中，请稍候", 2500, "info");
                    return;
                }
                if (!paths.length) {
                    if (lanTransferSendPlan(disposed, "noPaths").showInfo) showMessage("请先选择要发送的文件或添加来源", 3000, "info");
                    return;
                }
                const target = currentTarget();
                if (!target) {
                    if (lanTransferSendPlan(disposed, "noTarget").showInfo) showMessage("请先选择附近开启临时接收的设备，或粘贴对方连接码并点「连接」", 4000, "info");
                    return;
                }
                // 发送前把当前选择落盘（覆盖默认选中第一个设备、从未手动改过下拉的情况）
                if (peerSelect.value.startsWith("peer:")) {
                    const peer = livePeerById(peerSelect.value.slice(5));
                    if (peer) {
                        const baseUrl = peerBaseUrl(peer);
                        const token = String(peer.tempToken);
                        const name = peer.name || peer.address || "局域网设备";
                        const existing = state.connection;
                        if (!existing || existing.kind !== "peer" || existing.peerId !== peer.deviceId || existing.baseUrl !== baseUrl || existing.token !== token) {
                            persistConnection({kind: "peer", peerId: peer.deviceId, name, baseUrl, token, updatedAt: Date.now()});
                        }
                    }
                }
                sending = true;
                lastError = "";
                progressText = "准备发送…";
                renderProgress();
                updateSelectedUi();
                renderFiles();
                try {
                    const res = await lanTempSendPaths(target.conn, paths, {
                        message: `来自「${lanDeviceDisplayName(plugin)}」的局域网收发`,
                        onProgress: p => {
                            if (!lanTransferDockProgressLifecyclePlan(!hostPresent(), "send-progress").updateUi) return;
                            progressText = `${p.message}（${formatLanTransferSize(p.bytesDone)} / ${formatLanTransferSize(p.bytesTotal)}）`;
                            renderProgress();
                        },
                    });
                    const sentPaths = Array.isArray(res.sentPaths) ? res.sentPaths : [];
                    recordLanTransferSent(state, sentPaths, {
                        deviceName: target.name,
                        deviceUrl: target.conn.baseUrl,
                        transferId: res.transferId,
                    });
                    for (const p of sentPaths) selected.delete(p);
                    await saveLanTransferState(plugin, state);
                    const okPlan = lanTransferSendPlan(disposed, "ok");
                    if (okPlan.applyUi) {
                        progressText = `发送完成：${res.sentFiles.length} 个文件（${formatLanTransferSize(res.totalBytes)}）→ ${target.name}`;
                        renderProgress();
                    }
                    if (okPlan.showSuccess) showMessage(`已发送 ${res.sentFiles.length} 个文件给 ${target.name}`, 3500, "info");
                } catch (e) {
                    lastError = (e as Error)?.message || String(e);
                    const errPlan = lanTransferSendPlan(disposed, "error");
                    if (errPlan.applyUi) {
                        progressText = `发送失败：${lastError}`;
                        renderProgress();
                    }
                    if (errPlan.showError) showMessage(`发送失败：${lastError}`, 5000, "error");
                } finally {
                    sending = false;
                    const finishPlan = lanTransferDockProgressLifecyclePlan(!hostPresent(), "send-finish");
                    if (finishPlan.updateUi) {
                        renderProgress();
                        await scanAndRender(true);
                        if (lanTransferDockProgressLifecyclePlan(!hostPresent(), "send-finish").updateUi) updateSelectedUi();
                    }
                }
            };

            const syncReceiveControls = (): void => {
                renderReceiveControls();
            };

            // ===== 事件绑定 =====
            const onClick = (e: MouseEvent): void => {
                const target = e.target as HTMLElement;
                const actionEl = target.closest("[data-action]") as HTMLElement | null;
                if (actionEl) {
                    const action = actionEl.dataset.action || "";
                    if (action === "cancel-scan") {
                        if (scanController && !scanController.signal.aborted) {
                            scanCancelBtn.disabled = true;
                            scanCancelBtn.textContent = "正在取消…";
                            scanController.abort();
                        }
                        return;
                    }
                    if (action === "open-temp") {
                        openLanTempDialog(plugin as any);
                        return;
                    }
                    if (action === "refresh") {
                        receiveDirSeq++;
                        receiveDirResolvedKey = null;
                        void scanAndRender(true);
                        return;
                    }
                    if (action === "add-files" || action === "add-dir") {
                        if (pickingPaths) {
                            showMessage("正在选择文件或文件夹，请稍候", 2000, "info");
                            return;
                        }
                        pickingPaths = true;
                        const kind: "file" | "dir" = action === "add-files" ? "file" : "dir";
                        void (async () => {
                            let picked: string[] = [];
                            let phase: "pick" | "add" = "pick";
                            try {
                                picked = await pickNativePaths(kind);
                                const pickPlan = lanTransferPickPathsPlan(disposed, "pick", false, picked.length);
                                if (!pickPlan.applyUi || !pickPlan.allowAdd) return;
                                phase = "add";
                                await addPaths(picked);
                                lanTransferPickPathsPlan(disposed, "add", false, picked.length);
                            } catch (e) {
                                const plan = lanTransferPickPathsPlan(disposed, phase, true, picked.length);
                                if (plan.showError) showMessage(`选择路径失败：${(e as Error)?.message || e}`, 4000, "error");
                                else if (plan.showWarning) showMessage(`添加所选路径失败：${(e as Error)?.message || e}`, 4000, "error");
                            } finally {
                                pickingPaths = false;
                            }
                        })();
                        return;
                    }
                    if (action === "add-path") {
                        const raw = addPathInput.value.trim();
                        if (addingPath) {
                            if (lanTransferAddPathPlan(disposed, "busy").showInfo) showMessage("正在添加路径，请稍候", 2000, "info");
                            return;
                        }
                        if (!raw) {
                            if (lanTransferAddPathPlan(disposed, "empty").showInfo) showMessage("请先填写文件或文件夹路径", 2500, "info");
                            return;
                        }
                        if (!lanTransferAddPathPlan(disposed, "ok").proceed) return;
                        addingPath = true;
                        void (async () => {
                            try {
                                await addPaths([raw]);
                                const plan = lanTransferAddPathPlan(disposed, "ok");
                                if (plan.applyUi && !scanErrors.length && state.sources.some(s => s.path.includes(raw) || raw.includes(sourceDisplayName(s.path)))) addPathInput.value = "";
                            } catch (e) {
                                const plan = lanTransferAddPathPlan(disposed, "error");
                                if (plan.showError) showMessage(`添加路径失败：${(e as Error)?.message || e}`, 4000, "error");
                            } finally {
                                addingPath = false;
                            }
                        })();
                        return;
                    }
                    if (action === "connect") {
                        const text = codeInput.value.trim();
                        const parsed = parseLanTempConnectionString(text);
                        if (!parsed) {
                            showMessage("连接码无效，请粘贴完整的 syfe-temp://IP:端口?token=…", 4000, "error");
                            return;
                        }
                        let host = parsed.baseUrl;
                        try { host = new URL(parsed.baseUrl).host; } catch { /* 忽略 */ }
                        persistConnection({
                            kind: "manual",
                            name: `手动 ${host}`,
                            baseUrl: parsed.baseUrl,
                            token: parsed.token,
                            updatedAt: Date.now(),
                        });
                        lastPeerSig = "";
                        renderPeers();
                        peerSelect.value = "saved";
                        showMessage(`已连接目标并保存：${host}`, 2500, "info");
                        return;
                    }
                    if (action === "send-selected") {
                        void doSend(files.filter(f => selected.has(f.path)).map(f => f.path));
                        return;
                    }
                    if (action === "save-dir") {
                        if (saveDirBusy) return;
                        const saveDirBtn = actionEl as HTMLButtonElement;
                        const prevDir = plugin.config.lanTempReceiveDir;
                        const nextDir = dirInput.value.trim();
                        let saved = false;
                        saveDirBusy = true;
                        saveDirBtn.disabled = true;
                        void (async () => {
                            try {
                                plugin.config.lanTempReceiveDir = nextDir;
                                await saveConfig(plugin as any, plugin.config);
                                saved = true;
                                if (lanTransferDirSavePlan(disposed, "postSave", false, true).refreshUi) {
                                    receiveDirSeq++;
                                    const seq = receiveDirSeq;
                                    receiveDirResolvedKey = null;
                                    syncReceiveControls();
                                    let savedActual = "";
                                    try {
                                        savedActual = await resolveLanTempReceiveDirAsync(plugin as any);
                                    } catch { /* 保存已成功，路径解析失败仅退回通用成功提示 */ }
                                    const ui = lanTransferDirSavePlan(disposed, "postSave", false, seq === receiveDirSeq);
                                    if (!ui.applyUi) return;
                                    if (ui.showSuccess) showMessage(savedActual ? `接收目录已保存：${savedActual}` : "接收目录已保存", 3500, "info");
                                }
                            } catch (e) {
                                const plan = lanTransferDirSavePlan(disposed, saved ? "postSave" : "preSave", true);
                                if (plan.rollback) plugin.config.lanTempReceiveDir = prevDir;
                                if (plan.showWarning) showMessage(`接收目录已保存，但更新接收面板失败：${(e as Error)?.message || e}`, 5000, "error");
                                else if (plan.showError) showMessage(`保存接收目录失败：${(e as Error)?.message || e}`, 5000, "error");
                                if (plan.refreshUi) {
                                    try { syncReceiveControls(); } catch { /* 忽略 */ }
                                }
                            } finally {
                                if (!disposed) {
                                    saveDirBusy = false;
                                    saveDirBtn.disabled = false;
                                }
                            }
                        })();
                        return;
                    }
                    if (action === "copy-code") {
                        const gate = lanTransferCopyCodePlan(disposed, copyingCode, "ok");
                        if (!gate.proceed) {
                            if (gate.showInfo) showMessage("正在复制连接码，请稍候", 2000, "info");
                            return;
                        }
                        copyingCode = true;
                        void (async () => {
                            let outcome: "ok" | "fallback" | "empty" | "error" = "ok";
                            let code = "";
                            let errMsg = "";
                            try {
                                code = lanTempConnectionString(plugin) || "";
                                if (!code) {
                                    outcome = "empty";
                                } else {
                                    try {
                                        await navigator.clipboard.writeText(code);
                                        outcome = "ok";
                                    } catch {
                                        outcome = "fallback";
                                    }
                                }
                            } catch (e) {
                                outcome = "error";
                                errMsg = (e as Error)?.message || String(e);
                            } finally {
                                copyingCode = false;
                            }
                            const plan = lanTransferCopyCodePlan(disposed, false, outcome);
                            if (plan.showSuccess) showMessage("连接码已复制", 2500, "info");
                            else if (plan.showInfo) {
                                if (outcome === "empty") showMessage("请先开启「允许附近设备发送文件到本机」生成连接码", 3000, "info");
                                else if (outcome === "fallback") showMessage(`连接码：${code}`, 5000, "info");
                            }
                            if (plan.showError) showMessage(`复制连接码失败：${errMsg}`, 4000, "error");
                        })();
                        return;
                    }
                    if (action === "clear-transfers") {
                        clearFinishedLanTempTransfers();
                        renderTransfers(true);
                        return;
                    }
                }

                const rm = target.closest("[data-source-remove]") as HTMLElement | null;
                if (rm) {
                    const id = String(rm.dataset.sourceRemove || "");
                    if (!id || removingSourceIds.has(id)) return;
                    removingSourceIds.add(id);
                    void (async () => {
                        let removed = false;
                        let refreshed = false;
                        try {
                            removed = await removeLanTransferSource(plugin, state, id);
                            refreshed = true;
                            await scanAndRender(true);
                            const plan = lanTransferRemoveSourcePlan(disposed, "refresh", false, removed);
                            if (plan.showSuccess) showMessage("已移除来源", 2000, "info");
                        } catch (e) {
                            const plan = lanTransferRemoveSourcePlan(disposed, refreshed ? "refresh" : "remove", true, removed);
                            if (plan.showWarning) showMessage(`来源已移除，但刷新列表失败：${(e as Error)?.message || e}`, 4500, "error");
                            else if (plan.showError) showMessage(`移除来源失败：${(e as Error)?.message || e}`, 4500, "error");
                        } finally {
                            removingSourceIds.delete(id);
                        }
                    })();
                    return;
                }

                const sendOne = target.closest("[data-send-one]") as HTMLElement | null;
                if (sendOne) {
                    const p = String(sendOne.dataset.sendOne || "");
                    if (p) void doSend([p]);
                    return;
                }

                const acceptEl = target.closest("[data-tf-accept]") as HTMLElement | null;
                if (acceptEl) {
                    const id = String(acceptEl.dataset.tfAccept || "");
                    if (!id) return;
                    const gate = lanTransferAcceptPlan(disposed, acceptingIds.has(id), "ok");
                    if (!gate.proceed) {
                        if (gate.showInfo) showMessage("正在接收该传输，请稍候", 2000, "info");
                        return;
                    }
                    acceptingIds.add(id);
                    void (async () => {
                        let outcome: "ok" | "failed" | "error" = "ok";
                        let view: any = null;
                        let errMsg = "";
                        try {
                            view = await acceptLanTempTransferAsync(plugin as any, id);
                            if (view?.status === "failed") outcome = "failed";
                        } catch (e) {
                            outcome = "error";
                            errMsg = (e as Error)?.message || String(e);
                        } finally {
                            acceptingIds.delete(id);
                        }
                        const plan = lanTransferAcceptPlan(disposed, false, outcome);
                        if (plan.refreshUi) renderTransfers(true);
                        if (plan.showError) {
                            if (outcome === "failed") showMessage(view?.error || "创建接收目录失败", 5000, "error");
                            else showMessage(`接受传输失败：${errMsg}`, 5000, "error");
                        }
                    })();
                    return;
                }
                const destEl = target.closest("[data-tf-dest]") as HTMLElement | null;
                if (destEl) {
                    const id = String(destEl.dataset.tfDest || "");
                    const t = listLanTempTransfers().find(x => x.id === id);
                    const openPlan = lanTransferDestDialogPlan(disposed, "open", !!t && t.status === "pending");
                    if (!t || !openPlan.proceed || !openPlan.openDialog) return;
                    openLanTempDestinationDialog(plugin as any, t, () => {
                        const cb = lanTransferDestDialogPlan(disposed, "saved", false);
                        if (cb.proceed && cb.renderUi) renderTransfers(true);
                    });
                    return;
                }
                const rejectEl = target.closest("[data-tf-reject]") as HTMLElement | null;
                if (rejectEl) {
                    rejectLanTempTransfer(plugin as any, String(rejectEl.dataset.tfReject || ""));
                    renderTransfers(true);
                    return;
                }
                const cancelEl = target.closest("[data-tf-cancel]") as HTMLElement | null;
                if (cancelEl) {
                    cancelLanTempTransfer(plugin as any, String(cancelEl.dataset.tfCancel || ""));
                    renderTransfers(true);
                    return;
                }
                const openEl = target.closest("[data-tf-open]") as HTMLElement | null;
                if (openEl) {
                    const id = String(openEl.dataset.tfOpen || "");
                    const key = id || "(none)";
                    const gate = lanTransferOpenFolderPlan(disposed, openingFolderIds.has(key), "ok");
                    if (!gate.proceed) {
                        if (gate.showInfo) showMessage("正在打开接收目录，请稍候", 2000, "info");
                        return;
                    }
                    openingFolderIds.add(key);
                    void (async () => {
                        let outcome: "ok" | "failed" | "error" = "ok";
                        let errMsg = "";
                        try {
                            const t = listLanTempTransfers().find(x => x.id === id);
                            const result = await openLanTempReceiveFolderResult(t?.savedDir || undefined);
                            if (!result.ok) {
                                outcome = "failed";
                                errMsg = result.error || "未记录保存路径";
                            }
                        } catch (e) {
                            outcome = "error";
                            errMsg = (e as Error)?.message || String(e);
                        } finally {
                            openingFolderIds.delete(key);
                        }
                        const plan = lanTransferOpenFolderPlan(disposed, false, outcome);
                        if (plan.showError) showMessage(`无法打开接收目录：${errMsg}`, 3500, "error");
                    })();
                    return;
                }
            };

            const onChange = (e: Event): void => {
                const target = e.target as HTMLElement;
                if (target === peerSelect) {
                    const value = peerSelect.value;
                    if (value === "saved") return;
                    if (value.startsWith("peer:")) {
                        const peer = livePeerById(value.slice(5));
                        if (peer) {
                            persistConnection({
                                kind: "peer",
                                peerId: peer.deviceId,
                                name: peer.name || peer.address || "局域网设备",
                                baseUrl: peerBaseUrl(peer),
                                token: String(peer.tempToken),
                                updatedAt: Date.now(),
                            });
                            showMessage(`已保存发送目标：${state.connection?.name || "局域网设备"}`, 2200, "info");
                        }
                    }
                    return;
                }
                if (target === selectAllEl) {
                    const want = selectAllEl.checked;
                    selected.clear();
                    if (want) for (const f of files) selected.add(f.path);
                    renderFiles();
                    return;
                }
                const checkEl = target.closest("[data-file-check]") as HTMLInputElement | null;
                if (checkEl) {
                    const p = String(checkEl.dataset.fileCheck || "");
                    if (checkEl.checked) selected.add(p);
                    else selected.delete(p);
                    updateSelectedUi();
                    return;
                }
                if (target === recvEnabledEl) {
                    void (async () => {
                        const want = recvEnabledEl.checked;
                        let saved = false;
                        recvEnabledEl.disabled = true;
                        try {
                            if (!lanTempReceiveSupported()) throw new Error("临时文件接收需要思源桌面端或已启用共享存储的移动端");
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
                                const plan = lanTransferSettingSavePlan(disposed, "postSave", true);
                                if (plan.keepSaved) plugin.config.lanTempReceiveEnabled = want;
                                if (plan.showWarning) showMessage(`临时接收设置已保存，但刷新局域网状态失败：${(postSaveError as Error)?.message || postSaveError}`, 5000, "error");
                                return;
                            }
                            const plan = lanTransferSettingSavePlan(disposed, "postSave", false);
                            if (plan.applyUi) {
                                showMessage(want ? (isMobileFrontend() ? "已开启临时接收（通过已连接的电脑端转发）" : "已开启临时接收，正在局域网广播本机") : "已关闭临时接收", 2500, "info");
                            }
                        } catch (err) {
                            const plan = lanTransferSettingSavePlan(disposed, saved ? "postSave" : "preSave", true);
                            if (plan.rollback) plugin.config.lanTempReceiveEnabled = !want;
                            else if (plan.keepSaved) plugin.config.lanTempReceiveEnabled = want;
                            if (plan.showWarning) showMessage(`临时接收设置已保存，但刷新局域网状态失败：${(err as Error)?.message || err}`, 5000, "error");
                            else if (plan.showError) showMessage(`切换临时接收失败：${(err as Error)?.message || err}`, 5000, "error");
                        } finally {
                            if (lanTransferSettingSavePlan(disposed, "postSave", false).resetDisabled) {
                                recvEnabledEl.disabled = false;
                                syncReceiveControls();
                            }
                        }
                    })();
                    return;
                }
                if (target === autoAcceptEl) {
                    void (async () => {
                        const want = autoAcceptEl.checked;
                        const prevAuto = plugin.config.lanTempAutoAccept;
                        const prevFavorites = plugin.config.lanTempAutoAcceptFavoritesOnly;
                        let saved = false;
                        autoAcceptEl.disabled = true;
                        try {
                            const normalized = normalizeLanTempAutoAcceptSettings({
                                lanTempAutoAccept: want,
                                lanTempAutoAcceptFavoritesOnly: false,
                            });
                            plugin.config.lanTempAutoAccept = normalized.lanTempAutoAccept;
                            plugin.config.lanTempAutoAcceptFavoritesOnly = normalized.lanTempAutoAcceptFavoritesOnly;
                            await saveConfig(plugin as any, plugin.config);
                            saved = true;
                            const plan = lanTransferSettingSavePlan(disposed, "postSave", false);
                            if (plan.applyUi) {
                                syncReceiveControls();
                                showMessage(want ? "已开启自动接收（所有设备；已关闭仅自动接收收藏设备）" : "已关闭自动接收，新请求需手动确认", 2800, "info");
                            }
                        } catch (err) {
                            const plan = lanTransferSettingSavePlan(disposed, saved ? "postSave" : "preSave", true);
                            if (plan.rollback) {
                                plugin.config.lanTempAutoAccept = prevAuto;
                                plugin.config.lanTempAutoAcceptFavoritesOnly = prevFavorites;
                            } else if (plan.keepSaved) {
                                plugin.config.lanTempAutoAccept = want;
                                plugin.config.lanTempAutoAcceptFavoritesOnly = false;
                            }
                            if (plan.showWarning) showMessage(`自动接收设置已保存，但更新面板失败：${(err as Error)?.message || err}`, 5000, "error");
                            else if (plan.showError) showMessage(`保存自动接收设置失败：${(err as Error)?.message || err}`, 5000, "error");
                        } finally {
                            if (lanTransferSettingSavePlan(disposed, "postSave", false).resetDisabled) {
                                autoAcceptEl.disabled = false;
                                syncReceiveControls();
                            }
                        }
                    })();
                    return;
                }
                if (target === overwriteEl) {
                    void (async () => {
                        const want = overwriteEl.checked;
                        const prevOverwrite = plugin.config.lanTempOverwrite;
                        let saved = false;
                        overwriteEl.disabled = true;
                        try {
                            plugin.config.lanTempOverwrite = want;
                            await saveConfig(plugin as any, plugin.config);
                            saved = true;
                            const plan = lanTransferSettingSavePlan(disposed, "postSave", false);
                            if (plan.applyUi) {
                                syncReceiveControls();
                                showMessage(want ? "已开启同名覆盖：收到同名文件会直接覆盖已有文件" : "已关闭同名覆盖：同名文件自动改名为副本", 3000, "info");
                            }
                        } catch (err) {
                            const plan = lanTransferSettingSavePlan(disposed, saved ? "postSave" : "preSave", true);
                            if (plan.rollback) plugin.config.lanTempOverwrite = prevOverwrite;
                            else if (plan.keepSaved) plugin.config.lanTempOverwrite = want;
                            if (plan.showWarning) showMessage(`同名覆盖设置已保存，但更新面板失败：${(err as Error)?.message || err}`, 5000, "error");
                            else if (plan.showError) showMessage(`保存同名覆盖设置失败：${(err as Error)?.message || err}`, 5000, "error");
                        } finally {
                            if (lanTransferSettingSavePlan(disposed, "postSave", false).resetDisabled) {
                                overwriteEl.disabled = false;
                                syncReceiveControls();
                            }
                        }
                    })();
                }
            };

            const onTempChanged = (): void => {
                renderTransfers(true);
            };

            // 参考 LocalSend DropTarget：拖入文件/文件夹到侧栏面板任意位置即可作为发送来源加入清单。
            const dropOverlay = createLanDropOverlay();
            this._dropOverlay = dropOverlay;
            let dropDepth = 0;
            const showDockDropOverlay = (): void => {
                if (disposed) return;
                const rect = this.element.getBoundingClientRect();
                dropOverlay.show(rect, "松开鼠标，添加到发送清单", "支持一次拖入多个文件或文件夹（可混合拖入），作为局域网收发来源");
            };
            const hideDockDropOverlay = (): void => {
                dropDepth = 0;
                dropOverlay.hide();
            };
            const onDragEnter = (e: DragEvent): void => {
                if (!isLanFileDragData(e.dataTransfer)) return;
                e.preventDefault();
                e.stopPropagation();
                dropDepth++;
                showDockDropOverlay();
                try { if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; } catch { /* 忽略 */ }
            };
            const onDragOver = (e: DragEvent): void => {
                if (!isLanFileDragData(e.dataTransfer)) return;
                e.preventDefault();
                e.stopPropagation();
                try { if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; } catch { /* 忽略 */ }
                if (dropDepth > 0) showDockDropOverlay();
            };
            const onDragLeave = (e: DragEvent): void => {
                if (!isLanFileDragData(e.dataTransfer) || dropDepth <= 0) return;
                dropDepth--;
                if (dropDepth === 0) dropOverlay.hide();
            };
            const onDrop = (e: DragEvent): void => {
                if (!isLanFileDragData(e.dataTransfer)) return;
                e.preventDefault();
                e.stopPropagation();
                hideDockDropOverlay();
                if (disposed) return;
                const dropped = resolveLanDropFilePaths(e.dataTransfer);
                if (!dropped.paths.length) {
                    showMessage(dropped.skipped > 0
                        ? `未识别到本机文件路径（跳过 ${dropped.skipped} 项）；请改用「＋文件 / ＋文件夹」`
                        : "未识别到本机文件路径；请改用「＋文件 / ＋文件夹」", 3500, "error");
                    return;
                }
                void addPaths(dropped.paths, dropped.skipped);
            };
            this._dragHandlers = {enter: onDragEnter, over: onDragOver, leave: onDragLeave, drop: onDrop};
            this.element.addEventListener("dragenter", onDragEnter);
            this.element.addEventListener("dragover", onDragOver);
            this.element.addEventListener("dragleave", onDragLeave);
            this.element.addEventListener("drop", onDrop);

            this._clickHandler = onClick;
            this._changeHandler = onChange;
            this._tempHandler = onTempChanged;
            this._dispose = () => {
                disposed = true;
                try { scanController?.abort(); } catch { /* 忽略 */ }
                scanController = null;
            };
            this.element.addEventListener("click", onClick);
            this.element.addEventListener("change", onChange);
            window.addEventListener("syfe:lan-temp-changed", onTempChanged);

            // 初始渲染，然后异步加载持久化状态并开始周期扫描（2500ms）
            progressEl.style.display = "none";
            renderAll();
            void (async () => {
                state = await loadLanTransferState(plugin);
                if (!lanTransferHostLifecyclePlan(hostPresent(), "init-state").proceed) return;
                lastPeerSig = "";
                await scanAndRender(true);
                if (!lanTransferHostLifecyclePlan(hostPresent(), "init-after-scan").proceed) return;
                const desired = savedSelectionValue(peerOptions());
                if (desired && lanTransferHostLifecyclePlan(hostPresent(), "init-select").applyUi) peerSelect.value = desired;
            })();
            this._timer = window.setInterval(() => {
                if (disposed || !this.element?.isConnected) return;
                void scanAndRender(false);
                renderTransfers(false);
                renderPeers();
            }, 2500);
        },
        resize() {
            // 无需特殊处理
        },
        destroy(this: LanTransferDockInstance) {
            try { this._dispose?.(); } catch { /* 忽略 */ }
            this._dispose = undefined;
            if (this._toolbar) {
                this._toolbar.destroy();
                this._toolbar = undefined;
            }
            if (this._clickHandler) this.element.removeEventListener("click", this._clickHandler);
            if (this._changeHandler) this.element.removeEventListener("change", this._changeHandler);
            if (this._dragHandlers) {
                this.element.removeEventListener("dragenter", this._dragHandlers.enter);
                this.element.removeEventListener("dragover", this._dragHandlers.over);
                this.element.removeEventListener("dragleave", this._dragHandlers.leave);
                this.element.removeEventListener("drop", this._dragHandlers.drop);
            }
            if (this._dropOverlay) {
                this._dropOverlay.destroy();
                this._dropOverlay = undefined;
            }
            if (this._tempHandler) window.removeEventListener("syfe:lan-temp-changed", this._tempHandler);
            if (this._timer) clearInterval(this._timer);
            this._clickHandler = undefined;
            this._changeHandler = undefined;
            this._dragHandlers = undefined;
            this._tempHandler = undefined;
            this._timer = undefined;
        },
    };
}

/**
 * 0.6.705 自检：局域收发面板扫描取消按钮。
 * 用离屏 Dock 实例加载一个含大量文件的临时来源目录，点击「取消扫描」验证中止/暂停周期扫描，
 * 再点击工具栏刷新验证恢复扫描；移动端跳过真实文件系统部分，仅核对接口就绪。
 */
export async function lanTransferScanCancel0705ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail !== undefined ? {detail} : {})});
    };
    rec("scan_cancel_ui_api_ready", typeof createLanTransferDockConfig === "function");
    if (isMobileFrontend()) {
        return {skipped: true, reason: "移动端无 Node fs，跳过离屏面板真实文件扫描取消用例", checks, ok: checks.every(c => c.pass)};
    }
    const req = getNativeRequire();
    const fs: any = req ? req("fs") : null;
    const pathMod: any = req ? req("path") : null;
    const os: any = req ? req("os") : null;
    if (!fs || !pathMod || !os || typeof fs.promises?.mkdtemp !== "function" || typeof fs.promises?.rm !== "function") {
        return {skipped: true, reason: "缺少 Node fs/path/os，跳过离屏面板真实文件扫描取消用例", checks, ok: checks.every(c => c.pass)};
    }
    const sleep = (ms: number): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, ms));
    const waitFor = async (fn: () => boolean, timeoutMs = 4000): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            try { if (fn()) return true; } catch { /* 继续轮询 */ }
            await sleep(10);
        }
        try { return !!fn(); } catch { return false; }
    };
    let root = "";
    let ctx: any = null;
    let cfg: any = null;
    try {
        root = await fs.promises.mkdtemp(pathMod.join(os.tmpdir(), "syfe-scan-cancel-0705-"));
        const srcDir = pathMod.join(root, "src");
        await fs.promises.mkdir(srcDir, {recursive: true});
        // 扫描器每 200 项让出一次事件循环；4500 个文件（低于 5000 扫描上限）确保能稳定观察到进行中状态并点击取消
        const totalFiles = 4500;
        for (let i = 0; i < totalFiles; i++) {
            fs.writeFileSync(pathMod.join(srcDir, `f${String(i).padStart(5, "0")}.txt`), "x");
        }
        const plugin: any = {
            name: "siyuan-virtual-tree",
            config: {},
            async loadData(name: string): Promise<any> {
                if (name === "lan-transfer-watch.json") {
                    return {
                        sources: [{id: "src1", path: srcDir, addedAt: 1}],
                        sent: {},
                        seen: {},
                        changed: {},
                        connection: null,
                    };
                }
                return null;
            },
            async saveData(): Promise<any> {
                return {code: 0};
            },
        };
        const element = document.createElement("div");
        ctx = {element};
        cfg = createLanTransferDockConfig(plugin);
        cfg.init.call(ctx);
        const progressEl = element.querySelector("#syfe-lantransfer-progress") as HTMLElement | null;
        const cancelBtn = element.querySelector("#syfe-lantransfer-scan-cancel") as HTMLButtonElement | null;
        const refreshBtn = element.querySelector('[data-action="refresh"]') as HTMLElement | null;
        const fileEls = (): number => element.querySelectorAll(".syfe-lantransfer__file").length;
        const progressText = (): string => String(progressEl?.textContent || "");
        const cancelVisible = (): boolean => !!cancelBtn && cancelBtn.style.display !== "none";
        const started = await waitFor(() => cancelVisible() && /正在扫描发送来源/.test(progressText()), 5000);
        if (started && cancelBtn) cancelBtn.click();
        const canceled = await waitFor(() => /已取消扫描/.test(progressText()) && !cancelVisible(), 5000);
        rec("scan_cancel_button_aborts_and_pauses", started && canceled && /点击工具栏刷新可重新扫描/.test(progressText()) && fileEls() === 0, {
            started,
            canceled,
            progress: progressText(),
            files: fileEls(),
            cancelDisplay: cancelBtn?.style.display || "",
        });
        // 等超过一个 2500ms 周期，确认取消后不会自动重新开始扫描，也不会把未完整扫描结果写入清单
        await sleep(2900);
        const pausedText = progressText();
        rec("scan_cancel_pauses_periodic_scan", /已取消扫描/.test(pausedText) && !/正在扫描/.test(pausedText) && !cancelVisible() && fileEls() === 0, {
            progress: pausedText,
            files: fileEls(),
            cancelDisplay: cancelBtn?.style.display || "",
        });
        refreshBtn?.click();
        const resumed = await waitFor(() => /正在扫描发送来源/.test(progressText()) && cancelVisible(), 5000);
        rec("scan_cancel_refresh_resumes", resumed, {resumed, progress: progressText(), cancelDisplay: cancelBtn?.style.display || ""});
        if (resumed && cancelBtn) cancelBtn.click();
        await waitFor(() => /已取消扫描/.test(progressText()), 3000);
    } catch (e) {
        rec("scan_cancel_ui_runtime", false, String((e as Error)?.message || e));
    } finally {
        try { cfg?.destroy?.call(ctx); } catch { /* 忽略 */ }
        try { if (root) await fs.promises.rm(root, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}

/**
 * 0.6.706：离屏 Dock 验证侧栏「实际接收目录」改为异步解析与缓存：
 * 打开面板先显示「正在解析…」不阻塞界面，解析完成后展示 realpath（符号链接/联接点会还原目标），
 * 修改接收目录并刷新后重新异步解析并更新显示；移动端跳过真实目录用例，仅核对接口就绪。
 */
export async function lanTransferReceiveDirUi0706ForTest(): Promise<any> {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const rec = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail !== undefined ? {detail} : {})});
    };
    rec("receive_dir_async_api_ready", typeof createLanTransferDockConfig === "function" && typeof resolveLanTempReceiveDirAsync === "function");
    if (isMobileFrontend()) {
        return {skipped: true, skippedReason: "移动端无 Node fs，跳过离屏面板真实接收目录解析用例", reason: "移动端无 Node fs，跳过离屏面板真实接收目录解析用例", checks, ok: checks.every(c => c.pass)};
    }
    const req = getNativeRequire();
    const fs: any = req ? req("fs") : null;
    const pathMod: any = req ? req("path") : null;
    const os: any = req ? req("os") : null;
    if (!fs || !pathMod || !os || typeof fs.promises?.mkdtemp !== "function" || typeof fs.promises?.rm !== "function" || typeof fs.promises?.symlink !== "function") {
        return {skipped: true, skippedReason: "缺少 Node fs/path/os，跳过离屏面板真实接收目录解析用例", checks, ok: checks.every(c => c.pass)};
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
    let root = "";
    let ctx: any = null;
    let cfg: any = null;
    let observer: MutationObserver | null = null;
    try {
        root = await fs.promises.mkdtemp(pathMod.join(os.tmpdir(), "syfe-recv-dir-0706-"));
        const target1 = pathMod.join(root, "target-one");
        const target2 = pathMod.join(root, "target-two");
        const link1 = pathMod.join(root, "link-one");
        const link2 = pathMod.join(root, "link-two");
        await fs.promises.mkdir(target1, {recursive: true});
        await fs.promises.mkdir(target2, {recursive: true});
        await fs.promises.symlink(target1, link1, "junction");
        await fs.promises.symlink(target2, link2, "junction");
        const expected1 = await fs.promises.realpath(target1);
        const expected2 = await fs.promises.realpath(target2);
        const plugin: any = {
            name: "siyuan-virtual-tree",
            config: {lanTempReceiveDir: link1},
            async loadData(): Promise<any> {
                return null;
            },
            async saveData(): Promise<any> {
                return {code: 0};
            },
        };
        const element = document.createElement("div");
        ctx = {element};
        cfg = createLanTransferDockConfig(plugin);
        cfg.init.call(ctx);
        const dirInfoEl = element.querySelector("#syfe-lantransfer-dirinfo") as HTMLElement | null;
        const text = (): string => String(dirInfoEl?.textContent || "");
        rec("receive_dir_shows_pending_without_blocking", text() === "实际接收目录：正在解析…", {initialText: text(), link: link1});
        const resolved1 = await waitFor(() => text() === `实际接收目录：${expected1}`, 5000);
        rec("receive_dir_async_resolves_real_path", resolved1, {text: text(), expected: `实际接收目录：${expected1}`, link: link1});
        const seen: string[] = [];
        observer = new MutationObserver(() => {
            const current = text();
            if (seen[seen.length - 1] !== current) seen.push(current);
        });
        if (dirInfoEl) observer.observe(dirInfoEl, {childList: true, characterData: true, subtree: true});
        plugin.config.lanTempReceiveDir = link2;
        const refreshBtn = element.querySelector('[data-action="refresh"]') as HTMLElement | null;
        refreshBtn?.click();
        const resolved2 = await waitFor(() => text() === `实际接收目录：${expected2}`, 5000);
        const sawPending = seen.includes("实际接收目录：正在解析…");
        rec("receive_dir_change_re_resolves", !!refreshBtn && resolved2 && sawPending, {
            hasRefresh: !!refreshBtn,
            resolved2,
            sawPending,
            text: text(),
            expected: `实际接收目录：${expected2}`,
            seen,
        });
    } catch (e) {
        rec("receive_dir_ui_runtime", false, String((e as Error)?.message || e));
    } finally {
        try { observer?.disconnect(); } catch { /* 忽略 */ }
        try { cfg?.destroy?.call(ctx); } catch { /* 忽略 */ }
        try { if (root) await fs.promises.rm(root, {recursive: true, force: true}); } catch { /* 忽略 */ }
    }
    return {skipped: false, checks, ok: checks.every(c => c.pass)};
}