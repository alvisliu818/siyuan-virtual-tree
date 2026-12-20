// 本地 CLI 模型提供方（llm-hub 按功能并入）：
// - Claude CLI（claude -p --output-format stream-json）
// - Codex CLI（codex exec --json，经 stdin 传完整提示词）
// - Antigravity CLI（agy --print）
// 桌面端通过思源注入的原生 require 调 child_process；移动端/内核环境返回明确错误。
import {getNativeRequire} from "../utils/native-require";
import type {AiConfig, AiMessage, ChatStreamOptions, ChatStreamResult} from "./ai";

export type CliProtocol = "claude-cli" | "codex-cli" | "antigravity-cli";

export const CLI_PROTOCOLS: CliProtocol[] = ["claude-cli", "codex-cli", "antigravity-cli"];

export function isCliProtocol(value: unknown): value is CliProtocol {
    const v = String(value || "").trim().toLowerCase();
    return v === "claude-cli" || v === "codex-cli" || v === "antigravity-cli";
}

export function cliProtocolLabel(protocol: CliProtocol): string {
    if (protocol === "claude-cli") return "Claude CLI";
    if (protocol === "codex-cli") return "Codex CLI";
    return "Antigravity CLI";
}

function nodeRequire<T = any>(id: string): T | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        return (req(id) as T) || null;
    } catch {
        return null;
    }
}

function childProcess(): any | null {
    return nodeRequire<any>("child_process");
}

function isWindows(): boolean {
    if (typeof process === "undefined") return false;
    return process.platform === "win32";
}

function envOf(): Record<string, string | undefined> {
    if (typeof process === "undefined") return {};
    return (process.env || {}) as Record<string, string | undefined>;
}

function fileExists(filePath: string): boolean {
    if (!filePath) return false;
    const fs = nodeRequire<any>("fs");
    if (!fs?.existsSync) return false;
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function findNodeBinary(): string {
    const candidates: string[] = [];
    const env = envOf();
    const home = env.HOME;
    if (home) {
        candidates.push(`${home}/.nodenv/shims/node`);
        candidates.push(`${env.NVM_DIR || `${home}/.nvm`}/current/bin/node`);
        candidates.push(`${home}/.volta/bin/node`);
        candidates.push(`${home}/.fnm/aliases/default/bin/node`);
        candidates.push(`${home}/.asdf/shims/node`);
        candidates.push(`${home}/.local/share/mise/shims/node`);
        candidates.push(`${home}/.local/bin/node`);
    }
    candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
    if (isWindows()) {
        if (env.PATH) {
            for (const dir of env.PATH.split(";")) {
                if (!dir) continue;
                const trimmed = dir.replace(/^"|"$/g, "");
                candidates.unshift(`${trimmed}\\node.exe`);
            }
        }
        if (env.ProgramFiles) candidates.push(`${env.ProgramFiles}\\nodejs\\node.exe`);
        if (env["PROGRAMFILES(X86)"]) candidates.push(`${env["PROGRAMFILES(X86)"]}\\nodejs\\node.exe`);
    }
    for (const bin of candidates) {
        if (fileExists(bin)) return bin;
    }
    return "node";
}

interface ResolvedCommand {
    command: string;
    args: string[];
    shell: boolean;
}

function resolveCustomPath(customPath: string, args: string[]): ResolvedCommand {
    const lower = customPath.toLowerCase();
    if (isWindows()) {
        if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
            return {command: findNodeBinary(), args: [customPath, ...args], shell: false};
        }
        if (lower.endsWith(".exe")) return {command: customPath, args, shell: false};
        return {command: customPath, args, shell: true};
    }
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) {
        return {command: findNodeBinary(), args: [customPath, ...args], shell: false};
    }
    return {command: customPath, args, shell: false};
}

