// 「脚本命令」右键子菜单（从 obsidian-my-obsidian 的 scriptMenu 迁移，合并进本插件，不再拆子模块）。
//
// 目录默认为工作空间根下的 scripts/obsidian，可在设置 → 工具与诊断 →「脚本命令目录」修改。
// 每次右键实时扫描，新增/改名/删除文件后下一次右键即生效。
//
// - .js/.mjs/.cjs 在渲染进程内执行，兼容 `module.exports = async ({app, quickAddApi}) => {}`；
// - .ps1/.py/.bat/.cmd/.sh/.bash/.zsh 走后台子进程；
// - 其他文件作为普通文本/对应页签打开。
import {showMessage, type IMenu, type Plugin} from "siyuan";
import * as siyuanApi from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath} from "./system-path";
import {openFileTab} from "../tabs/editor-tab";

export const DEFAULT_SCRIPT_MENU_FOLDER = "scripts/obsidian";

export interface ScriptMenuItem {
    /** 绝对路径 */
    abs: string;
    /** 相对脚本目录的展示路径 */
    rel: string;
    /** 小写扩展名，不含点 */
    ext: string;
}

const MAX_OUTPUT = 4000;
const SCRIPT_TIMEOUT = 120_000;

function normalizeFolder(raw: string | undefined): string {
    return (String(raw || "").trim() || DEFAULT_SCRIPT_MENU_FOLDER)
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
}

