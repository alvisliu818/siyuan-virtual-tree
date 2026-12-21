// OnlyOffice 本地文件/回调服务。
//
// 一次打开一个文档就起一个临时 HTTP 服务：
//   /file      给 Document Server 下载原始文件
//   /callback  接收 Document Server 的保存回调，下载新文件后交给引擎写回
//   /editor    给页签里的 iframe 加载的极简宿主页
//
// 服务只绑定 0.0.0.0 且所有业务 URL 带随机 token：Docker 容器需要能访问
// 宿主机的这个临时端口；token 防止局域网内其他人读到文档。
import {getNativeRequire} from "../../utils/native-require";
import {requestBuffer} from "./http";
import {signOnlyOfficeToken, verifyOnlyOfficeToken} from "./jwt";
import {isOnlyOfficeReadOnly, type OnlyOfficeSettings} from "./settings";
import {basename} from "../../utils/path";
import {
    createOfficeAnnotation,
    deleteOfficeAnnotation,
    loadOfficeAnnotations,
    newAnnotationId,
    updateOfficeAnnotation,
    type AnnColor,
    type OfficeAnnotation,
} from "../annotation-store";
import annotationPluginHtml from "./annotation-plugin/index.html";
import annotationPluginJs from "./annotation-plugin/plugin.js";
import annotationPluginCss from "./annotation-plugin/plugin.css.txt";
import annotationPluginIcon from "./annotation-plugin/icon.svg";

/** 自定义右侧标注栏插件的固定 GUID；改这里要同步改 plugin.js 里的兜底值。 */
const ANNOTATION_PLUGIN_GUID = "asc.{6F1D7A64-6C1E-4E2B-9A7D-3C8B5E0F2A11}";
const ANNOTATION_PLUGIN_PATH = "/oo-plugin/";

interface ServerOptions {
    path: string;
    bytes: ArrayBuffer;
    settings: OnlyOfficeSettings;
    onSaved: (data: ArrayBuffer) => Promise<void>;
    onDirtyChange: (dirty: boolean) => void;
    onError: (message: string) => void;
}

function contentType(path: string): string {
    const ext = (path.split(".").pop() || "").toLowerCase();
    switch (ext) {
        case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
        case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
        case "pdf": return "application/pdf";
        default: return "application/octet-stream";
    }
}

function documentType(path: string): string {
    const ext = (path.split(".").pop() || "").toLowerCase();
    if (ext === "xlsx") return "cell";
    if (ext === "pptx") return "slide";
    if (ext === "pdf") return "pdf";
    return "word";
}

