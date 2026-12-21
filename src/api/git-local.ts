// 本地 Git 操作(桌面端):经 child_process.execFile 调 git CLI。
//
// 与 api/git-repo.ts 的分工:那边是 GitHub/Gitee 的 REST 后端(虚拟路径 github://…,
// 移动端可用);这边是用户磁盘上真实仓库的 git 命令(移动端没有 Node,一律不可用)。
//
// 安全:一律 execFile + 数组参数,**不经 shell**,所以路径/提交信息里的引号、$、反引号
// 都只是普通字符,不存在命令注入。windowsHide 避免 Windows 上弹黑框。
import {getNativeRequire} from "../utils/native-require";
import {dirname} from "../utils/path";
import {getWorkspacePath} from "../utils/system-path";

export interface GitStatusEntry {
    path: string;          // 相对仓库根;改名时是新路径
    origPath?: string;     // 改名/复制前的路径
    index: string;         // porcelain 的 X:暂存区状态
    worktree: string;      // porcelain 的 Y:工作区状态
    staged: boolean;
    unstaged: boolean;
    untracked: boolean;
    conflicted: boolean;
}

export interface GitStatus {
    root: string;
    branch: string | null; // detached HEAD 时为 null
    detached: boolean;
    head: string;          // 短 sha;空仓库(无提交)时为 ""
    upstream: string | null;
    ahead: number;
    behind: number;
    entries: GitStatusEntry[];
}

export interface GitLogEntry {
    sha: string;
    short: string;
    author: string;
    date: string;
    subject: string;
    parents: string[];
}

export interface GitBranch {
    name: string;
    current: boolean;
    remote: boolean;
    short: string;
}

export type GitSubmoduleState = "clean" | "modified" | "uninitialized" | "conflict";

export interface GitSubmodule {
    /** 相对主仓库根目录的子模块路径 */
    path: string;
    /** 子模块工作区绝对路径 */
    absPath: string;
    /** 主仓库索引记录的 gitlink 提交哈希 */
    sha: string;
    /** `git submodule status` 括号内的 describe 信息 */
    describe?: string;
    /** 与上一级仓库记录相比的状态（+ 已修改 / - 未初始化 / U 冲突 / 干净） */
    state: GitSubmoduleState;
    /** 是否已经初始化（未初始化无法读取分支/状态） */
    initialized: boolean;
    branch: string | null;
    upstream: string | null;
    ahead: number;
    behind: number;
    /** 子模块工作区是否有未提交改动 */
    dirty: boolean;
}

// 冲突状态码(porcelain v1 的 XY 组合)
const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

let available: boolean | null = null;
// 解析一次后缓存:优先 PATH 里的 git;Windows 桌面/快捷方式启动时进程 PATH 可能过期,
// 再按注册表 PATH、Git for Windows 安装记录、常见目录与各盘符查找(参考 obsidian-git)。
let resolvedGitExe: string | null | undefined;
let resolvingGit: Promise<string | null> | null = null;
// time-machine 设置的 git 可执行文件覆盖；非空时只探测/使用它，失败不回退自动探测
let gitExecutableOverride = "";

/** 设置 time-machine 的 gitPath；改变后清空解析缓存，后续 git 调用立即生效 */
export function setGitExecutableOverride(path: string | null | undefined): void {
    const clean = String(path ?? "").trim();
    if (clean === gitExecutableOverride) return;
    gitExecutableOverride = clean;
    resolvedGitExe = undefined;
    resolvingGit = null;
    available = null;
}

export function getGitExecutableOverride(): string {
    return gitExecutableOverride;
}

function cp(): any {
    const req = getNativeRequire();
    if (!req) throw new Error("本地 Git 操作需要思源桌面端(移动端没有 Node)");
    return req("child_process");
}

function isWindowsPlatform(): boolean {
    const platform = String((process as any)?.platform || "");
    if (platform) return platform === "win32";
    return /win/i.test(String((globalThis as any)?.navigator?.platform || ""));
}

function expandWindowsEnv(value: string): string {
    return String(value || "").replace(/%([^%]+)%/g, (whole, name: string) => {
        const env = (process as any)?.env || {};
        const key = Object.keys(env).find(k => k.toLowerCase() === String(name).toLowerCase());
        return key ? String(env[key] ?? whole) : whole;
    });
}

function parseRegStringValue(stdout: string): string | null {
    const m = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(stdout || ""));
    return m ? m[1].trim() : null;
}

function queryWindowsRegistry(cpMod: any, key: string, value: string): Promise<string | null> {
    return new Promise((resolve) => {
        try {
            const req = getNativeRequire();
            const pathMod = req?.("path");
            const regExe = pathMod?.join
                ? pathMod.join((process as any)?.env?.SystemRoot || "C:\\Windows", "System32", "reg.exe")
                : "reg.exe";
            cpMod.execFile(regExe, ["query", key, "/v", value], {
                encoding: "utf8",
                timeout: 3000,
                windowsHide: true,
                maxBuffer: 2 * 1024 * 1024,
            }, (err: any, stdout: string) => {
                if (err) { resolve(null); return; }
                resolve(parseRegStringValue(stdout));
            });
        } catch {
            resolve(null);
        }
    });
}

async function collectWindowsGitCandidates(cpMod: any): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const req = getNativeRequire();
    const fsMod = req?.("fs");
    const pathMod = req?.("path");
    const join = (...parts: string[]): string => pathMod?.join ? pathMod.join(...parts) : parts.join("\\");
    const add = (raw: string | null | undefined): void => {
        if (!raw) return;
        const expanded = expandWindowsEnv(raw).trim().replace(/^"|"$/g, "");
        if (!expanded) return;
        const key = expanded.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(expanded);
    };
    const env = (process as any)?.env || {};

    // 1) 注册表环境 PATH(进程 PATH 过期时这里通常是最新值)
    const regPaths = await Promise.all([
        queryWindowsRegistry(cpMod, "HKCU\\Environment", "Path"),
        queryWindowsRegistry(cpMod, "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "Path"),
    ]);
    const pathSources: string[] = [
        String(env.PATH || env.Path || ""),
        ...regPaths.map(v => expandWindowsEnv(v || "")),
    ];
    for (const source of pathSources) {
        for (const dir of String(source || "").split(";")) {
            const trimmed = dir.trim().replace(/^"|"$/g, "");
            if (!trimmed || !/git/i.test(trimmed)) continue;
            add(join(trimmed, "git.exe"));
        }
    }

    // 2) Git for Windows 安装器写入的 InstallPath(覆盖自定义目录如 D:\programs\Git)
    const installKeys = [
        "HKLM\\SOFTWARE\\GitForWindows",
        "HKCU\\SOFTWARE\\GitForWindows",
        "HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows",
    ];
    const installRoots = await Promise.all(installKeys.map(k => queryWindowsRegistry(cpMod, k, "InstallPath")));
    for (const raw of installRoots) {
        if (!raw) continue;
        const root = expandWindowsEnv(raw).replace(/^"|"$/g, "");
        add(join(root, "cmd", "git.exe"));
        add(join(root, "bin", "git.exe"));
    }

    // 3) 环境变量与常见包管理器位置
    for (const key of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"]) {
        const root = env[key];
        if (!root) continue;
        add(join(root, "Git", "cmd", "git.exe"));
        add(join(root, "Git", "bin", "git.exe"));
    }
    if (env.LOCALAPPDATA) {
        add(join(env.LOCALAPPDATA, "Programs", "Git", "cmd", "git.exe"));
        add(join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "git.exe"));
    }
    if (env.USERPROFILE) {
        add(join(env.USERPROFILE, "scoop", "apps", "git", "current", "cmd", "git.exe"));
    }
    if (env.ProgramData) {
        add(join(env.ProgramData, "chocolatey", "bin", "git.exe"));
    }

    // 4) 各盘符常见安装位置(自定义目录/便携版)
    const commonSubdirs: string[][] = [
        ["Program Files", "Git", "cmd", "git.exe"],
        ["Program Files (x86)", "Git", "cmd", "git.exe"],
        ["Program Files", "Git", "bin", "git.exe"],
        ["Git", "cmd", "git.exe"],
        ["programs", "Git", "cmd", "git.exe"],
        ["Programs", "Git", "cmd", "git.exe"],
        ["programs", "Git", "bin", "git.exe"],
        ["Programs", "Git", "bin", "git.exe"],
        ["tools", "Git", "cmd", "git.exe"],
        ["Software", "Git", "cmd", "git.exe"],
        ["PortableGit", "cmd", "git.exe"],
    ];
    if (fsMod?.existsSync) {
        const drives: string[] = [];
        for (let code = 67; code <= 89; code++) { // C: .. Y:
            const drive = `${String.fromCharCode(code)}:\\`;
            try {
                if (fsMod.existsSync(drive)) drives.push(drive);
            } catch { /* 个别盘符不可访问时跳过 */ }
        }
        for (const drive of drives) {
            for (const parts of commonSubdirs) add(join(drive, ...parts));
        }
    }
    return out;
}

