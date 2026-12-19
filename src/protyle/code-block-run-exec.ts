// 文档内 Python 代码块的执行器
//
// 为什么不用持久内核(kernel.execute):内核走的是「发代码 → 拿结果」模型,
// 没有 stdin 通道,input() 直接 EOF 报错。而文档里的代码块经常就是交互式脚本
// (input('你叫什么? ')),必须走**真子进程 + 管道**,让 input() 有真实来源。
//
// 为什么每次都新建进程而不是复用:文档里的代码块之间没有"共享变量"的语义,
// 用户点哪块就跑哪块,复用反而会让状态互相污染。而且内核那种长驻进程
// 一旦被用户代码里的 sys.exit() 带走就废了。
//
// 为什么落到临时 .py 文件再执行:代码块可能有非 ASCII、缩进、CRLF,
// 直接 `python -c "<整段代码>"` 在 Windows 上会被命令行引号规则搞坏。
import {resolvePythonInterpreter} from "../utils/python-kernel";
import {getGlobalDefaultChoice, kernelPythonOf} from "../utils/kernel/registry";

// ANSI 转义序列:子进程输出可能带颜色,面板是纯文本展示,留着会显示成乱码。
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*(\x07|\x1b\\)|\r/g;

// ===== matplotlib 图形采集 =====
// 子进程/内核运行时没有交互式 GUI:后端只能是 Agg,`plt.show()` 在 Agg 上只发
// "FigureCanvasAgg is non-interactive" 警告,图不会出现在输出面板里。这里在用户
// 代码前注入一小段引导:强制 Agg、把 `pyplot.show` 换成「把当前所有 figure 存成
// PNG data URI 哨兵写到 stdout 并关闭」,脚本末尾再兜底收一次(忘了 show 也能看到图)。
// 面板侧由 code-block-run-output.ts 解析哨兵渲染 <img>,复制输出时自动剥掉哨兵。
export function needsPlotHook(code: string): boolean {
    return /matplotlib|pyplot|plt\s*\./i.test(code);
}

export const PLOT_HOOK_PY = String.raw`
# --- 代码块 matplotlib 图形采集（自动注入，用户代码无需改动）---
try:
    import sys as _lgp_sys
    import io as _lgp_io
    import base64 as _lgp_base64
    import atexit as _lgp_atexit
    import matplotlib as _lgp_mpl
    _lgp_mpl.use('Agg', force=True)
    import matplotlib.pyplot as _lgp_plt

    def _lgp_emit_figures(*_args, **_kwargs):
        try:
            _nums = list(_lgp_plt.get_fignums())
        except Exception:
            return
        for _num in _nums:
            try:
                _fig = _lgp_plt.figure(_num)
                _buf = _lgp_io.BytesIO()
                _fig.savefig(_buf, format='png', bbox_inches='tight')
                _lgp_sys.stdout.write(
                    '<<<LGP_IMAGE:data:image/png;base64,'
                    + _lgp_base64.b64encode(_buf.getvalue()).decode('ascii')
                    + '>>>\n'
                )
                _lgp_sys.stdout.flush()
                _lgp_plt.close(_fig)
            except Exception:
                pass

    _lgp_plt.show = _lgp_emit_figures
    _lgp_atexit.register(_lgp_emit_figures)
except Exception:
    # 没装 matplotlib / 环境损坏：静默跳过，让用户代码按原样报错或运行。
    pass
# --- 注入结束 ---
`;

const PLOT_FLUSH_PY = `
# --- 代码块 matplotlib 图形兜底采集（脚本执行完自动收图）---
try:
    _lgp_emit_figures()
except Exception:
    pass
`;

/** 需要时给 Python 代码加上 matplotlib 采集钩子与末尾兜底收图 */
export function wrapPythonForRun(code: string): string {
    const normalized = String(code || "").replace(/\r\n/g, "\n");
    if (!needsPlotHook(normalized)) return normalized;
    return `${PLOT_HOOK_PY}\n${normalized}\n${PLOT_FLUSH_PY}`;
}

