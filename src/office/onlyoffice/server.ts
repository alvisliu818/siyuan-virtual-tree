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
            this.server.listen(0, "0.0.0.0", () => {
                this.server.removeListener("error", onError);
                const addr = this.server.address();
                this.port = typeof addr === "object" && addr ? addr.port : 0;
                resolve();
            });
        });
        if (!this.port) throw new Error("OnlyOffice 本地服务未能分配端口");
        this.log("local server started", {port: this.port, fileUrl: this.fileUrl, callbackUrl: this.callbackUrl});
    }

    stop(): void {
        try {
            this.server?.close();
        } catch {
            // ignore
        }
        this.server = null;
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
        const comments = this.opts.settings.comments !== false;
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
                comment: comments && !readOnly,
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
                comments,
                compactHeader: false,
                toolbarNoTabs: false,
                help: false,
                hideRulers: false,
                plugins: false,
                chat: false,
                feedback: false,
                review: {showReviewChanges: true},
                // 7.1+ 用 features.spellcheck；旧版仍认 customization.spellcheck
                features: {spellcheck: {mode: spellcheck}},
                spellcheck,
            },
            coEditing: {mode: "fast", change: true},
        };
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
