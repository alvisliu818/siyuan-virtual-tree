// Python 环境(conda / venv / 系统)发现、切换与子进程环境构造。
//
// 迁移自参考仓库 jupyter 模块的 pythonEnvs.ts + pythonInterpreter.ts：
// 1. 环境清单优先读 ~/.conda/environments.txt 与常见 conda 根目录/envs，
//    同时扫描当前 VIRTUAL_ENV 与 ~/.virtualenvs、~/.venvs 下的虚拟环境；
//    整个发现过程是同步文件探测，毫秒级，打开设置页/内核菜单时可以直接刷新。
// 2. 切换环境不是跑 conda activate（spawn 不是 shell，activate.bat 无法执行），
//    而是直接 spawn 对应环境的 python，并把环境的 Scripts/library/bin 目录
//    前置到 PATH，同时补 CONDA_PREFIX / VIRTUAL_ENV 与 MPLBACKEND=Agg。
// 3. 生效优先级与参考实现一致：选中的环境 > 自定义解释器路径 > 自动探测。
//    用户改环境后由调用方销毁已运行内核，避免旧解释器里的变量状态被悄悄沿用。

import {getNativeRequire} from "../native-require";

export type PyEnvKind = "conda" | "venv" | "system";

export interface PythonEnv {
    /** 稳定标识：解释器路径（PATH 命令则是对应命令名） */
    id: string;
    name: string;
    cmd: string;
    args: string[];
    kind: PyEnvKind;
    /** 环境根目录（conda env / venv）；系统解释器为 undefined */
    rootDir?: string;
    version?: string;
}

export interface BuiltinPythonPrefs {
    /** 选中的环境 id；空串 = 自动探测 */
    envId: string;
    /** 自定义解释器路径；仅在没有选中环境时生效 */
    interpreterPath: string;
}

export interface BuiltinPythonConfigResult {
    prefs: BuiltinPythonPrefs;
    activeEnv: PythonEnv | null;
    interpreterOverride: string;
    /** 选中的环境 id 是否真实找到（未选环境时为 true） */
    resolved: boolean;
}

export const BUILTIN_PYTHON_PREFS_KEY = "syfe-builtin-python-prefs-v1";
const DEFAULT_PREFS: BuiltinPythonPrefs = {envId: "", interpreterPath: ""};

let activeEnv: PythonEnv | null = null;
let interpreterOverride = "";
let initialized = false;

export function normalizePythonPathInput(raw: unknown): string {
    let value = typeof raw === "string" ? raw.trim() : "";
    if (value.length >= 2) {
        const first = value[0];
        const last = value[value.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            value = value.slice(1, -1).trim();
        }
    }
    return value;
}

export function loadBuiltinPythonPrefs(): BuiltinPythonPrefs {
    try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(BUILTIN_PYTHON_PREFS_KEY) : null;
        if (!raw) return {...DEFAULT_PREFS};
        const parsed = JSON.parse(raw);
        return {
            envId: typeof parsed?.envId === "string" ? parsed.envId.trim() : "",
            interpreterPath: normalizePythonPathInput(parsed?.interpreterPath),
        };
    } catch {
        return {...DEFAULT_PREFS};
    }
}

export function saveBuiltinPythonPrefs(prefs: BuiltinPythonPrefs): BuiltinPythonPrefs {
    const next: BuiltinPythonPrefs = {
        envId: String(prefs?.envId || "").trim(),
        interpreterPath: normalizePythonPathInput(prefs?.interpreterPath),
    };
    try {
        if (typeof localStorage !== "undefined") {
            localStorage.setItem(BUILTIN_PYTHON_PREFS_KEY, JSON.stringify(next));
        }
    } catch {
        // 存储不可用时只在本次会话内生效
    }
    return next;
}

interface DiscoverDeps {
    isWin: boolean;
    env: Record<string, string | undefined>;
    exists(p: string): boolean;
    readText(p: string): string;
    readDir(p: string): string[];
    join(...parts: string[]): string;
    dirname(p: string): string;
}