/** Jupyter / 内核富结果里的 PNG base64 转成与 matplotlib 钩子一致的图片哨兵 */
function pngMarker(base64: string): string {
    const clean = String(base64 || "").replace(/\s+/g, "");
    if (!clean) return "";
    return `<<<LGP_IMAGE:data:image/png;base64,${clean}>>>\n`;
}

export function stripANSI(text: string): string {
    // Windows 上 Python 的输出全是 \r\n。这里只能删 \r **不能删整个 \r\n** ——
    // 之前用 /\r\n?/g 一起删,结果两行的输出粘成 "你好, AlicePython 3.12.7"。
    return text.replace(ANSI_RE, "");
}

export interface RunHandle {
    /** 向 stdin 写一行(input() 会消费掉它) */
    sendInput(line: string): void;
    /** 中断:杀进程 */
    interrupt(): void;
}

export interface RunOptions {
    code: string;
    cwd: string;
    onOutput: (chunk: string) => void;
    onExit: (code: number) => void;
}

let runSeq = 0;

// 每次运行一个独立临时文件;放在插件目录下的 tmp/,思源工作空间同步时不会带上
function tempScriptDir(): string {
    const wsDir = window.siyuan.config?.system?.workspaceDir || "";
    const dir = `${wsDir}/data/temp/syfe-code-run`;
    try {
        const fs = window.require("fs");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
    } catch {
        // 建不了目录就走相对路径,后面 spawn 会失败并把错误回报给用户
    }
    return dir;
}