function windowsNpmRoots(): string[] {
    const env = envOf();
    const out: string[] = [];
    if (env.APPDATA) out.push(`${env.APPDATA}\\npm\\node_modules`);
    if (env.ProgramFiles) out.push(`${env.ProgramFiles}\\nodejs\\node_modules`);
    if (env["PROGRAMFILES(X86)"]) out.push(`${env["PROGRAMFILES(X86)"]}\\nodejs\\node_modules`);
    if (env.PATH) {
        for (const raw of env.PATH.split(";")) {
            const dir = raw.replace(/^"|"$/g, "");
            if (!dir) continue;
            if (fileExists(`${dir}\\node.exe`)) out.push(`${dir}\\node_modules`);
            if (/npm/i.test(dir) && fileExists(`${dir}\\node_modules`)) out.push(`${dir}\\node_modules`);
        }
    }
    return Array.from(new Set(out));
}

function findWindowsNpmScript(relative: string): string | undefined {
    for (const root of windowsNpmRoots()) {
        const full = `${root}\\${relative}`;
        if (fileExists(full)) return full;
    }
    return undefined;
}

function posixCliDirs(): string[] {
    const env = envOf();
    const out: string[] = [];
    if (env.HOME) {
        out.push(`${env.HOME}/.bun/bin`, `${env.HOME}/.local/bin`, `${env.HOME}/.npm-global/bin`);
        out.push(`${env.HOME}/.nodenv/shims`, `${env.HOME}/.volta/bin`, `${env.HOME}/.fnm/aliases/default/bin`);
        out.push(`${env.HOME}/.asdf/shims`, `${env.HOME}/.local/share/mise/shims`);
        out.push(`${env.NVM_DIR || `${env.HOME}/.nvm`}/current/bin`);
    }
    out.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
    return Array.from(new Set(out));
}

/** 解析 CLI 调用命令；自定义路径不存在时直接报错，避免悄悄回退到 PATH。 */
export function resolveCliCommand(protocol: CliProtocol, args: string[], customPath?: string): ResolvedCommand {
    const custom = String(customPath || "").trim();
    if (custom) {
        if (!fileExists(custom)) throw new Error(`CLI 路径不存在：${custom}`);
        return resolveCustomPath(custom, args);
    }
    if (isWindows()) {
        if (protocol === "claude-cli") {
            const script = findWindowsNpmScript("@anthropic-ai\\claude-code\\cli.js");
            if (script) return {command: findNodeBinary(), args: [script, ...args], shell: false};
            const local = envOf().LOCALAPPDATA;
            const exe = local ? `${local}\\Programs\\claude\\claude.exe` : "";
            if (exe && fileExists(exe)) return {command: exe, args, shell: false};
            return {command: "claude", args, shell: true};
        }
        if (protocol === "codex-cli") {
            const script = findWindowsNpmScript("@openai\\codex\\bin\\codex.js");
            if (script) return {command: findNodeBinary(), args: [script, ...args], shell: false};
            return {command: "codex", args, shell: true};
        }
        const local = envOf().LOCALAPPDATA;
        const agyExe = local ? `${local}\\agy\\bin\\agy.exe` : "";
        if (agyExe && fileExists(agyExe)) return {command: agyExe, args, shell: false};
        return {command: "agy", args, shell: true};
    }
    const name = protocol === "claude-cli" ? "claude" : protocol === "codex-cli" ? "codex" : "agy";
    for (const dir of posixCliDirs()) {
        const full = `${dir}/${name}`;
        if (fileExists(full)) return {command: full, args, shell: false};
    }
    return {command: name, args, shell: false};
}

function messageText(content: AiMessage["content"]): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part: any) => {
        if (part?.type === "text") return String(part.text || "");
        if (part?.type === "image_url") return "[图片]";
        return "";
    }).filter(Boolean).join("\n");
}

function combinedSystemPrompt(messages: AiMessage[], systemPrompt: string): string {
    const parts: string[] = [];
    if (systemPrompt && systemPrompt.trim()) parts.push(systemPrompt.trim());
    for (const m of messages) {
        if (m.role === "system") {
            const text = messageText(m.content).trim();
            if (text) parts.push(text);
        }
    }
    return parts.join("\n\n");
}