function randomToken(): string {
    const req = getNativeRequire();
    if (req) {
        try {
            return req("crypto").randomBytes(24).toString("hex");
        } catch {
            // 回退
        }
    }
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function hashPath(path: string): string {
    let h = 2166136261;
    for (let i = 0; i < path.length; i++) {
        h ^= path.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
}

function jsonForScript(obj: unknown): string {
    return JSON.stringify(obj).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function annotationColor(value: unknown): AnnColor {
    const color = String(value || "");
    return color === "green" || color === "blue" || color === "pink" || color === "purple" ? color : "yellow";
}

function annotationDto(ann: OfficeAnnotation): Record<string, unknown> {
    return {
        id: ann.id,
        quote: String(ann.quote || "").trim(),
        note: String(ann.note || "").trim(),
        color: ann.color,
        createdAt: ann.createdAt,
        updatedAt: ann.updatedAt,
        start: ann.start ?? null,
        docId: ann.docId || "",
        noteId: ann.noteId || "",
        anchorBlockId: ann.anchorBlockId || "",
    };
}

/** 极简宿主页：加载 OnlyOffice DocsAPI，创建编辑器，并把事件 postMessage 给思源页签。 */
function editorHtml(apiScriptUrl: string, config: Record<string, unknown>): string {
    const cfg = jsonForScript({apiScriptUrl, config});
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>OnlyOffice</title>
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#f3f3f3}
  #placeholder{width:100%;height:100%}
  #err{display:none;padding:24px;font:14px/1.6 system-ui,sans-serif;color:#b3261e;white-space:pre-wrap}
  .loading{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:14px system-ui;color:#666}
</style>
</head>
<body>
<div id="placeholder"></div>
<div class="loading" id="loading">正在连接 OnlyOffice…</div>
<div id="err"></div>
<script type="application/json" id="cfg">${cfg}</script>
<script>
(function(){
  var cfg = JSON.parse(document.getElementById('cfg').textContent);
  var placeholder = document.getElementById('placeholder');
  var loading = document.getElementById('loading');
  var err = document.getElementById('err');
  function send(type, data) {
    try { parent.postMessage({source:'syfe-onlyoffice', type:type, data:data || {}}, '*'); } catch (e) {}
  }
  function fail(message) {
    if (loading) loading.style.display = 'none';
    if (err) { err.style.display = 'block'; err.textContent = String(message || 'OnlyOffice 加载失败'); }
    send('error', {message:String(message || '')});
  }
  window.addEventListener('error', function(e){ fail(e.message || '脚本错误'); });
  window.addEventListener('unhandledrejection', function(e){ fail(e.reason && e.reason.message || e.reason || 'Promise 错误'); });
  window.addEventListener('message', function(e){
    var d = e && e.data;
    if (!d || d.source !== 'syfe-onlyoffice-parent') return;
    if (d.action === 'forcesave') {
      try { if (window.docEditor && window.docEditor.serviceCommand) window.docEditor.serviceCommand('forcesave'); } catch (err) { fail(err.message); }
    }
  });
  var script = document.createElement('script');
  script.src = cfg.apiScriptUrl;
  script.onload = function(){
    try {
      if (!window.DocsAPI || !window.DocsAPI.DocEditor) throw new Error('DocsAPI 未就绪');
      var c = cfg.config;
      c.events = c.events || {};
      var events = {
        onAppReady: function(){ send('ready', {}); },
        onDocumentStateChange: function(e){ send('dirty', {dirty: !!(e && e.data)}); },
        onDocumentContentChanged: function(){ send('dirty', {dirty: true}); },
        onError: function(e){ var d = e && e.data || {}; fail((d.code || '') + ' ' + (d.description || d.message || 'OnlyOffice 错误')); },
        onWarning: function(e){ console.warn('OnlyOffice warning', e); },
        onRequestClose: function(){ send('request-close', {}); }
      };
      Object.assign(c.events, events);
      c.editorConfig = c.editorConfig || {};
      c.editorConfig.events = Object.assign({}, c.editorConfig.events || {}, events);
      window.docEditor = new window.DocsAPI.DocEditor('placeholder', c);
      if (loading) loading.style.display = 'none';
      send('created', {});
    } catch (e) { fail(e && e.message ? e.message : e); }
  };
  script.onerror = function(){ fail('无法加载 OnlyOffice API：' + cfg.apiScriptUrl); };
  document.head.appendChild(script);
  setTimeout(function(){ if (!window.docEditor) fail('OnlyOffice 加载超时，请检查 Document Server 是否启动、地址与 JWT 是否正确'); }, 25000);
})();
</script>
</body>
</html>`;
}

export class OnlyOfficeLocalServer {
    private server: any = null;
    private port = 0;
    private readonly token = randomToken();
    private readonly opts: ServerOptions;
    private readonly documentKey: string;

    constructor(opts: ServerOptions) {
        this.opts = opts;
        this.documentKey = `syfe_${hashPath(opts.path)}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    }

    get editorUrl(): string {
        return `http://127.0.0.1:${this.port}/editor?token=${encodeURIComponent(this.token)}`;
    }

    get fileUrl(): string {
        const host = (this.opts.settings.localAddress || "host.docker.internal").trim();
        return `http://${host}:${this.port}/file?token=${encodeURIComponent(this.token)}`;
    }

    get callbackUrl(): string {
        const host = (this.opts.settings.localAddress || "host.docker.internal").trim();
        return `http://${host}:${this.port}/callback?token=${encodeURIComponent(this.token)}`;
    }

    /** 插件静态资源的浏览器可达地址（Document Server 只把 URL 传给浏览器，不自己拉取）。 */
    get annotationPluginBaseUrl(): string {
        return `http://127.0.0.1:${this.port}${ANNOTATION_PLUGIN_PATH}`;
    }

    async start(): Promise<void> {
        const req = getNativeRequire();
        if (!req) throw new Error("OnlyOffice 仅支持桌面端（需要 Node HTTP 服务）");
        const http = req("http");
        this.server = http.createServer((request: any, response: any) => {
            this.handle(request, response).catch((e: Error) => {
                this.log("request handler error", e);
                try {
                    response.writeHead(500, {"Content-Type": "text/plain; charset=utf-8"});
                    response.end(String(e?.message || e));
                } catch {
                    // ignore
                }
            });
        });
        await new Promise<void>((resolve, reject) => {
            const onError = (e: Error) => reject(e);
            this.server.once("error", onError);
            // 参考设置 restrictToLocalhost：开启后仅本机回环可访问；默认 0.0.0.0 供 Document Server 容器回调
            const bindHost = this.opts.settings.restrictToLocalhost ? "127.0.0.1" : "0.0.0.0";
            this.server.listen(0, bindHost, () => {
                this.server.removeListener("error", onError);
                const addr = this.server.address();
                this.port = typeof addr === "object" && addr ? addr.port : 0;
                resolve();
            });
        });
        if (!this.port) throw new Error("OnlyOffice 本地服务未能分配端口");
        this.log("local server started", {port: this.port, bindHost: this.opts.settings.restrictToLocalhost ? "127.0.0.1" : "0.0.0.0", fileUrl: this.fileUrl, callbackUrl: this.callbackUrl});
    }

    stop(): void {
        try {
            this.server?.close();
        } catch {
            // ignore
        }
        this.server = null;
    }

    /**
     * 通过 Document Server 的 command service 强制保存。
     *
     * 编辑器页里的 docEditor.serviceCommand("forcesave") 在当前桌面嵌入模式下
     * 不会真正走到 command service；保存按钮原来只发了一个空指令，注释类改动
     * 因此会丢失。这里直接按官方协议向 /coauthoring/CommandService.ashx 发请求，
     * 由 Document Server 回调 /callback 写回文件。
     */
    async forceSave(): Promise<void> {
        const base = (this.opts.settings.serverUrl || "").replace(/\/+$/, "");
        if (!base) throw new Error("OnlyOffice 服务器地址未配置");
        const payload: Record<string, unknown> = {c: "forcesave", key: this.documentKey};
        const secret = this.opts.settings.jwtSecret || "";
        if (secret) payload.token = signOnlyOfficeToken(payload, secret);
        const result = await requestBuffer(`${base}/coauthoring/CommandService.ashx`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
            timeoutMs: 20000,
        });
        const text = result.body.toString("utf8");
        if (result.status !== 200) {
            throw new Error(`OnlyOffice 强制保存失败：HTTP ${result.status} ${text.slice(0, 200)}`);
        }
        let json: any;
        try {
            json = JSON.parse(text);
        } catch {
            return;
        }
        if (json && json.error) {
            // error 4 = 没有新内容可保存；批注由插件侧代理保存，不应在这里报错。
            if (Number(json.error) === 4) return;
            throw new Error(typeof json.error === "string" ? json.error : `OnlyOffice 强制保存失败（error ${json.error}）`);
        }
    }

    private log(...args: unknown[]): void {
        if (this.opts.settings.debugLogging) console.log("[syfe-onlyoffice]", ...args);
    }

    private authorized(url: URL): boolean {
        return url.searchParams.get("token") === this.token;
    }

    private async handle(request: any, response: any): Promise<void> {
        const url = new URL(String(request.url || "/"), `http://127.0.0.1:${this.port}`);
        const path = url.pathname;
        const method = String(request.method || "GET").toUpperCase();
        this.log(method, path);
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
        response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        if (method === "OPTIONS") {
            response.writeHead(204);
            response.end();
            return;
        }
        if (path === "/health") {
            response.writeHead(200, {"Content-Type": "application/json; charset=utf-8"});
            response.end(JSON.stringify({ok: true, name: "syfe-onlyoffice"}));
            return;
        }
        if (path === "/favicon.ico") {
            response.writeHead(204);
            response.end();
            return;
        }
        // 插件静态资源不带普通 token；保存端点单独用页面里注入的 save token 校验。
        if (path === ANNOTATION_PLUGIN_PATH + "save") {
            await this.handleAnnotationSave(request, response, url);
            return;
        }
        if (path === ANNOTATION_PLUGIN_PATH + "annotations") {
            await this.handleAnnotations(request, response, url);
            return;
        }
        if (path.startsWith(ANNOTATION_PLUGIN_PATH)) {
            this.serveAnnotationPlugin(path, method, response);
            return;
        }
        if (!this.authorized(url)) {
            response.writeHead(403, {"Content-Type": "text/plain; charset=utf-8"});
            response.end("Forbidden");
            return;
        }
        if (path === "/file") {
            const bytes = Buffer.from(this.opts.bytes);
            response.writeHead(200, {
                "Content-Type": contentType(this.opts.path),
                "Content-Length": String(bytes.length),
                "Cache-Control": "no-store",
                "Content-Disposition": `inline; filename="${encodeURIComponent(basename(this.opts.path))}"`,
            });
            response.end(bytes);
            return;
        }
        if (path === "/editor") {
            const base = (this.opts.settings.serverUrl || "").replace(/\/+$/, "");
            const api = `${base}/web-apps/apps/api/documents/api.js?v=${Date.now()}`;
            response.writeHead(200, {"Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store"});
            response.end(editorHtml(api, this.buildConfig()));
            return;
        }
        if (path === "/callback" && method === "POST") {
            const body = await this.readBody(request);
            let data: any;
            try {
                data = JSON.parse(body.toString("utf8"));
            } catch {
                response.writeHead(400, {"Content-Type": "application/json; charset=utf-8"});
                response.end(JSON.stringify({error: 1, message: "invalid json"}));
                return;
            }
            const auth = request.headers?.authorization || request.headers?.Authorization;
            if (!verifyOnlyOfficeToken(auth, this.opts.settings.jwtSecret)) {
                this.log("callback token rejected");
                response.writeHead(403, {"Content-Type": "application/json; charset=utf-8"});
                response.end(JSON.stringify({error: 1, message: "invalid token"}));
                return;
            }
            const status = Number(data?.status) || 0;
            this.log("callback", {status, hasUrl: !!data?.url});
            if (status === 3 || status === 7) {
                this.opts.onError(data?.message || `OnlyOffice 保存失败（status ${status}）`);
            }
            if ((status === 2 || status === 6) && data?.url) {
                try {
                    const result = await requestBuffer(String(data.url), {timeoutMs: 60000});
                    if (result.status !== 200) throw new Error(`下载保存文件失败：HTTP ${result.status}`);
                    const ab = result.body.buffer.slice(result.body.byteOffset, result.body.byteOffset + result.body.byteLength);
                    await this.opts.onSaved(ab as ArrayBuffer);
                    this.opts.onDirtyChange(false);
                } catch (e) {
                    this.log("save callback failed", e);
                    response.writeHead(200, {"Content-Type": "application/json; charset=utf-8"});
                    response.end(JSON.stringify({error: 1, message: String((e as Error)?.message || e)}));
                    return;
                }
            }
            response.writeHead(200, {"Content-Type": "application/json; charset=utf-8"});
            response.end(JSON.stringify({error: 0}));
            return;
        }
        response.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
        response.end("Not found");
    }

    /**
     * 保存插件面板取回的当前文档。
     *
     * 只对批注的改动不会被 Document Server 的 forcesave 当成“文档变化”（error 4），
     * 所以标注插件用 GetFileToDownload 取一份包含批注的完整 docx，再由本机服务写回。
     * 这里只接受当前 Session 注入的 save token，并且只允许抓取同一个 Document Server。
     */
    private async handleAnnotationSave(request: any, response: any, url: URL): Promise<void> {
        if (String(request.method || "GET").toUpperCase() !== "POST") {
            response.writeHead(405, {"Content-Type": "application/json; charset=utf-8", "Allow": "POST"});
            response.end(JSON.stringify({error: "method not allowed"}));
            return;
        }
        if (url.searchParams.get("token") !== this.token) {
            response.writeHead(403, {"Content-Type": "application/json; charset=utf-8"});
            response.end(JSON.stringify({error: "forbidden"}));
            return;
        }
        try {
            const body = await this.readBody(request);
            const target = body.toString("utf8").trim();
            const base = (this.opts.settings.serverUrl || "").replace(/\/+$/, "");
            if (!target || !base || !target.startsWith(base + "/")) {
                response.writeHead(400, {"Content-Type": "application/json; charset=utf-8"});
                response.end(JSON.stringify({error: "invalid document url"}));
                return;
            }
            const download = await requestBuffer(target, {method: "GET", timeoutMs: 30000});
            if (download.status !== 200 || !download.body.length) {
                response.writeHead(502, {"Content-Type": "application/json; charset=utf-8"});
                response.end(JSON.stringify({error: `download failed: HTTP ${download.status}`}));
                return;
            }
            const copy = new Uint8Array(download.body);
            await this.opts.onSaved(copy.buffer);
            response.writeHead(200, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"});
            response.end(JSON.stringify({ok: true, size: download.body.length}));
        } catch (e) {
            response.writeHead(502, {"Content-Type": "application/json; charset=utf-8"});
            response.end(JSON.stringify({error: String((e as Error)?.message || e)}));
        }
    }

    /**
     * 标注数据接口：读写思源「Office标注」文档。
     *
     * ONLYOFFICE 插件 iframe 与思源页面跨域，拿不到思源 API 的鉴权头；
     * 因此由本机服务在思源页面上下文里调用 annotation-store。
     * 文档正文里的可见锚点由插件侧的高亮 + 书签负责，这里只存批注数据。
     */
    private async handleAnnotations(request: any, response: any, url: URL): Promise<void> {
        const method = String(request.method || "GET").toUpperCase();
        if (url.searchParams.get("token") !== this.token) {
            response.writeHead(403, {"Content-Type": "application/json; charset=utf-8"});
            response.end(JSON.stringify({ok: false, error: "forbidden"}));
            return;
        }
        const send = (status: number, data: unknown) => {
            response.writeHead(status, {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"});
            response.end(JSON.stringify(data));
        };
        try {
            if (method === "GET") {
                const annotations = await loadOfficeAnnotations(this.opts.path);
                annotations.sort((a, b) => b.createdAt - a.createdAt);
                send(200, {
                    ok: true,
                    annotations: annotations.map(annotationDto),
                    docId: annotations.find((ann) => ann.docId)?.docId || "",
                });
                return;
            }
            if (method !== "POST") {
                response.writeHead(405, {"Content-Type": "application/json; charset=utf-8", "Allow": "GET, POST"});
                response.end(JSON.stringify({ok: false, error: "method not allowed"}));
                return;
            }
            const body = await this.readBody(request);
            let input: any;
            try {
                input = JSON.parse(body.toString("utf8") || "{}");
            } catch {
                send(400, {ok: false, error: "invalid json"});
                return;
            }
            const action = String(input?.action || "");
            if (action === "create") {
                const quote = String(input.quote || "").trim();
                const note = String(input.note || "").trim();
                if (!quote) throw new Error("缺少选中文字");
                // 与浏览器标注一致：先落一条只有位置/颜色的标注，
                // 批注正文留空，用户随后在面板浮层或思源标注文档里补写。
                const now = Date.now();
                const saved = await createOfficeAnnotation(this.opts.path, {
                    id: newAnnotationId(),
                    target: "word",
                    kind: "text",
                    quote,
                    prefix: "",
                    suffix: "",
                    start: Number.isFinite(Number(input.start)) ? Number(input.start) : undefined,
                    note,
                    color: annotationColor(input.color),
                    createdAt: now,
                    updatedAt: now,
                });
                send(200, {ok: true, annotation: annotationDto(saved), docId: saved.docId || ""});
                return;
            }
            if (action === "update" || action === "delete") {
                const id = String(input.id || "");
                if (!id) throw new Error("缺少标注 id");
                const annotations = await loadOfficeAnnotations(this.opts.path);
                const found = annotations.find((ann) => ann.id === id);
                if (action === "delete") {
                    if (found) await deleteOfficeAnnotation(this.opts.path, found);
                    // 幂等：本地面板已经移除、但服务端索引短暂滞后时，不报错。
                    send(200, {ok: true, missing: !found});
                    return;
                }
                if (!found) throw new Error("找不到这条标注；请在面板点刷新");
                if (typeof input.note === "string") found.note = input.note.trim();
                if (input.color) found.color = annotationColor(input.color);
                if (typeof input.quote === "string" && input.quote.trim()) found.quote = input.quote.trim();
                if (Number.isFinite(Number(input.start))) found.start = Number(input.start);
                found.updatedAt = Date.now();
                await updateOfficeAnnotation(this.opts.path, found, {updateNote: true});
                send(200, {ok: true, annotation: annotationDto(found)});
                return;
            }
            send(400, {ok: false, error: "未知操作"});
        } catch (e) {
            this.log("annotation api failed", e);
            send(500, {ok: false, error: String((e as Error)?.message || e)});
        }
    }

    private serveAnnotationPlugin(path: string, method: string, response: any): void {
        if (method !== "GET" && method !== "HEAD") {
            response.writeHead(405, {"Content-Type": "text/plain; charset=utf-8", "Allow": "GET, HEAD"});
            response.end("Method not allowed");
            return;
        }
        const base = (this.opts.settings.serverUrl || "").replace(/\/+$/, "");
        const sdkBase = base.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        let body = "";
        let type = "text/plain; charset=utf-8";
        switch (path) {
            case ANNOTATION_PLUGIN_PATH + "config.json":
                body = JSON.stringify({
                    name: "思源标注",
                    nameLocale: {"zh": "思源标注", "en": "SiYuan Annotations"},
                    guid: ANNOTATION_PLUGIN_GUID,
                    baseUrl: this.annotationPluginBaseUrl,
                    version: "1.0.0",
                    variations: [{
                        description: "选中正文浮出标注气泡，批注写入思源“Office标注”文档。",
                        descriptionLocale: {
                            "zh": "选中正文浮出标注气泡，批注写入思源“Office标注”文档。",
                            "en": "Select text to annotate, with notes stored in a SiYuan Office annotations document."
                        },
                        url: "index.html",
                        icons: ["icon.svg"],
                        type: "panelRight",
                        EditorsSupport: ["word"],
                        isViewer: true,
                        isVisual: true,
                        isModal: false,
                        isInsideMode: false,
                        initDataType: "none",
                        initData: "",
                        initOnSelectionChanged: false,
                        isActivated: true,
                        buttons: [],
                        events: ["onSelectionChanged", "onContextMenuShow", "onContextMenuClick"]
                    }]
                });
                type = "application/json; charset=utf-8";
                break;
            case ANNOTATION_PLUGIN_PATH + "index.html":
                body = annotationPluginHtml
                    .split("__OO_SDK_BASE__").join(sdkBase)
                    .split("__OO_PLUGIN_CSS__").join(annotationPluginCss)
                    .split("__OO_API_URL__").join(
                        `http://127.0.0.1:${this.port}${ANNOTATION_PLUGIN_PATH}annotations?token=${encodeURIComponent(this.token)}`
                    )
                    .split("__OO_SAVE_URL__").join(
                        `http://127.0.0.1:${this.port}${ANNOTATION_PLUGIN_PATH}save?token=${encodeURIComponent(this.token)}`
                    );
                type = "text/html; charset=utf-8";
                break;
            case ANNOTATION_PLUGIN_PATH + "plugin.js":
                body = annotationPluginJs;
                type = "text/javascript; charset=utf-8";
                break;
            case ANNOTATION_PLUGIN_PATH + "plugin.css":
                body = annotationPluginCss;
                type = "text/css; charset=utf-8";
                break;
            case ANNOTATION_PLUGIN_PATH + "icon.svg":
                body = annotationPluginIcon;
                type = "image/svg+xml";
                break;
            default:
                response.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
                response.end("Not found");
                return;
        }
        const headers: Record<string, string> = {
            "Content-Type": type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff"
        };
        if (method === "GET") headers["Content-Length"] = String(Buffer.byteLength(body));
        response.writeHead(200, headers);
        response.end(method === "HEAD" ? undefined : body);
    }

    private readBody(request: any): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let size = 0;
            request.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > 32 * 1024 * 1024) {
                    reject(new Error("回调请求体过大"));
                    try { request.destroy(); } catch { /* ignore */ }
                    return;
                }
                chunks.push(chunk);
            });
            request.on("end", () => resolve(Buffer.concat(chunks)));
            request.on("error", reject);
        });
    }

    private buildConfig(): Record<string, unknown> {
        const readOnly = isOnlyOfficeReadOnly(this.opts.path);
        const ext = (this.opts.path.split(".").pop() || "docx").toLowerCase();
        const spellcheck = this.opts.settings.spellcheck === true;
        // 这里的 comments 开关现在表示“启用思源自定义标注”，不再使用 ONLYOFFICE 原生批注。
        const annotationsEnabled = this.opts.settings.comments !== false;
        const document = {
            fileType: ext,
            key: this.documentKey,
            title: basename(this.opts.path) || `Document.${ext}`,
            url: this.fileUrl,
            permissions: {
                edit: !readOnly,
                download: true,
                print: true,
                review: !readOnly,
                // 原生批注入口关闭；标注由右侧插件 + 思源标注文档接管。
                comment: false,
                fillForms: !readOnly,
                modifyContent: !readOnly,
                modifyFilter: !readOnly,
                copy: true,
                chat: false,
                rename: false,
            },
        };
        const editorConfig: Record<string, unknown> = {
            mode: readOnly ? "view" : "edit",
            lang: "zh-CN",
            user: {id: "syfe", name: "SiYuan"},
            callbackUrl: this.callbackUrl,
            customization: {
                autosave: true,
                forcesave: true,
                // 关闭 ONLYOFFICE 原生批注/审阅侧栏。
                comments: false,
                compactHeader: false,
                toolbarNoTabs: false,
                help: false,
                hideRulers: false,
                // 插件页签要显示，右侧思源标注栏才能被用户重新打开。
                plugins: annotationsEnabled,
                chat: false,
                feedback: false,
                review: {showReviewChanges: false},
                // 7.1+ 用 features.spellcheck；旧版仍认 customization.spellcheck
                features: {spellcheck: {mode: spellcheck}},
                spellcheck,
            },
            coEditing: {mode: "fast", change: true},
        };
        if (annotationsEnabled) {
            // 插件由本机的 /oo-plugin/* 托管；pluginsData 是给浏览器拉取的清单 URL，
            // autostart 让右侧标注栏随文档一起出现。
            editorConfig.plugins = {
                autostart: [ANNOTATION_PLUGIN_GUID],
                pluginsData: [this.annotationPluginBaseUrl + "config.json"],
                options: {
                    [ANNOTATION_PLUGIN_GUID]: {
                        readOnly,
                        language: "zh-CN"
                    }
                }
            };
        }
        const config: Record<string, unknown> = {
            type: "desktop",
            documentType: documentType(this.opts.path),
            document,
            editorConfig,
            width: "100%",
            height: "100%",
        };
        if (this.opts.settings.jwtSecret) {
            config.token = signOnlyOfficeToken({document, editorConfig, iat: Math.floor(Date.now() / 1000)}, this.opts.settings.jwtSecret);
        }
        return config;
    }
}
