// 本地 OCR（RapidOCR + PP-OCRv6）。
//
// 为什么是这一套：
//   - PP-OCRv6 是 PaddleOCR 2026 年的最新通用 OCR 模型（medium 档 34.5M 参数），
//     官方口径比 PP-OCRv5_server 识别 +5.1%、检测 +4.6%，中/英/日共用一套模型；
//   - RapidOCR 是它的 ONNX Runtime 发行版，模型随包/按需从 ModelScope 下载，
//     不依赖 PaddlePaddle，Python 3.13 也能装，纯 CPU 就能跑；
//   - 实测 900×240 中英混排：small 约 2 秒、medium 约 10 秒，两档都全对。
//
// 工程约束（踩过的坑）：
//   1. 不能每次 `uv run --with ...`：uv 会建一次性 overlay 环境，medium 模型
//      （133MB）每次都要重下，实测在插件里会挂几分钟。改成在
//      %LOCALAPPDATA%\siyuan-virtual-tree\ocr-venv 建一个持久 venv，只装一次。
//   2. 必须清掉宿主注入的 PYTHONPATH/PYTHONHOME：指向别处的 site-packages 会让
//      onnxruntime 装错版本，表现为 medium 跑满 CPU 几十秒不出结果。
import {getNativeRequire} from "./native-require";

export type OcrModel = "small" | "medium";

export interface OcrLine {
    text: string;
    score: number;
}

export interface OcrResult {
    lines: OcrLine[];
    text: string;
    model: OcrModel;
    elapsedMs: number;
}

export interface OcrOptions {
    model?: OcrModel;
    timeoutMs?: number;
    /** 环境准备/识别阶段的状态文本，给对话框显示 */
    onStatus?: (text: string) => void;
}

const RUNNER_SOURCE = `# -*- coding: utf-8 -*-
# SiYuan Virtual Tree - OCR runner (RapidOCR + PP-OCRv6)
import sys, json, os, time
from rapidocr import RapidOCR, ModelType

def _log(msg):
    try:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ocr-timing.log")
        with open(p, "a", encoding="utf-8") as f:
            f.write(time.strftime("%H:%M:%S ") + msg + "\\n")
    except Exception:
        pass

img = sys.argv[1]
tier = sys.argv[2] if len(sys.argv) > 2 else "small"

# 宿主（Electron 后台渲染进程）启动的子进程会继承 IDLE 优先级 / EcoQoS 节能节流，推理慢 5 倍，这里自愈
def _tune():
    try:
        import ctypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.GetCurrentProcess.restype = ctypes.c_void_p
        k.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        k.SetPriorityClass.restype = ctypes.c_bool
        ok = k.SetPriorityClass(ctypes.c_void_p(k.GetCurrentProcess()), 0x00000020)
        err = ctypes.get_last_error()

        class _State(ctypes.Structure):
            _fields_ = [("Version", ctypes.c_uint), ("ControlMask", ctypes.c_uint), ("StateMask", ctypes.c_uint)]

        st = _State(1, 0x1, 0)  # 关闭“执行速度”节流（EcoQoS）
        ok2 = k.SetProcessInformation(ctypes.c_void_p(k.GetCurrentProcess()), 4, ctypes.byref(st), ctypes.sizeof(st))
        err2 = ctypes.get_last_error()
        _log("tune prio=%s/%s eco=%s/%s" % (ok, err, ok2, err2))
    except Exception as e:
        _log("tune-fail %r" % e)

_tune()
_log("start tier=%s pid=%s cpu=%s" % (tier, os.getpid(), os.cpu_count()))
params = {"Global.log_level": "error"}
if tier == "medium":
    params["Det.model_type"] = ModelType.MEDIUM
    params["Rec.model_type"] = ModelType.MEDIUM

t0 = time.time()
engine = RapidOCR(params=params)
_log("engine %.2fs" % (time.time() - t0))
t1 = time.time()
res = engine(img)
_log("infer %.2fs" % (time.time() - t1))
payload = {
    "txts": list(res.txts or []),
    "scores": [float(s) for s in (res.scores or [])],
}
print("__SYOCR__" + json.dumps(payload, ensure_ascii=False))
`;

/** 把结果拼成纯文本：一行一条，空行丢弃。 */
export function joinOcrText(txts: string[]): string {
    return txts.map(t => String(t || "").trim()).filter(Boolean).join("\n");
}

function native(): {fs: any; path: any; cp: any; os: any} {
    const req = getNativeRequire();
    if (!req) throw new Error("当前环境没有 Node 能力，OCR 只能在桌面端使用");
    return {fs: req("fs"), path: req("path"), cp: req("child_process"), os: req("os")};
}

/** 宿主进程环境做减法：去掉会把 Python 引到别处的变量。 */
function cleanEnv(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {...(window as any).process?.env};
    for (const key of Object.keys(env)) {
        if (/^PYTHON/i.test(key) && key !== "PYTHONIOENCODING" && key !== "PYTHONUTF8") delete env[key];
    }
    delete env.VIRTUAL_ENV;
    delete env.CONDA_PREFIX;
    env.PYTHONIOENCODING = "utf-8";
    env.PYTHONUTF8 = "1";
    env.UV_HTTP_TIMEOUT = "600";
    return env;
}

/** 持久 venv 根目录：放 LocalAppData，避免跟着 iCloud/OneDrive 同步。 */
function engineRoot(): string {
    const {path, os, fs} = native();
    const env = (window as any).process?.env || {};
    const base = env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share");
    const dir = path.join(base, "siyuan-virtual-tree", "ocr");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    return dir;
}