/** 组装给 CLI 的完整对话提示词（保留多轮历史、角色与系统提示词）。 */
export function formatCliHistoryPrompt(messages: AiMessage[], systemPrompt: string): string {
    const parts: string[] = [];
    const system = combinedSystemPrompt(messages, systemPrompt);
    if (system) parts.push(`System: ${system}\n`);
    const dialogue = messages.filter(m => m.role === "user" || m.role === "assistant");
    for (let i = 0; i < dialogue.length; i++) {
        const msg = dialogue[i];
        const label = msg.role === "user" ? "User" : "Assistant";
        const text = messageText(msg.content);
        parts.push(`${label}: ${text}${i === dialogue.length - 1 ? "" : "\n"}`);
    }
    return parts.join("\n");
}

function normalizeReasoningEffort(raw: unknown): "low" | "medium" | "high" | "xhigh" {
    const v = String(raw || "").trim().toLowerCase();
    if (v === "medium" || v === "high" || v === "xhigh") return v;
    return "low";
}

export function buildCodexExecInvocation(
    messages: AiMessage[],
    systemPrompt: string,
    model?: string,
    reasoningEffort?: string,
): {args: string[]; stdin: string} {
    const m = String(model || "").trim();
    const modelArgs = m && m !== "default" ? ["--model", m] : [];
    const effort = normalizeReasoningEffort(reasoningEffort);
    return {
        args: [
            "exec", "--json", "--skip-git-repo-check",
            ...modelArgs,
            "--config", `model_reasoning_effort=${JSON.stringify(effort)}`,
            "-",
        ],
        stdin: formatCliHistoryPrompt(messages, systemPrompt),
    };
}

export interface CodexModelOption {
    slug: string;
    displayName: string;
}

export function parseCodexModelsCatalog(output: string): CodexModelOption[] {
    try {
        const parsed = JSON.parse(output) as {models?: unknown};
        if (!Array.isArray(parsed.models)) return [];
        const out: CodexModelOption[] = [];
        for (const entry of parsed.models) {
            if (!entry || typeof entry !== "object") continue;
            const m = entry as Record<string, unknown>;
            if (typeof m.slug !== "string" || !m.slug.trim()) continue;
            if (m.visibility !== undefined && m.visibility !== "list") continue;
            out.push({
                slug: m.slug.trim(),
                displayName: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : m.slug.trim(),
            });
        }
        return out;
    } catch {
        return [];
    }
}

function firstLine(text: string): string {
    return String(text || "").trim().split(/\r?\n/).map(x => x.trim()).filter(Boolean)[0] || "";
}

function cliHint(protocol: CliProtocol): string {
    if (protocol === "claude-cli") return "Claude CLI 不可用。请安装：npm install -g @anthropic-ai/claude-code，或填写 claude.cmd / cli.js 的绝对路径";
    if (protocol === "codex-cli") return "Codex CLI 不可用。请安装：npm install -g @openai/codex，或填写 codex.cmd / codex.js 的绝对路径";
    return "Antigravity CLI 不可用。请安装 agy 并确保在 PATH 中，或填写 agy.exe / agy.cmd 的绝对路径";
}

function formatCliError(protocol: CliProtocol, err: any, stderr = "", code: number | null = null): string {
    const raw = String(err?.message || err || stderr || "").trim();
    if (!raw || /ENOENT|not recognized|not found|找不到|Cannot find module|MODULE_NOT_FOUND/i.test(raw)) {
        return cliHint(protocol);
    }
    if (stderr && !raw.includes(stderr.trim().slice(0, 60))) {
        return `${raw}\n${stderr.trim().slice(0, 800)}`.trim();
    }
    if (!raw && code !== null && code !== 0) return `${cliProtocolLabel(protocol)} 退出码 ${code}`;
    return raw;
}

interface CaptureResult {
    code: number | null;
    stdout: string;
    stderr: string;
    error?: any;
    timedOut?: boolean;
}

