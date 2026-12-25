// 二维码配对/分享:把连接串或网页互传地址渲染成二维码,方便手机相机/扫码工具读取或直接打开。
// 故意不依赖第三方包:内置 MIT 的单文件 qrcode-generator。
import {Dialog, showMessage} from "siyuan";
import qrcode from "../vendor/qrcode-generator";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function svgFor(text: string): string {
    const qr = qrcode(0, "M");
    qr.addData(text, "Byte");
    qr.make();
    return qr.createSvgTag({cellSize: 5, margin: 16, scalable: true});
}

interface LanQrDialogOptions {
    hint: string;
    copyLabel: string;
    copiedMessage: string;
    /** 非空时把 {conn,title} 写入 localStorage 供分离窗口重建（仅配对连接串需要） */
    persistKey?: string;
    className?: string;
}

function openQrDialog(rawText: string, title: string, options: LanQrDialogOptions, plugin?: any): Dialog | null {
    const text = String(rawText || "").trim();
    if (!text) {
        showMessage("二维码内容为空", 3000, "error");
        return null;
    }
    const dialog = new Dialog({
        title,
        width: "420px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-lanpair${options.className ? ` ${options.className}` : ""}" data-lan-qr-dialog="1">
            <div class="syfe-lanpair__qr">${svgFor(text)}</div>
            <div class="syfe-lanpair__hint">${options.hint.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</div>
            <textarea class="b3-text-field syfe-lanpair__text" readonly>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</textarea>
            <div class="syfe-lanpair__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanpair-copy">${options.copyLabel.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</button>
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
    q("#syfe-lanpair-close").addEventListener("click", () => dialog.destroy());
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
export function openLanQrCodeDialog(text: string, title: string, hint: string, copyLabel = "复制地址", copiedMessage = "地址已复制", plugin?: any): Dialog | null {
    return openQrDialog(text, title, {
        hint,
        copyLabel,
        copiedMessage,
        className: "syfe-lanpair--share",
    }, plugin);
}