function venvPython(): string {
    const {path} = native();
    return path.join(engineRoot(), "ocr-venv", "Scripts", "python.exe");
}

function resolveUv(): string {
    const {fs, path} = native();
    const env = (window as any).process?.env || {};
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

interface ProcResult { code: number; stdout: string; stderr: string }

function runProcess(
    cmd: string,
    args: string[],
    options: {cwd?: string; timeoutMs: number; env?: Record<string, string | undefined>},
): Promise<ProcResult> {
    const {cp} = native();
    return new Promise<ProcResult>((resolve, reject) => {
        let child: any;
        try {
            child = cp.spawn(cmd, args, {
                cwd: options.cwd,
                env: options.env || cleanEnv(),
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
            });
        } catch (e) {
            reject(new Error(`启动进程失败：${(e as Error)?.message || e}`));
            return;
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        const timer = window.setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
                child.kill();
            } catch {
                // ignore
            }
            reject(new Error(`进程超时（${Math.round(options.timeoutMs / 1000)} 秒）`));
        }, options.timeoutMs);
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
            stderr = (stderr + chunk).slice(-6000);
        });
        child.on("error", (e: any) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            if (e?.code === "ENOENT") {
                reject(new Error(`找不到命令：${cmd}`));
                return;
            }
            reject(new Error(`进程启动失败：${e?.message || e}`));
        });
        child.on("close", (code: number) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve({code: code ?? 0, stdout, stderr});
        });
    });
}

/** 首次调用时建持久 venv 并安装 rapidocr + onnxruntime；之后直接复用。 */
export async function ensureOcrEngine(onStatus?: (text: string) => void): Promise<string> {
    const {fs, path} = native();
    const py = venvPython();
    if (fs.existsSync(py)) {
        return py;
    }
    const uv = resolveUv();
    const root = engineRoot();
    const venvDir = path.join(root, "ocr-venv");
    onStatus?.("首次准备 OCR 环境（建虚拟环境）…");
    const venv = await runProcess(uv, ["venv", "--python", "3.13", venvDir], {timeoutMs: 180000});
    if (venv.code !== 0 || !fs.existsSync(py)) {
        const detail = (venv.stderr || venv.stdout).trim().slice(0, 500);
        throw new Error(`创建 OCR 虚拟环境失败。请确认已安装 uv（https://docs.astral.sh/uv/）。${detail ? `\n${detail}` : ""}`);
    }
    onStatus?.("首次安装 OCR 依赖（约 50MB，可能需要一分钟）…");
    const install = await runProcess(uv, [
        "pip", "install", "--python", py, "--quiet", "rapidocr", "onnxruntime",
    ], {timeoutMs: 600000});
    if (install.code !== 0) {
        const detail = (install.stderr || install.stdout).trim().slice(0, 600);
        throw new Error(`安装 OCR 依赖失败。${detail ? `\n${detail}` : ""}`);
    }
    const probe = await runProcess(py, ["-c", "import rapidocr, onnxruntime"], {timeoutMs: 120000});
    if (probe.code !== 0) {
        const detail = (probe.stderr || probe.stdout).trim().slice(0, 600);
        throw new Error(`OCR 引擎自检失败。${detail ? `\n${detail}` : ""}`);
    }
    return py;
}

/** 识别一张图片；失败抛出可读错误。 */
export async function runOcr(imagePath: string, options: OcrOptions = {}): Promise<OcrResult> {
    const model: OcrModel = options.model === "medium" ? "medium" : "small";
    const timeoutMs = options.timeoutMs ?? 300000;
    const {fs, path} = native();
    const src = String(imagePath || "").trim();
    if (!src) throw new Error("没有指定图片路径");
    if (!fs.existsSync(src)) throw new Error(`图片不存在：${src}`);

    const py = await ensureOcrEngine(options.onStatus);
    const dir = path.join((window as any).siyuan?.config?.system?.workspaceDir || engineRoot(), "data", "temp", "syfe-ocr");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    const script = path.join(dir, "ocr-runner.py");
    // 每次都覆盖：脚本很小，避免升级后还跑旧版本
    // BOM 必写：Windows 下 Python 3 按本地代码页读源码，没 BOM 中文注释会报语法错
    fs.writeFileSync(script, "\ufeff" + RUNNER_SOURCE.replace(/\r\n/g, "\n"), {encoding: "utf8"});

    options.onStatus?.(model === "medium" ? "识别中（medium，首次会下载约 130MB 模型）…" : "识别中…");
    const started = Date.now();
    const result = await runProcess(py, [script, src, model], {cwd: dir, timeoutMs});
    const marker = result.stdout.split(/\r?\n/).find(line => line.startsWith("__SYOCR__"));
    if (!marker) {
        const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-6).join("\n").slice(0, 600);
        throw new Error(`OCR 失败（退出码 ${result.code}）。${detail ? `\n${detail}` : ""}`);
    }
    const payload = JSON.parse(marker.slice("__SYOCR__".length));
    const lines: OcrLine[] = (payload.txts || []).map((text: string, i: number) => ({
        text: String(text || ""),
        score: Number(payload.scores?.[i] ?? 0),
    }));
    return {
        lines,
        text: joinOcrText(lines.map(l => l.text)),
        model,
        elapsedMs: Date.now() - started,
    };
}
