// OnlyOffice 编辑引擎：在 Office 页签里嵌入 Document Server 的编辑器。
import {readBinaryFile, writeBinaryFile} from "../../api/file";
import {OfficeEngine} from "../types";
import {OnlyOfficeLocalServer} from "./server";
import {getOnlyOfficeSettings, isOnlyOfficeReadOnly} from "./settings";
import {openOnlyOfficeSettingsDialog} from "../../components/onlyoffice-dialog";
import {showMessage} from "siyuan";

function onlyOfficeErrorText(message: unknown): string {
    const text = String(message || "").trim();
    if (/security token|token is not correctly formed|安全令牌|令牌.*格式/i.test(text)) {
        return "OnlyOffice JWT 校验失败：插件里的 JWT 密钥必须与 Document Server 容器启动参数 JWT_SECRET 完全一致；只有容器用 JWT_ENABLED=false 启动时才留空。修改后重开 Office 页签。";
    }
    if (/download failed|下载失败/i.test(text)) {
        return "OnlyOffice 无法下载文档：请检查“回调主机”是否能被容器访问（Docker Desktop 用 host.docker.internal，Linux 用宿主机局域网 IP），以及本机防火墙是否放行插件端口。";
    }
    return text || "OnlyOffice 加载失败";
}

export async function createOnlyOfficeEngine(path: string, onDirty: (dirty: boolean) => void): Promise<OfficeEngine> {
    const settings = getOnlyOfficeSettings();
    if (!settings.enabled) throw new Error("OnlyOffice 未启用");
    if (!settings.serverUrl) throw new Error("OnlyOffice 服务器地址未配置");
    const bytes = await readBinaryFile(path);
    const root = document.createElement("div");
    root.className = "syfe-onlyoffice";
    const frame = document.createElement("iframe");
    frame.className = "syfe-onlyoffice__frame";
    frame.title = "OnlyOffice";
    const status = document.createElement("div");
    status.className = "syfe-onlyoffice__status";
    status.textContent = "正在启动 OnlyOffice…";
    root.appendChild(frame);
    root.appendChild(status);

    let dirty = false;
    let ready = false;
    let disposed = false;
    let errorText = "";
    let dirtyCb = onDirty;
    const setDirty = (v: boolean) => {
        dirty = v;
        try { dirtyCb(v); } catch { /* ignore */ }
    };
    const setStatus = (text: string, isError = false) => {
        status.textContent = text;
        status.style.display = text ? "" : "none";
        status.classList.toggle("syfe-onlyoffice__status--error", isError);
        if (isError) errorText = text;
    };

    const server = new OnlyOfficeLocalServer({
        path,
        bytes,
        settings,
        onSaved: async (data) => {
            await writeBinaryFile(path, data);
            setDirty(false);
            showMessage("OnlyOffice 已保存", 1500, "info");
        },
        onDirtyChange: (v) => {
            if (!disposed) setDirty(v);
        },
        onError: (message) => {
            if (!disposed) setStatus(message || "OnlyOffice 出错", true);
        },
    });
    await server.start();
    if (disposed) {
        server.stop();
        throw new Error("OnlyOffice 已关闭");
    }
    frame.src = server.editorUrl;

    const onMessage = (event: MessageEvent) => {
        const data = event.data;
        if (!data || data.source !== "syfe-onlyoffice") return;
        const type = data.type;
        if (type === "ready" || type === "created") {
            ready = true;
            setStatus("");
        } else if (type === "dirty") {
            setDirty(!!data.data?.dirty);
        } else if (type === "error") {
            ready = false;
            setStatus(onlyOfficeErrorText(data.data?.message), true);
        } else if (type === "request-close") {
            // 编辑器内部请求关闭时不由本引擎处理；交给思源页签的关闭流程
        }
    };
    window.addEventListener("message", onMessage);

    const timeout = window.setTimeout(() => {
        if (!ready && !disposed) {
            setStatus("OnlyOffice 加载超时。请确认 Document Server 已启动、服务器地址与 JWT 密钥正确。", true);
        }
    }, 26000);

    return {
        root,
        editable: !isOnlyOfficeReadOnly(path),
        isDirty: () => dirty,
        onDirtyChange: (cb) => {
            // Office 页签只注册一次；保留原回调并叠加
            dirtyCb = cb;
        },
        save: async () => {
            if (!ready) throw new Error(errorText || "OnlyOffice 尚未就绪");
            if (isOnlyOfficeReadOnly(path)) return;
            frame.contentWindow?.postMessage({source: "syfe-onlyoffice-parent", action: "forcesave"}, "*");
        },
        dispose: () => {
            disposed = true;
            window.clearTimeout(timeout);
            window.removeEventListener("message", onMessage);
            server.stop();
            try { frame.src = "about:blank"; } catch { /* ignore */ }
            root.remove();
        },
        resize: () => {
            // iframe 由 CSS 100% 自适应，无需额外处理
        },
        toolbarActions: [{
            label: "OnlyOffice 设置",
            onClick: () => openOnlyOfficeSettingsDialog((window as any).syfePlugin),
        }],
    };
}
