// Shell 命令执行器：进程启动、stdin/超时/取消、输出通道与 Prompt。
// 与 Obsidian Shell Commands 的差异：宿主从 Obsidian 换成思源；输出到“当前笔记”时
// 优先写本插件的 Markdown 页签，找不到时退回思源原生文档的块 API。
import type {Plugin} from "siyuan";
import {Dialog, showMessage} from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {activeNativeDocId} from "./active-doc";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab, replaceVisibleMarkdown} from "../tabs/markdown-tab";
import {openFileTab} from "../tabs/editor-tab";
import {insertBlockAtDocTop, postJSON, querySQL} from "../api/file";
import {dirname} from "./path";
import {
    currentPlatform,
    getCustomVariables,
    getShellCommand,
    getShellSettings,
    saveCustomVariables,
    resolvePlatformCommand,
    resolveShellId,
    buildShellInvocation,
    choiceParts,
    type ShellCommandDef,
    type ShellOutputHandler,
} from "./shell-model";
import {
    createShellVariableContext,
    expandShellCommand,
    type ShellVariableContext,
} from "./shell-variables";

export interface ShellRunResult {
    command: string;
    cwd: string;
    code: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    timedOut: boolean;
    truncated: boolean;
    shell: string;
    displayCommand: string;
}

export interface ShellRunOptions {
    /** 交互执行时传入，用于读取当前页签与版本变量；低层 API 可省略 */
    plugin?: Plugin;
    file?: string;
    /** 事件/右键菜单预先捕获的选区文本（优先级高于当前编辑器选区） */
    selection?: string;
    timeoutMs?: number;
    stdin?: string;
    /** Prompt / URI 传入的变量值，参与命令、cwd、stdin 的变量展开 */
    promptValues?: Record<string, string>;
    eventType?: string;
    eventData?: Record<string, any>;
    onStdout?: (text: string) => void;
    onStderr?: (text: string) => void;
    onSpawn?: (child: any) => void;
}

export interface ShellInteractiveOptions extends ShellRunOptions {
    silent?: boolean;
    promptValues?: Record<string, string>;
    eventType?: string;
    eventData?: Record<string, any>;
    forceConfirm?: boolean;
}

let lastCommandId = "";
let applyingOutputs = 0;
let lastOutputFinishedAt = 0;

/** 输出通道正在写文档时，事件监听应跳过，避免 file-content-modified 递归执行。 */
export function isShellOutputApplying(): boolean {
    return applyingOutputs > 0 || Date.now() - lastOutputFinishedAt < 800;
}

export function getLastShellCommandId(): string {
    return lastCommandId;
}

function trimOutput(text: string, maxBytes: number): {text: string; truncated: boolean} {
    if (text.length <= maxBytes) return {text, truncated: false};
    return {text: `…[输出超过 ${maxBytes} 字符，已保留末尾]\n` + text.slice(-maxBytes), truncated: true};
}

function isExternalPath(path: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/");
}

