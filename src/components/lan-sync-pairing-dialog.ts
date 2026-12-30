// 二维码配对/分享:把连接串或网页互传地址渲染成二维码,方便手机相机/扫码工具读取或直接打开。
// 故意不依赖第三方包:内置 MIT 的单文件 qrcode-generator。
// 0.6.537 参考 LocalSend QrDialog：网页互传二维码内嵌 `?pin=`，弹窗单独显示 PIN 与等待确认的共享下载请求数。
import {Dialog, showMessage} from "siyuan";
import qrcode from "../vendor/qrcode-generator";
import jsQR from "../vendor/jsQR";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {getLanTempDownloadShareSnapshot} from "../api/lan-sync-temp";
import {
    formatLanHostForUrl,
    getLanDeviceBestChannel,
    getLanDeviceDiscoveryRecord,
    getLocalSendIdentityAsync,
    lanDeviceDisplayName,
    lanLocalDeviceId,
    listLanPeers,
    resolveLanPreferredBaseUrl,
} from "../api/lan-sync-discovery";
import {buildLanFingerprintVerification, isLanCertificateFingerprint} from "../api/lan-sync-verify";

function escAttr(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function svgFor(text: string): string {
    const qr = qrcode(0, "M");
    qr.addData(text, "Byte");
    qr.make();
    return qr.createSvgTag({cellSize: 5, margin: 16, scalable: true});
}

/** 把 `pin` 作为查询参数拼到分享地址上（保留原查询串与 # 片段；PIN 为空时原样返回）。 */
export function buildLanQrPayloadWithPin(rawText: string, rawPin?: string): string {
    const text = String(rawText || "").trim();
    const pin = String(rawPin ?? "").trim();
    if (!text || !pin) return text;
    const hashIndex = text.indexOf("#");
    const head = hashIndex >= 0 ? text.slice(0, hashIndex) : text;
    const hash = hashIndex >= 0 ? text.slice(hashIndex) : "";
    const sep = head.includes("?") ? "&" : "?";
    return `${head}${sep}pin=${encodeURIComponent(pin)}${hash}`;
}

interface LanQrDialogOptions {
    hint: string;
    copyLabel: string;
    copiedMessage: string;
    /** 非空时把 {conn,title} 写入 localStorage 供分离窗口重建（仅配对连接串需要） */
    persistKey?: string;
    className?: string;
}

export interface LanQrDialogExtraOptions {
    /** 网页互传接收 PIN：仅写入二维码数据与弹窗 PIN 行，不改变展示/复制的明文地址 */
    pin?: string;
    /** 共享下载进行中：扫码弹窗轮询显示等待本机确认的下载请求数（参考 LocalSend QrDialog） */
    watchPendingDownloads?: boolean;
}

export interface LanPairPendingPoll {
    start: () => void;
    stop: () => void;
    isActive: () => boolean;
}

/** 0.6.936：待确认下载请求轮询器；弹窗销毁时立即停止，停止后到达的旧 tick 不再刷新已销毁 DOM。 */
export function createLanPairPendingPoll(
    refresh: () => void,
    intervalMs = 1000,
    setTimer: (fn: () => void, ms: number) => number = (fn, ms) => window.setInterval(fn, ms),
    clearTimer: (id: number) => void = id => window.clearInterval(id),
): LanPairPendingPoll {
    let timer = 0;
    const tick = (): void => {
        if (!timer) return;
        refresh();
    };
    return {
        start(): void {
            if (timer) return;
            timer = setTimer(tick, Math.max(100, Number(intervalMs) || 1000));
            refresh();
        },
        stop(): void {
            if (!timer) return;
            const id = timer;
            timer = 0;
            clearTimer(id);
        },
        isActive(): boolean {
            return timer !== 0;
        },
    };
}

/** 0.6.936 自检：二维码/放大地址弹窗的待确认下载轮询器支持幂等启停，停止后旧 tick 不再刷新。 */
export function lanPairPendingPollLifecycle0936ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const checks: Array<{name: string; pass: boolean; detail?: any}> = [];
    const add = (name: string, pass: boolean, detail?: any): void => {
        checks.push({name, pass: !!pass, ...(detail === undefined ? {} : {detail})});
    };
    try {
        let nextId = 0;
        const timers = new Map<number, {fn: () => void; ms: number}>();
        const cleared: number[] = [];
        const setTimer = (fn: () => void, ms: number): number => {
            const id = ++nextId;
            timers.set(id, {fn, ms});
            return id;
        };
        const clearTimer = (id: number): void => {
            if (timers.delete(id)) cleared.push(id);
        };
        let refreshed = 0;
        const poll = createLanPairPendingPoll(() => { refreshed += 1; }, 1000, setTimer, clearTimer);
        add("initially_inactive", poll.isActive() === false && timers.size === 0 && refreshed === 0);
        poll.start();
        add("start_refreshes_immediately", refreshed === 1 && timers.size === 1 && poll.isActive() === true, {refreshed, size: timers.size});
        const firstId = [...timers.keys()][0];
        const first = firstId !== undefined ? timers.get(firstId) : undefined;
        add("start_registers_expected_interval", first?.ms === 1000 && typeof first?.fn === "function", {ms: first?.ms});
        poll.start();
        add("start_is_idempotent", refreshed === 1 && timers.size === 1 && [...timers.keys()][0] === firstId, {refreshed, size: timers.size});
        first?.fn();
        add("active_tick_refreshes", refreshed === 2, {refreshed});
        poll.stop();
        add("stop_clears_timer_and_resets", poll.isActive() === false && timers.size === 0 && cleared.includes(firstId), {cleared, size: timers.size});
        first?.fn();
        add("stale_tick_after_stop_is_ignored", refreshed === 2, {refreshed});
        poll.start();
        const secondId = [...timers.keys()][0];
        add("restart_creates_new_timer_after_stop", poll.isActive() === true && timers.size === 1 && secondId !== firstId && refreshed === 3, {refreshed, secondId});
        poll.stop();
    } catch (e: any) {
        add("unexpected_error", false, String(e?.stack || e));
    }
    return {ok: checks.every(c => c.pass), checks};
}

