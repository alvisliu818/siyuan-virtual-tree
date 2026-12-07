// Shell 命令：从 Obsidian shellcommands 迁移的桌面端最小版。
//
// 设计边界：
// - 命令由用户自己定义，保存在 shell-commands.json；
// - 只通过 child_process 在桌面端执行，移动端直接报错；
// - 支持常用变量 {{workspace}} {{data}} {{file}} {{file_dir}} {{file_name}}
//   {{date}} {{time}} {{date:格式}}，变量值按 shell 规则加引号；
// - 不内置任何系统命令，避免无意执行；超时/输出有上限，防止卡死。
import type {Plugin} from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {basename, dirname} from "./path";
import {parseStoredData} from "./stored-data";

export type ShellFlavor = "auto" | "powershell" | "pwsh" | "cmd" | "bash" | "sh";

export interface ShellCommandDef {
    id: string;
    name: string;
    command: string;
    /** 空 = 思源工作空间根目录；支持 {{workspace}} 等变量与 /data/... 内核路径 */
    cwd: string;
    shell: ShellFlavor;
    /** 运行成功后把输出插入当前可见 Markdown 页签 */
    insertOutput: boolean;
}

export interface ShellRunResult {
    command: string;
    cwd: string;
    code: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    timedOut: boolean;
    truncated: boolean;
}

interface ShellContext {
    file?: string;
    workspace: string;
    data: string;
}

const STORAGE_KEY = "shell-commands.json";
const MAX_OUTPUT = 1024 * 1024;
const DEFAULT_TIMEOUT = 120_000;

let commands: ShellCommandDef[] = [];

function normalizeShell(value: any): ShellFlavor {
    const v = String(value || "auto");
    return (["auto", "powershell", "pwsh", "cmd", "bash", "sh"] as const).includes(v as ShellFlavor)
        ? v as ShellFlavor
        : "auto";
}

function normalizeCommand(raw: any): ShellCommandDef | null {
    if (!raw || typeof raw !== "object") return null;
    const name = String(raw.name || "").trim();
    const command = String(raw.command || "").trim();
    if (!name || !command) return null;
    return {
        id: String(raw.id || "").trim() || `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        command,
        cwd: String(raw.cwd || "").trim(),
        shell: normalizeShell(raw.shell),
        insertOutput: !!raw.insertOutput,
    };
}

export async function initShellCommands(plugin: Plugin): Promise<void> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const parsed = parseStoredData(raw);
        const list = Array.isArray(parsed) ? parsed : parsed?.commands;
        commands = Array.isArray(list)
            ? list.map(normalizeCommand).filter((x): x is ShellCommandDef => !!x)
            : [];
    } catch (e) {
        console.warn("[syfe-shell] 读取命令失败:", e);
        commands = [];
    }
}

export function getShellCommands(): ShellCommandDef[] {
    return commands.map(c => ({...c}));
}

export function getShellCommand(id: string): ShellCommandDef | undefined {
    const found = commands.find(c => c.id === id);
    return found ? {...found} : undefined;
}

export async function saveShellCommands(plugin: Plugin, next: ShellCommandDef[]): Promise<void> {
    commands = next.map(normalizeCommand).filter((x): x is ShellCommandDef => !!x);
    await plugin.saveData(STORAGE_KEY, JSON.stringify({commands}));
}

export function createShellCommand(): ShellCommandDef {
    return {
        id: `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        name: "",
        command: "",
        cwd: "",
        shell: "auto",
        insertOutput: false,
    };
}

function pad(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

function formatDate(pattern: string, d = new Date()): string {
    const week = ["日", "一", "二", "三", "四", "五", "六"];
    const map: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        MM: pad(d.getMonth() + 1),
        M: String(d.getMonth() + 1),
        DD: pad(d.getDate()),
        D: String(d.getDate()),
        HH: pad(d.getHours()),
        H: String(d.getHours()),
        mm: pad(d.getMinutes()),
        m: String(d.getMinutes()),
        ss: pad(d.getSeconds()),
        s: String(d.getSeconds()),
        dddd: "星期" + week[d.getDay()],
        ddd: "周" + week[d.getDay()],
    };
    return pattern.replace(/YYYY|YY|MM|M|DD|D|HH|H|mm|m|ss|s|dddd|ddd/g, k => map[k] ?? k);
}

function quoteForShell(value: string, flavor: ShellFlavor): string {
    const shell = effectiveFlavor(flavor);
    const safe = shell === "cmd" || shell === "powershell" || shell === "pwsh"
        ? /^[A-Za-z0-9_./:\\-]+$/.test(value)
        : /^[A-Za-z0-9_./:-]+$/.test(value);
    if (safe) return value;
    if (shell === "cmd") return `"${value.replace(/"/g, '""')}"`;
    if (shell === "powershell" || shell === "pwsh") return `'${value.replace(/'/g, "''")}'`;
    return `'${value.replace(/'/g, "'\\''")}'`;
}