function probeGitExecutable(cpMod: any, exe: string): Promise<boolean> {
    return new Promise((resolve) => {
        try {
            cpMod.execFile(exe, ["--version"], {
                encoding: "utf8",
                timeout: 6000,
                windowsHide: true,
            }, (err: any, stdout: string) => {
                resolve(!err && /git version/i.test(String(stdout || "")));
            });
        } catch {
            resolve(false);
        }
    });
}

async function resolveGitExecutable(): Promise<string | null> {
    if (resolvedGitExe !== undefined) return resolvedGitExe;
    if (resolvingGit) return resolvingGit;
    resolvingGit = (async (): Promise<string | null> => {
        const req = getNativeRequire();
        if (!req) return null;
        const cpMod = req("child_process");
        if (gitExecutableOverride) {
            // 参考 time-machine gitPath：自定义可执行文件优先，配错时不悄悄回退其它 git
            return (await probeGitExecutable(cpMod, gitExecutableOverride)) ? gitExecutableOverride : null;
        }
        if (await probeGitExecutable(cpMod, "git")) return "git";
        if (!isWindowsPlatform()) return null;
        const candidates = await collectWindowsGitCandidates(cpMod);
        for (const candidate of candidates) {
            if (await probeGitExecutable(cpMod, candidate)) return candidate;
        }
        return null;
    })().then((exe) => {
        resolvedGitExe = exe;
        return exe;
    }).catch(() => {
        resolvedGitExe = null;
        return null;
    }).finally(() => {
        resolvingGit = null;
    });
    return resolvingGit;
}

interface RunOpts {
    timeout?: number;
    // 读命令不该抢 index 锁:并发查状态时避免 "Unable to create index.lock"
    readOnly?: boolean;
    allowExit?: number[];
}

async function runGit(cwd: string, args: string[], opts: RunOpts = {}): Promise<string> {
    if (!getNativeRequire()) throw new Error("本地 Git 操作需要思源桌面端(移动端没有 Node)");
    const gitExe = await resolveGitExecutable();
    if (!gitExe) {
        throw new Error(gitExecutableOverride
            ? `找不到 Git 可执行文件：${gitExecutableOverride}（请检查 time-machine 的 Git 路径设置）`
            : "找不到 git 命令,请确认已安装 Git 并加入 PATH(Windows 也可直接安装 Git for Windows)");
    }
    return new Promise((resolve, reject) => {
        try {
            cp().execFile(gitExe, ["-c", "core.quotepath=false", ...args], {
                cwd,
                encoding: "utf8",
                timeout: opts.timeout ?? 30000,
                maxBuffer: 32 * 1024 * 1024,
                windowsHide: true,
                env: {
                    ...process.env,
                    // 鉴权失败时立刻报错,而不是挂在终端等输入(渲染进程里没人能回答)
                    GIT_TERMINAL_PROMPT: "0",
                    ...(opts.readOnly ? {GIT_OPTIONAL_LOCKS: "0"} : {}),
                },
            }, (err: any, stdout: string, stderr: string) => {
                const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
                if (err && !(opts.allowExit || []).includes(code)) {
                    reject(new Error(gitLocalErrorMessage(err, stdout, stderr, args)));
                    return;
                }
                resolve(String(stdout || ""));
            });
        } catch (e) {
            reject(new Error(`无法启动 git: ${(e as Error)?.message || e}`));
        }
    });
}

function gitLocalErrorMessage(err: any, stdout: string, stderr: string, args: string[]): string {
    const raw = String(stderr || stdout || err?.message || "").trim();
    const lower = raw.toLowerCase();
    if (err?.code === "ENOENT" || lower.includes("enoent")) {
        return "找不到 git 命令,请确认已安装 Git 并加入 PATH";
    }
    if (lower.includes("not a git repository")) {
        return "该目录不在 Git 仓库里";
    }
    if (lower.includes("timed out") || err?.killed) {
        return `git ${args[0] || ""} 超时,已中止`;
    }
    if (lower.includes("non-fast-forward") || lower.includes("fetch first") || lower.includes("rejected")) {
        return "推送被拒绝:远端有本地没有的提交,请先拉取合并";
    }
    if (lower.includes("authentication failed") || lower.includes("could not read username") || lower.includes("permission denied")) {
        return "Git 鉴权失败:请确认凭据管理器里存了可用凭据,或改用 SSH 远端";
    }
    if (lower.includes("conflict") && lower.includes("merge")) {
        return "合并产生冲突,请在改动列表里处理冲突文件后再提交(或中止合并)";
    }
    if (lower.includes("please tell me who you are")) {
        return "Git 未配置用户身份,请先设置 user.name 与 user.email";
    }
    if (lower.includes("index.lock")) {
        return "Git 索引被占用(可能有其他 git 进程在跑),稍后重试";
    }
    // 首行通常就是最有用的那句;git 的 hint 段落太长,截掉
    return raw.split("\n").filter(l => l.trim() && !l.trim().startsWith("hint:")).slice(0, 4).join("\n") || `git ${args[0] || ""} 失败`;
}

/**
 * 克隆远端仓库到 dest（桌面端，git CLI）。
 * - 只接受 https/git/ssh 的仓库 URL；调用方负责校验 owner/repo 形状
 * - dest 必须不存在；父目录自动创建
 * - 不经过 shell，仓库 URL 里的字符不会被解释成命令
 */