/** 0.6.952：二维码/放大/设备 ID/身份验证弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanPairPendingUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.952：二维码类弹窗复制结果仅在存活时提示；成功 info，失败 error。 */
export function lanPairCopyFeedbackAction(alive: boolean, success: boolean): {show: boolean; level: "info" | "error" | null} {
    if (alive !== true) return {show: false, level: null};
    return {show: true, level: success === true ? "info" : "error"};
}

/** 测试用：0.6.952 二维码/放大/设备 ID/身份验证弹窗生命周期与复制反馈门控（8 项）。 */
export function lanPairDialogLifecycle0952ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okInfo = lanPairCopyFeedbackAction(true, true);
    const okErr = lanPairCopyFeedbackAction(true, false);
    const closedInfo = lanPairCopyFeedbackAction(false, true);
    const closedErr = lanPairCopyFeedbackAction(false, false);
    const checks = [
        {name: "二维码弹窗存活且已连接时允许待确认刷新", pass: lanPairPendingUiApplies(true, true) === true},
        {name: "二维码弹窗关闭或脱离文档后待确认刷新跳过", pass: lanPairPendingUiApplies(false, true) === false && lanPairPendingUiApplies(true, false) === false && lanPairPendingUiApplies(false, false) === false},
        {name: "二维码弹窗存活时复制成功提示 info", pass: okInfo.show === true && okInfo.level === "info"},
        {name: "二维码弹窗关闭后复制成功提示静默", pass: closedInfo.show === false && closedInfo.level === null},
        {name: "二维码弹窗存活时复制失败提示 error", pass: okErr.show === true && okErr.level === "error"},
        {name: "二维码弹窗关闭后复制失败提示静默", pass: closedErr.show === false && closedErr.level === null},
        {name: "设备ID与身份验证弹窗存活时复制结果允许提示", pass: lanPairCopyFeedbackAction(true, true).show === true && lanPairCopyFeedbackAction(true, false).show === true},
        {name: "设备ID与身份验证弹窗关闭后复制结果静默", pass: lanPairCopyFeedbackAction(false, true).show === false && lanPairCopyFeedbackAction(false, false).show === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

function openQrDialog(rawText: string, title: string, options: LanQrDialogOptions, plugin?: any, extra?: LanQrDialogExtraOptions): Dialog | null {
    const text = String(rawText || "").trim();
    if (!text) {
        showMessage("二维码内容为空", 3000, "error");
        return null;
    }
    const pin = String(extra?.pin ?? "").trim();
    const watchPending = extra?.watchPendingDownloads === true;
    const qrData = buildLanQrPayloadWithPin(text, pin);
    const pl = plugin || (window as any)?.syfePlugin;
    let pendingPoll: LanPairPendingPoll | null = null;
    const dialog = new Dialog({
        title,
        width: "420px",
        height: pin || watchPending ? "620px" : "560px",
        destroyCallback: () => { pendingPoll?.stop(); },
        content: `<div class="b3-dialog__content syfe-lanpair${options.className ? ` ${options.className}` : ""}" data-lan-qr-dialog="1" data-lan-qr-payload="${escAttr(qrData)}" data-lan-qr-pin-present="${pin ? "1" : "0"}" data-lan-qr-watch-pending="${watchPending ? "1" : "0"}">
            <div class="syfe-lanpair__qr">${svgFor(qrData)}</div>
            <div class="syfe-lanpair__hint">${escAttr(options.hint)}</div>
            <textarea class="b3-text-field syfe-lanpair__text" readonly data-lan-qr-label="1">${escAttr(text)}</textarea>
            ${pin ? `<div class="syfe-lanpair__pin" data-lan-qr-pin="1"><span class="syfe-lanpair__pinkey" aria-hidden="true">⚿</span><span>密钥 PIN</span><b>${escAttr(pin)}</b></div>` : ""}
            <div class="syfe-lanpair__pending" data-lan-qr-pending="1" data-pending="0" style="display:none"></div>
            <div class="syfe-lanpair__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanpair-copy">${escAttr(options.copyLabel)}</button>
                <button class="b3-button b3-button--text" id="syfe-lanpair-close">关闭</button>
            </div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        pendingPoll?.stop();
        originalDestroy();
    };
    q("#syfe-lanpair-copy").addEventListener("click", () => {
        void navigator.clipboard.writeText(text)
            .then(() => {
                const action = lanPairCopyFeedbackAction(alive(), true);
                if (action.show) showMessage(options.copiedMessage, 2500, action.level || "info");
            })
            .catch(e => {
                const action = lanPairCopyFeedbackAction(alive(), false);
                if (action.show) showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, action.level || "error");
            });
    });
    const pendingEl = q("[data-lan-qr-pending]");
    const refreshPending = (): void => {
        if (!lanPairPendingUiApplies(alive(), !!dialog.element?.isConnected) || !pendingEl) {
            pendingPoll?.stop();
            return;
        }
        const snap = getLanTempDownloadShareSnapshot(pl);
        const pending = Math.max(0, Number(snap?.pendingDownloads) || 0);
        pendingEl.dataset.pending = String(pending);
        if (snap && pending > 0) {
            pendingEl.textContent = `有 ${pending} 个下载请求等待本机确认，请回到共享下载请求列表处理。`;
            pendingEl.style.display = "";
            pendingEl.classList.add("is-warn");
        } else {
            pendingEl.textContent = "";
            pendingEl.style.display = "none";
            pendingEl.classList.remove("is-warn");
        }
    };
    pendingPoll = createLanPairPendingPoll(refreshPending, 1000);
    if (watchPending) pendingPoll.start();
    q("#syfe-lanpair-close").addEventListener("click", () => {
        pendingPoll?.stop();
        dialog.destroy();
    });
    if (options.persistKey) {
        try {
            localStorage.setItem(options.persistKey, JSON.stringify({conn: text, title}));
        } catch {
            // 忽略存储异常，仅影响分离窗口重建时的配对串
        }
    } else {
        try {
            localStorage.setItem("syfe-lan-share-qr-last", JSON.stringify({
                text,
                title,
                hint: options.hint,
                copyLabel: options.copyLabel,
                copiedMessage: options.copiedMessage,
                pin,
                watchPendingDownloads: watchPending,
            }));
        } catch {
            // 忽略存储异常，仅影响分离窗口重建时的分享二维码
        }
    }
    return attachDialogHost(plugin || (window as any)?.syfePlugin, dialog, options.persistKey ? "lanPairing" : "lanShareQr", title);
}

export function openLanPairingDialog(connectionString: string, title = "局域网同步配对", plugin?: any): Dialog | null {
    return openQrDialog(connectionString, title, {
        hint: "用另一台设备的相机/扫码工具读取；也可以在任务表单里直接粘贴下面的连接串。",
        copyLabel: "复制连接串",
        copiedMessage: "连接串已复制",
        persistKey: "syfe-lan-pairing-last",
    }, plugin);
}

/** 通用二维码分享弹窗（网页互传地址等）；不复用配对连接串缓存，避免分离窗口重建时显示旧连接串。 */
export function openLanQrCodeDialog(text: string, title: string, hint: string, copyLabel = "复制地址", copiedMessage = "地址已复制", plugin?: any, extra?: LanQrDialogExtraOptions): Dialog | null {
    return openQrDialog(text, title, {
        hint,
        copyLabel,
        copiedMessage,
        className: "syfe-lanpair--share",
    }, plugin, extra);
}

export interface LanTextZoomExtraOptions {
    /** 接收 PIN：放大显示为单独一行，便于远距离查看 */
    pin?: string;
    /** 共享下载进行中：实时显示等待本机确认的下载请求数 */
    watchPendingDownloads?: boolean;
}

/** 网页地址放大显示（参考 LocalSend ZoomDialog）：大字号展示网页地址、PIN 与待确认下载请求数。 */
export function openLanTextZoomDialog(rawText: string, title = "放大显示", plugin?: any, extra?: LanTextZoomExtraOptions): Dialog | null {
    const text = String(rawText || "").trim();
    if (!text) {
        showMessage("网页地址为空", 3000, "error");
        return null;
    }
    const pin = String(extra?.pin ?? "").trim();
    const watchPending = extra?.watchPendingDownloads === true;
    const pl = plugin || (window as any)?.syfePlugin;
    let pendingPoll: LanPairPendingPoll | null = null;
    const dialog = new Dialog({
        title,
        width: "760px",
        height: pin || watchPending ? "500px" : "400px",
        destroyCallback: () => { pendingPoll?.stop(); },
        content: `<div class="b3-dialog__content syfe-lanzoom" data-lan-zoom-dialog="1" data-lan-zoom-text="${escAttr(text)}" data-lan-zoom-pin-present="${pin ? "1" : "0"}" data-lan-zoom-watch-pending="${watchPending ? "1" : "0"}">
            <div class="syfe-lanzoom__url" data-lan-zoom-url="1">${escAttr(text)}</div>
            ${pin ? `<div class="syfe-lanzoom__pin" data-lan-zoom-pin="1"><span class="syfe-lanzoom__pinkey" aria-hidden="true">⚿</span><span>${escAttr(pin)}</span></div>` : ""}
            <div class="syfe-lanzoom__pending" data-lan-zoom-pending="1" data-pending="0" style="display:none"></div>
            <div class="syfe-lanzoom__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanzoom-copy">复制地址</button>
                <button class="b3-button b3-button--text" id="syfe-lanzoom-close">关闭</button>
            </div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        pendingPoll?.stop();
        originalDestroy();
    };
    const pendingEl = q("[data-lan-zoom-pending]");
    const refreshPending = (): void => {
        if (!lanPairPendingUiApplies(alive(), !!dialog.element?.isConnected) || !pendingEl) {
            pendingPoll?.stop();
            return;
        }
        const snap = getLanTempDownloadShareSnapshot(pl);
        const pending = Math.max(0, Number(snap?.pendingDownloads) || 0);
        pendingEl.dataset.pending = String(pending);
        if (snap && pending > 0) {
            pendingEl.textContent = `有 ${pending} 个下载请求等待本机确认，请回到共享下载请求列表处理。`;
            pendingEl.style.display = "";
            pendingEl.classList.add("is-warn");
        } else {
            pendingEl.textContent = "";
            pendingEl.style.display = "none";
            pendingEl.classList.remove("is-warn");
        }
    };
    pendingPoll = createLanPairPendingPoll(refreshPending, 1000);
    if (watchPending) pendingPoll.start();
    q("#syfe-lanzoom-copy").addEventListener("click", () => {
        void navigator.clipboard.writeText(text)
            .then(() => {
                const action = lanPairCopyFeedbackAction(alive(), true);
                if (action.show) showMessage("地址已复制", 2200, action.level || "info");
            })
            .catch(e => {
                const action = lanPairCopyFeedbackAction(alive(), false);
                if (action.show) showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, action.level || "error");
            });
    });
    q("#syfe-lanzoom-close").addEventListener("click", () => {
        pendingPoll?.stop();
        dialog.destroy();
    });
    return dialog;
}

/**
 * 独立设备身份验证弹窗（参考 LocalSend VerifyPage 与 33532c9f「在发送页/接收页直接提供验证按钮」）：
 * 发送页对已选第三方互传设备、接收页对 HTTPS 已验证的发送方直接展示联合指纹（16 个图标 / 128 位文本），
 * 不要求用户先打开设备发现记录；验证算法与设备发现记录内验证页保持一致。
 */
export interface ParsedLanQrPayload {
    kind: "connection" | "http" | "device" | "invalid";
    raw: string;
    baseUrl: string;
    token?: string;
    pin?: string;
    peerName?: string;
    deviceId?: string;
    resolvedFrom?: string;
    rootId?: string;
}

/**
 * 在独立弹窗中展示设备 ID 二维码（参考 Syncthing Android DeviceIdDialogFragment）：支持复制设备 ID、显示当前设备徽标。
 */
export function openLanDeviceIdDialog(rawDeviceId: string, deviceName: string, isCurrent = false, plugin?: any): Dialog | null {
    const deviceId = String(rawDeviceId || "").trim();
    if (!deviceId) {
        showMessage("设备 ID 为空，无法生成二维码", 2500, "error");
        return null;
    }
    const name = String(deviceName || "").trim() || lanDeviceDisplayName(plugin);
    const payload = deviceId;
    let dlgRef: any = null;
    const dlg = new Dialog({
        title: `设备 ID · ${name}`,
        width: "520px",
        content: `<div class="b3-dialog__content syfe-lanpair__box" data-lan-deviceid-dialog="1" data-lan-deviceid="${escAttr(deviceId)}" data-lan-deviceid-name="${escAttr(name)}" data-lan-deviceid-current="${isCurrent ? "1" : "0"}">
            <div class="syfe-lanpair__title"><span class="syfe-lanpair__name">${escAttr(name)}</span>${isCurrent ? `<span class="syfe-lanpair__badge" data-lan-deviceid-current-badge="1">当前设备</span>` : ""}</div>
            <div class="syfe-lanpair__qr" data-lan-deviceid-qr="1">${svgFor(payload)}</div>
            <div class="syfe-lanpair__hint" data-lan-deviceid-hint="1">让另一台设备扫描此二维码识别设备 ID；可复制后粘贴到连接串、手动地址或收藏设备</div>
            <textarea class="b3-text-field syfe-lanpair__text" data-lan-deviceid-text="1" readonly rows="3" spellcheck="false">${escAttr(deviceId)}</textarea>
            <div class="syfe-lanpair__actions">
                <button class="b3-button b3-button--outline" data-lan-deviceid-copy="1">复制设备 ID</button>
                <button class="b3-button b3-button--text" data-lan-deviceid-close="1">关闭</button>
            </div>
        </div>`,
        destroyCallback: () => {
            attachDialogHost(plugin || (window as any)?.syfePlugin, dlgRef, "lanDeviceId", `设备 ID · ${name}`);
        },
    });
    dlgRef = dlg;
    let dlgClosed = false;
    const dlgAlive = (): boolean => !dlgClosed && !!dlg.element?.isConnected;
    const originalDlgDestroy = dlg.destroy.bind(dlg);
    dlg.destroy = () => {
        if (dlgClosed) return;
        dlgClosed = true;
        originalDlgDestroy();
    };
    const copyBtn = dlg.element.querySelector("[data-lan-deviceid-copy]");
    const closeBtn = dlg.element.querySelector("[data-lan-deviceid-close]");
    copyBtn?.addEventListener("click", () => {
        void (async () => {
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(deviceId);
                } else {
                    const ta = dlg.element.querySelector("[data-lan-deviceid-text]") as HTMLTextAreaElement;
                    ta?.focus();
                    ta?.select();
                    document.execCommand("copy");
                }
                const action = lanPairCopyFeedbackAction(dlgAlive(), true);
                if (action.show) showMessage("已复制设备 ID", 2000);
            } catch (e) {
                const action = lanPairCopyFeedbackAction(dlgAlive(), false);
                if (action.show) showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        })();
    });
    closeBtn?.addEventListener("click", () => dlg.destroy());
    return dlg;
}

export interface LanDeviceIdDialogSnapshot {
    deviceId: string;
    name: string;
    isCurrent: boolean;
    hasQr: boolean;
    hasCopyButton: boolean;
}

export function readLanDeviceIdDialogSnapshot(root?: ParentNode): LanDeviceIdDialogSnapshot | null {
    const scope: ParentNode | null = root || (typeof document !== "undefined" ? document : null);
    const el = scope?.querySelector?.("[data-lan-deviceid-dialog]") as HTMLElement | null;
    if (!el) return null;
    return {
        deviceId: el.dataset.lanDeviceid || "",
        name: el.dataset.lanDeviceidName || "",
        isCurrent: el.dataset.lanDeviceidCurrent === "1",
        hasQr: !!el.querySelector("[data-lan-deviceid-qr] svg"),
        hasCopyButton: !!el.querySelector("[data-lan-deviceid-copy]"),
    };
}

/** 用 jsQR 解码 RGBA ImageData；识别不出返回空字符串。 */
export function decodeLanQrFromImageData(imageData: ImageData): string {
    if (!imageData || !imageData.width || !imageData.height || !imageData.data) return "";
    try {
        const res = jsQR(imageData.data as any, imageData.width, imageData.height, {inversionAttempts: "attemptBoth"} as any) as any;
        return res && res.data ? String(res.data) : "";
    } catch {
        return "";
    }
}

function loadLanImageElement(blob: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img);
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error("图片加载失败"));
        };
        img.src = url;
    });
}