async function runCapture(
    protocol: CliProtocol,
    args: string[],
    customPath: string | undefined,
    timeoutMs: number,
): Promise<CaptureResult> {
    const cp = childProcess();
    if (!cp?.spawn) return {code: null, stdout: "", stderr: "", error: new Error("仅桌面端支持 CLI 模型")};
    let resolved: ResolvedCommand;
    try {
        resolved = resolveCliCommand(protocol, args, customPath);
    } catch (e) {
        return {code: null, stdout: "", stderr: "", error: e};
    }
    return new Promise(resolve => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let timer: any = null;
        const finish = (result: CaptureResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        let proc: any;
        try {
            proc = cp.spawn(resolved.command, resolved.args, {
                stdio: ["ignore", "pipe", "pipe"],
                shell: resolved.shell,
                env: typeof process !== "undefined" ? process.env : undefined,
                windowsHide: true,
            });
        } catch (e) {
            finish({code: null, stdout: "", stderr: "", error: e});
            return;
        }
        timer = setTimeout(() => {
            timedOut = true;
            try { proc.kill(); } catch { /* ignore */ }
        }, timeoutMs);
        proc.stdout?.setEncoding?.("utf8");
        proc.stderr?.setEncoding?.("utf8");
        proc.stdout?.on("data", (chunk: any) => { stdout += String(chunk); });
        proc.stderr?.on("data", (chunk: any) => { stderr += String(chunk); });
        proc.on("error", (e: any) => finish({code: null, stdout, stderr, error: e}));
        proc.on("close", (code: number | null) => finish({code, stdout, stderr, timedOut}));
    });
}

async function checkVersion(protocol: CliProtocol, customPath?: string): Promise<string> {
    const res = await runCapture(protocol, ["--version"], customPath, 15000);
    if (res.error || res.code !== 0) {
        if (res.timedOut) throw new Error(`${cliProtocolLabel(protocol)} 版本检查超时`);
        throw new Error(formatCliError(protocol, res.error, res.stderr, res.code));
    }
    return firstLine(res.stdout) || `${cliProtocolLabel(protocol)} 可用`;
}

/** 拉取 CLI 可用的模型目录：Claude 给官方别名，Codex 尝试 debug models，Antigravity 为单默认模型。 */
export async function fetchCliModels(protocol: CliProtocol, customPath?: string): Promise<string[]> {
    if (protocol === "codex-cli") {
        const catalog = await runCapture(protocol, ["debug", "models"], customPath, 20000);
        if (!catalog.error && catalog.code === 0) {
            const parsed = parseCodexModelsCatalog(catalog.stdout);
            if (parsed.length) return parsed.map(x => x.slug);
        }
        await checkVersion(protocol, customPath);
        return ["default"];
    }
    await checkVersion(protocol, customPath);
    if (protocol === "claude-cli") return ["default", "sonnet", "opus", "haiku"];
    return ["default"];
}

/** 检测 CLI 是否已安装（--version）并实际发一条短消息验证登录/额度可用。 */
export async function verifyCliProvider(
    protocol: CliProtocol,
    customPath?: string,
): Promise<{ok: boolean; stage: "version" | "login"; note: string}> {
    if (!getNativeRequire()) {
        return {ok: false, stage: "version", note: "CLI 模型仅支持桌面端"};
    }
    let version = "";
    try {
        version = await checkVersion(protocol, customPath);
    } catch (e) {
        return {ok: false, stage: "version", note: (e as Error)?.message || String(e)};
    }
    try {
        const result = await cliChatStream({
            baseUrl: "",
            apiKey: "",
            model: "default",
            systemPrompt: "你是助手。只回复用户要求的内容。",
            protocol,
            cliPath: customPath || "",
        }, [{role: "user", content: "回复 OK"}], {}, 30000);
        if (!result.content.trim()) throw new Error("CLI 没有返回内容");
        return {ok: true, stage: "login", note: version};
    } catch (e) {
        return {ok: false, stage: "login", note: (e as Error)?.message || String(e)};
    }
}