function extensionOf(path: string): string {
    const base = path.replace(/\\/g, "/").split("/").pop() || "";
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function scriptRoot(folder: string): string {
    const workspace = getWorkspacePath();
    if (!workspace) return "";
    const req = getNativeRequire();
    if (!req) return "";
    const path = req("path");
    return path.join(workspace, ...normalizeFolder(folder).split("/"));
}

function walkFiles(dir: string, root: string, out: ScriptMenuItem[], depth = 0): void {
    if (depth > 12 || out.length > 2000) return;
    const req = getNativeRequire();
    if (!req) return;
    const fs = req("fs");
    const path = req("path");
    let entries: any[] = [];
    try {
        entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch {
        return;
    }
    entries.sort((a: any, b: any) => String(a.name).localeCompare(String(b.name), "zh-CN", {numeric: true}));
    for (const ent of entries) {
        if (ent.name === ".git" || ent.name === "node_modules") continue;
        const abs = path.join(dir, String(ent.name));
        if (ent.isDirectory()) {
            walkFiles(abs, root, out, depth + 1);
            continue;
        }
        if (!ent.isFile()) continue;
        const rel = path.relative(root, abs).replace(/\\/g, "/");
        out.push({abs, rel, ext: extensionOf(abs)});
        if (out.length > 2000) return;
    }
}

/** 列出脚本目录下所有文件；目录不存在返回空数组。 */
export function listScriptFiles(folder: string): ScriptMenuItem[] {
    const root = scriptRoot(folder);
    if (!root) return [];
    const req = getNativeRequire();
    if (!req) return [];
    const fs = req("fs");
    try {
        if (!fs.statSync(root).isDirectory()) return [];
    } catch {
        return [];
    }
    const list: ScriptMenuItem[] = [];
    walkFiles(root, root, list);
    list.sort((a, b) => a.rel.localeCompare(b.rel, "zh-CN", {numeric: true}));
    return list;
}

export function scriptFolder(plugin: Plugin): string {
    return normalizeFolder((plugin as any)?.config?.scriptMenuFolder);
}

function iconFor(ext: string): string {
    if (["js", "mjs", "cjs", "jsx", "ts", "tsx"].includes(ext)) return "iconCode";
    if (["py", "ps1", "sh", "bash", "zsh", "bat", "cmd"].includes(ext)) return "iconTerminal";
    if (["md", "markdown", "txt"].includes(ext)) return "iconMarkdown";
    return "iconFile";
}

function notice(message: string, timeout = 5000, type: "info" | "error" = "info"): void {
    try {
        showMessage(message, timeout, type);
    } catch {
        console.log("[syfe-script]", message);
    }
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function callableExport(value: unknown): ((params: any) => unknown) | null {
    if (typeof value === "function") return value as (params: any) => unknown;
    if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (typeof record.default === "function") return record.default as (params: any) => unknown;
        if (typeof record.run === "function") return record.run as (params: any) => unknown;
    }
    return null;
}

function buildObsidianShim(): Record<string, unknown> {
    class Notice {
        constructor(message: string, timeout?: number) {
            notice(String(message ?? ""), typeof timeout === "number" ? timeout : 4000);
        }
    }
    return {
        Notice,
        Platform: {isDesktopApp: true, isMobile: false, isMobileApp: false, isWin: /^win/i.test(navigator.platform)},
        normalizePath: (path: string) => String(path || "").replace(/\\/g, "/"),
    };
}

async function runInAppJavaScript(plugin: Plugin, file: ScriptMenuItem): Promise<void> {
    const req = getNativeRequire();
    if (!req) {
        notice("JavaScript 脚本仅支持思源桌面端（需要 Node 集成）", 7000, "error");
        return;
    }
    const fs = req("fs");
    const code = fs.readFileSync(file.abs, "utf8");
    const moduleObject: {exports: unknown} = {exports: {}};
    const exportsObject = moduleObject.exports;
    const quickAddApi: Record<string, unknown> = {
        newNotice: (message: string, timeout?: number) => notice(String(message ?? ""), timeout || 4000),
        inputPrompt: async (header: string, placeholder?: string, value?: string) => {
            const answer = window.prompt(String(header || "输入"), String(value ?? placeholder ?? ""));
            return answer == null ? undefined : answer;
        },
        suggester: async (display: string, items: any[]) => {
            const labels = (items || []).map((it, idx) => `${idx + 1}. ${typeof it === "string" ? it : (it?.text ?? it?.name ?? "")}`);
            const picked = window.prompt(`${display || "选择"}\n${labels.join("\n")}\n\n输入序号`, "1");
            const idx = Number(picked) - 1;
            return Number.isInteger(idx) && idx >= 0 && idx < items.length ? items[idx] : undefined;
        },
    };
    const obsidianShim = buildObsidianShim();
    const nodeRequire = req("module").createRequire(file.abs);
    try {
        const runner = new Function(
            "module",
            "exports",
            "require",
            "app",
            "quickAddApi",
            "obsidian",
            "quickadd",
            "siyuan",
            "plugin",
            `${code}\n//# sourceURL=${file.abs.replace(/\\/g, "/").replace(/\s+/g, "%20")}`,
        );
        runner(
            moduleObject,
            exportsObject,
            nodeRequire,
            plugin.app,
            quickAddApi,
            obsidianShim,
            quickAddApi,
            siyuanApi,
            plugin,
        );
        const exported = callableExport(moduleObject.exports);
        if (!exported) {
            notice(`脚本「${file.rel}」已执行（没有可调用的导出函数）`, 5000);
            return;
        }
        await exported({
            app: plugin.app,
            quickAddApi,
            quickadd: quickAddApi,
            obsidian: obsidianShim,
            siyuan: siyuanApi,
            plugin,
            variables: new Map<string, unknown>(),
            abort: (reason?: unknown): never => {
                throw reason instanceof Error ? reason : new Error(String(reason ?? "脚本已中止"));
            },
        });
    } catch (error) {
        console.error(`[syfe-script] 执行失败：${file.abs}`, error);
        notice(`脚本「${file.rel}」执行失败：${errorMessage(error)}`, 10000, "error");
    }
}

function spawnScript(file: ScriptMenuItem): Promise<{code: number; output: string}> {
    return new Promise((resolve, reject) => {
        const req = getNativeRequire();
        if (!req) {
            reject(new Error("仅支持思源桌面端（需要 Node 集成）"));
            return;
        }
        const cp = req("child_process");
        const path = req("path");
        const ext = file.ext;
        const cwd = path.dirname(file.abs);
        let cmd = "";
        let args: string[] = [];
        if (ext === "ps1") {
            cmd = /^win/i.test(process.platform) ? "powershell.exe" : "pwsh";
            args = /^win/i.test(process.platform)
                ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file.abs]
                : ["-NoProfile", "-File", file.abs];
        } else if (ext === "py") {
            cmd = /^win/i.test(process.platform) ? "python" : "python3";
            args = [file.abs];
        } else if (ext === "bat" || ext === "cmd") {
            cmd = process.env.ComSpec || "cmd.exe";
            args = ["/d", "/s", "/c", file.abs];
        } else if (ext === "sh" || ext === "bash") {
            cmd = "bash";
            args = [file.abs];
        } else if (ext === "zsh") {
            cmd = "zsh";
            args = [file.abs];
        } else {
            reject(new Error(`没有可用的执行器：.${ext}`));
            return;
        }
        let child: any;
        try {
            child = cp.spawn(cmd, args, {
                cwd,
                env: process.env,
                windowsHide: true,
            });
        } catch (error) {
            reject(error);
            return;
        }
        let output = "";
        let settled = false;
        const append = (chunk: any) => {
            output += String(chunk ?? "");
            if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
        };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
                child.kill();
            } catch {
                // ignore
            }
            resolve({code: -1, output: `${output}\n[超时 ${Math.round(SCRIPT_TIMEOUT / 1000)} 秒，已终止]`});
        }, SCRIPT_TIMEOUT);
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("error", (error: any) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({code: typeof code === "number" ? code : -1, output});
        });
    });
}