/** 执行一段 Python 代码;返回句柄。同步抛错表示根本没起来。 */
export function runPythonCode(options: RunOptions): RunHandle {
    // 全局默认若指向 conda/Jupyter 环境,干净模式也用那个解释器跑
    // (kernel.json argv[0] 即该环境的 python),否则退回自动探测
    const override = kernelPythonOf(getGlobalDefaultChoice());
    const python = override ? {cmd: override, args: [] as string[]} : resolvePythonInterpreter();
    if (!python) {
        throw new Error("未找到 Python。请安装 Python 3 并确保 python 在 PATH 中");
    }

    const runId = `${Date.now().toString(36)}-${(runSeq++).toString(36)}`;
    const script = `${tempScriptDir()}/run-${runId}.py`;
    const fs = window.require("fs");
    // BOM 必须写:Windows 上 Python 3 默认按本地代码页读源文件,
    // 没有 BOM 会把 UTF-8 中文当 GBK 解,语法错误都是莫名其妙的那种
    const source = wrapPythonForRun(options.code);
    fs.writeFileSync(script, "\ufeff" + source, {encoding: "utf8"});

    const child = window.require("child_process").spawn(python.cmd, [...python.args, "-u", script], {
        cwd: options.cwd || undefined,
        env: {
            ...window.process?.env,
            PYTHONIOENCODING: "utf-8",   // 双保险:输出固定 UTF-8
            PYTHONNOUSERSITE: "1",
            MPLBACKEND: "Agg",           // 防止 GUI 后端弹窗/阻塞,图形由注入钩子采集
        },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => options.onOutput(stripANSI(chunk)));
    child.stderr.on("data", (chunk: string) => options.onOutput(stripANSI(chunk)));

    let exited = false;
    child.on("error", (e: any) => {
        if (exited) return;
        exited = true;
        cleanup();
        options.onOutput(`\n[无法启动进程] ${e?.message || e}\n`);
        options.onExit(-1);
    });
    child.on("exit", (code: number) => {
        if (exited) return;
        exited = true;
        cleanup();
        options.onExit(code ?? 0);
    });

    function cleanup() {
        try {
            if (fs.existsSync(script)) fs.unlinkSync(script);
        } catch {
            // 临时文件删不掉不影响功能,temp 目录会被思源定期清理
        }
    }

    return {
        sendInput(line: string) {
            if (exited || child.stdin.destroyed) return;
            try {
                // 必须补换行:input() 读到的是一行,不给 \n 它会一直等
                child.stdin.write(line.replace(/\r?\n$/, "") + "\n");
            } catch {
                // 进程可能刚退出,忽略
            }
        },
        interrupt() {
            if (exited) return;
            try {
                child.kill();
            } catch {
                // 已退出
            }
        },
    };
}

/**
 * 执行一段 JavaScript 代码(node)。CM6 代码卡片运行用:js/javascript/node 语言。
 * 与 runPythonCode 同款:临时文件 + 管道 stdin(input/readline 可用)、UTF-8 输出
 * (Node 默认 UTF-8,无需环境变量)。
 */
export function runNodeCode(options: RunOptions): RunHandle {
    const runId = `${Date.now().toString(36)}-${(runSeq++).toString(36)}`;
    const script = `${tempScriptDir()}/run-${runId}.cjs`;
    const fs = window.require("fs");
    // .cjs:CommonJS 语义与 Node 默认一致,不因临时目录里出现 package.json 的 type:module 变 ESModule
    fs.writeFileSync(script, options.code.replace(/\r\n/g, "\n"), {encoding: "utf8"});

    const child = window.require("child_process").spawn("node", [script], {
        cwd: options.cwd || undefined,
        env: {
            ...window.process?.env,
        },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => options.onOutput(stripANSI(chunk)));
    child.stderr.on("data", (chunk: string) => options.onOutput(stripANSI(chunk)));

    let exited = false;
    child.on("error", (e: any) => {
        if (exited) return;
        exited = true;
        cleanup();
        options.onOutput("\n[无法启动进程] ${e?.message || e}\n");
        options.onExit(-1);
    });
    child.on("exit", (code: number) => {
        if (exited) return;
        exited = true;
        cleanup();
        options.onExit(code ?? 0);
    });

    function cleanup() {
        try {
            if (fs.existsSync(script)) fs.unlinkSync(script);
        } catch {
            // 临时文件删不掉不影响功能,temp 目录会被思源定期清理
        }
    }

    return {
        sendInput(line: string) {
            if (exited || child.stdin.destroyed) return;
            try {
                child.stdin.write(line.replace(/\r?\n$/, "") + "\n");
            } catch {
                // 进程可能刚退出,忽略
            }
        },
        interrupt() {
            if (exited) return;
            try {
                child.kill();
            } catch {
                // 已退出
            }
        },
    };
}

/** 从代码块 DOM 里取源码(.hljs 里是渲染过的,要从 textContent 还原) */
export function extractCode(blockElement: Element): string {
    const codeEl = blockElement.querySelector(".hljs");
    if (!codeEl) return "";
    // .hljs 的第一个子元素 div.fn__none 是行号槽(内容为空),跳过
    let text = "";
    codeEl.childNodes.forEach((node) => {
        if (node.nodeType === 1) {
            const el = node as HTMLElement;
            if (el.classList.contains("fn__none")) return;
            text += el.textContent || "";
        } else {
            text += node.textContent || "";
        }
    });
    // 行号槽是绝对定位渲染的,textContent 会把每个换行都保留 —— 去掉尾部空行
    return text.replace(/\n+$/, "");
}

/** 取代码块声明的语言(小写,空串表示没写) */
export function extractLang(blockElement: Element): string {
    const el = blockElement.querySelector(".protyle-action__language");
    return (el?.textContent || "").trim().toLowerCase();
}
// ===== 内核模式(Task D / Phase 3b):代码块走注册表的持久内核 =====
//
// 与上面 runPythonCode(干净子进程)的关键差异:
//   - 变量跨块保留(同一个 docId 共享一个内核实例,见 registry)
//   - 没有 stdin 通道:Legacy 内核本就没有,input() 会 EOF;Jupyter 内核
//     allow_stdin=false。input() 的交互脚本请走「干净运行」
//   - 中断:Jupyter 后端保留变量,Legacy 是杀进程+重放历史
//
// 输出走 kernel.onEvent 转发(流式,与面板的 onOutput 兼容);
// execute 的 Promise 在单元格结束时 resolve,onExit 在那时触发。

import {getKernel, disposeKernel, loadKernelChoices} from "../utils/kernel/registry";

export interface KernelRunOptions {
    docId: string;
    /** 内核进程工作目录(代码块所在文档的目录;与干净模式一致) */
    cwd?: string;
    code: string;
    onOutput: (chunk: string) => void;
    onExit: (exitCode: number) => void;
}

/** 用文档绑定的持久内核执行代码。返回 null 表示内核拿不到(理论上不发生)。 */
export async function runKernelCode(options: KernelRunOptions): Promise<RunHandle | null> {
    // 兜底加载持久化选择(onload 已加载则幂等立即返回);
    // 没有这一步,choices 为空 → 永远拿内置内核,用户选的环境无效
    await loadKernelChoices();
    let kernel;
    try {
        kernel = getKernel(options.docId);
    } catch {
        return null;
    }
    if (!kernel) return null;
    if (options.cwd) kernel.setCwd(options.cwd);

    let inputHinted = false;
    let lastPng = "";
    const unsub = kernel.onEvent((ev) => {
        if (ev.type === "stream") {
            options.onOutput(ev.text);
        } else if (ev.type === "execute_result") {
            const png = ev.data?.["image/png"];
            const text = ev.data?.["text/plain"];
            if (typeof png === "string" && png.trim()) {
                lastPng = png.replace(/\s+/g, "");
                options.onOutput(pngMarker(png));
            } else if (typeof text === "string" && text.trim()) {
                options.onOutput(text + "\n");
            }
        }
    });
    // 启动/运行期的内核级错误(zeromq 加载失败、spawn 失败、握手超时…)带 detail,
    // 不订阅的话用户只能看到一句"内核未响应",根本没法排查
    const unsubStatus = kernel.onStatus((status, detail) => {
        if (status === "error" && detail) options.onOutput(`[内核错误: ${detail}]\n`);
    });
    const cleanup = () => {
        unsub();
        try { unsubStatus(); } catch { /* 忽略 */ }
    };

    // 内核模式同样注入 matplotlib 钩子:Legacy 内核与未开启 inline 后端的 Jupyter
    // 都能通过 stdout 哨兵把 figure 交给面板渲染;已经由 Jupyter 直接返回 image/png 的
    // 情况由下方 richData 兜底处理,不会重复。
    void kernel.execute(wrapPythonForRun(options.code)).then((outcome) => {
        cleanup();
        if (!outcome) {
            // execute 超时或内核没起来:与代码报错明确区分(Phase 3b 验收项 ④)
            options.onOutput("[内核未响应:可能启动失败,或执行超过了超时时间。可用「重置内核」后重试]\n");
            options.onExit(-1);
            return;
        }
        // Jupyter 的 display_data 不进事件流,只落在终态 richData;事件流没发过同一张图时补发。
        const richPng = outcome.richData?.["image/png"];
        if (typeof richPng === "string" && richPng.trim()) {
            const clean = richPng.replace(/\s+/g, "");
            if (clean !== lastPng) {
                lastPng = clean;
                options.onOutput(pngMarker(richPng));
            }
        } else if (!outcome.stdout && !outcome.stderr && typeof outcome.result === "string" && outcome.result.trim()) {
            // 末表达式结果尚未经事件流发送时兜底(部分自定义内核只填 outcome)
            options.onOutput(outcome.result.trimEnd() + "\n");
        }
        // 纯异常且没有任何流式输出时,把 traceback 补进输出(带 ANSI 色的先不管,面板自己不认色)
        if (outcome.error && !outcome.stdout && !outcome.stderr) {
            options.onOutput((outcome.error.traceback || []).join("\n") + "\n");
        }
        options.onExit(outcome.ok ? 0 : 1);
    }).catch((e) => {
        cleanup();
        options.onOutput(String(e?.message || e) + "\n");
        options.onExit(-1);
    });

    return {
        sendInput(line: string): void {
            // 内核无 stdin:只提示一次,避免用户以为输入框坏了
            if (!inputHinted) {
                inputHinted = true;
                options.onOutput("[内核模式不支持 input();请用面板上的「干净运行」执行交互式脚本]\n");
            }
            void line;
        },
        interrupt(): void {
            void kernel.interrupt();
        },
    };
}

/** 重置文档绑定的内核(销毁实例,下次执行自动重建) */
export function resetDocKernel(docId: string): Promise<void> {
    return disposeKernel(docId);
}