export async function cloneGitRepo(url: string, dest: string, timeout = 5 * 60_000): Promise<void> {
    if (!/^(https?:\/\/|git:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(url)) throw new Error(`不支持的仓库地址: ${url}`);
    const req = getNativeRequire();
    if (!req) throw new Error("克隆源码需要思源桌面端(移动端没有 Node)");
    const fs = req("fs");
    const parent = dirname(dest);
    if (parent) fs.mkdirSync(parent, {recursive: true});
    if (fs.existsSync(dest)) throw new Error(`目标目录已存在: ${dest}`);
    await runGit(parent || ".", ["clone", "--depth", "1", url, dest], {timeout});
}

/** 更新已克隆的仓库（快进拉取；本地有分叉/改动时失败而不强推）。 */
export async function pullGitRepo(dir: string, timeout = 2 * 60_000): Promise<void> {
    const req = getNativeRequire();
    if (!req) throw new Error("更新源码需要思源桌面端(移动端没有 Node)");
    const fs = req("fs");
    const pathMod = req("path");
    if (!fs.existsSync(pathMod.join(dir, ".git"))) throw new Error(`不是 Git 仓库: ${dir}`);
    await runGit(dir, ["pull", "--ff-only"], {timeout});
}

/** git CLI 是否可用(桌面端 + 已安装 git)。结果缓存:装没装 git 一个会话内不会变 */
export async function isGitLocalAvailable(): Promise<boolean> {
    if (available !== null) return available;
    if (!getNativeRequire()) {
        available = false;
        return false;
    }
    try {
        available = !!(await resolveGitExecutable());
    } catch {
        available = false;
    }
    return available;
}

/** 路径所属仓库根;不在仓库里返回 null。文件路径自动取所在目录 */
export async function findRepoRoot(path: string): Promise<string | null> {
    if (!path || !(await isGitLocalAvailable())) return null;
    const cwd = path.replace(/\\/g, "/");
    try {
        const out = await runGit(cwd, ["rev-parse", "--show-toplevel"], {timeout: 10000, readOnly: true});
        return out.trim().replace(/\\/g, "/") || null;
    } catch {
        // 目录不存在时 cwd 会失败,退回父目录再试一次(文件路径常见)
        try {
            const out = await runGit(dirname(cwd), ["rev-parse", "--show-toplevel"], {timeout: 10000, readOnly: true});
            return out.trim().replace(/\\/g, "/") || null;
        } catch {
            return null;
        }
    }
}

/**
 * limitToVault：当工作空间只是仓库的一部分时，返回相对仓库根的 pathspec（如 "data"）；
 * 工作空间与仓库根一致、工作空间在仓库外或拿不到路径时返回 ""（即仓库范围）。
 */
export function gitLocalVaultPathspec(root: string, limitToVault: boolean, vaultPath?: string): string {
    if (!limitToVault) return "";
    const normRoot = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const vault = String(vaultPath ?? getWorkspacePath() ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!normRoot || !vault) return "";
    const caseInsensitive = isWindowsPlatform() || /^[A-Za-z]:/.test(normRoot);
    const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot;
    const cmpVault = caseInsensitive ? vault.toLowerCase() : vault;
    if (cmpVault === cmpRoot) return "";
    if (!cmpVault.startsWith(cmpRoot + "/")) return "";
    const rel = vault.slice(normRoot.length + 1).replace(/^\/+|\/+$/g, "");
    return rel;
}

/** 判断子模块路径是否落在给定 scope pathspec 内（scope 为空表示整个仓库） */
function submoduleInScope(subPath: string, scope: string): boolean {
    const p = String(subPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const s = String(scope || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!s) return true;
    return p === s || p.startsWith(s + "/");
}

// porcelain v1 -z:分支头 "## …",条目 "XY path\0",改名额外跟一个 "oldpath\0"
// untracked-files 用 git 默认的 normal(未跟踪目录折叠成一条):all 在大仓库上
// 要遍历整棵未跟踪树,实测在整个工作区级别的仓库里 30s 都跑不完
export async function gitLocalStatus(root: string, opts: {pathspec?: string} = {}): Promise<GitStatus> {
    const args = ["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=normal"];
    const scope = String(opts.pathspec || "").trim();
    if (scope) args.push("--", scope);
    const out = await runGit(root, args, {readOnly: true, timeout: 60000});
    const parts = out.split("\0");
    const st: GitStatus = {
        root, branch: null, detached: false, head: "", upstream: null, ahead: 0, behind: 0, entries: [],
    };
    for (let i = 0; i < parts.length; i++) {
        const rec = parts[i];
        if (!rec) continue;
        if (rec.startsWith("## ")) {
            const head = rec.slice(3);
            // 空仓库(还没有任何提交):"No commits yet on main" / "Initial commit on main"
            const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(head);
            if (unborn) {
                st.branch = unborn[1];
            } else if (head.startsWith("HEAD (no branch)")) {
                st.detached = true;
            } else {
                // "main...origin/main [ahead 1, behind 2]" / "main" / "release/1.2"
                // 分支名可以含 ".",所以这里不能用 [^.]+ 截断
                const m = /^(.+?)(?:\.\.\.(\S+))?(?:\s+\[(.+)\])?$/.exec(head);
                st.branch = m?.[1] || null;
                st.upstream = m?.[2] || null;
                const flags = m?.[3] || "";
                st.ahead = Number(/ahead (\d+)/.exec(flags)?.[1] || 0);
                st.behind = Number(/behind (\d+)/.exec(flags)?.[1] || 0);
            }
            continue;
        }
        if (rec.length < 4) continue;
        const xy = rec.slice(0, 2);
        const path = rec.slice(3);
        const renamed = xy.includes("R") || xy.includes("C");
        const origPath = renamed ? (parts[++i] || undefined) : undefined;
        const untracked = xy === "??";
        const conflicted = CONFLICT_CODES.has(xy);
        st.entries.push({
            path,
            origPath,
            index: xy[0],
            worktree: xy[1],
            untracked,
            conflicted,
            staged: !untracked && !conflicted && xy[0] !== " " && xy[0] !== "?",
            unstaged: conflicted || (xy[1] !== " " && xy[1] !== "?"),
        });
    }
    try {
        st.head = (await runGit(root, ["rev-parse", "--short", "HEAD"], {timeout: 10000, readOnly: true})).trim();
    } catch {
        st.head = "";   // 空仓库还没有 HEAD
    }
    return st;
}

/** 工作区/暂存区 diff。untracked=true 时把未跟踪文件合成全新增 diff(git diff 对它无输出) */
export async function gitLocalDiff(root: string, opts: {staged?: boolean; path?: string; untracked?: boolean} = {}): Promise<string> {
    if (opts.untracked && opts.path) {
        const req = getNativeRequire()!;
        const fs = req("fs") as typeof import("fs");
        const full = `${root}/${opts.path}`;
        try {
            const st = await fs.promises.stat(full);
            if (st.size > 2 * 1024 * 1024) return `文件过大(${Math.round(st.size / 1024)}KB),未展开`;
            const text = await fs.promises.readFile(full, "utf8");
            const lines = text.split("\n");
            if (lines[lines.length - 1] === "") lines.pop();
            return `--- /dev/null\n+++ b/${opts.path}\n@@ -0,0 +1,${lines.length} @@\n`
                + lines.map(l => "+" + l).join("\n") + "\n";
        } catch (e) {
            return `无法读取文件: ${(e as Error)?.message || e}`;
        }
    }
    const args = ["diff", "--no-color", "--no-ext-diff"];
    if (opts.staged) args.push("--cached");
    if (opts.path) args.push("--", opts.path);
    return await runGit(root, args, {readOnly: true});
}

/** 丢弃改动:untracked=true 删除未跟踪文件;已跟踪文件同时撤销暂存区与工作区改动回到 HEAD */
export async function gitLocalDiscard(root: string, paths: string[], untracked = false): Promise<void> {
    if (paths.length === 0) return;
    if (untracked) {
        await runGit(root, ["clean", "-fd", "--", ...paths]);
        return;
    }
    try {
        await runGit(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...paths]);
    } catch {
        // 老版本 git 或空仓库没有 HEAD 时退回 checkout
        await runGit(root, ["checkout", "--", ...paths]);
    }
}

/** 同步:先尝试 pull --rebase,再推送当前分支(无上游自动建立跟踪) */
export async function gitLocalSync(
    root: string,
    opts: {updateSubmodules?: boolean; pushSubmodules?: boolean; pathspec?: string} = {},
): Promise<string> {
    let pullOut = "";
    try {
        pullOut = await gitLocalPull(root, {
            rebase: true,
            updateSubmodules: opts.updateSubmodules === true,
            pathspec: opts.pathspec,
        });
    } catch (e) {
        const msg = (e as Error)?.message || "";
        // 没有上游/远端时跳过 pull,仍然允许 push 报出更准确的问题
        if (!/no tracking|no upstream|does not have any commits|no such remote/i.test(msg)) throw e;
    }
    const pushOut = await gitLocalPushCurrent(root, {
        pushSubmodules: opts.pushSubmodules === true,
        pathspec: opts.pathspec,
    });
    return [pullOut, pushOut].filter(Boolean).join("\n").trim();
}

export async function gitLocalStage(root: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await runGit(root, ["add", "--", ...paths]);
}

export async function gitLocalUnstage(root: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    // 空仓库还没有 HEAD,reset 会失败;此时用 rm --cached 把文件退回未跟踪
    let hasHead = true;
    try {
        await runGit(root, ["rev-parse", "--verify", "HEAD"], {timeout: 10000, readOnly: true});
    } catch {
        hasHead = false;
    }
    if (hasHead) await runGit(root, ["reset", "-q", "HEAD", "--", ...paths]);
    else await runGit(root, ["rm", "--cached", "-q", "--", ...paths]);
}

export async function gitLocalCommit(root: string, message: string, opts: {amend?: boolean} = {}): Promise<string> {
    const msg = (message || "").trim();
    if (opts.amend) {
        const args = ["commit", "--amend"];
        args.push(msg ? "-m" : "--no-edit");
        if (msg) args.push(msg);
        const out = await runGit(root, args, {timeout: 60000});
        return out.trim();
    }
    if (!msg) throw new Error("提交信息不能为空");
    const out = await runGit(root, ["commit", "-m", msg], {timeout: 60000});
    return out.trim();
}

/**
 * 只提交指定路径（先 git add 再 git commit -- <paths>）。
 * 用于批量操作自动提交：不会把索引里其他无关的已暂存改动一起提交。
 */
export async function gitLocalCommitPaths(root: string, message: string, paths: string[]): Promise<string> {
    const msg = (message || "").trim();
    if (!msg) throw new Error("提交信息不能为空");
    const clean = Array.from(new Set((paths || []).filter(Boolean)));
    if (clean.length === 0) throw new Error("没有可提交的文件");
    await gitLocalStage(root, clean);
    await runGit(root, ["commit", "-m", msg, "--", ...clean], {timeout: 60000});
    // 返回短哈希，供操作历史/提示直接展示
    const sha = await runGit(root, ["rev-parse", "--short", "HEAD"], {timeout: 10000, readOnly: true});
    return sha.trim();
}

/** 获取远端更新(不合并工作区):fetch --all --prune */
export interface GitRevertResult {
    isConflict: boolean;
    output: string;
}

/**
 * 回退一个提交（git revert --no-edit）。不自动中止冲突：冲突时保留仓库 mid-revert 状态供用户解决。
 * 返回是否停在冲突；非冲突的失败抛错。
 */
export async function gitLocalRevertCommit(root: string, sha: string): Promise<GitRevertResult> {
    const rev = String(sha || "").trim();
    if (!rev) throw new Error("缺少要回退的提交哈希");
    await runGit(root, ["rev-parse", "--verify", `${rev}^{commit}`], {readOnly: true, timeout: 10000});
    const out = await runGit(root, ["revert", "--no-edit", rev], {allowExit: [1], timeout: 120000});
    const status = await gitLocalStatus(root).catch(() => null);
    if (status?.entries?.some(e => e.conflicted)) {
        return {isConflict: true, output: String(out || "").trim()};
    }
    // exit code 1 且没有冲突条目：说明 revert 本身失败（例如空提交/找不到提交）
    if (!out && await gitLocalIsReverting(root)) {
        return {isConflict: true, output: ""};
    }
    if (!String(out || "").trim()) throw new Error("git revert 失败");
    return {isConflict: false, output: String(out || "").trim()};
}

/** 是否处于 revert 进行中（REVERT_HEAD 存在）。 */
export async function gitLocalIsReverting(root: string): Promise<boolean> {
    try {
        await runGit(root, ["rev-parse", "--verify", "-q", "REVERT_HEAD"], {readOnly: true, timeout: 10000});
        return true;
    } catch {
        return false;
    }
}

/** 中止进行中的 revert，回到 revert 前状态。 */
export async function gitLocalRevertAbort(root: string): Promise<void> {
    await runGit(root, ["revert", "--abort"], {timeout: 60000});
}

export async function gitLocalFetch(root: string, remote?: string): Promise<string> {
    const args = remote ? ["fetch", remote, "--prune"] : ["fetch", "--all", "--prune"];
    const out = await runGit(root, args, {timeout: 180000});
    return out.trim();
}

/** 删除本地分支;未合并时 force=false 会失败,由调用方确认后 force=true 重试 */
export async function gitLocalDeleteBranch(root: string, branch: string, force = false): Promise<void> {
    const name = (branch || "").trim();
    if (!name) throw new Error("分支名不能为空");
    await runGit(root, ["branch", force ? "-D" : "-d", "--", name], {timeout: 60000});
}

/** 初始化新仓库 */
export async function gitLocalInit(root: string): Promise<void> {
    await runGit(root, ["init"], {timeout: 60000});
}

/** 把仓库内相对路径追加进 .gitignore(已存在则跳过) */
export async function gitLocalAddIgnore(root: string, relPath: string): Promise<boolean> {
    const rel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!rel) return false;
    const req = getNativeRequire()!;
    const fs = req("fs") as typeof import("fs");
    const pathMod = req("path") as typeof import("path");
    const file = pathMod.join(root, ".gitignore");
    const entry = `/${rel}`;
    let current = "";
    try { current = await fs.promises.readFile(file, "utf8"); } catch { /* 还没有 .gitignore */ }
    const lines = current.split(/\r?\n/).map(l => l.trim());
    const norm = (s: string) => s.replace(/^\/+|\/+$/g, "");
    if (lines.some(l => l && norm(l) === rel)) return false;
    const prefix = current && !/\n$/.test(current) ? "\n" : "";
    await fs.promises.writeFile(file, `${current}${prefix}${entry}\n`, "utf8");
    return true;
}