/** 从图片 Blob/File 解码二维码文本（自动缩放超大截图并重试一次）。 */
export async function decodeLanQrImageFile(file: Blob): Promise<string> {
    const img = await loadLanImageElement(file);
    const nw = img.naturalWidth || img.width;
    const nh = img.naturalHeight || img.height;
    if (!nw || !nh) throw new Error("图片尺寸无效");
    const maxSide = Math.max(nw, nh);
    const scale1 = Math.min(1, 2000 / maxSide);
    const scale2 = Math.max(scale1, Math.min(2, 1400 / maxSide));
    const scales = scale2 > scale1 + 0.01 ? [scale1, scale2] : [scale1];
    for (const scale of scales) {
        const w = Math.max(1, Math.round(nw * scale));
        const h = Math.max(1, Math.round(nh * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", {willReadFrequently: true});
        if (!ctx) continue;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img as any, 0, 0, w, h);
        const imageData = ctx.getImageData(0, 0, w, h);
        const text = decodeLanQrFromImageData(imageData);
        if (text) return text;
    }
    return "";
}

/** 选择本地二维码图片并解码；用户取消返回 null。 */
export function pickAndDecodeLanQrImage(): Promise<string | null> {
    return new Promise((resolve, reject) => {
        if (typeof document === "undefined") {
            reject(new Error("当前环境不支持选择图片"));
            return;
        }
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";
        input.style.position = "fixed";
        input.style.left = "-9999px";
        input.style.top = "-9999px";
        input.style.opacity = "0";
        document.body.appendChild(input);
        let settled = false;
        const cleanup = (): void => {
            try {
                input.remove();
            } catch {
                // 忽略
            }
        };
        const finish = (value: string | null): void => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(value);
        };
        const fail = (err: unknown): void => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };
        input.addEventListener("change", () => {
            const file = input.files && input.files[0];
            if (!file) {
                finish(null);
                return;
            }
            decodeLanQrImageFile(file).then(finish).catch(fail);
        });
        window.addEventListener("focus", () => {
            window.setTimeout(() => {
                if (!settled && (!input.files || !input.files.length)) finish(null);
            }, 1000);
        }, {once: true});
        input.click();
    });
}