function discoverDeps(): DiscoverDeps | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const fs = req("fs") as {
            existsSync(p: string): boolean;
            readFileSync(p: string, encoding: string): string;
            readdirSync(p: string): string[];
        };
        const pathMod = req("path") as {join(...parts: string[]): string; dirname(p: string): string};
        if (!fs || !pathMod) return null;
        const proc = (globalThis as {process?: {platform?: string; env?: Record<string, string | undefined>}}).process;
        return {
            isWin: proc?.platform === "win32",
            env: proc?.env ?? {},
            exists: (p: string) => {
                try {
                    return fs.existsSync(p);
                } catch {
                    return false;
                }
            },
            readText: (p: string) => {
                try {
                    return fs.readFileSync(p, "utf8");
                } catch {
                    return "";
                }
            },
            readDir: (p: string) => {
                try {
                    return fs.readdirSync(p);
                } catch {
                    return [];
                }
            },
            join: (...parts: string[]) => pathMod.join(...parts),
            dirname: (p: string) => pathMod.dirname(p),
        };
    } catch {
        return null;
    }
}

function trimTrailingSeps(p: string): string {
    return p.replace(/[\\/]+$/, "");
}

function baseNameOfPath(p: string): string {
    const trimmed = trimTrailingSeps(p);
    return trimmed.split(/[\\/]/).pop() || trimmed || p;
}

function stablePathKey(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
}

/**
 * 发现本机可用 Python 环境（同步、毫秒级）。
 * 顺序：conda（注册表/常见根目录）→ venv（当前激活与常见目录）→ 系统 Python。
 * 返回值按解释器路径去重，可直接用于设置页下拉与内核环境选择。
 */