export async function gitLocalPush(root: string, opts: {remote?: string; branch?: string; setUpstream?: boolean} = {}): Promise<string> {
    const args = ["push"];
    if (opts.setUpstream) args.push("--set-upstream");
    if (opts.remote) args.push(opts.remote);
    if (opts.branch) args.push(opts.branch);
    // 输出在 stderr(git 的进度信息一律走 stderr),所以两边都收
    return await runGit(root, args, {timeout: 180000});
}

export async function gitLocalPull(
    root: string,
    opts: {rebase?: boolean; updateSubmodules?: boolean; pathspec?: string} = {},
): Promise<string> {
    if (opts.updateSubmodules) {
        await gitLocalUpdateSubmodules(root, {
            remote: true,
            merge: true,
            recursive: true,
            pathspec: opts.pathspec,
        });
    }
    const args = ["pull"];
    if (opts.rebase) args.push("--rebase");
    return await runGit(root, args, {timeout: 180000});
}

/** 中止进行中的合并,回到合并前状态(拉取撞出冲突时的退路) */
export async function gitLocalMergeAbort(root: string): Promise<void> {
    await runGit(root, ["merge", "--abort"], {timeout: 60000});
}

/** 推送当前分支:有上游直接推,没有则挑一个远端建立跟踪(优先 origin) */
export async function gitLocalPushCurrent(
    root: string,
    opts: {pushSubmodules?: boolean; pathspec?: string} = {},
): Promise<string> {
    const outParts: string[] = [];
    if (opts.pushSubmodules) {
        const subOut = await gitLocalPushSubmodules(root, opts.pathspec);
        if (subOut) outParts.push(subOut);
    }
    const st = await gitLocalStatus(root, opts.pathspec ? {pathspec: opts.pathspec} : {});
    if (st.upstream) {
        outParts.push(await gitLocalPush(root));
        return outParts.filter(Boolean).join("\n").trim();
    }
    const remotes = await gitLocalRemotes(root).catch(() => []);
    const remote = remotes.find(r => r.name === "origin")?.name || remotes[0]?.name;
    if (!remote) {
        if (opts.pushSubmodules) return outParts.filter(Boolean).join("\n").trim() || "子模块无需推送";
        throw new Error("该仓库没有配置远端,无法推送。请先 git remote add");
    }
    outParts.push(await gitLocalPush(root, {setUpstream: true, remote, branch: st.branch || undefined}));
    return outParts.filter(Boolean).join("\n").trim();
}