function resolveCwd(raw: string, workspace: string): string {
    let cwd = String(raw || "").replace(/^['"]|['"]$/g, "").trim();
    if (!cwd) return workspace;
    if (cwd === "~") return workspace;
    if (cwd.startsWith("~/") || cwd.startsWith("~\\")) cwd = workspace + cwd.slice(1);
    // /data、/conf 等思源内核路径转成系统绝对路径；普通 POSIX 绝对路径保持不变
    if (workspace) cwd = toSystemPath(cwd, workspace);
    if (!isExternalPath(cwd)) {
        const sep = workspace.includes("\\") ? "\\" : "/";
        cwd = workspace.replace(/[\\/]+$/, "") + sep + cwd.replace(/^[\\/]+/, "");
    }
    return cwd;
}

/** 低层执行：不处理 Prompt/输出通道，供交互执行器和事件执行器共用。 */
export async function executeShellCommand(def: ShellCommandDef, opts: ShellRunOptions = {}): Promise<ShellRunResult> {
    const req = getNativeRequire();
    if (!req) throw new Error("Shell 命令仅支持思源桌面端（需要 Node 集成）");
    const cp = req("child_process");
    const settings = getShellSettings();
    const platform = currentPlatform();
    const shellId = resolveShellId(def, settings, platform);
    const ctx = await createShellVariableContext(opts.plugin ?? null, {
        file: opts.file,
        selection: opts.selection,
        promptValues: opts.promptValues,
        eventType: opts.eventType,
        eventData: opts.eventData,
    });
    const rawCommand = resolvePlatformCommand(def, platform);
    if (!rawCommand.trim()) throw new Error("命令内容为空");
    const command = await expandShellCommand(rawCommand, ctx, shellId);
    const rawCwd = def.cwd ? await expandShellCommand(def.cwd, ctx, shellId, false) : "";
    const workspace = getWorkspacePath();
    const cwd = resolveCwd(rawCwd, workspace);
    const invocation = buildShellInvocation(def, command, platform, settings);
    const timeoutMs = Math.max(1000, Math.min(30 * 60_000, opts.timeoutMs || def.timeoutMs || settings.defaultTimeoutMs || 120000));
    const stdin = opts.stdin ?? (def.stdin ? await expandShellCommand(def.stdin, ctx, shellId, false) : "");
    const started = Date.now();

    return await new Promise<ShellRunResult>((resolve, reject) => {
        let stdout = "";
        let stderr = "";
        let truncated = false;
        let timedOut = false;
        let settled = false;
        let cancelled = false;

        const append = (target: "stdout" | "stderr", chunk: any) => {
            const text = String(chunk ?? "");
            if (target === "stdout") {
                stdout += text;
                opts.onStdout?.(text);
                if (stdout.length > settings.maxOutputBytes) {
                    const cut = stdout.length - settings.maxOutputBytes;
                    stdout = stdout.slice(-settings.maxOutputBytes);
                    truncated = true;
                    void cut;
                }
            } else {
                stderr += text;
                opts.onStderr?.(text);
                if (stderr.length > settings.maxOutputBytes) {
                    stderr = stderr.slice(-settings.maxOutputBytes);
                    truncated = true;
                }
            }
        };

        let child: any;
        try {
            const env: Record<string, string> = {...process.env as any, PYTHONIOENCODING: "utf-8"};
            const pathAddition = settings.pathAdditions?.[platform] || "";
            if (pathAddition) {
                const sep = platform === "windows" ? ";" : ":";
                env.PATH = `${env.PATH || ""}${sep}${pathAddition}`;
                if (platform === "windows") env.Path = env.PATH;
            }
            child = cp.spawn(invocation.file, invocation.args, {
                cwd: cwd || undefined,
                windowsHide: true,
                windowsVerbatimArguments: invocation.shellId === "cmd",
                env,
            });
        } catch (e) {
            reject(e);
            return;
        }
        opts.onSpawn?.(child);

        const finish = (code: number, error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                if (stdoutDecoder) stdout += stdoutDecoder.decode();
                if (stderrDecoder) stderr += stderrDecoder.decode();
            } catch {
                // flush 失败不影响已有输出
            }
            if (error && !stderr) stderr = error.message;
            resolve({
                command,
                cwd: cwd || "",
                code: cancelled ? -2 : code,
                stdout: trimOutput(stdout, settings.maxOutputBytes).text,
                stderr: trimOutput(stderr, settings.maxOutputBytes).text,
                durationMs: Date.now() - started,
                timedOut,
                truncated,
                shell: invocation.displayName,
                displayCommand: invocation.displayCommand,
            });
        };

        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill(); } catch { /* ignore */ }
        }, timeoutMs);

        const outEncoding = invocation.outputEncoding || "utf8";
        let stdoutDecoder: TextDecoder | null = null;
        let stderrDecoder: TextDecoder | null = null;
        if (outEncoding !== "utf8") {
            try {
                const label = outEncoding === "gbk" ? "gbk" : "utf-16le";
                stdoutDecoder = new TextDecoder(label);
                stderrDecoder = new TextDecoder(label);
            } catch {
                // 系统 TextDecoder 不支持该编码时退回 UTF-8 字符串转换
            }
        }
        if (outEncoding === "utf8") {
            child.stdout?.setEncoding?.("utf8");
            child.stderr?.setEncoding?.("utf8");
        }
        const decodeChunk = (stream: "stdout" | "stderr", chunk: any): string => {
            const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
            if (!decoder) return String(chunk ?? "");
            return decoder.decode(chunk as Uint8Array, {stream: true});
        };
        child.stdout?.on("data", (chunk: any) => append("stdout", decodeChunk("stdout", chunk)));
        child.stderr?.on("data", (chunk: any) => append("stderr", decodeChunk("stderr", chunk)));
        child.on("error", (e: Error) => finish(-1, e));
        child.on("close", (code: number | null) => finish(typeof code === "number" ? code : -1));
        try {
            if (stdin) child.stdin?.write(stdin);
            child.stdin?.end();
        } catch {
            // stdin 关闭失败不影响主流程
        }
    });
}