/** 测试辅助：直接解码 dataURL 图片中的二维码。 */
export async function decodeLanQrImageDataUrl(dataUrl: string): Promise<string> {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return decodeLanQrImageFile(blob);
}

function normalizeLanQrBaseUrl(value: string): string {
    const text = String(value || "").trim();
    if (!text) return "";
    try {
        const u = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
        if (!u.hostname) return "";
        return `${u.protocol}//${u.host}`;
    } catch {
        return "";
    }
}

function parseLanQrUrlDetails(value: string): {baseUrl: string; token: string; pin: string; rootId: string} {
    const text = String(value || "").trim();
    if (!text) return {baseUrl: "", token: "", pin: "", rootId: ""};
    try {
        const u = new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`);
        if (!u.hostname) return {baseUrl: "", token: "", pin: "", rootId: ""};
        return {
            baseUrl: `${u.protocol}//${u.host}`,
            token: u.searchParams.get("token") || u.searchParams.get("tempToken") || "",
            pin: u.searchParams.get("pin") || "",
            rootId: u.searchParams.get("root") || "",
        };
    } catch {
        return {baseUrl: "", token: "", pin: "", rootId: ""};
    }
}

function findLanPeerByBaseUrl(baseUrl: string): any | null {
    if (!baseUrl) return null;
    const norm = normalizeLanQrBaseUrl(baseUrl).toLowerCase();
    if (!norm) return null;
    try {
        const peers = listLanPeers();
        for (const peer of peers) {
            if (!peer.address || !peer.port) continue;
            const scheme = peer.protocol === "localsend" && (peer.tls === true || !!peer.certFingerprint) ? "https" : "http";
            const peerBase = `${scheme}://${formatLanHostForUrl(peer.address)}:${peer.port}`.toLowerCase();
            if (peerBase === norm) return peer;
        }
    } catch {
        // 忽略
    }
    return null;
}