/**
 * 列出仓库子模块（支持嵌套 --recursive）。
 * 已初始化子模块会读取其分支、上游、领先/落后数量和工作区脏状态；未初始化子模块仅返回记录信息。
 * scope 为相对仓库根的 pathspec（limitToVault 时传工作空间子路径），只保留落在范围内的子模块。
 */
export async function gitLocalSubmodules(
    root: string,
    opts: {scope?: string; withStatus?: boolean} = {},
): Promise<GitSubmodule[]> {
    const out = await runGit(root, ["submodule", "status", "--recursive"], {readOnly: true, timeout: 30000});
    const normRoot = String(root || "").replace(/\\/g, "/").replace(/\/+$/, "");
    const result: GitSubmodule[] = [];
    for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        const m = /^([ +\-U])([0-9a-fA-F]{40})\s+(.+?)(?:\s+\(([^)]*)\))?$/.exec(line);
        if (!m) continue;
        const prefix = m[1];
        const subPath = m[3].replace(/\\/g, "/");
        if (!submoduleInScope(subPath, String(opts.scope || ""))) continue;
        const state: GitSubmoduleState = prefix === "+" ? "modified"
            : prefix === "-" ? "uninitialized"
            : prefix === "U" ? "conflict" : "clean";
        const absPath = `${normRoot}/${subPath}`;
        const initialized = prefix !== "-";
        let branch: string | null = null;
        let upstream: string | null = null;
        let ahead = 0;
        let behind = 0;
        let dirty = false;
        if (initialized && opts.withStatus !== false) {
            try {
                const st = await gitLocalStatus(absPath);
                branch = st.branch;
                upstream = st.upstream;
                ahead = st.ahead;
                behind = st.behind;
                dirty = st.entries.length > 0;
            } catch {
                // 子模块目录缺失/损坏时保留基础信息，不让整个列表失败
            }
        }
        result.push({
            path: subPath,
            absPath,
            sha: m[2],
            describe: m[4] || undefined,
            state,
            initialized,
            branch,
            upstream,
            ahead,
            behind,
            dirty,
        });
    }
    return result;
}

/**
 * 更新子模块：
 * - 默认 `git submodule update --init --recursive`（检出父仓库记录的提交）
 * - remote=true 时加 `--remote` 与 `--merge`/`--rebase`，按子模块跟踪分支拉取最新提交
 * - 传 pathspec 时只更新该范围（limitToVault）
 */
export async function gitLocalUpdateSubmodules(
    root: string,
    opts: {init?: boolean; recursive?: boolean; remote?: boolean; merge?: boolean; rebase?: boolean; pathspec?: string} = {},
): Promise<string> {
    const args = ["submodule", "update"];
    if (opts.init !== false) args.push("--init");
    if (opts.recursive !== false) args.push("--recursive");
    if (opts.remote) {
        args.push("--remote");
        if (opts.rebase) args.push("--rebase");
        else if (opts.merge !== false) args.push("--merge");
    }
    const scope = String(opts.pathspec || "").trim();
    if (scope) args.push("--", scope);
    const out = await runGit(root, args, {timeout: 180000});
    return out.trim();
}

/**
 * 推送已配置跟踪分支且本地领先的子模块（对应 obsidian-git updateSubmodules 的 push 行为）。
 * 没有领先的子模块返回空串；不修改主仓库状态。
 */
export async function gitLocalPushSubmodules(root: string, pathspec = ""): Promise<string> {
    const subs = await gitLocalSubmodules(root, {scope: pathspec, withStatus: true});
    const pushed: string[] = [];
    for (const sub of subs) {
        if (!sub.initialized || !sub.upstream || sub.ahead <= 0) continue;
        try {
            await gitLocalPush(sub.absPath);
            pushed.push(sub.path);
        } catch (e) {
            throw new Error(`子模块 ${sub.path} 推送失败：${(e as Error)?.message || e}`);
        }
    }
    return pushed.length ? `已推送子模块：${pushed.join(", ")}` : "";
}

export async function gitLocalBranches(root: string): Promise<GitBranch[]> {
    // 用完整 refname 判断本地/远端:本地分支名也可以含 "/",靠短名猜会错
    const out = await runGit(root, [
        "for-each-ref", "--format=%(refname)%00%(refname:short)%00%(objectname:short)%00%(HEAD)",
        "refs/heads", "refs/remotes",
    ], {readOnly: true});
    const list: GitBranch[] = [];
    for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        const [ref, name, short, head] = line.split("\0");
        // origin/HEAD 是符号引用不是分支;它的 refname:short 会被 git 缩成 "origin",
        // 所以必须按完整 refname 判断,按短名过滤会漏
        if (!ref || !name || ref.endsWith("/HEAD")) continue;
        list.push({name, short: short || "", current: head === "*", remote: ref.startsWith("refs/remotes/")});
    }
    return list;
}

