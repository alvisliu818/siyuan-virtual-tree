// OCR 的 Node 侧纯函数：环境清洗、venv 定位、uv 定位。
//
// 渲染进程（utils/ocr.ts）与后台守护进程（daemon/main.ts）共用这一份，
// 避免两边对「venv 放哪、清哪些环境变量」各写一套后慢慢跑偏。
// 这里不碰 window / siyuan，只接收 fs/path/os 与 env，方便在纯 Node 里跑。

export interface FsLike {
    existsSync(p: string): boolean;
    mkdirSync(p: string, opts?: any): any;
}

export interface PathLike {
    join(...parts: string[]): string;
}

export interface OsLike {
    homedir(): string;
}

const KEEP_PYTHON_KEYS = new Set(["PYTHONIOENCODING", "PYTHONUTF8"]);

/**
 * 宿主进程环境做减法：去掉会把 Python 引到别处的变量。
 *
 * 思源如果是从别的工具/脚本里拉起来的，会继承 PYTHONPATH / PYTHONHOME /
 * PYTHONUSERBASE / PYTHONPYCACHEPREFIX，指向宿主自带的 site-packages。
 * 这些变量会让 onnxruntime 加载到错误版本，表现为「跑满 CPU 几十秒不出结果」。
 */
export function cleanOcrEnv(base: Record<string, string | undefined>): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {...base};
    for (const key of Object.keys(env)) {
        if (/^PYTHON/i.test(key) && !KEEP_PYTHON_KEYS.has(key)) delete env[key];
    }
    delete env.VIRTUAL_ENV;
    delete env.CONDA_PREFIX;
    env.PYTHONIOENCODING = "utf-8";
    env.PYTHONUTF8 = "1";
    env.UV_HTTP_TIMEOUT = "600";
    return env;
}

/** 持久 venv 根目录：放 LocalAppData，避免跟着 iCloud/OneDrive 同步。 */
export function ocrEngineRoot(
    env: Record<string, string | undefined>,
    path: PathLike,
    os: OsLike,
    fs: FsLike,
): string {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share");
    const dir = path.join(base, "siyuan-virtual-tree", "ocr");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    return dir;
}

export function ocrVenvPython(
    env: Record<string, string | undefined>,
    path: PathLike,
    os: OsLike,
    fs: FsLike,
): string {
    return path.join(ocrEngineRoot(env, path, os, fs), "ocr-venv", "Scripts", "python.exe");
}

/** uv 可执行文件：允许用 SYFE_UV_PATH 显式指定，其次 PATH，再退到常见安装位置。 */
export function resolveUvPath(
    env: Record<string, string | undefined>,
    path: PathLike,
    fs: FsLike,
): string {
    const home = env.USERPROFILE || env.HOME || "";
    const candidates = [
        env.SYFE_UV_PATH,
        "uv",
        home ? path.join(home, ".local", "bin", "uv.exe") : "",
        home ? path.join(home, ".cargo", "bin", "uv.exe") : "",
    ].filter(Boolean) as string[];
    for (const candidate of candidates) {
        if (candidate === "uv") return candidate;
        try {
            if (fs.existsSync(candidate)) return candidate;
        } catch {
            // ignore
        }
    }
    return "uv";
}

/** 把 Python 结果里的 txts/scores 拼成统一行结构。 */
export function toOcrLines(txts: unknown, scores: unknown): {text: string; score: number}[] {
    const list = Array.isArray(txts) ? txts : [];
    const scoreList = Array.isArray(scores) ? scores : [];
    return list.map((t: unknown, i: number) => ({
        text: String(t ?? ""),
        score: Number(scoreList[i] ?? 0),
    }));
}
