// 局域网同步「待确认访问」对话框：
// 列出未配对设备的访问申请与对端请求的未知共享目录，支持忽略/移除/取消忽略/清空待确认。
// 参考 Syncthing /rest/cluster/pending/devices、/rest/cluster/pending/folders。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    LAN_PENDING_ACCESS_EVENT,
    LAN_PENDING_ACCESS_KEY,
    LanIgnoredDevice,
    LanIgnoredFolder,
    LanPendingDevice,
    LanPendingFolder,
    clearLanPendingRequests,
    dismissLanPendingDevice,
    dismissLanPendingFolder,
    formatLanPendingAccessTime,
    ignoreLanPendingDevice,
    ignoreLanPendingFolder,
    restoreAllLanIgnoredPending,
    restoreLanIgnoredDevice,
    restoreLanIgnoredFolder,
    summarizeLanPendingAccess,
} from "../api/lan-sync-pending";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 0.6.629 参考 Syncthing 3993f62be：移除仅移出当前待确认列表，不加入忽略列表；对端再次访问/请求时会重新出现。
export const LAN_PENDING_DISMISS_HINT_DEVICE = "仅移出当前待确认列表，不加入忽略列表；该设备再次访问时会重新出现在待确认列表";
export const LAN_PENDING_DISMISS_HINT_FOLDER = "仅移出当前待确认列表，不加入忽略列表；该对端再次请求此共享目录时会重新出现在待确认列表";
export const LAN_PENDING_DISMISS_NOTICE_DEVICE = "已移出当前待确认列表（未加入忽略列表），该设备再次访问时会重新出现";
export const LAN_PENDING_DISMISS_NOTICE_FOLDER = "已移出当前待确认列表（未加入忽略列表），对端再次请求此共享目录时会重新出现";
export const LAN_PENDING_FOOTER_HINT = "待确认记录保留 7 天、最多 50 条；点「移除」只从当前列表移出，不加入忽略列表，对端再次访问时会重新出现在待确认列表；点「忽略」后后续访问不再生成记录，可随时取消忽略。";

export function lanPendingDismissHint(kind: "device" | "folder"): string {
    return kind === "folder" ? LAN_PENDING_DISMISS_HINT_FOLDER : LAN_PENDING_DISMISS_HINT_DEVICE;
}