export async function gitLocalCheckout(
    root: string,
    branch: string,
    create = false,
    opts: {recurseSubmodules?: boolean} = {},
): Promise<void> {
    if (create) {
        await runGit(root, ["checkout", "-b", branch], {timeout: 60000});
    } else if (branch.includes("/")) {
        // 远端分支(origin/feature/x):切到同名本地跟踪分支,而不是 detached HEAD
        const exists = async (ref: string): Promise<boolean> => {
            try {
                await runGit(root, ["rev-parse", "--verify", ref], {timeout: 10000, readOnly: true});
                return true;
            } catch { return false; }
        };
        if (!(await exists(`refs/heads/${branch}`)) && await exists(`refs/remotes/${branch}`)) {
            const local = branch.slice(branch.indexOf("/") + 1);
            if (await exists(`refs/heads/${local}`)) {
                await runGit(root, ["checkout", local], {timeout: 60000});
            } else {
                await runGit(root, ["checkout", "-b", local, "--track", branch], {timeout: 60000});
            }
            await checkoutSubmoduleBranches(root, branch.includes("/") ? branch.slice(branch.indexOf("/") + 1) : branch, opts);
            return;
        }
        await runGit(root, ["checkout", branch], {timeout: 60000});
    } else {
        await runGit(root, ["checkout", branch], {timeout: 60000});
    }
    if (!create) await checkoutSubmoduleBranches(root, branch, opts);
}

/**
 * 递归切换子模块分支（obsidian-git submoduleRecurseCheckout）：
 * 仅当子模块本地存在同名分支时切换；子模块不存在该分支则保持当前检出不变。
 * 新建分支时不递归（与上游一致：只对已有分支 checkout 生效）。
 */
async function checkoutSubmoduleBranches(root: string, branch: string, opts: {recurseSubmodules?: boolean}): Promise<void> {
    if (!opts.recurseSubmodules) return;
    let subs: GitSubmodule[] = [];
    try { subs = await gitLocalSubmodules(root, {withStatus: false}); } catch { return; }
    for (const sub of subs) {
        if (!sub.initialized) continue;
        try {
            const branches = await gitLocalBranches(sub.absPath);
            if (!branches.some(b => !b.remote && b.name === branch)) continue;
            await runGit(sub.absPath, ["checkout", branch], {timeout: 60000});
        } catch (e) {
            throw new Error(`主仓库已切换，但子模块 ${sub.path} 切换分支失败：${(e as Error)?.message || e}`);
        }
    }
}

/** 只读执行任意 Git 子命令（不经 shell，供参考资源管理等读取上游历史使用）。 */
export async function gitLocalRead(root: string, args: string[], timeout = 15000): Promise<string> {
    return runGit(root, args, {timeout, readOnly: true});
}

export async function gitLocalLog(root: string, opts: {limit?: number; path?: string} = {}): Promise<GitLogEntry[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    const args = ["log", `-n${limit}`, "--date=iso", "--pretty=format:%H%x00%h%x00%an%x00%ad%x00%s%x00%P"];
    if (opts.path) args.push("--", opts.path);
    // 空仓库没有提交,git log 回 128:当成空历史而不是报错
    const out = await runGit(root, args, {readOnly: true, allowExit: [128]});
    const list: GitLogEntry[] = [];
    for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        const [sha, short, author, date, subject, parents] = line.split("\0");
        if (!sha) continue;
        list.push({sha, short: short || "", author: author || "", date: date || "", subject: subject || "", parents: (parents || "").split(" ").filter(Boolean)});
    }
    return list;
}

/** 单个提交的改动(带 patch);path 给定时只看该文件 */
export async function gitLocalShow(root: string, sha: string, path?: string): Promise<string> {
    const args = ["show", "--no-color", "--no-ext-diff", "--format=commit %H%nAuthor: %an%nDate:   %ad%n%n    %s%n", sha];
    if (path) args.push("--", path);
    return await runGit(root, args, {readOnly: true});
}

/** 任意两个提交之间的差异(带 patch);path 给定时只看该文件/文件夹 */
export async function gitLocalDiffRange(root: string, from: string, to: string, path?: string): Promise<string> {
    const args = ["diff", "--no-color", "--no-ext-diff", "--find-renames", from, to];
    if (path) args.push("--", path);
    return await runGit(root, args, {readOnly: true});
}

export interface GitFileHistory {
    root: string;
    relPath: string;
    entries: GitLogEntry[];
}

/** 文件所在的 Git 仓库根与相对路径；不在仓库里返回 null */
export async function gitLocalFileHistory(filePath: string, limit = 20): Promise<GitFileHistory | null> {
    const root = await findRepoRoot(filePath);
    if (!root) return null;
    const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const normFile = String(filePath || "").replace(/\\/g, "/");
    if (!normFile.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) return null;
    const relPath = normFile.slice(normRoot.length + 1);
    if (!relPath) return null;
    const entries = await gitLocalLog(root, {limit, path: relPath});
    return {root, relPath, entries};
}

/** 某个 revision 下文件的完整内容;该 revision 不存在此文件(新增前/删除后/根提交父提交)时返回空串 */
export async function gitLocalFileAt(root: string, rev: string, relPath: string): Promise<string> {
    return await runGit(root, ["show", `${rev}:${relPath}`], {
        readOnly: true, allowExit: [128], timeout: 30000,
    });
}

/** 某个提交(相对父提交)实际改到的文件路径;path 给定时只看该文件/文件夹 */
export async function gitLocalCommitFiles(root: string, sha: string, path?: string): Promise<string[]> {
    const args = ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-M", sha];
    if (path) args.push("--", path);
    const out = await runGit(root, args, {readOnly: true, allowExit: [128], timeout: 30000});
    const files: string[] = [];
    const seen = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
        const p = line.trim();
        if (!p || seen.has(p)) continue;
        seen.add(p);
        files.push(p);
    }
    return files;
}

/** 读取某个提交里该文件的完整内容（不是 patch） */
export async function gitLocalFileAtCommit(root: string, sha: string, relPath: string): Promise<string> {
    return await gitLocalFileAt(root, sha, relPath);
}

export async function gitLocalRemotes(root: string): Promise<{name: string; url: string}[]> {
    const out = await runGit(root, ["remote", "-v"], {readOnly: true});
    const map = new Map<string, string>();
    for (const line of out.split("\n")) {
        const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
        if (m) map.set(m[1], m[2]);
    }
    return [...map.entries()].map(([name, url]) => ({name, url}));
}

function validateRemoteName(name: string): string {
    const n = String(name || "").trim();
    if (!/^[A-Za-z0-9._-]+$/.test(n)) throw new Error("远端名只能包含字母、数字、点、下划线和短横线");
    return n;
}

function validateRemoteUrl(url: string): string {
    const u = String(url || "").trim();
    if (!u || u.startsWith("-")) throw new Error("远端地址不能为空或以 - 开头");
    return u;
}

/** 新增远端：git remote add <name> <url> */
export async function gitLocalAddRemote(root: string, name: string, url: string): Promise<void> {
    const n = validateRemoteName(name);
    const u = validateRemoteUrl(url);
    await runGit(root, ["remote", "add", n, u], {timeout: 30000});
}

/** 修改已有远端的 URL：git remote set-url <name> <url> */
export async function gitLocalSetRemoteUrl(root: string, name: string, url: string): Promise<void> {
    const n = validateRemoteName(name);
    const u = validateRemoteUrl(url);
    await runGit(root, ["remote", "set-url", n, u], {timeout: 30000});
}