/**
 * 解析扫描得到的二维码文本（参考 Syncthing Android QRScannerActivity 与 LocalSend 二维码）：
 * 支持 syfe-lan://、syfe-temp://、http(s)://（含 token/pin/root）、裸 IP:端口 与裸设备 ID。
 */
export function parseLanScannedQrPayload(rawInput: string, plugin?: any): ParsedLanQrPayload | null {
    const raw = String(rawInput || "").trim();
    if (!raw || raw.length > 4096) return null;
    const schemeMatch = raw.match(/^(syfe-temp|syfe-lan):\/\/([^/\s]+)/i);
    if (schemeMatch) {
        const scheme = schemeMatch[1].toLowerCase();
        const asHttp = `http://${raw.replace(/^syfe-(?:temp|lan):\/\//i, "")}`;
        const details = parseLanQrUrlDetails(asHttp);
        if (!details.baseUrl) return null;
        const peer = findLanPeerByBaseUrl(details.baseUrl);
        return {
            kind: "connection",
            raw,
            baseUrl: details.baseUrl,
            token: details.token || (scheme === "syfe-lan" ? String(peer?.syncToken || "") : String(peer?.tempToken || "")),
            pin: details.pin,
            peerName: peer?.name,
            deviceId: peer?.deviceId,
            rootId: details.rootId || undefined,
        };
    }
    if (/^https?:\/\//i.test(raw)) {
        const details = parseLanQrUrlDetails(raw);
        if (!details.baseUrl) return null;
        const peer = findLanPeerByBaseUrl(details.baseUrl);
        if (!details.token && peer && peer.protocol !== "localsend" && peer.tempToken) {
            details.token = String(peer.tempToken);
        }
        return {
            kind: "http",
            raw,
            baseUrl: details.baseUrl,
            token: details.token || undefined,
            pin: details.pin || undefined,
            peerName: peer?.name,
            deviceId: peer?.deviceId,
            rootId: details.rootId || undefined,
        };
    }
    const hostPort = raw.match(/^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/);
    if (hostPort) {
        const host = hostPort[1] || hostPort[2] || "";
        const port = Number(hostPort[3]);
        if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return null;
        const baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
        const peer = findLanPeerByBaseUrl(baseUrl);
        return {
            kind: "http",
            raw: baseUrl,
            baseUrl,
            token: peer && peer.protocol !== "localsend" && peer.tempToken ? String(peer.tempToken) : undefined,
            peerName: peer?.name,
            deviceId: peer?.deviceId,
        };
    }
    if (/^[A-Za-z0-9][A-Za-z0-9._:-]{5,127}$/.test(raw) && /[0-9]/.test(raw)) {
        const deviceId = raw;
        let selfId = "";
        let selfName = "";
        try {
            selfId = String(lanLocalDeviceId() || "");
            selfName = String(lanDeviceDisplayName(plugin) || "");
        } catch {
            // 忽略
        }
        if (selfId && selfId.toLowerCase() === deviceId.toLowerCase()) {
            return {kind: "device", raw, baseUrl: "", peerName: selfName || "当前设备", deviceId, resolvedFrom: "self"};
        }
        try {
            const peers = listLanPeers();
            const peer = peers.find((item: any) => String(item.deviceId || "").toLowerCase() === deviceId.toLowerCase())
                || peers.find((item: any) => String(item.tempSenderId || "").toLowerCase() === deviceId.toLowerCase());
            if (peer) {
                const peerScheme = peer.protocol === "localsend" && (peer.tls === true || !!peer.certFingerprint) ? "https" : "http";
                const fallbackBase = peer.address && peer.port ? `${peerScheme}://${formatLanHostForUrl(peer.address)}:${peer.port}` : "";
                const resolved = resolveLanPreferredBaseUrl(deviceId, fallbackBase, String(peer.certFingerprint || ""));
                const baseUrl = resolved?.baseUrl || "";
                if (baseUrl) {
                    return {
                        kind: "device",
                        raw,
                        baseUrl,
                        token: peer.protocol === "localsend" ? undefined : String(peer.tempToken || "") || undefined,
                        pin: peer.tempPinRequired ? "*" : undefined,
                        peerName: peer.name,
                        deviceId: peer.deviceId || deviceId,
                        resolvedFrom: "peer",
                    };
                }
            }
        } catch {
            // 忽略
        }
        try {
            const rec = getLanDeviceDiscoveryRecord(deviceId);
            if (rec) {
                const best = getLanDeviceBestChannel(deviceId) || (rec.channels || [])[0];
                const fallback = best ? `${best.protocol}://${formatLanHostForUrl(best.host)}:${best.port}` : "";
                const resolved = resolveLanPreferredBaseUrl(deviceId, fallback, String(rec.fingerprint || ""));
                const baseUrl = resolved?.baseUrl || "";
                if (baseUrl) {
                    return {
                        kind: "device",
                        raw,
                        baseUrl,
                        peerName: String(rec.alias || ""),
                        deviceId,
                        resolvedFrom: "record",
                    };
                }
            }
        } catch {
            // 忽略
        }
        return {kind: "device", raw, baseUrl: "", deviceId, resolvedFrom: "unknown"};
    }
    return null;
}

