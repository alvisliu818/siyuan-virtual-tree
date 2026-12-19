// MCP Apps 宿主渲染：沙箱 iframe + JSON-RPC over postMessage（对齐 MCP Apps host 协议）。
import {Dialog} from "siyuan";
import {
    callMcpToolRawDirect,
    listServerTools,
    prepareMcpAppHtml,
    readMcpResource,
    type McpAppResult,
    type McpAppUiResource,
    type McpApprovalHandler,
    type McpServerConfig,
} from "../utils/mcp-client";

export interface McpAppSource {
    server: McpServerConfig;
    serverName: string;
    toolName: string;
    uri: string;
    resource?: McpAppUiResource | null;
    toolResult?: McpAppResult;
}

export interface McpAppViewOptions {
    approvalHandler?: McpApprovalHandler;
    compact?: boolean;
}

function decodeResourceHtml(resource: McpAppUiResource): string {
    if (resource.text) return resource.text;
    if (resource.blob) {
        try {
            const binary = atob(resource.blob);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return new TextDecoder("utf-8").decode(bytes);
        } catch {
            return "<!doctype html><html><body><p>无法解码 MCP App 资源</p></body></html>";
        }
    }
    return "";
}

async function resolveResource(source: McpAppSource): Promise<{resource: McpAppUiResource; html: string}> {
    let resource = source.resource || null;
    if (!resource || (!resource.text && !resource.blob)) {
        resource = await readMcpResource(source.server, source.uri);
    }
    if (!resource) throw new Error("未找到 MCP App 的 ui:// 资源");
    const rawHtml = decodeResourceHtml(resource);
    if (!rawHtml) throw new Error("MCP App 资源为空");
    const html = await prepareMcpAppHtml(rawHtml, resource);
    return {resource, html};
}

/**
 * 给 iframe 挂上 MCP Apps JSON-RPC 桥：ui/initialize、tool-result 通知、tools/call、context/update。
 * 返回值用于惰性注销监听器。
 */
export function attachMcpAppBridge(iframe: HTMLIFrameElement, source: McpAppSource, options?: McpAppViewOptions): () => void {
    const messageHandler = (event: MessageEvent) => {
        if (!iframe.contentWindow || event.source !== iframe.contentWindow) return;
        const message: any = event.data;
        if (!message || message.jsonrpc !== "2.0") return;
        const send = (payload: any) => {
            try {
                iframe.contentWindow?.postMessage(payload, "*");
            } catch { /* iframe 可能已卸载 */ }
        };
        const sendResult = (id: any, result: any) => {
            if (id === undefined || id === null) return;
            send({jsonrpc: "2.0", id, result});
        };
        const sendError = (id: any, code: number, text: string) => {
            if (id === undefined || id === null) return;
            send({jsonrpc: "2.0", id, error: {code, message: text}});
        };
        const run = async () => {
            switch (message.method) {
                case "ui/initialize":
                    sendResult(message.id, {
                        protocolVersion: "2026-01-26",
                        hostInfo: {name: "siyuan-virtual-tree", version: "1.0.0"},
                        hostCapabilities: {serverTools: {}},
                        hostContext: {
                            theme: document.body.classList.contains("theme-dark") ? "dark" : "light",
                            platform: "desktop",
                            displayMode: "inline",
                        },
                    });
                    return;
                case "ui/notifications/initialized": {
                    const toolResult = source.toolResult || {content: []};
                    // 兼容旧版 MCP Apps：初始化完成后主动推送工具结果
                    send({jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolResult});
                    return;
                }
                case "tools/call": {
                    const params = message.params || {};
                    if (!params.name) {
                        sendError(message.id, -32602, "缺少工具名称");
                        return;
                    }
                    try {
                        const result = await callMcpToolRawDirect(source.server, String(params.name), params.arguments || {}, {
                            approvalHandler: options?.approvalHandler,
                        });
                        sendResult(message.id, result);
                    } catch (e: any) {
                        sendError(message.id, -32000, String(e?.message || e || "工具调用失败"));
                    }
                    return;
                }
                case "tools/list": {
                    const tools = await listServerTools(source.server);
                    sendResult(message.id, {tools});
                    return;
                }
                case "resources/read": {
                    const uri = message.params?.uri;
                    if (!uri) {
                        sendError(message.id, -32602, "缺少资源 URI");
                        return;
                    }
                    const resource = await readMcpResource(source.server, String(uri));
                    sendResult(message.id, {
                        contents: resource ? [{
                            uri: resource.uri,
                            mimeType: resource.mimeType,
                            text: resource.text,
                            blob: resource.blob,
                            _meta: resource._meta,
                        }] : [],
                    });
                    return;
                }
                case "ui/open-link": {
                    const url = String(message.params?.url || "");
                    if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
                    sendResult(message.id, {});
                    return;
                }
                case "ui/message":
                case "ui/update-model-context":
                case "context/update": {
                    sendResult(message.id, {success: true});
                    return;
                }
                case "ping":
                    sendResult(message.id, {});
                    return;
                default: {
                    if (message.id !== undefined && message.id !== null) {
                        sendError(message.id, -32601, `Method not found: ${message.method}`);
                    }
                }
            }
        };
        void run().catch((e: any) => sendError(message.id, -32603, String(e?.message || e || "内部错误")));
    };
    window.addEventListener("message", messageHandler);
    return () => window.removeEventListener("message", messageHandler);
}