async function runExternalScript(plugin: Plugin, file: ScriptMenuItem): Promise<void> {
    try {
        const result = await spawnScript(file);
        const tail = result.output.trim().slice(-800);
        notice(
            `脚本「${file.rel}」${result.code === 0 ? "完成" : `退出码 ${result.code}`}${tail ? `\n${tail}` : ""}`,
            result.code === 0 ? 5000 : 10000,
            result.code === 0 ? "info" : "error",
        );
    } catch (error) {
        notice(`脚本「${file.rel}」执行失败：${errorMessage(error)}`, 10000, "error");
    }
}

export async function executeScriptFile(plugin: Plugin, file: ScriptMenuItem): Promise<void> {
    if (["js", "mjs", "cjs"].includes(file.ext)) {
        await runInAppJavaScript(plugin, file);
        return;
    }
    if (["ps1", "py", "bat", "cmd", "sh", "bash", "zsh"].includes(file.ext)) {
        await runExternalScript(plugin, file);
        return;
    }
    try {
        openFileTab(plugin as any, file.abs);
        notice(`「${file.rel}」没有可用的执行器，已作为普通文件打开。`, 5000);
    } catch (error) {
        notice(`无法打开「${file.rel}」：${errorMessage(error)}`, 7000, "error");
    }
}

function ensureScriptRoot(folder: string): string | null {
    const root = scriptRoot(folder);
    if (!root) return null;
    const req = getNativeRequire();
    if (!req) return null;
    try {
        req("fs").mkdirSync(root, {recursive: true});
        return root;
    } catch {
        return null;
    }
}

function revealFolder(root: string): void {
    const req = getNativeRequire();
    if (!req) return;
    try {
        const cp = req("child_process");
        if (/^win/i.test(process.platform)) {
            cp.spawn("explorer.exe", [root], {detached: true, stdio: "ignore"}).unref();
        } else if (process.platform === "darwin") {
            cp.spawn("open", [root], {detached: true, stdio: "ignore"}).unref();
        } else {
            cp.spawn("xdg-open", [root], {detached: true, stdio: "ignore"}).unref();
        }
    } catch {
        // ignore
    }
}

function templateFor(name: string, ext: string): string {
    if (ext === "ps1") {
        return `# ${name} —— 右键「脚本命令」可直接运行；输出会显示在思源消息里\nWrite-Output "脚本运行成功"\n`;
    }
    if (ext === "py") {
        return `# ${name} —— 右键「脚本命令」可直接运行；输出会显示在思源消息里\nprint("脚本运行成功")\n`;
    }
    return `// ${name} —— 右键「脚本命令」可直接运行（桌面端，渲染进程内执行）
// 参数：app（思源 App）、quickAddApi（newNotice / inputPrompt / suggester）、plugin、siyuan
module.exports = async ({quickAddApi}) => {
    quickAddApi.newNotice("脚本运行成功");
};
`;
}