export function discoverPythonEnvs(force = false): PythonEnv[] {
    void force;
    const d = discoverDeps();
    if (!d) return [];
    const out: PythonEnv[] = [];
    const seen = new Set<string>();
    const push = (env: PythonEnv) => {
        const key = stablePathKey(env.cmd);
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(env);
    };

    const home = d.env.USERPROFILE || d.env.HOME || "";
    const condaPy = (dir: string) => (d.isWin ? d.join(dir, "python.exe") : d.join(dir, "bin", "python"));
    const venvPy = (dir: string) => (d.isWin ? d.join(dir, "Scripts", "python.exe") : d.join(dir, "bin", "python"));

    // ---- conda ----
    const condaDirs: string[] = [];
    const seenDirs = new Set<string>();
    const addCondaDir = (dir: string) => {
        const clean = trimTrailingSeps(String(dir || "").trim());
        if (!clean) return;
        const key = stablePathKey(clean);
        if (seenDirs.has(key)) return;
        seenDirs.add(key);
        condaDirs.push(clean);
    };
    if (d.env.CONDA_PREFIX) addCondaDir(d.env.CONDA_PREFIX);
    if (home) {
        const registry = d.join(home, ".conda", "environments.txt");
        if (d.exists(registry)) {
            for (const line of d.readText(registry).split(/\r?\n/)) {
                const t = line.trim();
                if (t && !t.startsWith("#")) addCondaDir(t);
            }
        }
    }
    const roots: string[] = [];
    if (d.env.CONDA_EXE) roots.push(d.dirname(d.dirname(d.env.CONDA_EXE)));
    if (home) {
        roots.push(
            d.join(home, "anaconda3"),
            d.join(home, "miniconda3"),
            d.join(home, "miniforge3"),
            d.join(home, "mambaforge"),
        );
    }
    if (d.isWin) {
        roots.push("D:\\programs\\anaconda3");
        roots.push(d.join(d.env.ProgramData || "C:\\ProgramData", "Anaconda3"));
        roots.push(d.join(d.env.ProgramData || "C:\\ProgramData", "Miniconda3"));
    } else {
        roots.push("/opt/conda", "/opt/miniconda3", "/opt/anaconda3");
    }
    for (const root of roots) {
        const cleanRoot = trimTrailingSeps(root);
        if (!cleanRoot) continue;
        addCondaDir(cleanRoot);
        const envsDir = d.join(cleanRoot, "envs");
        if (d.exists(envsDir)) {
            for (const name of d.readDir(envsDir)) addCondaDir(d.join(envsDir, name));
        }
    }
    for (const dir of condaDirs) {
        const exe = condaPy(dir);
        if (!d.exists(exe)) continue;
        push({
            id: exe,
            name: `${baseNameOfPath(dir)} (conda)`,
            cmd: exe,
            args: [],
            kind: "conda",
            rootDir: dir,
        });
    }

    // ---- venv ----
    const venvDirs: string[] = [];
    const seenVenvDirs = new Set<string>();
    const addVenvDir = (dir: string) => {
        const clean = trimTrailingSeps(String(dir || "").trim());
        if (!clean) return;
        const key = stablePathKey(clean);
        if (seenVenvDirs.has(key)) return;
        seenVenvDirs.add(key);
        venvDirs.push(clean);
    };
    if (d.env.VIRTUAL_ENV) addVenvDir(d.env.VIRTUAL_ENV);
    if (home) {
        for (const base of [d.join(home, ".virtualenvs"), d.join(home, ".venvs")]) {
            if (!d.exists(base)) continue;
            for (const name of d.readDir(base)) addVenvDir(d.join(base, name));
        }
    }
    for (const dir of venvDirs) {
        const exe = venvPy(dir);
        if (!d.exists(exe)) continue;
        push({
            id: exe,
            name: `${baseNameOfPath(dir)} (venv)`,
            cmd: exe,
            args: [],
            kind: "venv",
            rootDir: dir,
        });
    }

    // ---- 系统 Python ----
    interface SysCandidate {
        cmd: string;
        args: string[];
        label: string;
    }
    const systemCandidates: SysCandidate[] = [];
    if (d.isWin) {
        const sysRoot = d.env.SystemRoot || "C:\\Windows";
        const pf = d.env.ProgramFiles || "C:\\Program Files";
        const localApp = d.env.LOCALAPPDATA || "";
        systemCandidates.push({cmd: "python", args: [], label: "系统 Python (PATH)"});
        systemCandidates.push({cmd: "python3", args: [], label: "系统 Python3 (PATH)"});
        systemCandidates.push({cmd: d.join(sysRoot, "py.exe"), args: ["-3"], label: "py -3"});
        for (const v of ["313", "312", "311", "310"]) {
            const label = `Python ${v.slice(0, 1)}.${v.slice(1)}`;
            systemCandidates.push({cmd: d.join(pf, `Python${v}`, "python.exe"), args: [], label});
            if (localApp) {
                systemCandidates.push({
                    cmd: d.join(localApp, "Programs", "Python", `Python${v}`, "python.exe"),
                    args: [],
                    label,
                });
            }
        }
    } else {
        systemCandidates.push({cmd: "python3", args: [], label: "系统 Python3"});
        systemCandidates.push({cmd: "python", args: [], label: "系统 Python"});
        systemCandidates.push({cmd: "/usr/bin/python3", args: [], label: "系统 Python3 (/usr/bin)"});
        systemCandidates.push({cmd: "/usr/local/bin/python3", args: [], label: "系统 Python3 (/usr/local/bin)"});
    }
    for (const c of systemCandidates) {
        if (/[\\/]/.test(c.cmd) && !d.exists(c.cmd)) continue;
        push({id: c.cmd, name: c.label, cmd: c.cmd, args: c.args, kind: "system"});
    }

    return out;
}

function ensureBuiltinPythonConfigured(): void {
    if (initialized) return;
    configureBuiltinPython(loadBuiltinPythonPrefs());
}