/** 保留旧 API：直接运行命令，不处理 Prompt/输出通道。 */
export async function runShellCommand(
    def: ShellCommandDef,
    opts: {file?: string; timeoutMs?: number} = {},
): Promise<ShellRunResult> {
    return executeShellCommand(def, opts);
}

// ===== 输出处理 =====

const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export function stripAnsi(text: string): string {
    return String(text ?? "").replace(ANSI_RE, "");
}

export function escapeHtml(text: string): string {
    return String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function wrapOutput(text: string, wrapper: string): string {
    const w = String(wrapper || "").trim();
    if (!w) return text;
    if (w.includes("{{output}}")) return w.replace(/\{\{output\}\}/g, text);
    return w + text;
}

function showStatusBar(text: string, ms = 12000): void {
    try {
        let el = document.getElementById("syfe-shellcmd-status") as HTMLElement | null;
        if (!el) {
            el = document.createElement("span");
            el.id = "syfe-shellcmd-status";
            el.className = "syfe-shellcmd__status";
            (document.querySelector("#status") || document.body).appendChild(el);
        }
        el.textContent = text.slice(0, 180);
        el.style.display = "";
        const target = el;
        window.setTimeout(() => {
            if (target.textContent === text.slice(0, 180)) target.style.display = "none";
        }, ms);
    } catch {
        // 状态栏不可用时忽略
    }
}

function openOutputModal(title: string, text: string): void {
    const dialog = new Dialog({
        title,
        content: `<div class="syfe-shellcmd__result">
            <pre class="syfe-shellcmd__output">${escapeHtml(text || "（无输出）")}</pre>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="copy">复制输出</button>
                <button class="b3-button b3-button--outline" data-act="close">关闭</button>
            </div>
        </div>`,
        width: "760px",
        height: "520px",
    });
    dialog.element.querySelector('[data-act="close"]')?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(text);
            showMessage("输出已复制", 2000, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });
}

function openLiveOutput(def: ShellCommandDef): {
    append: (stream: "stdout" | "stderr", text: string) => void;
    finish: (result: ShellRunResult) => void;
    destroy: () => void;
} {
    const dialog = new Dialog({
        title: `Shell 实时输出：${def.alias || def.name || "命令"}`,
        content: `<div class="syfe-shellcmd__result">
            <pre class="syfe-shellcmd__output syfe-shellcmd__output--live"></pre>
            <div class="syfe-shellcmd__hint" data-live-status>运行中…</div>
            <div class="syfe-shellcmd__actions"><button class="b3-button b3-button--outline" data-act="close">关闭</button></div>
        </div>`,
        width: "760px",
        height: "460px",
    });
    const outputEl = dialog.element.querySelector(".syfe-shellcmd__output") as HTMLElement;
    const statusEl = dialog.element.querySelector("[data-live-status]") as HTMLElement;
    dialog.element.querySelector('[data-act="close"]')?.addEventListener("click", () => dialog.destroy());
    let closed = false;
    return {
        append(stream, text) {
            if (closed) return;
            outputEl.textContent += text;
            // 实时输出只保留最后 300k 字符，避免超长日志拖慢界面
            if (outputEl.textContent.length > 300_000) {
                outputEl.textContent = `…[前面输出已省略]\n${outputEl.textContent.slice(-300_000)}`;
            }
            outputEl.scrollTop = outputEl.scrollHeight;
            statusEl.textContent = stream === "stderr" ? "运行中…（stderr）" : "运行中…";
        },
        finish(result) {
            if (closed) return;
            statusEl.textContent = result.timedOut
                ? "已超时结束"
                : `结束：退出码 ${result.code} · ${result.durationMs} ms`;
        },
        destroy() {
            closed = true;
            try { dialog.destroy(); } catch { /* ignore */ }
        },
    };
}

