// Tine 前端运行包的本地静态服务。
//
// Tine 的 web-dist 是一套 Vite 多文件产物（约 32MB、近 4000 个文件），若直接铺进
// 插件目录会让部署和 git 都变得笨重。这里把它压成一个 zip，运行时用 adm-zip 读取，
// 由本机 127.0.0.1 的临时 HTTP 服务按原相对路径提供。iframe 因此有真实的 http
// origin，模块脚本、字体、WASM、worker 都能正常加载。
//
// 服务只监听回环地址、只在插件生命周期内运行；zip 不存在时返回明确错误，不静默降级。
import AdmZip from "adm-zip";
import * as fs from "node:fs";
import * as path from "node:path";
import {PLUGIN_NAME} from "../constants";
import {getNativeRequire} from "../utils/native-require";
import {getWorkspacePath} from "../utils/system-path";

const ZIP_REL = "tine/tine-web.zip";

let server: any = null;
let origin = "";
let zip: AdmZip | null = null;
let zipRoot = "";

const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".map": "application/json; charset=utf-8",
};

function locateZip(): string | null {
    const ws = getWorkspacePath();
    if (!ws) return null;
    const candidates = [
        path.join(ws, "data", "plugins", PLUGIN_NAME, ZIP_REL),
        path.join(ws, "data", "storage", "petal", PLUGIN_NAME, ZIP_REL),
    ];
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) return candidate;
        } catch {
            // 继续找下一个
        }
    }
    return null;
}

function contentType(name: string): string {
    const ext = path.extname(name).toLowerCase();
    return MIME[ext] || "application/octet-stream";
}

function startServer(): Promise<string> {
    const reqNode = getNativeRequire();
    if (!reqNode) return Promise.reject(new Error("Tine 前端需要思源桌面端（Node 集成不可用）"));
    const http = reqNode("http");
    const root = path.resolve(zipRoot || ".");
    server = http.createServer((req: any, res: any) => {
        try {
            const url = new URL(req.url || "/", "http://127.0.0.1");
            let rel = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
            if (!rel) rel = "index.html";
            if (rel.includes("\0") || rel.split("/").includes("..")) {
                res.writeHead(400);
                res.end("bad path");
                return;
            }
            const entry = zip?.getEntry(rel);
            if (!entry) {
                res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
                res.end(`Tine asset not found: ${rel}`);
                return;
            }
            const body = entry.getData();
            const headers: Record<string, string> = {
                "Content-Type": contentType(rel),
                "Content-Length": String(body.length),
                "Cache-Control": rel === "index.html" ? "no-cache" : "public, max-age=31536000, immutable",
                "Access-Control-Allow-Origin": "*",
                "X-Content-Type-Options": "nosniff",
            };
            res.writeHead(200, headers);
            res.end(body);
        } catch (error) {
            try {
                res.writeHead(500, {"Content-Type": "text/plain; charset=utf-8"});
                res.end(String((error as Error)?.message || error));
            } catch {
                // 响应已发出
            }
        }
    });
    return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Tine 静态服务启动超时")), 15000);
        server.once("error", (error: any) => {
            clearTimeout(timer);
            reject(new Error(`Tine 静态服务启动失败: ${error?.message || error}`));
        });
        server.listen(0, "127.0.0.1", () => {
            clearTimeout(timer);
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            if (!port) {
                reject(new Error("Tine 静态服务未获得端口"));
                return;
            }
            origin = `http://127.0.0.1:${port}`;
            resolve(origin);
        });
    });
}

/** 启动（或复用）Tine 静态服务。失败时抛出可展示的中文错误。 */
export async function ensureTineServer(): Promise<string> {
    if (server && origin) return origin;
    const zipPath = locateZip();
    if (!zipPath) {
        throw new Error("Tine 前端包未部署（缺少 tine/tine-web.zip）。请重新构建并部署插件。");
    }
    zipRoot = path.dirname(zipPath);
    zip = new AdmZip(zipPath);
    if (!zip.getEntry("index.html")) {
        throw new Error("Tine 前端包损坏：tine-web.zip 里没有 index.html");
    }
    return startServer();
}

export function stopTineServer(): void {
    if (server) {
        try {
            server.close();
        } catch {
            // 忽略
        }
        server = null;
    }
    origin = "";
    zip = null;
}
