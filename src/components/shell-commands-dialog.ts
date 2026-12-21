// Shell 命令管理器：命令 / 全局 / 变量 / 导入 四个页签。
// 目标是覆盖 Obsidian Shell Commands 的主要配置面，而不是只保留最小版。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {getWorkspacePath} from "../utils/system-path";
import {
    BUILTIN_VARIABLE_DOCS,
    OUTPUT_HANDLER_LABELS,
    OUTPUT_HANDLER_CODES,
    createShellCommand,
    currentPlatform,
    defaultCommand,
    exportShellSettings,
    getCustomShells,
    getCustomVariables,
    getShellCommand,
    getShellCommands,
    getShellSettings,
    importObsidianSettings,
    newId,
    parseFileMenuExtensions,
    previewShellCommand,
    refreshShellCommands,
    resolveShellId,
    runShellCommand,
    runShellCommandInteractive,
    saveCustomShells,
    saveCustomVariables,
    saveShellCommands,
    saveShellSettings,
    shellDisplayName,
    type CustomShellDef,
    type CustomVariableDef,
    type OutputHandlerCode,
    type ShellCommandDef,
    type ShellFlavor,
    type ShellGlobalSettings,
    type ShellOutputHandler,
    type ShellPrompt,
    type ShellPromptField,
    type ShellRunResult,
} from "../utils/shell-commands";

function esc(s: any): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
}

function parseKV(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of String(text || "").split(/\r?\n/)) {
        const m = /^\s*([^=\s]+)\s*=\s*(.*)$/.exec(line);
        if (m) out[m[1].trim()] = m[2];
    }
    return out;
}

function kvText(map: Record<string, string> | undefined): string {
    return Object.entries(map || {}).map(([k, v]) => `${k}=${v}`).join("\n");
}

function outputOptions(selected: OutputHandlerCode): string {
    return OUTPUT_HANDLER_CODES.map(code => `<option value="${code}"${code === selected ? " selected" : ""}>${esc(OUTPUT_HANDLER_LABELS[code])}</option>`).join("");
}

function shellOptions(selected: string, includeAuto = true): string {
    const builtins: Array<[string, string]> = [
        ["auto", "自动"],
        ["powershell", "Windows PowerShell"],
        ["pwsh", "PowerShell 7"],
        ["cmd", "cmd.exe"],
        ["bash", "bash"],
        ["sh", "sh"],
        ["dash", "dash"],
        ["zsh", "zsh"],
    ];
    const parts = includeAuto ? [`<option value=""${!selected ? " selected" : ""}>跟随全局</option>`] : [];
    for (const [id, label] of builtins) {
        if (id === "auto" && !includeAuto) continue;
        parts.push(`<option value="${id}"${id === selected ? " selected" : ""}>${esc(label)}</option>`);
    }
    for (const s of getCustomShells()) {
        const id = `custom:${s.id}`;
        parts.push(`<option value="${esc(id)}"${id === selected ? " selected" : ""}>${esc(s.name)}（自定义）</option>`);
    }
    if (selected && !parts.some(p => p.includes(`value="${esc(selected)}"`))) {
        parts.push(`<option value="${esc(selected)}" selected>${esc(selected)}</option>`);
    }
    return parts.join("");
}

function visibleFile(plugin: Plugin): string {
    return getVisibleMarkdownContent(plugin as any)?.path || "";
}

function commandPreview(command: string): string {
    return command.replace(/\s+/g, " ").trim().slice(0, 160);
}

function openResultDialog(plugin: Plugin, def: ShellCommandDef, result: ShellRunResult): void {
    const output = [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? "\n" : "");
    const status = result.timedOut
        ? "执行超时，已尝试终止进程"
        : result.code === 0 ? "执行成功" : result.code === -2 ? "已取消" : `退出码 ${result.code}`;
    const dialog = new Dialog({
        title: `Shell：${def.alias || def.name}`,
        content: `<div class="syfe-shellcmd__result">
            <div class="syfe-shellcmd__result-meta">
                <span class="syfe-shellcmd__result-status ${result.code === 0 && !result.timedOut ? "is-ok" : "is-error"}">${esc(status)}</span>
                <span>${result.durationMs} ms</span>
                <span>${esc(result.shell)}</span>
                ${result.truncated ? "<span>输出已截断</span>" : ""}
            </div>
            <pre class="syfe-shellcmd__output">${esc(output || "（无输出）")}</pre>
            <div class="syfe-shellcmd__result-cmd">$ ${esc(result.displayCommand || result.command)}</div>
            <div class="syfe-shellcmd__result-cwd">cwd: ${esc(result.cwd || "（默认）")}</div>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="copy">复制输出</button>
                <button class="b3-button b3-button--outline" data-act="close">关闭</button>
            </div>
        </div>`,
        width: "760px",
        height: "560px",
    });
    dialog.element.querySelector('[data-act="close"]')?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(output);
            showMessage("输出已复制", 2000, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });
}