function quoteCmdArg(value: string): string {
    const normalized = String(value)
        .replace(/\r?\n/g, " ")
        .replace(/%/g, "^%")
        .replace(/"/g, '""');
    return `"${normalized}"`;
}

/** Antigravity CLI 在 Windows 经 .cmd 包装时会丢失换行/引号，改用临时文件 + answer 文件回传。 */
async function runAntigravityCmdFile(
    resolved: ResolvedCommand,
    prompt: string,
    signal?: AbortSignal,
): Promise<{stdout: string; stderr: string; code: number | null; error?: any; timedOut?: boolean}> {
    const cp = childProcess();
    const fs = nodeRequire<any>("fs");
    const os = nodeRequire<any>("os");
    const path = nodeRequire<any>("path");
    if (!cp?.spawn || !fs || !os || !path) {
        return {stdout: "", stderr: "", code: null, error: new Error("缺少 Node 原生模块")};
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "syfe-agy-"));
    const answerPath = path.join(tmpDir, "answer.txt");
    const wrapperPath = path.join(tmpDir, "run.cmd");
    const promptPath = path.join(tmpDir, "prompt.txt");
    try {
        fs.writeFileSync(promptPath, prompt, "utf8");
        const args = [...resolved.args];
        const promptIndex = args.length - 1;
        if (promptIndex >= 0 && args[promptIndex]) {
            args[promptIndex] = [
                "Read the full prompt from",
                `@${promptPath}`,
                "and answer the user's latest request.",
                "Write only your final answer to this exact file path:",
                answerPath,
                "Do not describe the prompt file or write any other files.",
            ].join(" ");
        }
        const cmdLine = [quoteCmdArg(resolved.command), ...args.map(a => quoteCmdArg(a))].join(" ");
        fs.writeFileSync(wrapperPath, `@echo off\r\n${cmdLine}\r\nexit /b %ERRORLEVEL%\r\n`, "utf8");
        const env = {...envOf()};
        delete env.ELECTRON_RUN_AS_NODE;
        return await new Promise(resolve => {
            let stdout = "";
            let stderr = "";
            let settled = false;
            let timedOut = false;
            let proc: any;
            let timer: any = null;
            const finish = (result: any) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve(result);
            };
            try {
                proc = cp.spawn(env.ComSpec || "cmd.exe", ["/d", "/c", wrapperPath], {
                    stdio: ["ignore", "pipe", "pipe"],
                    shell: false,
                    windowsHide: true,
                    env,
                });
            } catch (e) {
                finish({stdout: "", stderr: "", code: null, error: e});
                return;
            }
            timer = setTimeout(() => {
                timedOut = true;
                try { proc.kill(); } catch { /* ignore */ }
            }, 300000);
            if (signal) {
                if (signal.aborted) {
                    try { proc.kill(); } catch { /* ignore */ }
                } else {
                    signal.addEventListener("abort", () => {
                        try { proc.kill(); } catch { /* ignore */ }
                    }, {once: true});
                }
            }
            proc.stdout?.setEncoding?.("utf8");
            proc.stderr?.setEncoding?.("utf8");
            proc.stdout?.on("data", (c: any) => { stdout += String(c); });
            proc.stderr?.on("data", (c: any) => { stderr += String(c); });
            proc.on("error", (e: any) => finish({stdout, stderr, code: null, error: e}));
            proc.on("close", (code: number | null) => {
                let answer = "";
                try { answer = fs.existsSync(answerPath) ? fs.readFileSync(answerPath, "utf8") : ""; } catch { /* ignore */ }
                finish({stdout: answer || stdout, stderr, code, timedOut});
            });
        });
    } finally {
        try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch { /* ignore */ }
    }
}

interface StreamRunResult {
    code: number | null;
    stdout: string;
    stderr: string;
    error?: any;
    timedOut?: boolean;
    aborted?: boolean;
}