/** 0.6.629 自检：待确认设备/共享目录「移除」提示、行内 title、成功提示与底部说明（参考 Syncthing 3993f62be）。 */
export function lanPendingDismissUi0629ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    const now = Date.now();
    const devRow = pendingDeviceRow({
        key: "dev:d-0629", deviceId: "d-0629", deviceName: "测试设备", address: "192.168.1.9",
        samplePath: "/api/lan-sync/ping", firstSeen: now - 1000, lastSeen: now, attempts: 2,
    });
    const folderRow = pendingFolderRow({
        key: "folder:d-0629:r-0629", rootId: "r-0629", deviceId: "d-0629", deviceKey: "dev:d-0629", deviceName: "测试设备",
        address: "192.168.1.9", samplePath: "/api/lan-sync/list", firstSeen: now - 1000, lastSeen: now, attempts: 2,
    });
    add("device_hint_explains_reappear",
        LAN_PENDING_DISMISS_HINT_DEVICE.includes("不加入忽略列表")
        && LAN_PENDING_DISMISS_HINT_DEVICE.includes("再次访问")
        && LAN_PENDING_DISMISS_HINT_DEVICE.includes("重新出现"),
        {hint: LAN_PENDING_DISMISS_HINT_DEVICE});
    add("folder_hint_explains_reappear",
        LAN_PENDING_DISMISS_HINT_FOLDER.includes("不加入忽略列表")
        && LAN_PENDING_DISMISS_HINT_FOLDER.includes("再次请求此共享目录")
        && LAN_PENDING_DISMISS_HINT_FOLDER.includes("重新出现"),
        {hint: LAN_PENDING_DISMISS_HINT_FOLDER});
    add("device_row_uses_hint",
        devRow.includes(`title="${LAN_PENDING_DISMISS_HINT_DEVICE}"`)
        && devRow.includes('aria-label="移除待确认设备（不忽略，再次访问会重新出现）"')
        && devRow.includes('data-pending-action="dismiss-device"')
        && devRow.includes('data-pending-action="ignore-device"'),
        {row: devRow.slice(0, 420)});
    add("folder_row_uses_hint",
        folderRow.includes(`title="${LAN_PENDING_DISMISS_HINT_FOLDER}"`)
        && folderRow.includes('aria-label="移除待确认共享目录（不忽略，再次请求会重新出现）"')
        && folderRow.includes('data-pending-action="dismiss-folder"')
        && folderRow.includes('data-pending-action="ignore-folder"'),
        {row: folderRow.slice(0, 420)});
    add("dismiss_notice_device_clear",
        LAN_PENDING_DISMISS_NOTICE_DEVICE.includes("未加入忽略列表")
        && LAN_PENDING_DISMISS_NOTICE_DEVICE.includes("再次访问时会重新出现"),
        {notice: LAN_PENDING_DISMISS_NOTICE_DEVICE});
    add("dismiss_notice_folder_clear",
        LAN_PENDING_DISMISS_NOTICE_FOLDER.includes("未加入忽略列表")
        && LAN_PENDING_DISMISS_NOTICE_FOLDER.includes("再次请求此共享目录时会重新出现"),
        {notice: LAN_PENDING_DISMISS_NOTICE_FOLDER});
    add("footer_distinguishes_remove_ignore",
        LAN_PENDING_FOOTER_HINT.includes("点「移除」只从当前列表移出，不加入忽略列表")
        && LAN_PENDING_FOOTER_HINT.includes("对端再次访问时会重新出现")
        && LAN_PENDING_FOOTER_HINT.includes("点「忽略」后后续访问不再生成记录"),
        {footer: LAN_PENDING_FOOTER_HINT});
    add("kind_helper_routes_hints",
        lanPendingDismissHint("device") === LAN_PENDING_DISMISS_HINT_DEVICE
        && lanPendingDismissHint("folder") === LAN_PENDING_DISMISS_HINT_FOLDER);
    return {ok: checks.every(c => c.pass), checks};
}

function deviceTitle(device: {deviceName: string; deviceId: string}): string {
    return device.deviceName || device.deviceId || "未知设备";
}

function folderTitle(folder: {deviceName: string; deviceId: string}): string {
    return folder.deviceName || folder.deviceId || "对端";
}

function pendingDeviceRow(device: LanPendingDevice): string {
    return `<tr class="syfe-lanhist__row" data-pending-device="${esc(device.key)}">
        <td title="${esc(deviceTitle(device))}">${esc(deviceTitle(device))}</td>
        <td title="${esc(device.deviceId || "—")}">${esc(device.deviceId || "—")}</td>
        <td title="${esc(device.address || "未知地址")}">${esc(device.address || "未知地址")}</td>
        <td>${device.attempts} 次</td>
        <td title="${esc(formatLanPendingAccessTime(device.lastSeen))}">${esc(formatLanPendingAccessTime(device.lastSeen))}</td>
        <td class="syfe-lanpending__ops">
            <button class="b3-button b3-button--text" data-pending-action="ignore-device" data-key="${esc(device.key)}" title="忽略后不再记录该设备的访问申请">忽略</button>
            <button class="b3-button b3-button--text" data-pending-action="dismiss-device" data-key="${esc(device.key)}" title="${esc(LAN_PENDING_DISMISS_HINT_DEVICE)}" aria-label="移除待确认设备（不忽略，再次访问会重新出现）">移除</button>
        </td>
    </tr>`;
}