export function openShellCommandsDialog(plugin: Plugin): Dialog {
    let activeTab: "commands" | "global" | "variables" | "import" = "commands";
    let editing: ShellCommandDef | null = null;
    let selectedId = "";
    let search = "";
    let showAdvanced = true;

    const settings = getShellSettings();
    const dialog = new Dialog({
        title: "Shell 命令",
        content: `<div class="b3-dialog__content syfe-shellcmd">
            <div class="syfe-shellcmd__hint">
                完整移植 Obsidian Shell Commands 的主要能力：命令/平台 Shell、变量、Prompt、输出通道、事件、命令面板与 URI。
                <b>只运行你理解并信任的命令</b>，命令拥有当前用户的文件与进程权限。
            </div>
            <div class="syfe-shellcmd__tabs">
                <button class="syfe-shellcmd__tab" data-tab="commands">命令</button>
                <button class="syfe-shellcmd__tab" data-tab="global">全局</button>
                <button class="syfe-shellcmd__tab" data-tab="variables">变量</button>
                <button class="syfe-shellcmd__tab" data-tab="import">导入/导出</button>
                <span class="syfe-shellcmd__status"></span>
            </div>
            <div class="syfe-shellcmd__pane" data-pane="commands">
                <div class="syfe-shellcmd__split">
                    <div class="syfe-shellcmd__side">
                        <div class="syfe-shellcmd__side-tools">
                            <input class="b3-text-field" data-act="search" placeholder="搜索命令…">
                            <button class="b3-button b3-button--outline" data-act="new">新建</button>
                        </div>
                        <div class="syfe-shellcmd__list"></div>
                    </div>
                    <div class="syfe-shellcmd__editor"></div>
                </div>
            </div>
            <div class="syfe-shellcmd__pane" data-pane="global" hidden></div>
            <div class="syfe-shellcmd__pane" data-pane="variables" hidden></div>
            <div class="syfe-shellcmd__pane" data-pane="import" hidden></div>
        </div>`,
        width: "1080px",
        height: "760px",
    });

    const statusEl = dialog.element.querySelector(".syfe-shellcmd__status") as HTMLElement;
    const listEl = dialog.element.querySelector(".syfe-shellcmd__list") as HTMLElement;
    const editorEl = dialog.element.querySelector(".syfe-shellcmd__editor") as HTMLElement;
    const globalEl = dialog.element.querySelector('[data-pane="global"]') as HTMLElement;
    const varsEl = dialog.element.querySelector('[data-pane="variables"]') as HTMLElement;
    const importEl = dialog.element.querySelector('[data-pane="import"]') as HTMLElement;

    const setStatus = (text: string, error = false) => {
        statusEl.textContent = text;
        statusEl.classList.toggle("is-error", error);
    };

    const switchTab = (tab: typeof activeTab) => {
        activeTab = tab;
        dialog.element.querySelectorAll(".syfe-shellcmd__tab").forEach(el => {
            el.classList.toggle("is-active", (el as HTMLElement).dataset.tab === tab);
        });
        dialog.element.querySelectorAll(".syfe-shellcmd__pane").forEach(el => {
            (el as HTMLElement).hidden = (el as HTMLElement).dataset.pane !== tab;
        });
        if (tab === "global") renderGlobal();
        else if (tab === "variables") renderVariables();
        else if (tab === "import") renderImport();
        else renderList();
    };

    const renderList = () => {
        const commands = getShellCommands().filter(c => {
            if (!search) return true;
            const q = search.toLowerCase();
            return [c.name, c.alias, c.command, c.platformCommands?.default, c.cwd].some(x => String(x || "").toLowerCase().includes(q));
        });
        if (!commands.length) {
            listEl.innerHTML = `<div class="syfe-shellcmd__empty">还没有命令。点「新建」创建第一条；命令可从命令面板、URI 或事件触发。</div>`;
            return;
        }
        listEl.innerHTML = commands.map(c => {
            const cmd = c.platformCommands?.default || c.command || "";
            const badges = [
                c.events?.layoutReady ? "启动" : "",
                c.events?.quit ? "退出" : "",
                c.events?.activeLeafChange ? "切换" : "",
                c.events?.fileModified ? "文件修改" : "",
                c.events?.fileCreated ? "新建" : "",
                c.events?.fileDeleted ? "删除" : "",
                c.events?.fileMoved ? "移动" : "",
                c.events?.fileRenamed ? "重命名" : "",
                c.events?.intervalSeconds ? `${c.events.intervalSeconds}s` : "",
                c.palette === "hidden" ? "隐藏" : "",
            ].filter(Boolean).join(" · ");
            return `<div class="syfe-shellcmd__row${c.id === selectedId ? " is-active" : ""}" data-id="${esc(c.id)}">
                <div class="syfe-shellcmd__main">
                    <div class="syfe-shellcmd__name">${esc(c.alias || c.name || "未命名命令")}</div>
                    <code class="syfe-shellcmd__cmd">${esc(commandPreview(cmd))}</code>
                    <div class="syfe-shellcmd__sub">${esc(shellDisplayName(resolveShellId(c)))}${c.cwd ? ` · ${esc(c.cwd)}` : " · 工作空间根目录"}${badges ? ` · ${esc(badges)}` : ""}</div>
                </div>
                <div class="syfe-shellcmd__row-actions">
                    <button class="b3-button b3-button--outline" data-act="run">运行</button>
                    <button class="b3-button b3-button--outline" data-act="edit">编辑</button>
                </div>
            </div>`;
        }).join("");
    };

    const openEditor = (def: ShellCommandDef | null) => {
        editing = def ? clone(def) : createShellCommand();
        selectedId = editing.id;
        renderList();
        renderEditor();
    };

    const renderEditor = () => {
        if (!editing) {
            editorEl.innerHTML = `<div class="syfe-shellcmd__empty-editor">选择左侧命令，或点「新建」。</div>`;
            return;
        }
        const d = editing;
        const promptFields = (d.prompts || []).flatMap(p => p.fields || []);
        const promptFieldHtml = promptFields.map((f, i) => `<div class="syfe-shellcmd__prompt-field" data-index="${i}">
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>字段类型</span>
                    <select class="b3-select" data-prompt="${i}" data-key="type">${[
                        ["single-line-text", "单行文本"], ["multi-line-text", "多行文本"], ["toggle", "开关"],
                        ["single-choice", "单选"], ["password", "密码"], ["number", "数字"],
                    ].map(([v, label]) => `<option value="${v}"${f.type === v ? " selected" : ""}>${label}</option>`).join("")}</select>
                </label>
                <label class="syfe-shellcmd__field"><span>变量名（{{变量}}）</span>
                    <input class="b3-text-field" data-prompt="${i}" data-key="target_variable" value="${esc(f.target_variable)}" placeholder="例如 version">
                </label>
            </div>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>标签</span>
                    <input class="b3-text-field" data-prompt="${i}" data-key="label" value="${esc(f.label)}" placeholder="显示给用户的字段名">
                </label>
                <label class="syfe-shellcmd__field"><span>默认值</span>
                    <input class="b3-text-field" data-prompt="${i}" data-key="default_value" value="${esc(f.default_value)}" placeholder="可留空">
                </label>
            </div>
            <label class="syfe-shellcmd__field"><span>说明</span>
                <input class="b3-text-field" data-prompt="${i}" data-key="description" value="${esc(f.description)}" placeholder="可选">
            </label>
            <label class="syfe-shellcmd__field"><span>单选选项（逗号分隔，可写 value|label）</span>
                <input class="b3-text-field" data-prompt="${i}" data-key="choices" value="${esc((f.choices || []).join(","))}" placeholder="A,B,C 或 value|显示名">
            </label>
            ${f.type === "toggle" ? `<div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>勾选时写入</span>
                    <input class="b3-text-field" data-prompt="${i}" data-key="on_result" value="${esc(f.on_result || "true")}" placeholder="true">
                </label>
                <label class="syfe-shellcmd__field"><span>未勾选时写入</span>
                    <input class="b3-text-field" data-prompt="${i}" data-key="off_result" value="${esc(f.off_result || "false")}" placeholder="false">
                </label>
            </div>` : ""}
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__check"><input type="checkbox" data-prompt="${i}" data-key="required"${f.required ? " checked" : ""}> 必填</label>
                <button class="b3-button b3-button--outline" data-act="remove-prompt" data-index="${i}">删除字段</button>
            </div>
        </div>`).join("");

        editorEl.innerHTML = `<div class="syfe-shellcmd__form">
            <div class="syfe-shellcmd__form-title">
                ${esc(d.name ? `编辑：${d.name}` : "新建 Shell 命令")}
                <span class="syfe-shellcmd__form-sub">${esc(d.id)}</span>
            </div>
            <label class="syfe-shellcmd__field"><span>名称</span>
                <input class="b3-text-field" data-field="name" value="${esc(d.name)}" placeholder="例如：打开当前目录">
            </label>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>别名（命令面板显示）</span>
                    <input class="b3-text-field" data-field="alias" value="${esc(d.alias)}" placeholder="留空则使用名称">
                </label>
                <label class="syfe-shellcmd__field"><span>图标（可选）</span>
                    <input class="b3-text-field" data-field="icon" value="${esc(d.icon)}" placeholder="iconBug / 自定义">
                </label>
            </div>
            <label class="syfe-shellcmd__field"><span>命令（默认/所有平台）</span>
                <textarea class="b3-text-field fn__block" data-field="command" rows="5" spellcheck="false" placeholder="例如：git status --short">${esc(d.platformCommands?.default || d.command)}</textarea>
            </label>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>工作目录</span>
                    <input class="b3-text-field" data-field="cwd" value="${esc(d.cwd)}" placeholder="留空 = 工作空间根目录；可写 /data 或 {{file_dir}}">
                </label>
                <label class="syfe-shellcmd__field"><span>Shell（当前平台）</span>
                    <select class="b3-select" data-field="shell">${shellOptions(d.shell === "auto" ? "" : d.shell)}</select>
                </label>
            </div>
            <details class="syfe-shellcmd__details" ${showAdvanced ? "open" : ""}>
                <summary>平台专属命令与 Shell</summary>
                <div class="syfe-shellcmd__form-grid">
                    ${(["windows", "linux", "darwin"] as const).map(p => `<label class="syfe-shellcmd__field"><span>${p === "windows" ? "Windows" : p === "linux" ? "Linux" : "macOS"} 命令</span>
                        <textarea class="b3-text-field fn__block" data-platform-command="${p}" rows="3" spellcheck="false" placeholder="留空则使用默认命令">${esc(d.platformCommands?.[p] || "")}</textarea>
                    </label>`).join("")}
                </div>
                <div class="syfe-shellcmd__form-grid">
                    ${(["windows", "linux", "darwin"] as const).map(p => `<label class="syfe-shellcmd__field"><span>${p === "windows" ? "Windows" : p === "linux" ? "Linux" : "macOS"} Shell</span>
                        <select class="b3-select" data-platform-shell="${p}">${shellOptions(d.shells?.[p] || "")}</select>
                    </label>`).join("")}
                </div>
            </details>
            <details class="syfe-shellcmd__details" open>
                <summary>执行</summary>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__field"><span>超时（毫秒）</span>
                        <input class="b3-text-field" type="number" data-field="timeoutMs" value="${d.timeoutMs || ""}" placeholder="留空 = 全局默认">
                    </label>
                    <label class="syfe-shellcmd__field"><span>忽略退出码</span>
                        <input class="b3-text-field" data-field="ignoreErrorCodes" value="${esc((d.ignoreErrorCodes || []).join(","))}" placeholder="例如 1,2">
                    </label>
                </div>
                <label class="syfe-shellcmd__field"><span>stdin（标准输入）</span>
                    <textarea class="b3-text-field fn__block" data-field="stdin" rows="2" spellcheck="false" placeholder="可选；可用变量">${esc(d.stdin)}</textarea>
                </label>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-field="confirmExecution"${d.confirmExecution ? " checked" : ""}> 运行前确认</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-field="insertOutput"${d.insertOutput ? " checked" : ""}> 兼容旧版：stdout 插入当前笔记</label>
                </div>
            </details>
            <details class="syfe-shellcmd__details" open>
                <summary>输出通道</summary>
                <div class="syfe-shellcmd__form-grid">
                    <label class="syfe-shellcmd__field"><span>stdout</span>
                        <select class="b3-select" data-output="stdout" data-key="handler">${outputOptions(d.outputs.stdout.handler)}</select>
                    </label>
                    <label class="syfe-shellcmd__field"><span>stderr</span>
                        <select class="b3-select" data-output="stderr" data-key="handler">${outputOptions(d.outputs.stderr.handler)}</select>
                    </label>
                </div>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-output="stdout" data-key="convertAnsi"${d.outputs.stdout.convertAnsi ? " checked" : ""}> stdout 清理 ANSI</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-output="stderr" data-key="convertAnsi"${d.outputs.stderr.convertAnsi ? " checked" : ""}> stderr 清理 ANSI</label>
                </div>
                <div class="syfe-shellcmd__form-grid">
                    <label class="syfe-shellcmd__field"><span>stdout 包装器</span>
                        <textarea class="b3-text-field fn__block" data-field="wrapperStdout" rows="2" spellcheck="false" placeholder="例如：&#10;&#96;&#96;&#96;text&#10;{{output}}&#10;&#96;&#96;&#96;">${esc(d.outputWrappers?.stdout || "")}</textarea>
                    </label>
                    <label class="syfe-shellcmd__field"><span>stderr 包装器</span>
                        <textarea class="b3-text-field fn__block" data-field="wrapperStderr" rows="2" spellcheck="false" placeholder="同上">${esc(d.outputWrappers?.stderr || "")}</textarea>
                    </label>
                </div>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__field"><span>输出顺序</span>
                        <select class="b3-select" data-field="outputOrder">
                            <option value="stdout-first"${d.outputOrder === "stdout-first" ? " selected" : ""}>stdout 先</option>
                            <option value="stderr-first"${d.outputOrder === "stderr-first" ? " selected" : ""}>stderr 先</option>
                        </select>
                    </label>
                    <label class="syfe-shellcmd__field"><span>处理模式</span>
                        <select class="b3-select" data-field="outputMode">
                            <option value="buffered"${d.outputMode === "buffered" ? " selected" : ""}>缓冲（完成后处理）</option>
                            <option value="realtime"${d.outputMode === "realtime" ? " selected" : ""}>实时（流式执行）</option>
                        </select>
                    </label>
                    <label class="syfe-shellcmd__field"><span>执行通知</span>
                        <select class="b3-select" data-field="executionNotification">
                            <option value="disabled"${d.executionNotification === "disabled" ? " selected" : ""}>禁用</option>
                            <option value="always"${d.executionNotification === "always" ? " selected" : ""}>总是</option>
                            <option value="never"${d.executionNotification === "never" ? " selected" : ""}>从不</option>
                            <option value="auto"${d.executionNotification === "auto" ? " selected" : ""}>自动（失败时）</option>
                        </select>
                    </label>
                </div>
            </details>
            <details class="syfe-shellcmd__details" open>
                <summary>Prompt 输入字段</summary>
                <div class="syfe-shellcmd__prompt-fields">${promptFieldHtml || `<div class="syfe-shellcmd__hint">没有字段。添加后，运行命令前会弹窗收集值并写入对应变量。</div>`}</div>
                <button class="b3-button b3-button--outline" data-act="add-prompt">添加字段</button>
            </details>
            <details class="syfe-shellcmd__details" open>
                <summary>事件</summary>
                <div class="syfe-shellcmd__form-grid">
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="layoutReady"${d.events.layoutReady ? " checked" : ""}> 思源启动完成</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="quit"${d.events.quit ? " checked" : ""}> 退出前</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="activeLeafChange"${d.events.activeLeafChange ? " checked" : ""}> 切换文档</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileModified"${d.events.fileModified ? " checked" : ""}> 文件内容修改</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileCreated"${d.events.fileCreated ? " checked" : ""}> 新建文档</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileDeleted"${d.events.fileDeleted ? " checked" : ""}> 删除文档</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileMoved"${d.events.fileMoved ? " checked" : ""}> 移动文档/块</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileRenamed"${d.events.fileRenamed ? " checked" : ""}> 重命名文档</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="folderCreated"${d.events.folderCreated ? " checked" : ""}> 新建文件夹</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="folderDeleted"${d.events.folderDeleted ? " checked" : ""}> 删除文件夹</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="folderMoved"${d.events.folderMoved ? " checked" : ""}> 移动文件夹</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="folderRenamed"${d.events.folderRenamed ? " checked" : ""}> 重命名文件夹</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="caretMoved"${d.events.caretMoved ? " checked" : ""}> 光标移动</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="fileMenu"${d.events.fileMenu ? " checked" : ""}> 文档右键菜单</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="folderMenu"${d.events.folderMenu ? " checked" : ""}> 文件夹右键菜单</label>
                    <label class="syfe-shellcmd__check"><input type="checkbox" data-event="editorMenu"${d.events.editorMenu ? " checked" : ""}> 编辑器右键菜单</label>
                </div>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__field"><span>光标移动触发方式</span>
                        <select class="b3-select" data-field="caretMoveMode">
                            <option value="any"${d.events.caretMoveMode === "any" ? " selected" : ""}>任意移动</option>
                            <option value="line"${d.events.caretMoveMode === "line" ? " selected" : ""}>仅换行</option>
                            <option value="column"${d.events.caretMoveMode === "column" ? " selected" : ""}>仅换列</option>
                        </select>
                    </label>
                    <label class="syfe-shellcmd__field"><span>文档右键扩展名（逗号分隔，空=全部）</span>
                        <input class="b3-text-field" type="text" data-field="fileMenuExtensions" value="${esc((d.events.fileMenuExtensions || []).join(", "))}" placeholder="md, markdown">
                    </label>
                </div>
                <div class="syfe-shellcmd__form-row">
                    <label class="syfe-shellcmd__field"><span>每 N 秒（0=关闭）</span>
                        <input class="b3-text-field" type="number" data-field="intervalSeconds" value="${d.events.intervalSeconds || ""}">
                    </label>
                    <label class="syfe-shellcmd__field"><span>防抖（毫秒）</span>
                        <input class="b3-text-field" type="number" data-field="debounceMs" value="${d.events.debounceMs || 500}">
                    </label>
                </div>
            </details>
            <details class="syfe-shellcmd__details">
                <summary>变量默认值 / 命令面板</summary>
                <label class="syfe-shellcmd__field"><span>变量默认值（每行 name=value）</span>
                    <textarea class="b3-text-field fn__block" data-field="variableDefaults" rows="3" spellcheck="false">${esc(kvText(d.variableDefaults))}</textarea>
                </label>
                <label class="syfe-shellcmd__field"><span>命令面板</span>
                    <select class="b3-select" data-field="palette">
                        <option value="enabled"${d.palette === "enabled" ? " selected" : ""}>显示</option>
                        <option value="hidden"${d.palette === "hidden" ? " selected" : ""}>隐藏</option>
                    </select>
                </label>
            </details>
            <div class="syfe-shellcmd__vars">
                变量：<code>{{workspace}}</code> <code>{{data}}</code> <code>{{file}}</code> <code>{{file_dir}}</code>
                <code>{{file_name}}</code> <code>{{selection}}</code> <code>{{clipboard}}</code> <code>{{date:YYYY-MM-DD}}</code>
                <code>{{environment:PATH}}</code>；<code>{{!变量}}</code> 不转义。未知变量会原样保留。
            </div>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="preview">预览变量</button>
                <button class="b3-button b3-button--outline" data-act="cancel">取消</button>
                <button class="b3-button b3-button--outline" data-act="delete">删除</button>
                <button class="b3-button" data-act="save">保存</button>
                <button class="b3-button b3-button--text" data-act="run">运行</button>
            </div>
        </div>`;

        editorEl.querySelector('[data-act="cancel"]')?.addEventListener("click", () => {
            editing = null;
            editorEl.innerHTML = `<div class="syfe-shellcmd__empty-editor">选择左侧命令，或点「新建」。</div>`;
            selectedId = "";
            renderList();
        });
        editorEl.querySelector('[data-act="delete"]')?.addEventListener("click", async () => {
            if (!editing || !window.confirm(`删除命令「${editing.name}」？`)) return;
            await saveShellCommands(plugin, getShellCommands().filter(c => c.id !== editing!.id));
            refreshShellCommands(plugin);
            editing = null;
            selectedId = "";
            renderList();
            renderEditor();
            setStatus("已删除");
        });
        editorEl.querySelector('[data-act="save"]')?.addEventListener("click", () => void saveEditor());
        editorEl.querySelector('[data-act="run"]')?.addEventListener("click", () => void runDraft());
        editorEl.querySelector('[data-act="add-prompt"]')?.addEventListener("click", () => {
            gatherEditor();
            const first = editing!.prompts[0] || {id: newId("prompt"), title: "输入", description: "", executeButtonText: "执行", fields: []};
            first.fields.push({
                id: newId("field"), type: "single-line-text", label: "", description: "", placeholder: "",
                default_value: "", target_variable: "", required: false, choices: [], allow_custom: false,
                on_result: "true", off_result: "false",
            });
            editing!.prompts = [first];
            renderEditor();
        });
        editorEl.querySelectorAll('[data-act="remove-prompt"]').forEach(btn => btn.addEventListener("click", () => {
            gatherEditor();
            const index = Number((btn as HTMLElement).dataset.index);
            const first = editing!.prompts[0];
            if (first) first.fields.splice(index, 1);
            if (first && !first.fields.length) editing!.prompts = [];
            renderEditor();
        }));
        editorEl.querySelector('[data-act="preview"]')?.addEventListener("click", async () => {
            gatherEditor();
            try {
                const text = await previewShellCommand(plugin, editing!, editing!.platformCommands.default || editing!.command);
                const dialog2 = new Dialog({
                    title: "变量预览",
                    content: `<pre class="syfe-shellcmd__preview">${esc(text)}</pre>`,
                    width: "640px",
                });
                dialog2.element.querySelector("pre")?.addEventListener("click", () => {
                    void navigator.clipboard.writeText(text);
                    showMessage("已复制", 1500, "info");
                });
            } catch (e) {
                showMessage(`预览失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
    };

    const gatherEditor = (): ShellCommandDef | null => {
        if (!editing) return null;
        const d = editing;
        const q = (sel: string) => editorEl.querySelector(sel) as any;
        d.name = q('[data-field="name"]')?.value.trim() || d.name;
        d.alias = q('[data-field="alias"]')?.value.trim() || "";
        d.icon = q('[data-field="icon"]')?.value.trim() || "";
        d.platformCommands.default = q('[data-field="command"]')?.value || "";
        d.command = d.platformCommands.default;
        d.cwd = q('[data-field="cwd"]')?.value.trim() || "";
        d.shell = (q('[data-field="shell"]')?.value || "auto") as ShellFlavor;
        d.timeoutMs = Number(q('[data-field="timeoutMs"]')?.value) || 0;
        d.ignoreErrorCodes = String(q('[data-field="ignoreErrorCodes"]')?.value || "")
            .split(/[,\s]+/).map((x: string) => x.trim()).filter(Boolean).map(Number).filter(Number.isInteger);
        d.stdin = q('[data-field="stdin"]')?.value || "";
        d.confirmExecution = !!q('[data-field="confirmExecution"]')?.checked;
        d.insertOutput = !!q('[data-field="insertOutput"]')?.checked;
        d.outputWrappers.stdout = q('[data-field="wrapperStdout"]')?.value || "";
        d.outputWrappers.stderr = q('[data-field="wrapperStderr"]')?.value || "";
        d.outputOrder = (q('[data-field="outputOrder"]')?.value || "stdout-first") as ShellCommandDef["outputOrder"];
        d.outputMode = (q('[data-field="outputMode"]')?.value || "buffered") as ShellCommandDef["outputMode"];
        d.executionNotification = (q('[data-field="executionNotification"]')?.value || "disabled") as ShellCommandDef["executionNotification"];
        d.palette = (q('[data-field="palette"]')?.value || "enabled") as ShellCommandDef["palette"];
        d.variableDefaults = parseKV(q('[data-field="variableDefaults"]')?.value || "");
        d.events.layoutReady = !!q('[data-event="layoutReady"]')?.checked;
        d.events.quit = !!q('[data-event="quit"]')?.checked;
        d.events.activeLeafChange = !!q('[data-event="activeLeafChange"]')?.checked;
        d.events.fileModified = !!q('[data-event="fileModified"]')?.checked;
        d.events.fileCreated = !!q('[data-event="fileCreated"]')?.checked;
        d.events.fileDeleted = !!q('[data-event="fileDeleted"]')?.checked;
        d.events.fileMoved = !!q('[data-event="fileMoved"]')?.checked;
        d.events.fileRenamed = !!q('[data-event="fileRenamed"]')?.checked;
        d.events.folderCreated = !!q('[data-event="folderCreated"]')?.checked;
        d.events.folderDeleted = !!q('[data-event="folderDeleted"]')?.checked;
        d.events.folderMoved = !!q('[data-event="folderMoved"]')?.checked;
        d.events.folderRenamed = !!q('[data-event="folderRenamed"]')?.checked;
        d.events.caretMoved = !!q('[data-event="caretMoved"]')?.checked;
        d.events.caretMoveMode = (q('[data-field="caretMoveMode"]')?.value || "any") as ShellCommandDef["events"]["caretMoveMode"];
        d.events.fileMenu = !!q('[data-event="fileMenu"]')?.checked;
        d.events.fileMenuExtensions = parseFileMenuExtensions(q('[data-field="fileMenuExtensions"]')?.value || "");
        d.events.folderMenu = !!q('[data-event="folderMenu"]')?.checked;
        d.events.editorMenu = !!q('[data-event="editorMenu"]')?.checked;
        d.events.intervalSeconds = Number(q('[data-field="intervalSeconds"]')?.value) || 0;
        d.events.debounceMs = Number(q('[data-field="debounceMs"]')?.value) || 500;
        for (const p of ["windows", "linux", "darwin"] as const) {
            d.platformCommands[p] = q(`[data-platform-command="${p}"]`)?.value || "";
            d.shells[p] = q(`[data-platform-shell="${p}"]`)?.value || "";
        }
        for (const stream of ["stdout", "stderr"] as const) {
            d.outputs[stream].handler = (q(`[data-output="${stream}"][data-key="handler"]`)?.value || "ignore") as OutputHandlerCode;
            d.outputs[stream].convertAnsi = !!q(`[data-output="${stream}"][data-key="convertAnsi"]`)?.checked;
        }
        const fields: ShellPromptField[] = [];
        editorEl.querySelectorAll(".syfe-shellcmd__prompt-field").forEach(row => {
            const index = Number((row as HTMLElement).dataset.index);
            const old = (d.prompts || []).flatMap(p => p.fields || [])[index] || {} as ShellPromptField;
            const get = (key: string) => (row.querySelector(`[data-key="${key}"]`) as any);
            fields.push({
                ...old,
                type: (get("type")?.value || "single-line-text") as ShellPromptField["type"],
                target_variable: get("target_variable")?.value.trim() || "",
                label: get("label")?.value.trim() || "",
                default_value: get("default_value")?.value || "",
                description: get("description")?.value || "",
                choices: (get("choices")?.value || "").split(",").map((x: string) => x.trim()).filter(Boolean),
                on_result: get("on_result")?.value || "true",
                off_result: get("off_result")?.value || "false",
                required: !!get("required")?.checked,
            } as ShellPromptField);
        });
        if (fields.length) {
            const first: ShellPrompt = d.prompts[0] || {id: newId("prompt"), title: "输入", description: "", executeButtonText: "执行", fields: []};
            first.fields = fields;
            d.prompts = [first];
        } else {
            d.prompts = [];
        }
        return d;
    };

    const validateDraft = (d: ShellCommandDef): boolean => {
        if (!d.name.trim()) { showMessage("请填写命令名称", 2500, "error"); return false; }
        if (!d.platformCommands.default.trim()) { showMessage("请填写要执行的命令", 2500, "error"); return false; }
        return true;
    };

    const saveEditor = async () => {
        const d = gatherEditor();
        if (!d || !validateDraft(d)) return;
        const all = getShellCommands();
        const index = all.findIndex(c => c.id === d.id);
        if (index >= 0) all[index] = d;
        else all.push(d);
        try {
            await saveShellCommands(plugin, all);
            refreshShellCommands(plugin);
            editing = clone(d);
            selectedId = d.id;
            setStatus(`已保存：${d.name}`);
            renderList();
            renderEditor();
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const runDraft = async () => {
        const d = gatherEditor();
        if (!d || !validateDraft(d)) return;
        // 先保存再运行，保证 Prompt/输出通道等配置生效
        const all = getShellCommands();
        const index = all.findIndex(c => c.id === d.id);
        if (index >= 0) all[index] = d;
        else all.push(d);
        await saveShellCommands(plugin, all);
        refreshShellCommands(plugin);
        setStatus(`正在运行：${d.alias || d.name}`);
        try {
            const result = await runShellCommandInteractive(plugin, d);
            if (!result) { setStatus("已取消"); return; }
            const noOutputChannel = d.outputs.stdout.handler === "ignore" && d.outputs.stderr.handler === "ignore" && !d.insertOutput;
            if (noOutputChannel) openResultDialog(plugin, d, result);
            setStatus(result.code === 0 && !result.timedOut ? `已完成：${d.name}` : `执行结束（退出码 ${result.code}）：${d.name}`, result.code !== 0 || result.timedOut);
        } catch (e) {
            setStatus(`执行失败：${(e as Error)?.message || e}`, true);
            showMessage(`执行失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const renderGlobal = () => {
        const s = getShellSettings();
        globalEl.innerHTML = `<div class="syfe-shellcmd__form">
            <div class="syfe-shellcmd__form-title">全局设置</div>
            <div class="syfe-shellcmd__form-grid">
                ${(["windows", "linux", "darwin"] as const).map(p => `<label class="syfe-shellcmd__field"><span>${p === "windows" ? "Windows" : p === "linux" ? "Linux" : "macOS"} 默认 Shell</span>
                    <select class="b3-select" data-global="defaultShell-${p}">${shellOptions(s.defaultShells[p] || "")}</select>
                </label>`).join("")}
            </div>
            <div class="syfe-shellcmd__form-grid">
                ${(["windows", "linux", "darwin"] as const).map(p => `<label class="syfe-shellcmd__field"><span>${p === "windows" ? "Windows" : p === "linux" ? "Linux" : "macOS"} PATH 追加</span>
                    <input class="b3-text-field" data-global="path-${p}" value="${esc(s.pathAdditions[p] || "")}" placeholder="多个路径用 ; 或 : 分隔">
                </label>`).join("")}
            </div>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>通知时长（秒）</span><input class="b3-text-field" type="number" data-global="notification" value="${s.notificationMessageDuration}"></label>
                <label class="syfe-shellcmd__field"><span>错误时长（秒）</span><input class="b3-text-field" type="number" data-global="error" value="${s.errorMessageDuration}"></label>
                <label class="syfe-shellcmd__field"><span>默认超时（毫秒）</span><input class="b3-text-field" type="number" data-global="timeout" value="${s.defaultTimeoutMs}"></label>
            </div>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>最大输出字符</span><input class="b3-text-field" type="number" data-global="maxOutput" value="${s.maxOutputBytes}"></label>
                <label class="syfe-shellcmd__field"><span>命令面板前缀</span><input class="b3-text-field" data-global="palettePrefix" value="${esc(s.commandPalettePrefix)}"></label>
                <label class="syfe-shellcmd__field"><span>默认输出间隔</span><input class="b3-text-field" data-global="separator" value="${esc(s.outputSeparator)}"></label>
            </div>
            <div class="syfe-shellcmd__form-grid">
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="events"${s.eventsEnabled ? " checked" : ""}> 启用事件</label>
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="approve"${s.approveByEnter ? " checked" : ""}> 回车确认弹窗</label>
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="clipboardNotify"${s.clipboardAlsoNotification ? " checked" : ""}> 复制到剪贴板时也通知</label>
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="decorate"${s.notificationDecoratesOutput ? " checked" : ""}> 通知装饰输出</label>
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="debug"${s.debug ? " checked" : ""}> 调试日志</label>
                <label class="syfe-shellcmd__check"><input type="checkbox" data-global="reExecute"${s.reExecuteLastCommand ? " checked" : ""}> 允许重新运行上一条</label>
            </div>
            <label class="syfe-shellcmd__field"><span>默认执行通知</span>
                <select class="b3-select" data-global="executionNotification">
                    <option value="disabled"${s.executionNotificationMode === "disabled" ? " selected" : ""}>跟随命令设置</option>
                    <option value="always"${s.executionNotificationMode === "always" ? " selected" : ""}>总是通知</option>
                    <option value="auto"${s.executionNotificationMode === "auto" ? " selected" : ""}>失败/超时通知</option>
                    <option value="never"${s.executionNotificationMode === "never" ? " selected" : ""}>从不通知</option>
                </select>
            </label>
            <label class="syfe-shellcmd__field"><span>全局变量默认值（每行 name=value）</span>
                <textarea class="b3-text-field fn__block" data-global="vars" rows="3" spellcheck="false">${esc(kvText(s.variableDefaults))}</textarea>
            </label>
            <div class="syfe-shellcmd__form-title">自定义 Shell</div>
            <div class="syfe-shellcmd__hint">每行：名称 | 可执行文件 | 参数模板（用 {{command}} 占位）。例如：<code>WSL | wsl.exe | -e sh -lc "{{command}}"</code></div>
            <textarea class="b3-text-field fn__block" data-global="shells" rows="4" spellcheck="false">${esc(getCustomShells().map(x => `${x.name} | ${x.executable} | ${x.args}`).join("\n"))}</textarea>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button" data-act="save-global">保存全局设置</button>
            </div>
        </div>`;
        globalEl.querySelector('[data-act="save-global"]')?.addEventListener("click", async () => {
            const q = (name: string) => globalEl.querySelector(`[data-global="${name}"]`) as any;
            const next: ShellGlobalSettings = {
                ...s,
                defaultShells: {
                    windows: q("defaultShell-windows")?.value || "powershell",
                    linux: q("defaultShell-linux")?.value || "bash",
                    darwin: q("defaultShell-darwin")?.value || "zsh",
                },
                pathAdditions: {
                    windows: q("path-windows")?.value || "",
                    linux: q("path-linux")?.value || "",
                    darwin: q("path-darwin")?.value || "",
                },
                notificationMessageDuration: Number(q("notification")?.value) || 10,
                errorMessageDuration: Number(q("error")?.value) || 20,
                defaultTimeoutMs: Number(q("timeout")?.value) || 120000,
                maxOutputBytes: Number(q("maxOutput")?.value) || 1024 * 1024,
                commandPalettePrefix: q("palettePrefix")?.value || "Shell: ",
                outputSeparator: q("separator")?.value || "\n",
                eventsEnabled: !!q("events")?.checked,
                approveByEnter: !!q("approve")?.checked,
                executionNotificationMode: (q("executionNotification")?.value || "disabled") as ShellGlobalSettings["executionNotificationMode"],
                clipboardAlsoNotification: !!q("clipboardNotify")?.checked,
                notificationDecoratesOutput: !!q("decorate")?.checked,
                debug: !!q("debug")?.checked,
                reExecuteLastCommand: !!q("reExecute")?.checked,
                variableDefaults: parseKV(q("vars")?.value || ""),
            };
            try {
                await saveShellSettings(plugin, next);
                const shells: CustomShellDef[] = [];
                for (const line of String(q("shells")?.value || "").split(/\r?\n/)) {
                    const first = line.indexOf("|");
                    const second = first >= 0 ? line.indexOf("|", first + 1) : -1;
                    if (first < 0 || second < 0) continue;
                    const name = line.slice(0, first).trim();
                    const executable = line.slice(first + 1, second).trim();
                    const args = line.slice(second + 1).trim();
                    if (!name || !executable) continue;
                    shells.push({id: newId("shell"), name, executable, args: args || "-c {{command}}"});
                }
                await saveCustomShells(plugin, shells);
                refreshShellCommands(plugin);
                setStatus("全局设置已保存");
            } catch (e) {
                showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
    };

    const renderVariables = () => {
        const vars = getCustomVariables();
        varsEl.innerHTML = `<div class="syfe-shellcmd__form">
            <div class="syfe-shellcmd__form-title">自定义变量</div>
            <div class="syfe-shellcmd__hint">变量名不带花括号；命令里写 <code>{{变量名}}</code>。同名变量会覆盖全局默认值。</div>
            <div class="syfe-shellcmd__vars-list">${vars.map((v, i) => `<div class="syfe-shellcmd__var-row" data-index="${i}">
                <input class="b3-text-field" data-var="name" value="${esc(v.name)}" placeholder="变量名">
                <input class="b3-text-field" data-var="value" value="${esc(v.value)}" placeholder="值">
                <input class="b3-text-field" data-var="description" value="${esc(v.description)}" placeholder="说明">
                <button class="b3-button b3-button--outline" data-act="del-var" data-index="${i}">删除</button>
            </div>`).join("") || `<div class="syfe-shellcmd__hint">还没有自定义变量。</div>`}</div>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="add-var">添加变量</button>
                <button class="b3-button" data-act="save-vars">保存变量</button>
            </div>
            <div class="syfe-shellcmd__form-title">内置变量</div>
            <div class="syfe-shellcmd__docs">${BUILTIN_VARIABLE_DOCS.map(v => `<div class="syfe-shellcmd__doc">
                <code>{{${esc(v.name)}}}</code><span>${esc(v.description)}</span><em>${esc(v.example)}</em>
            </div>`).join("")}</div>
        </div>`;
        varsEl.querySelector('[data-act="add-var"]')?.addEventListener("click", () => {
            vars.push({id: newId("var"), name: "", value: "", description: ""});
            renderVariables();
        });
        varsEl.querySelectorAll('[data-act="del-var"]').forEach(btn => btn.addEventListener("click", () => {
            vars.splice(Number((btn as HTMLElement).dataset.index), 1);
            renderVariables();
        }));
        varsEl.querySelector('[data-act="save-vars"]')?.addEventListener("click", async () => {
            const next: CustomVariableDef[] = [];
            varsEl.querySelectorAll(".syfe-shellcmd__var-row").forEach(row => {
                const get = (key: string) => (row.querySelector(`[data-var="${key}"]`) as HTMLInputElement | null)?.value || "";
                if (!get("name").trim()) return;
                next.push({id: newId("var"), name: get("name").trim(), value: get("value"), description: get("description")});
            });
            try {
                await saveCustomVariables(plugin, next);
                refreshShellCommands(plugin);
                setStatus("变量已保存");
                renderVariables();
            } catch (e) {
                showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
    };

    const renderImport = () => {
        importEl.innerHTML = `<div class="syfe-shellcmd__form">
            <div class="syfe-shellcmd__form-title">导入 Obsidian Shell Commands 设置</div>
            <div class="syfe-shellcmd__hint">
                粘贴 Obsidian 插件目录下的 <code>data.json</code> 内容，或选择文件。支持 <code>shell_commands</code>、<code>prompts</code>、<code>custom_variables</code>、<code>custom_shells</code>、默认 Shell、事件和输出设置。
            </div>
            <textarea class="b3-text-field fn__block" data-import="text" rows="12" spellcheck="false" placeholder='{ "shell_commands": [ ... ] }'></textarea>
            <div class="syfe-shellcmd__form-row">
                <input type="file" accept=".json,application/json" data-import="file">
                <button class="b3-button" data-act="import-merge">合并导入</button>
                <button class="b3-button b3-button--outline" data-act="import-replace">替换全部命令</button>
            </div>
            <div class="syfe-shellcmd__form-title">导出</div>
            <div class="syfe-shellcmd__hint">导出当前插件的完整配置，便于备份或迁移。</div>
            <div class="syfe-shellcmd__form-row">
                <button class="b3-button b3-button--outline" data-act="export">复制 JSON</button>
                <button class="b3-button b3-button--outline" data-act="download">下载 JSON</button>
            </div>
        </div>`;
        const textarea = importEl.querySelector('[data-import="text"]') as HTMLTextAreaElement;
        importEl.querySelector('[data-import="file"]')?.addEventListener("change", (ev) => {
            const file = (ev.target as HTMLInputElement).files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => { textarea.value = String(reader.result || ""); };
            reader.readAsText(file, "utf-8");
        });
        const doImport = async (mode: "merge" | "replace") => {
            const text = textarea.value.trim();
            if (!text) { showMessage("请先粘贴 JSON 或选择文件", 3000, "error"); return; }
            try {
                const result = await importObsidianSettings(plugin, text, mode);
                setStatus(`已导入 ${result.commands} 条命令 / ${result.prompts} 个 Prompt 字段`);
                showMessage(`导入完成：${result.commands} 条命令，${result.variables} 个变量，${result.shells} 个 Shell`, 5000, "info");
                switchTab("commands");
            } catch (e) {
                showMessage(`导入失败：${(e as Error)?.message || e}`, 5000, "error");
            }
        };
        importEl.querySelector('[data-act="import-merge"]')?.addEventListener("click", () => void doImport("merge"));
        importEl.querySelector('[data-act="import-replace"]')?.addEventListener("click", () => {
            if (!window.confirm("替换全部命令会删除当前所有 Shell 命令，确认继续？")) return;
            void doImport("replace");
        });
        importEl.querySelector('[data-act="export"]')?.addEventListener("click", async () => {
            try {
                await navigator.clipboard.writeText(exportShellSettings());
                showMessage("配置 JSON 已复制", 2000, "info");
            } catch (e) {
                showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        });
        importEl.querySelector('[data-act="download"]')?.addEventListener("click", () => {
            const blob = new Blob([exportShellSettings()], {type: "application/json;charset=utf-8"});
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = "siyuan-shell-commands.json";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        });
    };

    // 顶部页签
    dialog.element.querySelectorAll(".syfe-shellcmd__tab").forEach(el => {
        el.addEventListener("click", () => switchTab(((el as HTMLElement).dataset.tab || "commands") as typeof activeTab));
    });

    // 列表交互
    listEl.addEventListener("click", (e) => {
        const button = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        const row = (e.target as HTMLElement).closest(".syfe-shellcmd__row") as HTMLElement | null;
        if (!row) return;
        const def = getShellCommands().find(c => c.id === row.dataset.id);
        if (!def) return;
        if (!button) {
            openEditor(def);
            return;
        }
        if (button.dataset.act === "edit") openEditor(def);
        else if (button.dataset.act === "run") {
            setStatus(`正在运行：${def.alias || def.name}`);
            void runShellCommandInteractive(plugin, def)
                .then(result => {
                    if (!result) { setStatus("已取消"); return; }
                    const noOutputChannel = def.outputs.stdout.handler === "ignore" && def.outputs.stderr.handler === "ignore" && !def.insertOutput;
                    if (noOutputChannel) openResultDialog(plugin, def, result);
                    setStatus(result.code === 0 && !result.timedOut ? `已完成：${def.name}` : `执行结束（退出码 ${result.code}）：${def.name}`, result.code !== 0 || result.timedOut);
                })
                .catch(e => {
                    setStatus(`执行失败：${(e as Error)?.message || e}`, true);
                    showMessage(`执行失败：${(e as Error)?.message || e}`, 5000, "error");
                });
        }
    });
    (dialog.element.querySelector('[data-act="search"]') as HTMLInputElement)?.addEventListener("input", (e) => {
        search = (e.target as HTMLInputElement).value.trim();
        renderList();
    });
    dialog.element.querySelector('[data-act="new"]')?.addEventListener("click", () => openEditor(null));

    // 初始状态
    const workspace = getWorkspacePath();
    setStatus(workspace ? `工作空间：${workspace}` : "未读取到工作空间路径");
    switchTab("commands");
    renderEditor();
    markDialogHost(dialog, "shellCommands", "Shell 命令");
    decorateDialogHost(plugin, dialog, {title: "Shell 命令", factoryId: "shellCommands"});
    return dialog;
}