async function insertIntoNativeDoc(text: string, position: "top" | "bottom"): Promise<boolean> {
    const docId = activeNativeDocId();
    if (!docId) return false;
    try {
        if (position === "top") {
            await insertBlockAtDocTop(docId, text);
            return true;
        }
        const rows = await querySQL(`SELECT id FROM blocks WHERE root_id = '${docId.replace(/'/g, "''")}' AND type <> 'd' ORDER BY sort DESC LIMIT 1`);
        const previousID = rows?.[0]?.id;
        await postJSON("/api/block/insertBlock", {
            parentID: docId,
            dataType: "markdown",
            data: text,
            ...(previousID ? {previousID} : {}),
        });
        return true;
    } catch {
        return false;
    }
}

function resolveOutputPath(raw: string, ctx: ShellVariableContext): string {
    let p = String(raw || "").trim().replace(/^["']|["']$/g, "");
    if (!p || p.startsWith("http://") || p.startsWith("https://")) return p;
    if (pathIsAbsolute(p)) return p;
    const base = ctx.file ? dirname(ctx.file) : "/data";
    const sep = base.endsWith("/") ? "" : "/";
    p = `${base}${sep}${p}`.replace(/\\/g, "/");
    return p;
}

function pathIsAbsolute(p: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}

async function applyHandler(
    plugin: Plugin,
    def: ShellCommandDef,
    text: string,
    handler: ShellOutputHandler,
    ctx: ShellVariableContext,
    stream: "stdout" | "stderr",
): Promise<void> {
    let value = text;
    if (handler.convertAnsi) value = stripAnsi(value);
    value = wrapOutput(value, def.outputWrappers?.[stream] || "");
    if (!value.trim() && handler.handler !== "ignore") return;

    switch (handler.handler) {
        case "ignore":
            return;
        case "notification": {
            const settings = getShellSettings();
            const prefix = stream === "stderr" ? "Shell 错误：" : "Shell：";
            showMessage(prefix + value, Math.max(1, settings.notificationMessageDuration) * 1000, stream === "stderr" ? "error" : "info");
            return;
        }
        case "status-bar":
            showStatusBar(value);
            return;
        case "clipboard":
            try {
                await navigator.clipboard.writeText(value);
                if (getShellSettings().clipboardAlsoNotification) showMessage("Shell 输出已复制到剪贴板", 2200, "info");
            } catch (e) {
                showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
            }
            return;
        case "modal":
            openOutputModal(`Shell 输出（${stream}）`, value);
            return;
        case "current-file-caret":
        case "current-file-top":
        case "current-file-bottom": {
            // 传 null 的 plugin 会失败，这里改用真实 plugin 重新调用。
            const info = getVisibleMarkdownContent(plugin as any);
            if (info) {
                if (handler.handler === "current-file-caret") {
                    if (!insertMarkdownIntoVisibleTab(plugin as any, value)) {
                        showMessage("当前 Markdown 页签不可编辑（阅读态或结构化编辑面）", 3500, "error");
                    }
                } else {
                    const old = info.text || "";
                    const next = handler.handler === "current-file-top"
                        ? `${value}${old && !old.startsWith("\n") ? "\n\n" : ""}${old}`
                        : `${old}${old && !old.endsWith("\n") ? "\n\n" : ""}${value}`;
                    if (!replaceVisibleMarkdown(plugin as any, next)) {
                        showMessage("当前 Markdown 页签不支持整篇替换（请切到源码/CM6 模式）", 4000, "error");
                    }
                }
            } else if (handler.handler === "current-file-top") {
                if (!await insertIntoNativeDoc(value, "top")) showMessage("没有可写入的当前笔记", 3000, "error");
            } else {
                if (!await insertIntoNativeDoc(value, "bottom")) showMessage("没有可写入的当前笔记", 3000, "error");
            }
            return;
        }
        case "open-files": {
            const lines = value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
            let opened = 0;
            for (const line of lines.slice(0, 20)) {
                const p = resolveOutputPath(line, ctx);
                if (!p) continue;
                try {
                    openFileTab(plugin as any, p);
                    opened++;
                } catch {
                    // 单个文件打开失败继续
                }
            }
            if (!opened) showMessage("输出中没有可打开的文件路径", 3000, "error");
            return;
        }
        case "assign-custom-variables": {
            const vars = getCustomVariables();
            let changed = false;
            for (const line of value.split(/\r?\n/)) {
                const m = /^\s*([^=\s]+)\s*=\s*(.*)$/.exec(line);
                if (!m) continue;
                const name = m[1].trim().replace(/^\{\{|\}\}$/g, "");
                const existing = vars.find(v => v.name === name);
                if (existing) existing.value = m[2];
                else vars.push({id: `var-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, name, value: m[2], description: ""});
                ctx.custom[name] = m[2];
                changed = true;
            }
            if (changed) {
                await saveCustomVariables(plugin, vars);
                showMessage("Shell 输出已写入自定义变量", 2500, "info");
            }
            return;
        }
    }
}

export async function applyShellOutputs(
    plugin: Plugin,
    def: ShellCommandDef,
    result: ShellRunResult,
    ctx: ShellVariableContext,
): Promise<void> {
    applyingOutputs++;
    try {
        await applyShellOutputsInner(plugin, def, result, ctx);
    } finally {
        applyingOutputs = Math.max(0, applyingOutputs - 1);
        lastOutputFinishedAt = Date.now();
    }
}

async function applyShellOutputsInner(
    plugin: Plugin,
    def: ShellCommandDef,
    result: ShellRunResult,
    ctx: ShellVariableContext,
): Promise<void> {
    const order = def.outputOrder === "stderr-first" ? ["stderr", "stdout"] as const : ["stdout", "stderr"] as const;
    const ignoredCode = def.ignoreErrorCodes?.includes(result.code);
    let emitted = 0;
    for (const stream of order) {
        let handler = def.outputs?.[stream] || {handler: "ignore", convertAnsi: true};
        // 兼容旧版 insertOutput：stdout 没显式指定通道时，按“插入当前笔记”处理
        if (stream === "stdout" && def.insertOutput && handler.handler === "ignore") {
            handler = {handler: "current-file-caret", convertAnsi: true};
        }
        const text = result[stream];
        if (!text.trim()) continue;
        // Obsidian 的行为：退出码在忽略列表时，stderr 不再输出。
        if (stream === "stderr" && ignoredCode) continue;
        if (handler.handler === "ignore") continue;
        const prefixed = emitted > 0
            ? `${def.outputSeparator || getShellSettings().outputSeparator || "\n"}${text}`
            : text;
        await applyHandler(plugin, def, prefixed, handler, ctx, stream);
        emitted++;
    }
}

// ===== Prompt =====

function promptDialog(plugin: Plugin, def: ShellCommandDef, initial: Record<string, string> = {}): Promise<Record<string, string> | null> {
    const prompts = def.prompts || [];
    const fields = prompts.flatMap(p => p.fields || []);
    if (!fields.length) return Promise.resolve({});

    const settings = getShellSettings();
    const body = fields.map((field, index) => {
        const id = `syfe-shellprompt-${index}`;
        const label = escapeHtml(field.label || field.target_variable || `字段 ${index + 1}`);
        const desc = field.description ? `<div class="syfe-shellcmd__hint">${escapeHtml(field.description)}</div>` : "";
        const value = initial[field.target_variable] ?? field.default_value ?? "";
        let input = "";
        if (field.type === "multi-line-text") {
            input = `<textarea class="b3-text-field fn__block" id="${id}" rows="4" placeholder="${escapeHtml(field.placeholder)}">${escapeHtml(value)}</textarea>`;
        } else if (field.type === "toggle") {
            const on = field.on_result || "true";
            const isOn = value === on || value === "true" || value === "1";
            input = `<label class="syfe-shellcmd__check"><input type="checkbox" id="${id}" ${isOn ? "checked" : ""}> ${escapeHtml(field.placeholder || "启用")}</label>`;
        } else if (field.type === "single-choice") {
            const choices = field.choices.length ? field.choices : ["是", "否"];
            input = `<select class="b3-select fn__block" id="${id}">${choices.map(c => {
                const part = choiceParts(c);
                return `<option value="${escapeHtml(part.value)}" ${part.value === value ? "selected" : ""}>${escapeHtml(part.label)}</option>`;
            }).join("")}</select>`;
        } else {
            input = `<input class="b3-text-field fn__block" id="${id}" type="${field.type === "password" ? "password" : field.type === "number" ? "number" : "text"}" value="${escapeHtml(value)}" placeholder="${escapeHtml(field.placeholder)}">`;
        }
        return `<div class="syfe-shellcmd__field" data-index="${index}">
            <label class="syfe-shellcmd__label" for="${id}">${label}${field.required ? " *" : ""}</label>
            ${input}${desc}
        </div>`;
    }).join("");
    const dialog = new Dialog({
        title: `运行：${prompts[0]?.title || def.alias || def.name || "Shell 命令"}`,
        content: `<div class="syfe-shellcmd__prompt">${prompts[0]?.description ? `<div class="syfe-shellcmd__hint">${escapeHtml(prompts[0].description)}</div>` : ""}${body}
            <div class="syfe-shellcmd__prompt-actions">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">${escapeHtml(prompts[0]?.executeButtonText || "执行")}</button>
            </div>
        </div>`,
        width: "560px",
        height: "auto",
    });
    return new Promise(resolve => {
        let done = false;
        const finish = (value: Record<string, string> | null) => {
            if (done) return;
            done = true;
            try { dialog.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(null));
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => {
            const out: Record<string, string> = {};
            for (let i = 0; i < fields.length; i++) {
                const field = fields[i];
                const el = dialog.element.querySelector(`#syfe-shellprompt-${i}`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
                if (!el) continue;
                const checked = (el as HTMLInputElement).checked;
                let value = field.type === "toggle"
                    ? (checked ? (field.on_result || "true") : (field.off_result || "false"))
                    : el.value;
                if (field.required && (field.type === "toggle" ? !checked : !value.trim())) {
                    showMessage(`请填写「${field.label || field.target_variable || i + 1}」`, 3000, "error");
                    el.focus();
                    return;
                }
                const key = field.target_variable || `prompt_${i + 1}`;
                out[key] = value;
                if (!out[`_${key}`]) out[`_${key}`] = value;
            }
            finish(out);
        });
        if (settings.approveByEnter) {
            dialog.element.addEventListener("keydown", (ev: KeyboardEvent) => {
                if (ev.key === "Enter" && !(ev.target instanceof HTMLTextAreaElement)) {
                    ev.preventDefault();
                    (dialog.element.querySelector('[data-act="ok"]') as HTMLButtonElement | null)?.click();
                }
            });
        }
    });
}

function confirmDialog(plugin: Plugin, def: ShellCommandDef, commandPreview: string): Promise<boolean> {
    const dialog = new Dialog({
        title: "确认运行 Shell 命令",
        content: `<div class="syfe-shellcmd__prompt">
            <div>即将执行「${escapeHtml(def.alias || def.name || "未命名命令")}」，此操作可能修改文件或系统状态。</div>
            <pre class="syfe-shellcmd__preview">${escapeHtml(commandPreview)}</pre>
            <div class="syfe-shellcmd__prompt-actions">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="ok">执行</button>
            </div>
        </div>`,
        width: "600px",
        height: "auto",
    });
    return new Promise(resolve => {
        let done = false;
        const finish = (value: boolean) => {
            if (done) return;
            done = true;
            try { dialog.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        dialog.element.querySelector('[data-act="cancel"]')?.addEventListener("click", () => finish(false));
        dialog.element.querySelector('[data-act="ok"]')?.addEventListener("click", () => finish(true));
        if (getShellSettings().approveByEnter) {
            dialog.element.addEventListener("keydown", (ev: KeyboardEvent) => {
                if (ev.key === "Enter") {
                    ev.preventDefault();
                    finish(true);
                }
            });
        }
    });
}

/**
 * 交互执行：Prompt → 确认 → 执行 → 输出通道。
 * silent=true 时跳过 Prompt/确认（事件、命令面板自动执行场景）。
 */
export async function runShellCommandInteractive(
    plugin: Plugin,
    idOrDef: string | ShellCommandDef,
    opts: ShellInteractiveOptions = {},
): Promise<ShellRunResult | null> {
    const def = typeof idOrDef === "string" ? getShellCommand(idOrDef) : idOrDef;
    if (!def) {
        showMessage("Shell 命令不存在", 3000, "error");
        return null;
    }
    const settings = getShellSettings();
    const promptValues = {...(opts.promptValues || {})};
    // Prompt 默认值本身可以包含变量（例如 {{file_name}} 或自定义变量）。
    if (def.prompts?.some(p => (p.fields || []).length)) {
        try {
            const defaultCtx = await createShellVariableContext(plugin, {
                file: opts.file,
                selection: opts.selection,
                promptValues,
                eventType: opts.eventType,
                eventData: opts.eventData,
            });
            for (const prompt of def.prompts || []) {
                for (const field of prompt.fields || []) {
                    if (!field.target_variable || field.target_variable in promptValues) continue;
                    promptValues[field.target_variable] = await expandShellCommand(
                        field.default_value || "",
                        defaultCtx,
                        resolveShellId(def),
                        false,
                    );
                }
            }
        } catch {
            // 变量展开失败时保留原始默认值，让用户可以在 Prompt 里修正
        }
    }
    // 事件/URI 静默执行没有机会弹窗，使用 Prompt 字段的默认值。
    if (opts.silent) {
        for (const prompt of def.prompts || []) {
            for (const field of prompt.fields || []) {
                if (!field.target_variable || field.target_variable in promptValues) continue;
                promptValues[field.target_variable] = field.default_value || "";
            }
        }
    }
    if (!opts.silent && def.prompts?.some(p => (p.fields || []).length)) {
        const values = await promptDialog(plugin, def, promptValues);
        if (values === null) return null;
        Object.assign(promptValues, values);
    }
    if (!opts.silent && (def.confirmExecution || opts.forceConfirm)) {
        const ctx0 = await createShellVariableContext(plugin, {file: opts.file, selection: opts.selection, promptValues, eventType: opts.eventType, eventData: opts.eventData});
        const raw = resolvePlatformCommand(def);
        const preview = await expandShellCommand(raw, ctx0, resolveShellId(def)).catch(() => raw);
        const ok = await confirmDialog(plugin, def, preview);
        if (!ok) return null;
    }
    const started = Date.now();
    let result: ShellRunResult;
    // 实时模式：先把 stdout/stderr 流到一个预览窗口，结束后再走配置的输出通道。
    const live = !opts.silent && def.outputMode === "realtime" ? openLiveOutput(def) : null;
    const onStdout = (text: string) => {
        opts.onStdout?.(text);
        live?.append("stdout", text);
    };
    const onStderr = (text: string) => {
        opts.onStderr?.(text);
        live?.append("stderr", text);
    };
    try {
        result = await executeShellCommand(def, {...opts, plugin, stdin: opts.stdin, onStdout, onStderr});
    } catch (e) {
        live?.finish({command: "", cwd: "", code: -1, stdout: "", stderr: "", durationMs: Date.now() - started, timedOut: false, truncated: false, shell: "", displayCommand: ""});
        showMessage(`Shell 执行失败：${(e as Error)?.message || e}`, 5000, "error");
        throw e;
    }
    live?.finish(result);
    lastCommandId = def.id;
    const ctx = await createShellVariableContext(plugin, {
        file: opts.file,
        selection: opts.selection,
        promptValues,
        eventType: opts.eventType,
        eventData: opts.eventData,
        output: result.stdout || result.stderr,
    });
    try {
        await applyShellOutputs(plugin, def, result, ctx);
    } catch (e) {
        showMessage(`输出处理失败：${(e as Error)?.message || e}`, 4000, "error");
    }

    const ignored = def.ignoreErrorCodes?.includes(result.code);
    const notificationMode = def.executionNotification === "disabled"
        ? settings.executionNotificationMode
        : def.executionNotification;
    if (!ignored && result.code !== 0 && !result.timedOut) {
        showMessage(`「${def.alias || def.name}」退出码 ${result.code}，耗时 ${Date.now() - started} ms`, Math.max(1, settings.errorMessageDuration) * 1000, "error");
    } else if (notificationMode === "always" || (notificationMode === "auto" && (result.code !== 0 || result.timedOut))) {
        showMessage(`「${def.alias || def.name}」执行${result.timedOut ? "超时" : "完成"}（${Date.now() - started} ms）`, 3500, result.code === 0 ? "info" : "error");
    }
    return result;
}
