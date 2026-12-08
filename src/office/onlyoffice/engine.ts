// OnlyOffice 编辑引擎：在 Office 页签里嵌入 Document Server 的编辑器。
import {readBinaryFile, writeBinaryFile} from "../../api/file";
import {OfficeEngine} from "../types";
import {OnlyOfficeLocalServer} from "./server";
import {getOnlyOfficeSettings, isOnlyOfficeReadOnly} from "./settings";
import {openOnlyOfficeSettingsDialog} from "../../components/onlyoffice-dialog";
import {openTab, openWindow, showMessage} from "siyuan";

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

    // 贴选区气泡放在思源顶层页面，而不是插件 iframe 里：
    // 插件 iframe 只有右侧一条，气泡必须能浮到正文上。选区坐标由插件
    // 通过 ONLYOFFICE 内部 selection bounds 换算后 postMessage 过来。
    const bubble = document.createElement("div");
    bubble.className = "syfe-oo-ann-bubble";
    bubble.style.display = "none";
    bubble.innerHTML = `
        <span class="syfe-oo-ann-swatches">
            ${["yellow", "green", "blue", "pink", "purple"].map((c) =>
                `<button type="button" class="syfe-oo-ann-sw syfe-oo-ann-sw-${c}${c === "yellow" ? " is-on" : ""}" data-color="${c}" title="${c}" aria-label="${c}"></button>`,
            ).join("")}
        </span>
        <button type="button" class="syfe-oo-ann-create">标注</button>
        <button type="button" class="syfe-oo-ann-close" title="关闭">×</button>`;
    root.appendChild(bubble);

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

    // 标注插件 iframe 与思源页面跨域；它通过 window.top.postMessage 请求打开
    // 思源里的「Office标注」文档，由这里统一转成思源页签。
    const pluginOrigin = new URL(server.annotationPluginBaseUrl).origin;
    let pluginPort: MessagePort | null = null;
    let bubbleQuote = "";
    let bubbleColor = "yellow";
    let bubbleBusy = false;
    let bubbleTimer = 0;
    let lastSelectionRect: {x: number; y: number; w: number; h: number} | null = null;

    const hideBubble = () => {
        bubble.style.display = "none";
        bubbleQuote = "";
        lastSelectionRect = null;
        bubbleBusy = false;
        window.clearTimeout(bubbleTimer);
    };

    const placeBubble = (rect: {x: number; y: number; w: number; h: number} | null) => {
        if (!rect || !bubbleQuote) {
            hideBubble();
            return;
        }
        lastSelectionRect = rect;
        bubble.style.display = "flex";
        const rootRect = root.getBoundingClientRect();
        const frameRect = frame.getBoundingClientRect();
        const bw = bubble.offsetWidth || 260;
        const bh = bubble.offsetHeight || 36;
        let left = frameRect.left - rootRect.left + rect.x + rect.w / 2 - bw / 2;
        let top = frameRect.top - rootRect.top + rect.y - bh - 8;
        if (top < 4) top = frameRect.top - rootRect.top + rect.y + rect.h + 8;
        left = Math.min(Math.max(4, left), Math.max(4, root.clientWidth - bw - 4));
        top = Math.min(Math.max(4, top), Math.max(4, root.clientHeight - bh - 4));
        bubble.style.left = `${Math.round(left)}px`;
        bubble.style.top = `${Math.round(top)}px`;
    };

    const setBubbleBusy = (busy: boolean) => {
        bubbleBusy = busy;
        const btn = bubble.querySelector(".syfe-oo-ann-create") as HTMLButtonElement | null;
        if (btn) {
            btn.disabled = busy;
            btn.textContent = busy ? "标注中…" : "标注";
        }
        if (busy) {
            window.clearTimeout(bubbleTimer);
            bubbleTimer = window.setTimeout(() => {
                if (bubbleBusy) setBubbleBusy(false);
            }, 12000);
        }
    };

    bubble.addEventListener("mousedown", (event) => {
        // 点气泡不能把 OnlyOffice 选区清掉（浏览器插件同样在 mousedown 处理）。
        event.preventDefault();
        event.stopPropagation();
    });
    bubble.addEventListener("click", (event) => {
        const target = event.target as HTMLElement | null;
        const sw = target?.closest("[data-color]") as HTMLElement | null;
        if (sw) {
            event.stopPropagation();
            bubbleColor = sw.dataset.color || "yellow";
            bubble.querySelectorAll(".syfe-oo-ann-sw").forEach((el) => {
                el.classList.toggle("is-on", el === sw);
            });
            return;
        }
        if (target?.closest(".syfe-oo-ann-close")) {
            event.stopPropagation();
            if (pluginPort) pluginPort.postMessage({type: "hide-bubble"});
            hideBubble();
            return;
        }
        if (target?.closest(".syfe-oo-ann-create")) {
            event.stopPropagation();
            if (bubbleBusy || !bubbleQuote) return;
            if (!pluginPort) {
                showMessage("标注通道还在连接，请稍后再点一次", 3000, "info");
                return;
            }
            setBubbleBusy(true);
            try {
                pluginPort.postMessage({
                    type: "create-annotation",
                    quote: bubbleQuote,
                    color: bubbleColor,
                });
            } catch (e) {
                setBubbleBusy(false);
                showMessage(`标注失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        }
    });

    const onResize = () => {
        if (bubble.style.display !== "none" && lastSelectionRect) placeBubble(lastSelectionRect);
    };
    window.addEventListener("resize", onResize);

    const onPluginMessage = (event: MessageEvent) => {
        const data = event.data;
        if (!data || data.source !== "syfe-onlyoffice-plugin") return;
        if (event.origin !== pluginOrigin) return;
        if (data.type === "connect" && event.ports?.[0]) {
            if (pluginPort) {
                try { pluginPort.close(); } catch { /* ignore */ }
            }
            pluginPort = event.ports[0];
            pluginPort.onmessage = (ev: MessageEvent) => {
                const msg = ev.data || {};
                if (msg.type === "annotation-created") {
                    setBubbleBusy(false);
                    hideBubble();
                    if (msg.ok) showMessage("已标注；点右侧卡片可写批注", 2500, "info");
                    else showMessage(msg.message || "标注已写入思源，正文高亮失败", 4000, "error");
                } else if (msg.type === "hide-bubble") {
                    hideBubble();
                }
            };
            try { pluginPort.postMessage({type: "connected"}); } catch { /* ignore */ }
            return;
        }
        if (data.type === "selection") {
            const rect = data.rect && Number(data.rect.w) > 0 ? data.rect : null;
            const quote = String(data.quote || "").trim();
            if (!quote || !rect) {
                hideBubble();
                return;
            }
            const sameQuote = quote === bubbleQuote;
            bubbleQuote = quote;
            if (!sameQuote) {
                bubbleColor = "yellow";
                bubble.querySelectorAll(".syfe-oo-ann-sw").forEach((el) => {
                    el.classList.toggle("is-on", el.classList.contains("syfe-oo-ann-sw-yellow"));
                });
                setBubbleBusy(false);
            }
            placeBubble(rect);
            return;
        }
        if (data.type === "open-annotation-note" && data.noteId) {
            try {
                openWindow({
                    doc: {id: String(data.noteId)},
                    width: 560,
                    height: 480,
                    alwaysOnTop: true,
                });
            } catch (e) {
                console.warn("[siyuan-virtual-tree] 打开 Office 批注块失败", e);
            }
            return;
        }
        if (data.type === "open-annotation-doc" && data.docId) {
            const app = (window as any).syfePlugin?.app;
            if (!app) return;
            void openTab({app, doc: {id: String(data.docId)}}).catch((e: any) => {
                console.warn("[siyuan-virtual-tree] 打开 Office 标注文档失败", e);
            });
        }
    };
    window.addEventListener("message", onPluginMessage);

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
            // 走 Document Server 的 command service。编辑器页里的
            // docEditor.serviceCommand("forcesave") 在嵌入模式下不生效，
            // 只发一个内部指令会丢掉未送达服务器的那部分变更。
            await server.forceSave();
        },
        dispose: () => {
            disposed = true;
            window.clearTimeout(timeout);
            window.clearTimeout(bubbleTimer);
            window.removeEventListener("message", onMessage);
            window.removeEventListener("message", onPluginMessage);
            window.removeEventListener("resize", onResize);
            if (pluginPort) {
                try { pluginPort.close(); } catch { /* ignore */ }
                pluginPort = null;
            }
            server.stop();
            try { frame.src = "about:blank"; } catch { /* ignore */ }
            root.remove();
        },
        resize: () => {
            // iframe 由 CSS 100% 自适应，无需额外处理
        },
        toolbarActions: [{
            label: "OnlyOffice 设置",
            onClick: () => {
                const plugin = (window as any).syfePlugin;
                if (plugin?.openSettingsPage) plugin.openSettingsPage("officeSettings");
                else openOnlyOfficeSettingsDialog(plugin);
            },
        }],
    };
}