function pendingFolderRow(folder: LanPendingFolder): string {
    return `<tr class="syfe-lanhist__row" data-pending-folder="${esc(folder.key)}">
        <td title="${esc(folder.rootId)}">${esc(folder.rootId)}</td>
        <td title="${esc(`${folderTitle(folder)}${folder.deviceId ? ` [${folder.deviceId}]` : ""}`)}">${esc(folderTitle(folder))}${folder.deviceId ? `<span class="syfe-lanpending__sub"> [${esc(folder.deviceId)}]</span>` : ""}</td>
        <td title="${esc(folder.address || "未知地址")}">${esc(folder.address || "未知地址")}</td>
        <td>${folder.attempts} 次</td>
        <td title="${esc(formatLanPendingAccessTime(folder.lastSeen))}">${esc(formatLanPendingAccessTime(folder.lastSeen))}</td>
        <td class="syfe-lanpending__ops">
            <button class="b3-button b3-button--text" data-pending-action="ignore-folder" data-key="${esc(folder.key)}" title="忽略后不再记录该对端请求此共享目录">忽略</button>
            <button class="b3-button b3-button--text" data-pending-action="dismiss-folder" data-key="${esc(folder.key)}" title="${esc(LAN_PENDING_DISMISS_HINT_FOLDER)}" aria-label="移除待确认共享目录（不忽略，再次请求会重新出现）">移除</button>
        </td>
    </tr>`;
}

function ignoredDeviceRow(device: LanIgnoredDevice): string {
    return `<tr class="syfe-lanhist__row syfe-lanpending__ignored" data-ignored-device="${esc(device.key)}">
        <td title="${esc(deviceTitle(device))}">${esc(deviceTitle(device))}</td>
        <td title="${esc(device.deviceId || "—")}">${esc(device.deviceId || "—")}</td>
        <td title="${esc(device.address || "—")}">${esc(device.address || "—")}</td>
        <td>${device.attempts} 次</td>
        <td title="${esc(formatLanPendingAccessTime(device.ignoredAt))}">${esc(formatLanPendingAccessTime(device.ignoredAt))}</td>
        <td class="syfe-lanpending__ops">
            <button class="b3-button b3-button--text" data-pending-action="restore-device" data-key="${esc(device.key)}" title="取消忽略后，该设备后续访问会重新进入待确认列表">取消忽略</button>
        </td>
    </tr>`;
}

function ignoredFolderRow(folder: LanIgnoredFolder): string {
    return `<tr class="syfe-lanhist__row syfe-lanpending__ignored" data-ignored-folder="${esc(folder.key)}">
        <td title="${esc(folder.rootId)}">${esc(folder.rootId)}</td>
        <td title="${esc(folderTitle(folder))}">${esc(folderTitle(folder))}${folder.deviceId ? `<span class="syfe-lanpending__sub"> [${esc(folder.deviceId)}]</span>` : ""}</td>
        <td title="${esc(folder.address || "—")}">${esc(folder.address || "—")}</td>
        <td>${folder.attempts} 次</td>
        <td title="${esc(formatLanPendingAccessTime(folder.ignoredAt))}">${esc(formatLanPendingAccessTime(folder.ignoredAt))}</td>
        <td class="syfe-lanpending__ops">
            <button class="b3-button b3-button--text" data-pending-action="restore-folder" data-key="${esc(folder.key)}" title="取消忽略后，该对端后续请求此共享目录会重新进入待确认列表">取消忽略</button>
        </td>
    </tr>`;
}

/** 0.6.960：待确认访问弹窗存活且已挂载时允许渲染与事件重绘。 */
/** 0.6.1003：待确认访问清空与全部取消忽略确认的执行计划；弹窗销毁后不修改持久数据、不写回界面也不提示。 */
export function lanPendingConfirmExecutionPlan(alive: boolean, action: "clear" | "restore-all"): {mutateData: boolean; applyUi: boolean; message: boolean} {
    const live = alive === true && (action === "clear" || action === "restore-all");
    return {mutateData: live, applyUi: live, message: live};
}