/** 删除远端：git remote remove <name> */
export async function gitLocalRemoveRemote(root: string, name: string): Promise<void> {
    const n = validateRemoteName(name);
    await runGit(root, ["remote", "remove", n], {timeout: 30000});
}

/** 读取仓库根目录的 .gitignore；不存在返回空串 */
export async function gitLocalReadGitignore(root: string): Promise<string> {
    const req = getNativeRequire();
    if (!req) throw new Error("编辑 .gitignore 需要思源桌面端(移动端没有 Node)");
    const fs = req("fs");
    const pathMod = req("path");
    const file = pathMod.join(root, ".gitignore");
    try {
        return fs.existsSync(file) ? String(fs.readFileSync(file, "utf8")) : "";
    } catch {
        return "";
    }
}

/** 覆盖写仓库根目录的 .gitignore */
export async function gitLocalWriteGitignore(root: string, content: string): Promise<void> {
    const req = getNativeRequire();
    if (!req) throw new Error("编辑 .gitignore 需要思源桌面端(移动端没有 Node)");
    const fs = req("fs");
    const pathMod = req("path");
    const file = pathMod.join(root, ".gitignore");
    const body = String(content ?? "");
    fs.writeFileSync(file, body && !body.endsWith("\n") ? body + "\n" : body, "utf8");
}

export interface GitBlameLine {
    /** 1-based 行号（工作区文件当前行号） */
    line: number;
    /** 完整 commit hash；未提交的工作区行是空串 */
    sha: string;
    shortSha: string;
    author: string;
    /** author-time（毫秒）；未提交/未知为 0 */
    timestamp: number;
    /** 本地日期 YYYY-MM-DD；未提交/未知为空串 */
    date: string;
}

/**
 * 逐行 git blame（行作者信息）。filePath 必须是仓库内的本地文件路径。
 * - 未提交的工作区行或仓库外文件返回对应行 sha=""（调用方显示 +++)
 * - 文件未跟踪/尚无提交/blame 失败返回 null（不报错、不打扰编辑）
 */
export async function gitLocalBlame(filePath: string): Promise<GitBlameLine[] | null> {
    try {
        const root = await findRepoRoot(filePath);
        if (!root) return null;
        const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
        const normFile = String(filePath || "").replace(/\\/g, "/");
        if (!normFile.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) return null;
        const relPath = normFile.slice(normRoot.length + 1);
        if (!relPath) return null;
        const out = await runGit(root, ["blame", "--line-porcelain", "--", relPath], {
            readOnly: true, allowExit: [128], timeout: 30000,
        });
        const result: GitBlameLine[] = [];
        let curSha = "";
        let curLine = 0;
        let curAuthor = "";
        let curTime = 0;
        const flush = (): void => {
            if (!curLine) return;
            const ts = curTime > 0 ? curTime * 1000 : 0;
            const d = ts > 0 ? new Date(ts) : null;
            const pad = (n: number): string => String(n).padStart(2, "0");
            result.push({
                line: curLine,
                sha: curSha,
                shortSha: curSha.slice(0, 7),
                author: curAuthor,
                timestamp: ts,
                date: d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : "",
            });
        };
        for (const raw of out.split(/\r?\n/)) {
            if (/^[0-9a-f]{40}\s+\d+\s+\d+(\s+\d+)?$/.test(raw)) {
                flush();
                const parts = raw.split(/\s+/);
                curSha = /^0+$/.test(parts[0]) ? "" : parts[0];
                curLine = Number(parts[2]) || 0;
                curAuthor = "";
                curTime = 0;
            } else if (raw.startsWith("author ")) {
                curAuthor = raw.slice(7).trim();
            } else if (raw.startsWith("author-time ")) {
                curTime = Number(raw.slice(12).trim()) || 0;
            }
        }
        flush();
        return result;
    } catch {
        return null;
    }
}

export interface GitDiffHunk {
    /** 第几个 hunk（0-based） */
    index: number;
    /** hunk 头行 `@@ -a,b +c,d @@ ...` */
    header: string;
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    /** 可用于 `git apply` 的完整补丁（文件头 + 该 hunk） */
    patch: string;
}

export interface GitFileDiff {
    root: string;
    relPath: string;
    /** git diff 的完整输出 */
    patch: string;
    hunks: GitDiffHunk[];
}

/** 解析 `git diff -U0` 输出：保留每个 hunk 的文件头和完整补丁，供 stage/reset 单独 apply */
export function parseGitDiffHunks(patch: string): GitDiffHunk[] {
    const rawLines = String(patch || "").replace(/\r\n/g, "\n").split("\n");
    if (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const fileHeader: string[] = [];
    const hunks: GitDiffHunk[] = [];
    let current: {header: string; oldStart: number; oldLines: number; newStart: number; newLines: number; body: string[]} | null = null;

    const pushCurrent = (): void => {
        if (!current) return;
        // 去掉 hunk 尾部空行（split 产生的空串），但保留 `\ No newline at end of file`
        while (current.body.length > 1 && current.body[current.body.length - 1] === "") current.body.pop();
        const text = [...fileHeader, ...current.body].join("\n").replace(/\n+$/, "") + "\n";
        hunks.push({
            index: hunks.length,
            header: current.header,
            oldStart: current.oldStart,
            oldLines: current.oldLines,
            newStart: current.newStart,
            newLines: current.newLines,
            patch: text,
        });
        current = null;
    };

    for (const line of rawLines) {
        if (line.startsWith("@@ ")) {
            pushCurrent();
            const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
            if (!m) continue;
            current = {
                header: line,
                oldStart: Number(m[1]) || 0,
                oldLines: m[2] === undefined ? 1 : Number(m[2]) || 0,
                newStart: Number(m[3]) || 0,
                newLines: m[4] === undefined ? 1 : Number(m[4]) || 0,
                body: [line],
            };
        } else if (current) {
            // 单路径 diff 只有一组文件头；遇到下一个文件头时收尾（防御性处理）
            if (line.startsWith("diff --git ")) {
                pushCurrent();
                continue;
            }
            current.body.push(line);
        } else {
            fileHeader.push(line);
        }
    }
    pushCurrent();
    return hunks;
}

async function resolveRepoRelPath(filePath: string): Promise<{root: string; relPath: string} | null> {
    const root = await findRepoRoot(filePath);
    if (!root) return null;
    const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const normFile = String(filePath || "").replace(/\\/g, "/");
    if (!normFile.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) return null;
    const relPath = normFile.slice(normRoot.length + 1);
    if (!relPath) return null;
    return {root, relPath};
}

/**
 * 读取单个文件的「工作区 vs 暂存区」逐 hunk diff（-U0）。
 * 编辑区变更标记 / 暂存 hunk / 还原 hunk 使用此 diff，stage/reset 可直接作用于该补丁。
 */
export async function gitLocalFileDiff(filePath: string): Promise<GitFileDiff | null> {
    try {
        const info = await resolveRepoRelPath(filePath);
        if (!info) return null;
        const patch = await runGit(info.root, [
            "diff", "--no-color", "--no-ext-diff", "--unified=0", "--", info.relPath,
        ], {readOnly: true, timeout: 30000});
        return {root: info.root, relPath: info.relPath, patch, hunks: parseGitDiffHunks(patch)};
    } catch {
        return null;
    }
}

async function applyGitPatchText(root: string, patch: string, args: string[]): Promise<void> {
    const text = String(patch || "");
    if (!text.trim()) throw new Error("补丁为空");
    const req = getNativeRequire();
    if (!req) throw new Error("操作 Git Hunk 需要思源桌面端(移动端没有 Node)");
    const fs = req("fs");
    const os = req("os");
    const pathMod = req("path");
    const dir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "syfe-git-hunk-"));
    try {
        const file = pathMod.join(dir, "hunk.patch");
        fs.writeFileSync(file, text.endsWith("\n") ? text : text + "\n", "utf8");
        await runGit(root, [...args, file], {timeout: 30000});
    } finally {
        try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* 临时目录清理失败忽略 */ }
    }
}