/**
 * 应用并持久化内置 Python 环境设置。
 * 优先级：选中环境（且仍能发现）> 自定义解释器路径 > 自动探测。
 */
export function configureBuiltinPython(prefs: BuiltinPythonPrefs): BuiltinPythonConfigResult {
    const normalized = saveBuiltinPythonPrefs(prefs);
    initialized = true;
    if (normalized.envId) {
        const found = discoverPythonEnvs().find((env) => env.id === normalized.envId) || null;
        if (found) {
            activeEnv = found;
            interpreterOverride = found.cmd;
            return {
                prefs: normalized,
                activeEnv: found,
                interpreterOverride,
                resolved: true,
            };
        }
    }
    activeEnv = null;
    interpreterOverride = normalized.interpreterPath;
    return {
        prefs: normalized,
        activeEnv: null,
        interpreterOverride,
        resolved: !normalized.envId,
    };
}

export function setActiveEnv(env: PythonEnv | null): void {
    initialized = true;
    activeEnv = env;
}

export function getActiveEnv(): PythonEnv | null {
    ensureBuiltinPythonConfigured();
    return activeEnv;
}

export function setPythonInterpreterOverride(path: string): void {
    initialized = true;
    interpreterOverride = normalizePythonPathInput(path);
}

export function getPythonInterpreterOverride(): string {
    ensureBuiltinPythonConfigured();
    return interpreterOverride;
}

/** 测试清理用：重置内存态，可选择清掉持久化的偏好。 */
export function resetBuiltinPythonForTest(clearPrefs = false): void {
    activeEnv = null;
    interpreterOverride = "";
    initialized = false;
    if (clearPrefs) {
        try {
            if (typeof localStorage !== "undefined") localStorage.removeItem(BUILTIN_PYTHON_PREFS_KEY);
        } catch {
            // ignore
        }
    }
}

/**
 * 构造子进程环境变量：保留宿主环境，把选中环境的目录前置到 PATH。
 * Windows 上 conda 需要 <env>、<env>\Library\bin、<env>\Scripts 才能正确加载 DLL；
 * MPLBACKEND=Agg 避免 matplotlib 在 GUI 后端下弹窗卡住内核。
 */
export function spawnEnvFor(
    env: PythonEnv | null,
    base?: Record<string, string | undefined>,
    platform?: string,
): Record<string, string> {
    const proc = (globalThis as {process?: {platform?: string; env?: Record<string, string | undefined>}}).process;
    const source: Record<string, string | undefined> = {...(base ?? proc?.env ?? {})};
    const isWin = (platform ?? proc?.platform) === "win32";
    const out: Record<string, string> = {};

    // Windows 上 process.env 可能同时存在 PATH 与 Path；不合并会被其中一个覆盖导致 PATH 被截断。
    let pathVal = "";
    for (const k of Object.keys(source)) {
        if (k.toLowerCase() === "path") {
            pathVal = source[k] || pathVal;
            delete source[k];
        }
    }
    for (const [k, v] of Object.entries(source)) {
        if (v !== undefined) out[k] = v;
    }

    const prepend: string[] = [];
    if (env?.rootDir) {
        const root = trimTrailingSeps(env.rootDir);
        if (env.kind === "conda") {
            if (isWin) {
                prepend.push(root, `${root}\\Library\\bin`, `${root}\\Scripts`, `${root}\\bin`);
            } else {
                prepend.push(`${root}/bin`);
            }
            out.CONDA_PREFIX = root;
        } else if (env.kind === "venv") {
            if (isWin) {
                prepend.push(`${root}\\Scripts`, `${root}\\bin`);
            } else {
                prepend.push(`${root}/bin`);
            }
            out.VIRTUAL_ENV = root;
        }
    }
    const sep = isWin ? ";" : ":";
    out.PATH = prepend.length ? [...prepend, pathVal].filter(Boolean).join(sep) : pathVal;
    out.PYTHONIOENCODING = "utf-8";
    out.MPLBACKEND = "Agg";
    return out;
}