/** 测试用：0.6.1003 待确认访问清空与全部取消忽略确认在弹窗关闭后不执行数据修改（8 项）。 */
export function lanPendingConfirmExecution1003ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const clearLive = lanPendingConfirmExecutionPlan(true, "clear");
    const restoreLive = lanPendingConfirmExecutionPlan(true, "restore-all");
    const clearClosed = lanPendingConfirmExecutionPlan(false, "clear");
    const restoreClosed = lanPendingConfirmExecutionPlan(false, "restore-all");
    const legacyAlive = lanPendingConfirmUiAction(true, "x");
    const legacyClosed = lanPendingConfirmUiAction(false, "x");
    const checks = [
        {name: "待确认清空存活允许清空待确认数据", pass: clearLive.mutateData === true},
        {name: "待确认清空存活允许写回界面并提示", pass: clearLive.applyUi === true && clearLive.message === true},
        {name: "全部取消忽略存活允许恢复忽略数据", pass: restoreLive.mutateData === true},
        {name: "全部取消忽略存活允许写回界面并提示", pass: restoreLive.applyUi === true && restoreLive.message === true},
        {name: "待确认清空弹窗关闭后不执行清空数据", pass: clearClosed.mutateData === false && clearClosed.applyUi === false && clearClosed.message === false},
        {name: "全部取消忽略弹窗关闭后不恢复忽略数据", pass: restoreClosed.mutateData === false && restoreClosed.applyUi === false && restoreClosed.message === false},
        {name: "待确认确认执行计划与界面门控保持一致", pass: clearLive.applyUi === legacyAlive.applyUi && clearLive.message === (legacyAlive.message !== null) && clearClosed.applyUi === legacyClosed.applyUi && clearClosed.message === (legacyClosed.message !== null)},
        {name: "待确认弹窗关闭后两类确认均无数据副作用且静默", pass: clearClosed.mutateData === false && restoreClosed.mutateData === false && clearClosed.applyUi === false && restoreClosed.applyUi === false && clearClosed.message === false && restoreClosed.message === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function lanPendingUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.960：确认清空/全部取消忽略后，存活弹窗才写界面并提示，数据操作不受关闭影响。 */
export function lanPendingConfirmUiAction(alive: boolean, message: string): {applyUi: boolean; message: string | null} {
    const applyUi = alive === true;
    return {applyUi, message: applyUi ? message : null};
}

/** 0.6.960：待确认弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanPendingDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.960 待确认访问弹窗生命周期与确认回调门控（8 项）。 */
export function lanPendingDialogLifecycle0960ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okFeedback = lanPendingConfirmUiAction(true, "已清空待确认");
    const closedFeedback = lanPendingConfirmUiAction(false, "已清空待确认");
    const restoreOk = lanPendingConfirmUiAction(true, "已全部取消忽略");
    const restoreClosed = lanPendingConfirmUiAction(false, "已全部取消忽略");
    const firstDestroy = lanPendingDestroyAction(false);
    const secondDestroy = lanPendingDestroyAction(true);
    const checks = [
        {name: "待确认弹窗存活且挂载时允许渲染", pass: lanPendingUiApplies(true) === true},
        {name: "待确认弹窗关闭或卸载后渲染跳过", pass: lanPendingUiApplies(false) === false},
        {name: "待确认销毁清理只执行一次", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false},
        {name: "待确认重复销毁不再调用底层销毁", pass: secondDestroy.destroy === false && lanPendingDestroyAction(true).destroy === false},
        {name: "清空确认存活时保留界面写回与提示", pass: okFeedback.applyUi === true && okFeedback.message === "已清空待确认"},
        {name: "清空确认关闭后跳过界面写回与提示", pass: closedFeedback.applyUi === false && closedFeedback.message === null},
        {name: "全部取消忽略关闭后跳过界面写回与提示", pass: restoreClosed.applyUi === false && restoreClosed.message === null},
        {name: "全部取消忽略存活时保留界面写回与提示", pass: restoreOk.applyUi === true && restoreOk.message === "已全部取消忽略"},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSyncPendingDialog(plugin?: any): Dialog {
    const activePlugin = plugin || (window as any)?.syfePlugin;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const dialog = new Dialog({
        title: "局域网同步 · 待确认访问",
        width: "1080px",
        height: "720px",
        content: `<div class="syfe-lanhist syfe-lanpending">
            <div class="syfe-lanhist__summary" id="syfe-lanpending-summary">正在读取…</div>
            <div class="syfe-lanhist__scroll">
                <div class="syfe-lanpending__sec">
                    <div class="syfe-lanpending__head"><strong>待确认设备</strong><span class="syfe-lanhist__status" id="syfe-lanpending-devices-count"></span></div>
                    <table class="syfe-lanhist__table">
                        <thead><tr>
                            <th style="width:20%">设备</th>
                            <th style="width:18%">设备 ID</th>
                            <th style="width:17%">地址</th>
                            <th style="width:70px">次数</th>
                            <th style="width:150px">最近尝试</th>
                            <th style="width:118px">操作</th>
                        </tr></thead>
                        <tbody id="syfe-lanpending-devices-body"></tbody>
                    </table>
                </div>
                <div class="syfe-lanpending__sec">
                    <div class="syfe-lanpending__head"><strong>待确认共享目录</strong><span class="syfe-lanhist__status" id="syfe-lanpending-folders-count"></span></div>
                    <table class="syfe-lanhist__table">
                        <thead><tr>
                            <th style="width:24%">共享目录 ID</th>
                            <th style="width:22%">对端设备</th>
                            <th style="width:17%">地址</th>
                            <th style="width:70px">次数</th>
                            <th style="width:150px">最近尝试</th>
                            <th style="width:118px">操作</th>
                        </tr></thead>
                        <tbody id="syfe-lanpending-folders-body"></tbody>
                    </table>
                </div>
                <details class="syfe-lanpending__ignoredbox" id="syfe-lanpending-ignoredbox">
                    <summary id="syfe-lanpending-ignored-summary">已忽略（0 项）</summary>
                    <div class="syfe-lanpending__sec">
                        <div class="syfe-lanpending__head"><strong>已忽略设备</strong><span class="syfe-lanhist__status" id="syfe-lanpending-ignored-devices-count"></span></div>
                        <table class="syfe-lanhist__table">
                            <thead><tr>
                                <th style="width:20%">设备</th>
                                <th style="width:18%">设备 ID</th>
                                <th style="width:20%">地址</th>
                                <th style="width:70px">次数</th>
                                <th style="width:160px">忽略时间</th>
                                <th style="width:100px">操作</th>
                            </tr></thead>
                            <tbody id="syfe-lanpending-ignored-devices-body"></tbody>
                        </table>
                    </div>
                    <div class="syfe-lanpending__sec">
                        <div class="syfe-lanpending__head"><strong>已忽略共享目录</strong><span class="syfe-lanhist__status" id="syfe-lanpending-ignored-folders-count"></span></div>
                        <table class="syfe-lanhist__table">
                            <thead><tr>
                                <th style="width:24%">共享目录 ID</th>
                                <th style="width:24%">对端设备</th>
                                <th style="width:20%">地址</th>
                                <th style="width:70px">次数</th>
                                <th style="width:160px">忽略时间</th>
                                <th style="width:100px">操作</th>
                            </tr></thead>
                            <tbody id="syfe-lanpending-ignored-folders-body"></tbody>
                        </table>
                    </div>
                </details>
            </div>
            <div class="syfe-lanhist__footer">
                <span class="syfe-lanhist__status" id="syfe-lanpending-footer-hint">${esc(LAN_PENDING_FOOTER_HINT)}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lanpending-refresh">刷新</button>
                <button class="b3-button b3-button--outline" id="syfe-lanpending-restore-all" title="清空已忽略设备与已忽略共享目录，后续访问会重新进入待确认列表（参考安卓端「Undo ignoring devices and folders」）" disabled>全部取消忽略</button>
                <button class="b3-button b3-button--text" id="syfe-lanpending-clear">清空待确认</button>
                <button class="b3-button b3-button--cancel" id="syfe-lanpending-close">关闭</button>
            </div>
        </div>`,
    });

    const q = (sel: string): HTMLElement => dialog.element.querySelector(sel) as HTMLElement;
    const summaryEl = q("#syfe-lanpending-summary");
    const devicesBody = q("#syfe-lanpending-devices-body");
    const foldersBody = q("#syfe-lanpending-folders-body");
    const ignoredDevicesBody = q("#syfe-lanpending-ignored-devices-body");
    const ignoredFoldersBody = q("#syfe-lanpending-ignored-folders-body");
    const devicesCount = q("#syfe-lanpending-devices-count");
    const foldersCount = q("#syfe-lanpending-folders-count");
    const ignoredDevicesCount = q("#syfe-lanpending-ignored-devices-count");
    const ignoredFoldersCount = q("#syfe-lanpending-ignored-folders-count");
    const ignoredSummary = q("#syfe-lanpending-ignored-summary");
    const restoreAllBtn = q("#syfe-lanpending-restore-all") as HTMLButtonElement;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;

    const render = (): void => {
        if (!lanPendingUiApplies(alive())) return;
        const snap = summarizeLanPendingAccess();
        const ignoredTotal = snap.ignoredDevices + snap.ignoredFolders;
        summaryEl.innerHTML = `<span>待确认设备 ${snap.pendingDevices} 台</span>
            <span>待确认共享目录 ${snap.pendingFolders} 个</span>
            <span>已忽略 ${ignoredTotal} 项</span>
            <span class="syfe-lanhist__status">参考 /rest/cluster/pending/devices 与 /rest/cluster/pending/folders</span>`;
        devicesCount.textContent = `${snap.pendingDevices} 台`;
        foldersCount.textContent = `${snap.pendingFolders} 个`;
        ignoredDevicesCount.textContent = `${snap.ignoredDevices} 台`;
        ignoredFoldersCount.textContent = `${snap.ignoredFolders} 个`;
        ignoredSummary.textContent = `已忽略（${ignoredTotal} 项）`;
        restoreAllBtn.disabled = ignoredTotal <= 0;
        restoreAllBtn.title = ignoredTotal > 0
            ? `取消忽略全部 ${snap.ignoredDevices} 台设备与 ${snap.ignoredFolders} 个共享目录（参考安卓端「Undo ignoring devices and folders」）`
            : "当前没有已忽略的设备或共享目录";
        devicesBody.innerHTML = snap.devices.length
            ? snap.devices.map(pendingDeviceRow).join("")
            : `<tr><td colspan="6" class="syfe-lanpending__empty">暂无待确认设备。未配对设备携带设备身份访问本机同步服务时会出现在这里。</td></tr>`;
        foldersBody.innerHTML = snap.folders.length
            ? snap.folders.map(pendingFolderRow).join("")
            : `<tr><td colspan="6" class="syfe-lanpending__empty">暂无待确认共享目录。已配对设备请求本机不存在的共享根时会出现在这里。</td></tr>`;
        ignoredDevicesBody.innerHTML = snap.ignoredDeviceList.length
            ? snap.ignoredDeviceList.map(ignoredDeviceRow).join("")
            : `<tr><td colspan="6" class="syfe-lanpending__empty">暂无已忽略设备。</td></tr>`;
        ignoredFoldersBody.innerHTML = snap.ignoredFolderList.length
            ? snap.ignoredFolderList.map(ignoredFolderRow).join("")
            : `<tr><td colspan="6" class="syfe-lanpending__empty">暂无已忽略共享目录。</td></tr>`;
    };

    const scheduleRender = (): void => {
        if (!lanPendingUiApplies(alive())) return;
        if (renderTimer) return;
        renderTimer = setTimeout(() => {
            renderTimer = null;
            if (!lanPendingUiApplies(alive())) return;
            render();
        }, 80);
    };

    const onStorage = (e: StorageEvent): void => {
        if (e.key && e.key !== LAN_PENDING_ACCESS_KEY) return;
        scheduleRender();
    };

    const onClick = (e: MouseEvent): void => {
        if (!lanPendingUiApplies(alive())) return;
        const btn = (e.target as HTMLElement | null)?.closest?.("[data-pending-action]") as HTMLElement | null;
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const action = btn.dataset.pendingAction || "";
        const key = btn.dataset.key || "";
        if (!action || !key) return;
        let changed = false;
        if (action === "ignore-device") {
            changed = ignoreLanPendingDevice(key);
            if (changed) showMessage("已忽略该设备，后续访问不再进入待确认列表", 2400, "info");
        } else if (action === "dismiss-device") {
            changed = dismissLanPendingDevice(key);
            if (changed) showMessage(LAN_PENDING_DISMISS_NOTICE_DEVICE, 2800, "info");
        } else if (action === "ignore-folder") {
            changed = ignoreLanPendingFolder(key);
            if (changed) showMessage("已忽略该共享目录，后续请求不再进入待确认列表", 2400, "info");
        } else if (action === "dismiss-folder") {
            changed = dismissLanPendingFolder(key);
            if (changed) showMessage(LAN_PENDING_DISMISS_NOTICE_FOLDER, 2800, "info");
        } else if (action === "restore-device") {
            changed = restoreLanIgnoredDevice(key);
            if (changed) showMessage("已取消忽略该设备，后续访问会重新进入待确认列表", 2400, "info");
        } else if (action === "restore-folder") {
            changed = restoreLanIgnoredFolder(key);
            if (changed) showMessage("已取消忽略该共享目录", 2200, "info");
        }
        if (changed) render();
    };

    window.addEventListener(LAN_PENDING_ACCESS_EVENT, scheduleRender);
    window.addEventListener("storage", onStorage);
    dialog.element.addEventListener("click", onClick);
    q("#syfe-lanpending-refresh").addEventListener("click", () => {
        render();
        const snap = summarizeLanPendingAccess();
        showMessage(`待确认设备 ${snap.pendingDevices} 台，待确认共享目录 ${snap.pendingFolders} 个`, 2000, "info");
    });
    q("#syfe-lanpending-clear").addEventListener("click", () => {
        const snap = summarizeLanPendingAccess();
        if (!snap.totalPending) {
            showMessage("当前没有待确认项", 1800, "info");
            return;
        }
        confirm("清空待确认", "清空所有待确认设备与待确认共享目录？（不会修改已忽略列表；对端再次访问时会重新进入待确认列表）", () => {
            const execution = lanPendingConfirmExecutionPlan(alive(), "clear");
            if (!execution.mutateData) return;
            const removed = clearLanPendingRequests();
            const feedback = lanPendingConfirmUiAction(alive(), `已清空待确认：设备 ${removed.devices} 台、共享目录 ${removed.folders} 个`);
            if (execution.applyUi && feedback.applyUi) render();
            if (execution.message && feedback.message) showMessage(feedback.message, 2400, "info");
        }, () => {});
    });
    restoreAllBtn.addEventListener("click", () => {
        const snap = summarizeLanPendingAccess();
        const ignoredTotal = snap.ignoredDevices + snap.ignoredFolders;
        if (!ignoredTotal) {
            showMessage("当前没有已忽略的设备或共享目录", 1800, "info");
            return;
        }
        confirm("全部取消忽略", `取消忽略全部 ${snap.ignoredDevices} 台设备与 ${snap.ignoredFolders} 个共享目录？之后这些设备与目录的访问会重新进入待确认列表。`, () => {
            const execution = lanPendingConfirmExecutionPlan(alive(), "restore-all");
            if (!execution.mutateData) return;
            const restored = restoreAllLanIgnoredPending();
            const feedback = lanPendingConfirmUiAction(alive(), `已全部取消忽略：设备 ${restored.devices} 台、共享目录 ${restored.folders} 个`);
            if (execution.applyUi && feedback.applyUi) render();
            if (execution.message && feedback.message) showMessage(feedback.message, 2600, "info");
        }, () => {});
    });
    q("#syfe-lanpending-close").addEventListener("click", () => dialog.destroy());

    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanPendingDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        window.removeEventListener(LAN_PENDING_ACCESS_EVENT, scheduleRender);
        window.removeEventListener("storage", onStorage);
        dialog.element.removeEventListener("click", onClick);
        if (renderTimer) {
            clearTimeout(renderTimer);
            renderTimer = null;
        }
        if (action.destroy) originalDestroy();
    };

    render();
    return attachDialogHost(activePlugin, dialog, "lanPendingAccess", "待确认访问");
}