/** 在宿主元素中渲染一个 MCP App（折叠卡片 + iframe）。失败时显示错误文字。 */
export async function renderMcpApp(host: HTMLElement, source: McpAppSource, options?: McpAppViewOptions): Promise<void> {
    host.innerHTML = "";
    host.classList.add("syfe-mcp-app");
    if (options?.compact) host.classList.add("syfe-mcp-app--compact");
    const head = document.createElement("div");
    head.className = "syfe-mcp-app__head";
    const title = document.createElement("span");
    title.className = "syfe-mcp-app__title";
    title.textContent = `🖥️ MCP App · ${source.serverName} / ${source.toolName}`;
    const actions = document.createElement("div");
    actions.className = "syfe-mcp-app__actions";
    const reloadBtn = document.createElement("button");
    reloadBtn.className = "b3-button b3-button--outline syfe-mcp-app__btn";
    reloadBtn.textContent = "↻";
    reloadBtn.title = "重新加载";
    const expandBtn = document.createElement("button");
    expandBtn.className = "b3-button b3-button--outline syfe-mcp-app__btn";
    expandBtn.textContent = "⛶";
    expandBtn.title = "全屏查看";
    actions.append(reloadBtn, expandBtn);
    head.append(title, actions);
    host.appendChild(head);

    const body = document.createElement("div");
    body.className = "syfe-mcp-app__body";
    host.appendChild(body);

    let dispose: (() => void) | null = null;
    const load = async () => {
        if (dispose) {
            dispose();
            dispose = null;
        }
        body.innerHTML = "";
        const loading = document.createElement("div");
        loading.className = "syfe-mcp-app__status";
        loading.textContent = "正在加载 MCP App…";
        body.appendChild(loading);
        try {
            const {html} = await resolveResource(source);
            body.innerHTML = "";
            const iframe = document.createElement("iframe");
            iframe.className = "syfe-mcp-app__iframe";
            iframe.setAttribute("sandbox", "allow-scripts allow-forms");
            iframe.setAttribute("title", `MCP App: ${source.serverName} / ${source.toolName}`);
            dispose = attachMcpAppBridge(iframe, source, options);
            iframe.srcdoc = html;
            body.appendChild(iframe);
        } catch (e: any) {
            body.innerHTML = "";
            const err = document.createElement("div");
            err.className = "syfe-mcp-app__error";
            err.textContent = `MCP App 加载失败：${String(e?.message || e || "未知错误")}`;
            body.appendChild(err);
        }
    };
    reloadBtn.addEventListener("click", () => void load());
    expandBtn.addEventListener("click", () => openMcpAppDialog(source, options));
    await load();
}

/** 全屏弹窗查看 MCP App（工作流运行与聊天折叠卡片共用）。 */
export function openMcpAppDialog(source: McpAppSource, options?: McpAppViewOptions): Dialog {
    const dialog = new Dialog({
        title: `MCP App · ${source.serverName} / ${source.toolName}`,
        content: `<div class="b3-dialog__content syfe-mcp-app-dialog"><div id="syfe-mcp-app-dialog-host" class="syfe-mcp-app syfe-mcp-app--dialog"></div></div>`,
        width: "860px",
        height: "760px",
    });
    const host = dialog.element.querySelector("#syfe-mcp-app-dialog-host") as HTMLElement | null;
    if (host) void renderMcpApp(host, source, options);
    return dialog;
}