// 二维码配对/分享:把连接串或网页互传地址渲染成二维码,方便手机相机/扫码工具读取或直接打开。
// 故意不依赖第三方包:内置 MIT 的单文件 qrcode-generator。
// 0.6.537 参考 LocalSend QrDialog：网页互传二维码内嵌 `?pin=`，弹窗单独显示 PIN 与等待确认的共享下载请求数。
import {Dialog, showMessage} from "siyuan";
import qrcode from "../vendor/qrcode-generator";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {getLanTempDownloadShareSnapshot} from "../api/lan-sync-temp";
import {getLocalSendIdentity} from "../api/lan-sync-discovery";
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
    const dialog = new Dialog({
        title,
        width: "420px",
        height: pin || watchPending ? "620px" : "560px",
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
    q("#syfe-lanpair-copy").addEventListener("click", () => {
        void navigator.clipboard.writeText(text)
            .then(() => showMessage(options.copiedMessage, 2500, "info"))
            .catch(e => showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error"));
    });
    const pendingEl = q("[data-lan-qr-pending]");
    let pendingTimer = 0;
    const stopPendingTimer = (): void => {
        if (pendingTimer) {
            clearInterval(pendingTimer);
            pendingTimer = 0;
        }
    };
    const refreshPending = (): void => {
        if (!dialog.element?.isConnected || !pendingEl) {
            stopPendingTimer();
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
    if (watchPending) {
        refreshPending();
        pendingTimer = window.setInterval(refreshPending, 1000);
    }
    q("#syfe-lanpair-close").addEventListener("click", () => {
        stopPendingTimer();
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
    const dialog = new Dialog({
        title,
        width: "760px",
        height: pin || watchPending ? "500px" : "400px",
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
    const pendingEl = q("[data-lan-zoom-pending]");
    let pendingTimer = 0;
    const stopPendingTimer = (): void => {
        if (pendingTimer) {
            clearInterval(pendingTimer);
            pendingTimer = 0;
        }
    };
    const refreshPending = (): void => {
        if (!dialog.element?.isConnected || !pendingEl) {
            stopPendingTimer();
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
    if (watchPending) {
        refreshPending();
        pendingTimer = window.setInterval(refreshPending, 1000);
    }
    q("#syfe-lanzoom-copy").addEventListener("click", () => {
        void navigator.clipboard.writeText(text)
            .then(() => showMessage("地址已复制", 2200, "info"))
            .catch(e => showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error"));
    });
    q("#syfe-lanzoom-close").addEventListener("click", () => {
        stopPendingTimer();
        dialog.destroy();
    });
    return dialog;
}

/**
 * 独立设备身份验证弹窗（参考 LocalSend VerifyPage 与 33532c9f「在发送页/接收页直接提供验证按钮」）：
 * 发送页对已选第三方互传设备、接收页对 HTTPS 已验证的发送方直接展示联合指纹（16 个图标 / 128 位文本），
 * 不要求用户先打开设备发现记录；验证算法与设备发现记录内验证页保持一致。
 */
export function openLanFingerprintVerifyDialog(peerFingerprintRaw: string, peerName = "", plugin?: any): Dialog | null {
    const pl = plugin || (window as any)?.syfePlugin;
    if (!isLanCertificateFingerprint(peerFingerprintRaw)) {
        showMessage("该设备尚未提供可验证的 HTTPS 证书指纹", 3000, "error");
        return null;
    }
    const identity = getLocalSendIdentity(pl);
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
    const render = (): void => {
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
                .then(() => showMessage("已复制文本指纹", 2200, "info"))
                .catch(e => showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error"));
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