export async function openLanFingerprintVerifyDialog(peerFingerprintRaw: string, peerName = "", plugin?: any): Promise<Dialog | null> {
    const pl = plugin || (window as any)?.syfePlugin;
    if (!isLanCertificateFingerprint(peerFingerprintRaw)) {
        showMessage("该设备尚未提供可验证的 HTTPS 证书指纹", 3000, "error");
        return null;
    }
    const identity = await getLocalSendIdentityAsync(pl);
    const myFp = identity?.fingerprint || "";
    if (!myFp) {
        showMessage("本机缺少 HTTPS 证书身份，无法验证设备身份", 3000, "error");
        return null;
    }
    const data = buildLanFingerprintVerification(myFp, peerFingerprintRaw);
    if (!data) {
        showMessage("无法生成联合指纹，请检查双方证书指纹", 3000, "error");
        return null;
    }
    const name = String(peerName || "").trim() || "局域网设备";
    let mode: "icons" | "text" = "icons";
    const dialog = new Dialog({
        title: "验证设备身份",
        width: "680px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-lanverify-wrap" data-lan-standalone-verify="1" data-lan-verify-peer="${escAttr(data.peerFingerprint)}">
            <section class="syfe-lanverify" data-lan-verify-view="1" data-verify-device="${escAttr(name)}" data-verify-mode="icons"></section>
        </div>`,
    });
    const host = dialog.element.querySelector(".syfe-lanverify") as HTMLElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };
    const render = (): void => {
        if (!lanPairPendingUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const iconsHtml = data.icons.map(icon => `<span class="syfe-lanverify__icon" data-verify-icon="${escAttr(icon.name)}" title="${escAttr(icon.name)}" aria-label="${escAttr(icon.name)}">${String.fromCodePoint(icon.cp)}</span>`).join("");
        const body = mode === "icons"
            ? `<div class="syfe-lanverify__grid" data-verify-grid="1">${iconsHtml}</div>`
            : `<textarea class="b3-text-field syfe-lanverify__combined" data-verify-combined="1" readonly>${escAttr(data.combined)}</textarea>`;
        host.dataset.verifyMode = mode;
        host.innerHTML = `<div class="syfe-lanverify__bar">
                <b class="syfe-lanverify__title">验证「${escAttr(name)}」的设备身份</b>
                <span class="fn__flex-1"></span>
                <div class="syfe-lanverify__segs" role="tablist">
                    <button class="b3-button b3-button--outline syfe-lanverify__mode${mode === "icons" ? " is-active" : ""}" data-verify-mode-btn="icons" role="tab" aria-selected="${mode === "icons" ? "true" : "false"}">图标</button>
                    <button class="b3-button b3-button--outline syfe-lanverify__mode${mode === "text" ? " is-active" : ""}" data-verify-mode-btn="text" role="tab" aria-selected="${mode === "text" ? "true" : "false"}">文本</button>
                </div>
            </div>
            <div class="syfe-lanverify__hint">把本机与对端证书指纹按字典序排序后拼接，再取 SHA-256 前 128 位映射图标（与兼容互传协议相同的字母表与算法）；文本模式直接展示 128 位拼接指纹。</div>
            <div class="syfe-lanverify__stage">
                ${body}
                <div class="syfe-lanverify__question">请确认另一台设备上显示的内容是否完全一致；两端一致才说明设备身份可信。</div>
                <div class="syfe-lanverify__meta">
                    <span>本机指纹 <code>${escAttr(data.myFingerprint)}</code></span>
                    <span>对端指纹 <code>${escAttr(data.peerFingerprint)}</code></span>
                    <span>图标摘要 <code>${escAttr(data.iconHex)}</code></span>
                </div>
                <div class="syfe-lanverify__actions">
                    <button class="b3-button b3-button--outline" data-verify-copy="1">复制文本指纹</button>
                    <span class="syfe-lanverify__muted">图标模式共 ${data.icons.length} 个图标</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text" data-verify-close="1">关闭</button>
                </div>
            </div>`;
    };
    host.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        const modeBtn = target.closest("[data-verify-mode-btn]") as HTMLElement | null;
        if (modeBtn) {
            const next = modeBtn.getAttribute("data-verify-mode-btn") === "text" ? "text" : "icons";
            if (next !== mode) {
                mode = next;
                render();
            }
            return;
        }
        if (target.closest("[data-verify-copy]")) {
            void navigator.clipboard.writeText(data.combined)
                .then(() => {
                    const action = lanPairCopyFeedbackAction(alive(), true);
                    if (action.show) showMessage("已复制文本指纹", 2200, action.level || "info");
                })
                .catch(e => {
                    const action = lanPairCopyFeedbackAction(alive(), false);
                    if (action.show) showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, action.level || "error");
                });
            return;
        }
        if (target.closest("[data-verify-close]")) dialog.destroy();
    });
    render();
    return dialog;
}

/** 测试/调试：读取当前最上层放大显示弹窗的文本、PIN、待确认提示与字号。 */
export function readLanZoomDialogSnapshot(): any {
    const list = Array.from(document.querySelectorAll("[data-lan-zoom-dialog]")) as HTMLElement[];
    const el = list[list.length - 1];
    if (!el) return null;
    const pendingEl = el.querySelector("[data-lan-zoom-pending]") as HTMLElement | null;
    const pinEl = el.querySelector("[data-lan-zoom-pin]") as HTMLElement | null;
    const urlEl = el.querySelector("[data-lan-zoom-url]") as HTMLElement | null;
    return {
        text: el.dataset.lanZoomText || "",
        displayedText: urlEl?.textContent || "",
        pin: pinEl ? String(pinEl.querySelector("span:last-child")?.textContent || "") : "",
        pinPresent: el.dataset.lanZoomPinPresent === "1",
        watchPending: el.dataset.lanZoomWatchPending === "1",
        pending: Number(pendingEl?.dataset.pending || 0),
        pendingVisible: !!pendingEl && pendingEl.style.display !== "none",
        pendingText: pendingEl?.textContent || "",
        fontSizePx: parseFloat(getComputedStyle(urlEl || el).fontSize || "0") || 0,
        dialogWidth: Math.round(el.getBoundingClientRect().width || 0),
    };
}

/** 测试/调试：读取当前最上层二维码弹窗的载荷、PIN 与待确认下载提示（不依赖思源内部结构）。 */
export function readLanQrDialogSnapshot(): any {
    const list = Array.from(document.querySelectorAll("[data-lan-qr-dialog]")) as HTMLElement[];
    const el = list[list.length - 1];
    if (!el) return null;
    const pendingEl = el.querySelector("[data-lan-qr-pending]") as HTMLElement | null;
    const pinEl = el.querySelector("[data-lan-qr-pin]") as HTMLElement | null;
    return {
        payload: el.dataset.lanQrPayload || "",
        label: (el.querySelector("[data-lan-qr-label]") as HTMLTextAreaElement | null)?.value || "",
        pin: pinEl ? String(pinEl.querySelector("b")?.textContent || "") : "",
        pinPresent: el.dataset.lanQrPinPresent === "1",
        watchPending: el.dataset.lanQrWatchPending === "1",
        pending: Number(pendingEl?.dataset.pending || 0),
        pendingVisible: !!pendingEl && pendingEl.style.display !== "none",
        pendingText: pendingEl?.textContent || "",
        hasSvg: !!el.querySelector("svg"),
        dialogWidth: Math.round(el.getBoundingClientRect().width || 0),
    };
}