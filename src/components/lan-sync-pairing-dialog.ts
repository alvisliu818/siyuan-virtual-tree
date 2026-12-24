// 二维码配对:把连接串渲染成二维码,方便手机相机/扫码工具读取后粘贴到任务表单。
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

export function openLanPairingDialog(connectionString: string, title = "局域网同步配对", plugin?: any): Dialog | null {
    const text = String(connectionString || "").trim();
    if (!text) {
        showMessage("连接串为空:请先设置端口与令牌", 3000, "error");
        return null;
    }
    const dialog = new Dialog({
        title,
        width: "420px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-lanpair">
            <div class="syfe-lanpair__qr">${svgFor(text)}</div>
            <div class="syfe-lanpair__hint">用另一台设备的相机/扫码工具读取；也可以在任务表单里直接粘贴下面的连接串。</div>
            <textarea class="b3-text-field syfe-lanpair__text" readonly>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</textarea>
            <div class="syfe-lanpair__actions">
                <button class="b3-button b3-button--outline" id="syfe-lanpair-copy">复制连接串</button>
                <button class="b3-button b3-button--text" id="syfe-lanpair-close">关闭</button>
            </div>
        </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    q("#syfe-lanpair-copy").addEventListener("click", () => {
        void navigator.clipboard.writeText(text)
            .then(() => showMessage("连接串已复制", 2500, "info"))
            .catch(e => showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error"));
    });
    q("#syfe-lanpair-close").addEventListener("click", () => dialog.destroy());
    try {
        localStorage.setItem("syfe-lan-pairing-last", JSON.stringify({conn: text, title}));
    } catch {
        // 忽略存储异常，仅影响分离窗口重建时的配对串
    }
    return attachDialogHost(plugin || (window as any)?.syfePlugin, dialog, "lanPairing", title);
}