function createScriptFile(plugin: Plugin, folder: string, root: string): void {
    const raw = window.prompt(
        "新建脚本文件名（.js / .ps1 / .py / .bat / .sh；不写扩展名默认 .js）",
        "我的脚本.js",
    );
    if (!raw) return;
    const name = raw.trim();
    if (!name) return;
    const ext = extensionOf(name) || "js";
    const fileName = extensionOf(name) ? name : `${name}.js`;
    const req = getNativeRequire();
    if (!req) {
        notice("新建脚本仅支持思源桌面端", 6000, "error");
        return;
    }
    const path = req("path");
    const target = path.join(root, fileName);
    try {
        const fs = req("fs");
        if (fs.existsSync(target)) {
            notice(`已存在同名脚本：${fileName}`, 5000, "error");
            return;
        }
        fs.writeFileSync(target, templateFor(fileName, ext), "utf8");
        notice(`已创建 ${normalizeFolder(folder)}/${fileName}，可直接编辑`, 5000);
        try {
            openFileTab(plugin as any, target);
        } catch {
            // 打开失败不影响创建
        }
    } catch (error) {
        notice(`创建失败：${errorMessage(error)}`, 7000, "error");
    }
}

function submenuItems(plugin: Plugin, folder: string, files: ScriptMenuItem[]): IMenu[] {
    if (!files.length) {
        const root = scriptRoot(folder);
        const exists = (() => {
            if (!root) return false;
            const req = getNativeRequire();
            if (!req) return false;
            try {
                return req("fs").statSync(root).isDirectory();
            } catch {
                return false;
            }
        })();
        const items: IMenu[] = [{
            icon: "iconFolder",
            label: exists ? `目录为空：${normalizeFolder(folder)}` : `未找到目录：${normalizeFolder(folder)}`,
            disabled: true,
        }, {
            icon: "iconAdd",
            label: "新建脚本…",
            click: () => {
                const dir = ensureScriptRoot(folder);
                if (!dir) {
                    notice("无法创建脚本目录（仅桌面端可用）", 6000, "error");
                    return;
                }
                createScriptFile(plugin, folder, dir);
            },
        }];
        if (exists) {
            items.push({
                icon: "iconFolder",
                label: "在文件管理器中打开",
                click: () => revealFolder(root),
            });
        }
        return items;
    }
    const items: IMenu[] = files.map(file => ({
        icon: iconFor(file.ext),
        label: file.rel,
        click: () => {
            void executeScriptFile(plugin, file);
        },
    }));
    items.push({type: "separator"});
    items.push({
        icon: "iconAdd",
        label: "新建脚本…",
        click: () => {
            const dir = ensureScriptRoot(folder);
            if (!dir) {
                notice("无法创建脚本目录（仅桌面端可用）", 6000, "error");
                return;
            }
            createScriptFile(plugin, folder, dir);
        },
    });
    return items;
}

/**
 * 往右键菜单追加「脚本命令」父项与文件子菜单。
 * @param showEmpty 无文件时是否仍显示父项（文件树显示提示，编辑器右键不占位）。
 */
export function addScriptCommandMenu(plugin: Plugin, menu: any, showEmpty = true): void {
    const folder = scriptFolder(plugin);
    const files = listScriptFiles(folder);
    if (!files.length && !showEmpty) return;
    const title = files.length ? `脚本命令 (${files.length})` : "脚本命令";
    try {
        menu.addItem({
            icon: "iconTerminal",
            label: title,
            type: "submenu",
            submenu: submenuItems(plugin, folder, files),
        });
    } catch (e) {
        console.warn("[syfe-script] 追加右键菜单失败:", e);
    }
}

/** 注册思源原生文件树、文档标题、编辑器正文右键事件。 */
export function registerScriptMenu(plugin: Plugin): void {
    const add = (event: any, showEmpty: boolean) => {
        const menu = event?.detail?.menu || event?.menu;
        if (menu) addScriptCommandMenu(plugin, menu, showEmpty);
    };
    plugin.eventBus.on("open-menu-doctree", (event: any) => add(event, true));
    plugin.eventBus.on("click-editortitleicon", (event: any) => add(event, false));
    plugin.eventBus.on("open-menu-content", (event: any) => add(event, false));
}
