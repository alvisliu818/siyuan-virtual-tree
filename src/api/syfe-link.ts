// .syfe 链接文件:思源文档链接的自有扩展名形态。
//
// 为什么不用 .url:双击 .url 时是 rundll32 消化掉文件路径、只把 URL 交给 siyuan://
// 处理器,拿不到「文件被粘贴到哪」。.syfe 走自己的 Shell 关联,命令里的 %1 就是
// 文件的完整路径,启动器(syfe-open.exe)因此能同时拿到「文档 id」和「粘贴位置」,
// 落点再交给 doc-link-placements 写进块属性。
//
// 关联与启动器由托盘脚本 tray-doc-link.ps1 负责(编译 + 写 HKCU,无需管理员);
// 这里只做「确保已注册」和「生成文件内容」,不重复实现一套。
import {getNativeRequire} from "../utils/native-require";

export const SYFE_EXT = ".syfe";
const BLOCK_URL_RE = /siyuan:\/\/blocks\/([0-9A-Za-z-]+)/i;
const DOC_ID_RE = /^docId\s*=\s*([0-9A-Za-z-]+)/im;

export function isSyfeLinkPath(path: string): boolean {
    return /\.syfe$/i.test(String(path || "").trim());
}

/** 从 .url / .syfe 内容里取思源块 id;取不到返回空串 */
export function parseSiyuanIdFromLinkText(text: string): string {
    const src = String(text || "");
    const m = BLOCK_URL_RE.exec(src);
    if (m) return m[1];
    const m2 = DOC_ID_RE.exec(src);
    return m2 ? m2[1] : "";
}

/** .syfe 内容(INI 风格,CRLF)。启动器优先认 siyuan://blocks/<id>,再退回 docId= */
export function buildSyfeContent(docId: string, title: string, created: number = Date.now()): string {
    // 标题里的换行会把 INI 结构拆坏,统一压成空格
    const safeTitle = String(title || "").replace(/[\r\n]+/g, " ").trim();
    const lines = [
        "[SyfeLink]",
        `docId=${docId}`,
        `title=${safeTitle}`,
        `url=siyuan://blocks/${docId}`,
        `created=${created}`,
    ];
    return lines.join("\r\n") + "\r\n";
}

function workspaceDir(): string {
    try {
        const sys = (window as any)?.siyuan?.config?.system || {};
        const ws = String(sys.workspaceDir || "").trim();
        if (ws) return ws;
        // 少数发行版不暴露 workspaceDir:用 conf 目录的上一级推回来
        const confDir = String(sys.confDir || "").trim();
        if (confDir) {
            const req = getNativeRequire();
            const pathMod = req ? req("path") : null;
            if (pathMod) return pathMod.dirname(confDir);
        }
        return "";
    } catch {
        return "";
    }
}

// 插件目录里的托盘脚本:先按包名找,再扫 data/plugins 下所有目录(改过文件夹名也能找到)
function findLinkScript(fs: any, pathMod: any): string {
    const ws = workspaceDir();
    if (!ws) return "";
    const direct = pathMod.join(ws, "data", "plugins", "siyuan-virtual-tree", "tray-doc-link.ps1");
    if (fs.existsSync(direct)) return direct;
    try {
        const dir = pathMod.join(ws, "data", "plugins");
        for (const name of fs.readdirSync(dir)) {
            const candidate = pathMod.join(dir, name, "tray-doc-link.ps1");
            if (fs.existsSync(candidate)) return candidate;
        }
    } catch {
        // 目录读不到就放弃
    }
    return "";
}

let associationPromise: Promise<boolean> | null = null;

/**
 * 确保 .syfe 已注册到本机(编译/复用 syfe-open.exe + 写 HKCU 关联)。
 * 一次会话只跑一次;失败不缓存,下次生成链接时会再试。
 * 桌面端才有意义,移动端/无 node 直接返回 false。
 */
export function ensureSyfeAssociation(): Promise<boolean> {
    if (associationPromise) return associationPromise;
    const task = new Promise<boolean>(resolve => {
        const req = getNativeRequire();
        if (!req) {
            resolve(false);
            return;
        }
        let fs: any;
        let pathMod: any;
        let cp: any;
        try {
            fs = req("fs");
            pathMod = req("path");
            cp = req("child_process");
        } catch {
            resolve(false);
            return;
        }
        const script = findLinkScript(fs, pathMod);
        if (!script) {
            resolve(false);
            return;
        }
        const psExe = pathMod.join(String((process as any).env.SystemRoot || "C:\\Windows"),
            "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        const exe = fs.existsSync(psExe) ? psExe : "powershell.exe";
        try {
            // -TestLauncher 只编译启动器 + 注册关联,不依赖内核,立即退出
            cp.execFile(exe, [
                "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
                "-File", script, "-KernelPort", "0", "-TestLauncher", "1",
            ], {windowsHide: true, timeout: 30000}, (err: any) => resolve(!err));
        } catch {
            resolve(false);
        }
    }).then(ok => {
        if (!ok) associationPromise = null;
        return ok;
    });
    associationPromise = task;
    return task;
}