function runStreamProcess(
    resolved: ResolvedCommand,
    stdin: string | undefined,
    options: {
        signal?: AbortSignal;
        timeoutMs?: number;
        onStdout?: (text: string) => void;
        onStderr?: (text: string) => void;
    },
): Promise<StreamRunResult> {
    const cp = childProcess();
    if (!cp?.spawn) return Promise.resolve({code: null, stdout: "", stderr: "", error: new Error("仅桌面端支持 CLI 模型")});
    return new Promise(resolve => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let timer: any = null;
        const decoder = new TextDecoder();
        let proc: any;
        const finish = (result: StreamRunResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (options.signal) options.signal.removeEventListener("abort", onAbort);
            resolve(result);
        };
        const onAbort = () => {
            aborted = true;
            try { proc?.kill(); } catch { /* ignore */ }
        };
        try {
            proc = cp.spawn(resolved.command, resolved.args, {
                stdio: ["pipe", "pipe", "pipe"],
                shell: resolved.shell,
                env: typeof process !== "undefined" ? process.env : undefined,
                windowsHide: true,
            });
        } catch (e) {
            finish({code: null, stdout: "", stderr: "", error: e});
            return;
        }
        timer = setTimeout(() => {
            timedOut = true;
            try { proc.kill(); } catch { /* ignore */ }
        }, options.timeoutMs ?? 300000);
        if (options.signal) {
            if (options.signal.aborted) onAbort();
            else options.signal.addEventListener("abort", onAbort, {once: true});
        }
        proc.stdin?.on?.("error", () => { /* 进程关闭时忽略 */ });
        proc.stdout?.on("data", (chunk: any) => {
            const text = decoder.decode(chunk, {stream: true});
            if (!text) return;
            stdout += text;
            options.onStdout?.(text);
        });
        proc.stderr?.on("data", (chunk: any) => {
            const text = decoder.decode(chunk, {stream: true});
            if (!text) return;
            stderr += text;
            options.onStderr?.(text);
        });
        proc.on("error", (err: any) => finish({code: null, stdout, stderr, error: err, aborted}));
        proc.on("close", (code: number | null) => {
            const tail = decoder.decode();
            if (tail) {
                stdout += tail;
                options.onStdout?.(tail);
            }
            finish({code, stdout, stderr, timedOut, aborted});
        });
        try {
            proc.stdin?.end(stdin ?? "");
        } catch { /* ignore */ }
    });
}


/**
 * 调本地 CLI 完成一次对话（非 OpenAI/Anthropic/Gemini HTTP 协议）。
 * 输出按行解析 JSON 流并回调 onDelta；结束时返回完整内容。
 */