/** 暂存单个 hunk：把工作区→暂存区的补丁写入 index（不改工作区文件） */
export async function gitLocalStageHunk(filePath: string, patch: string): Promise<void> {
    const info = await resolveRepoRelPath(filePath);
    if (!info) throw new Error("该文件不在 Git 仓库里");
    await applyGitPatchText(info.root, patch, [
        "apply", "--cached", "--unidiff-zero", "--recount", "--whitespace=nowarn",
    ]);
}

/** 还原（丢弃）单个 hunk 的工作区改动：反向应用补丁到工作区文件（不动暂存区） */
export async function gitLocalResetHunk(filePath: string, patch: string): Promise<void> {
    const info = await resolveRepoRelPath(filePath);
    if (!info) throw new Error("该文件不在 Git 仓库里");
    await applyGitPatchText(info.root, patch, [
        "apply", "--reverse", "--unidiff-zero", "--recount", "--whitespace=nowarn",
    ]);
}

/** 暂存整个仓库的全部改动（含未跟踪文件与删除）；可传 pathspec 限定范围 */
export async function gitLocalStageAll(root: string, pathspec = ""): Promise<void> {
    const scope = String(pathspec || "").trim() || ".";
    await runGit(root, ["add", "-A", "--", scope], {timeout: 120000});
}

/** 自动备份：暂存全部改动并提交；没有可提交内容时返回 committed=false（不报错） */
export async function gitLocalCommitAll(
    root: string,
    message: string,
    opts: {pathspec?: string} = {},
): Promise<{committed: boolean; output: string}> {
    const pathspec = String(opts.pathspec || "").trim();
    await gitLocalStageAll(root, pathspec);
    const st = await gitLocalStatus(root, pathspec ? {pathspec} : {});
    const hasStaged = st.entries.some(e => e.staged || e.conflicted);
    if (!hasStaged) return {committed: false, output: ""};
    const output = await gitLocalCommit(root, message);
    return {committed: true, output};
}

/** 仅提交已暂存改动（不自动暂存任何文件）；没有暂存内容时返回 committed=false */
export async function gitLocalCommitStaged(
    root: string,
    message: string,
    opts: {pathspec?: string} = {},
): Promise<{committed: boolean; output: string}> {
    const pathspec = String(opts.pathspec || "").trim();
    const st = await gitLocalStatus(root, pathspec ? {pathspec} : {});
    const hasStaged = st.entries.some(e => e.staged || e.conflicted);
    if (!hasStaged) return {committed: false, output: ""};
    const output = await gitLocalCommit(root, message);
    return {committed: true, output};
}

/** 暂存/取消暂存单个「当前文件」（系统绝对路径或仓库内文件） */
export async function gitLocalStageFile(filePath: string): Promise<void> {
    const info = await resolveRepoRelPath(filePath);
    if (!info) throw new Error("该文件不在 Git 仓库里");
    await gitLocalStage(info.root, [info.relPath]);
}

export async function gitLocalUnstageFile(filePath: string): Promise<void> {
    const info = await resolveRepoRelPath(filePath);
    if (!info) throw new Error("该文件不在 Git 仓库里");
    await gitLocalUnstage(info.root, [info.relPath]);
}

/** 设置本地分支跟踪的上游分支：git branch --set-upstream-to=<upstream> <branch> */
export async function gitLocalSetUpstream(root: string, branch: string, upstream: string): Promise<string> {
    const b = String(branch || "").trim();
    const u = String(upstream || "").trim();
    if (!b || b.startsWith("-")) throw new Error("当前分支名无效");
    if (!u || u.startsWith("-") || !/^[A-Za-z0-9._/@{}~-]+$/.test(u)) {
        throw new Error("上游分支格式无效，例如 origin/main");
    }
    return (await runGit(root, ["branch", `--set-upstream-to=${u}`, b], {timeout: 30000})).trim();
}

export interface GitGithubLink {
    root: string;
    relPath: string;
    branch: string;
    remoteUrl: string;
    baseUrl: string;
    url: string;
}

/** 把 GitHub 远端地址规范成 https://github.com/owner/repo（支持 https/ssh/git/scp-like） */
export function githubBaseFromRemote(remoteUrl: string): string | null {
    const raw = String(remoteUrl || "").trim();
    if (!raw) return null;
    let repoPath = "";
    let m = /^git@github\.com:(.+)$/i.exec(raw);
    if (m) {
        repoPath = m[1];
    } else {
        m = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/(.+)$/i.exec(raw);
        if (m) repoPath = m[1];
    }
    if (!repoPath) return null;
    repoPath = repoPath.replace(/[?#].*$/, "").replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    if (!/^[^/]+\/[^/]+$/.test(repoPath)) return null;
    return `https://github.com/${repoPath}`;
}

/**
 * 生成当前文件在 GitHub 上的页面地址：mode=file 打开文件，mode=history 打开该文件提交历史。
 * 非 GitHub 远端/仓库外/未打开文件返回 null。
 */
export async function gitLocalGithubFileUrl(filePath: string, mode: "file" | "history" = "file"): Promise<GitGithubLink | null> {
    try {
        const info = await resolveRepoRelPath(filePath);
        if (!info) return null;
        const remotes = await gitLocalRemotes(info.root).catch(() => []);
        if (!remotes.length) return null;
        const remote = remotes.find(r => r.name === "origin") || remotes[0];
        const baseUrl = githubBaseFromRemote(remote.url);
        if (!baseUrl) return null;
        let branch = "";
        try {
            branch = (await runGit(info.root, ["rev-parse", "--abbrev-ref", "HEAD"], {readOnly: true, timeout: 10000})).trim();
        } catch { /* 空仓库没有 HEAD */ }
        if (!branch || branch === "HEAD") {
            try {
                branch = (await runGit(info.root, ["rev-parse", "--short", "HEAD"], {readOnly: true, timeout: 10000})).trim();
            } catch { /* ignore */ }
        }
        if (!branch) branch = "HEAD";
        const safeBranch = branch.split("/").map(part => encodeURIComponent(part)).join("/");
        const safePath = info.relPath.split("/").map(part => encodeURIComponent(part)).join("/");
        const kindPath = mode === "history" ? "commits" : "blob";
        return {
            root: info.root,
            relPath: info.relPath,
            branch,
            remoteUrl: remote.url,
            baseUrl,
            url: `${baseUrl}/${kindPath}/${safeBranch}/${safePath}`,
        };
    } catch {
        return null;
    }
}