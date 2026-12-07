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
import {cleanOcrEnv, ocrEngineRoot, ocrVenvPython, resolveUvPath} from "./ocr-node";
import {OCR_ONE_SHOT_SOURCE} from "./ocr-scripts";
import {daemonRpc, isDaemonReachable} from "./daemon-client";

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
    /** 强制在渲染进程里跑（排查用；默认优先后台服务） */
    localOnly?: boolean;
}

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
    return cleanOcrEnv((window as any).process?.env || {});
}

/** 持久 venv 根目录：放 LocalAppData，避免跟着 iCloud/OneDrive 同步。 */
function engineRoot(): string {
    const {path, os, fs} = native();
    return ocrEngineRoot((window as any).process?.env || {}, path, os, fs);
}

function venvPython(): string {
    const {path, os, fs} = native();
    return ocrVenvPython((window as any).process?.env || {}, path, os, fs);
}

function resolveUv(): string {
    const {fs, path} = native();
    return resolveUvPath((window as any).process?.env || {}, path, fs);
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

    // 优先后台服务：Python 引擎常驻，medium 第二次起只要 2～3 秒
    if (!options.localOnly && await isDaemonReachable()) {
        try {
            const payload = await daemonRpc<any>("/ocr", {path: src, model, timeoutMs}, {
                timeoutMs: timeoutMs + 30000,
                onStatus: options.onStatus,
            });
            const lines: OcrLine[] = (payload.lines || []).map((line: any) => ({
                text: String(line?.text || ""),
                score: Number(line?.score || 0),
            }));
            return {
                lines,
                text: String(payload.text || joinOcrText(lines.map(l => l.text))),
                model,
                elapsedMs: Number(payload.elapsedMs) || 0,
            };
        } catch (e) {
            // daemon 起不来/worker 崩了：退回进程内一次性识别，功能不能因此不可用
            options.onStatus?.(`后台识别失败，改为本地识别（${(e as Error)?.message || e}）`);
        }
    }

    const py = await ensureOcrEngine(options.onStatus);
    const dir = path.join((window as any).siyuan?.config?.system?.workspaceDir || engineRoot(), "data", "temp", "syfe-ocr");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    const script = path.join(dir, "ocr-runner.py");
    // 每次都覆盖：脚本很小，避免升级后还跑旧版本
    // BOM 必写：Windows 下 Python 3 按本地代码页读源码，没 BOM 中文注释会报语法错
    fs.writeFileSync(script, "\ufeff" + OCR_ONE_SHOT_SOURCE.replace(/\r\n/g, "\n"), {encoding: "utf8"});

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