function effectiveFlavor(flavor: ShellFlavor): Exclude<ShellFlavor, "auto"> {
    if (flavor !== "auto") return flavor;
    return /^win/i.test(navigator.platform) ? "cmd" : "sh";
}

function contextForFile(file?: string): ShellContext {
    const workspace = getWorkspacePath();
    const data = workspace ? toSystemPath("/data", workspace) : "";
    const filePath = file || "";
    return {workspace, data, file: filePath};
}

/**
 * 展开 {{变量}}。变量值按目标 shell 自动加引号；不要在命令里再包一层引号。
 * 未知变量保持原样，交由 shell 自己报错，避免静默删内容。
 */
export function expandShellCommand(command: string, flavor: ShellFlavor, file?: string): string {
    const ctx = contextForFile(file);
    const shell = effectiveFlavor(flavor);
    const valueOf = (name: string): string | null => {
        if (name === "workspace") return ctx.workspace;
        if (name === "data") return ctx.data;
        if (name === "file" || name === "file_path") return ctx.file || "";
        if (name === "file_dir") return ctx.file ? dirname(ctx.file) : "";
        if (name === "file_name") return ctx.file ? basename(ctx.file) : "";
        if (name === "date") return formatDate("YYYY-MM-DD");
        if (name === "time") return formatDate("HH:mm:ss");
        const dm = /^date:(.+)$/.exec(name);
        if (dm) return formatDate(dm[1]!.trim());
        return null;
    };
    return command.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, rawName: string) => {
        const value = valueOf(rawName.trim());
        return value === null ? whole : quoteForShell(value, shell);
    });
}

function resolveCwd(cwd: string, file?: string): string {
    const text = expandShellCommand(cwd || "", "auto", file)
        .replace(/^['"]|['"]$/g, "")
        .trim();
    if (!text) return getWorkspacePath();
    return toSystemPath(text);
}

function spawnSpec(flavor: ShellFlavor, command: string): {file: string; args: string[]} {
    switch (effectiveFlavor(flavor)) {
        case "powershell":
            return {file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", command]};
        case "pwsh":
            return {file: "pwsh.exe", args: ["-NoProfile", "-NonInteractive", "-Command", command]};
        case "cmd":
            return {file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command]};
        case "bash":
            return {file: "bash", args: ["-lc", command]};
        case "sh":
        default:
            return {file: "/bin/sh", args: ["-lc", command]};
    }
}

export async function runShellCommand(
    def: ShellCommandDef,
    opts: {file?: string; timeoutMs?: number} = {},
): Promise<ShellRunResult> {
    const req = getNativeRequire();
    if (!req) throw new Error("Shell 命令仅支持思源桌面端（需要 Node 集成）");
    const cp = req("child_process");
    const command = expandShellCommand(def.command, def.shell, opts.file);
    const cwd = resolveCwd(def.cwd, opts.file);
    const spec = spawnSpec(def.shell, command);
    const timeoutMs = Math.max(1000, Math.min(10 * 60_000, opts.timeoutMs || DEFAULT_TIMEOUT));
    const started = Date.now();

    return await new Promise<ShellRunResult>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        let truncated = false;
        let timedOut = false;
        let settled = false;

        const append = (target: "stdout" | "stderr", chunk: any) => {
            const text = String(chunk ?? "");
            if (target === "stdout") {
                stdout += text;
                if (stdout.length > MAX_OUTPUT) {
                    stdout = stdout.slice(-MAX_OUTPUT);
                    truncated = true;
                }
            } else {
                stderr += text;
                if (stderr.length > MAX_OUTPUT) {
                    stderr = stderr.slice(-MAX_OUTPUT);
                    truncated = true;
                }
            }
        };

        let child: any;
        try {
            child = cp.spawn(spec.file, spec.args, {
                cwd: cwd || undefined,
                windowsHide: true,
                windowsVerbatimArguments: effectiveFlavor(def.shell) === "cmd",
                env: {...process.env, PYTHONIOENCODING: "utf-8"},
            });
        } catch (e) {
            reject(e);
            return;
        }

        const finish = (code: number, error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error && !stderr) stderr = error.message;
            resolve({
                command,
                cwd: cwd || "",
                code,
                stdout,
                stderr,
                durationMs: Date.now() - started,
                timedOut,
                truncated,
            });
        };

        const timer = setTimeout(() => {
            timedOut = true;
            try {
                child.kill();
            } catch {
                // 忽略
            }
        }, timeoutMs);

        child.stdout?.setEncoding?.("utf8");
        child.stderr?.setEncoding?.("utf8");
        child.stdout?.on("data", (chunk: any) => append("stdout", chunk));
        child.stderr?.on("data", (chunk: any) => append("stderr", chunk));
        child.on("error", (e: Error) => finish(-1, e));
        child.on("close", (code: number | null) => finish(typeof code === "number" ? code : -1));
    });
}