export async function cliChatStream(
    cfg: AiConfig,
    messages: AiMessage[],
    options: ChatStreamOptions = {},
    timeoutMs = 300000,
): Promise<ChatStreamResult> {
    const protocol = String(cfg.protocol || "").trim().toLowerCase();
    if (!isCliProtocol(protocol)) throw new Error(`不是 CLI 协议：${protocol}`);
    if (!getNativeRequire()) throw new Error("CLI 模型仅支持桌面端");
    if (options.signal?.aborted) throw new Error("已取消");

    const model = String(cfg.model || "").trim();
    const systemPrompt = cfg.systemPrompt || "";
    const prompt = formatCliHistoryPrompt(messages, systemPrompt);
    let content = "";
    const emit = (text: string) => {
        if (!text) return;
        content += text;
        options.onDelta?.(text, content);
    };

    let resolved: ResolvedCommand;
    let stdin: string | undefined;
    if (protocol === "claude-cli") {
        const args: string[] = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
        if (model && model !== "default") args.push("--model", model);
        resolved = resolveCliCommand(protocol, args, cfg.cliPath);
    } else if (protocol === "codex-cli") {
        const inv = buildCodexExecInvocation(messages, systemPrompt, model, cfg.cliReasoningEffort);
        resolved = resolveCliCommand(protocol, inv.args, cfg.cliPath);
        stdin = inv.stdin;
    } else {
        resolved = resolveCliCommand(protocol, ["--print", prompt], cfg.cliPath);
    }

    if (protocol === "antigravity-cli" && isWindows() && resolved.shell) {
        const run = await runAntigravityCmdFile(resolved, prompt, options.signal);
        if (run.error) throw new Error(formatCliError(protocol, run.error, run.stderr));
        if (run.timedOut) throw new Error("Antigravity CLI 执行超时");
        if (options.signal?.aborted) throw new Error("已取消");
        if (run.code !== 0) throw new Error(formatCliError(protocol, null, run.stderr || run.stdout, run.code));
        const answer = String(run.stdout || "").trim();
        if (!answer) throw new Error(run.stderr.trim() ? `Antigravity CLI 没有返回内容：${run.stderr.trim().slice(0, 500)}` : "Antigravity CLI 没有返回内容");
        emit(answer);
        return {content: answer, toolCalls: [], finishReason: "stop"};
    }

    const errorLines: string[] = [];
    let lineBuffer = "";
    let parsedEvents = 0;
    let resultFallback = "";

    const handleClaudeLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed) as Record<string, any>;
            parsedEvents++;
            if (parsed.type === "assistant") {
                const blocks = parsed.message?.content;
                if (Array.isArray(blocks)) {
                    for (const block of blocks) {
                        if (block?.type === "text" && typeof block.text === "string") emit(block.text);
                    }
                }
            } else if (parsed.type === "content_block_delta") {
                const delta = parsed.delta;
                if (delta?.type === "text_delta" && typeof delta.text === "string") emit(delta.text);
            } else if (parsed.type === "stream_event") {
                const ev = parsed.event;
                if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && typeof ev.delta.text === "string") {
                    emit(ev.delta.text);
                }
            } else if (parsed.type === "error") {
                const msg = typeof parsed.error?.message === "string"
                    ? parsed.error.message
                    : typeof parsed.message === "string" ? parsed.message : "Claude CLI 返回错误";
                errorLines.push(msg);
            } else if (parsed.type === "result") {
                if (typeof parsed.result === "string" && parsed.result.trim()) resultFallback = parsed.result;
                if (parsed.is_error) {
                    errorLines.push(typeof parsed.result === "string" && parsed.result.trim() ? parsed.result : "Claude CLI 返回错误");
                }
            }
        } catch {
            // 非 JSON 行（部分 CLI 会输出诊断日志）；忽略避免误判为回答内容。
        }
    };

    const handleCodexLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed) as Record<string, any>;
            parsedEvents++;
            if (parsed.type === "item.completed") {
                const item = parsed.item;
                if (item?.type === "agent_message" && typeof item.text === "string") emit(item.text);
                if (item?.type === "error" && typeof item.message === "string") errorLines.push(item.message);
            } else if (parsed.type === "error") {
                const msg = typeof parsed.message === "string"
                    ? parsed.message
                    : typeof parsed.error === "string" ? parsed.error : "Codex CLI 返回错误";
                errorLines.push(msg);
            } else if (parsed.type === "turn.failed") {
                const msg = typeof parsed.error?.message === "string" ? parsed.error.message : "Codex CLI 回合失败";
                errorLines.push(msg);
            } else if (parsed.type === "agent_message" && typeof parsed.message === "string") {
                emit(parsed.message);
            }
        } catch {
            // 忽略非 JSON 诊断行
        }
    };

    const handleLine = (line: string) => {
        if (protocol === "claude-cli") handleClaudeLine(line);
        else if (protocol === "codex-cli") handleCodexLine(line);
    };

    const run = await runStreamProcess(resolved, stdin, {
        signal: options.signal,
        timeoutMs,
        onStdout: (chunk) => {
            if (protocol === "antigravity-cli") {
                emit(chunk);
                return;
            }
            lineBuffer += chunk;
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() || "";
            for (const line of lines) handleLine(line);
        },
    });

    if (lineBuffer.trim()) handleLine(lineBuffer);

    if (run.error) throw new Error(formatCliError(protocol, run.error, run.stderr));
    if (run.timedOut) throw new Error(`${cliProtocolLabel(protocol)} 执行超时`);
    if (run.aborted || options.signal?.aborted) throw new Error("已取消");
    if (run.code !== 0) {
        const detail = errorLines.join("\n") || run.stderr.trim() || run.stdout.trim().slice(0, 800);
        throw new Error(detail || `${cliProtocolLabel(protocol)} 退出码 ${run.code}`);
    }
    if (!content.trim() && resultFallback.trim()) emit(resultFallback);
    if (!content.trim() && protocol === "codex-cli" && parsedEvents === 0 && run.stdout.trim()) {
        emit(run.stdout.trim());
    }
    if (errorLines.length && !content.trim()) throw new Error(errorLines.join("\n"));
    if (!content.trim()) {
        const diagnostics = run.stderr.trim();
        throw new Error(diagnostics ? `${cliProtocolLabel(protocol)} 没有返回内容：${diagnostics.slice(0, 500)}` : `${cliProtocolLabel(protocol)} 没有返回内容`);
    }
    return {content: content.trim(), toolCalls: [], finishReason: "stop"};
}

