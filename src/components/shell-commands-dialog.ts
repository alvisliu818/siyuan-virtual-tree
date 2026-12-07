// Shell 命令管理对话框：从 Obsidian shellcommands 迁移的最小版。
// 命令执行分离在 utils/shell-commands.ts；这里只负责编辑、列表与结果展示。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {
    createShellCommand,
    getShellCommands,
    runShellCommand,
    saveShellCommands,
    type ShellCommandDef,
    type ShellFlavor,
    type ShellRunResult,
} from "../utils/shell-commands";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";
import {getWorkspacePath} from "../utils/system-path";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function shellLabel(shell: ShellFlavor): string {
    return ({
        auto: "自动",
        powershell: "Windows PowerShell",
        pwsh: "PowerShell 7",
        cmd: "cmd.exe",
        bash: "bash",
        sh: "sh",
    } as Record<ShellFlavor, string>)[shell] || shell;
}

function commandPreview(command: string): string {
    return command.replace(/\s+/g, " ").trim().slice(0, 160);
}

function visibleFile(plugin: Plugin): string {
    return getVisibleMarkdownContent(plugin as any)?.path || "";
}

function openResultDialog(plugin: Plugin, def: ShellCommandDef, result: ShellRunResult): void {
    const output = [result.stdout, result.stderr].filter(Boolean).join(result.stdout && result.stderr ? "\n" : "");
    const status = result.timedOut
        ? "执行超时，已尝试终止进程"
        : result.code === 0 ? "执行成功" : `退出码 ${result.code}`;
    const dialog = new Dialog({
        title: `Shell：${def.name}`,
        content: `<div class="syfe-shellcmd__result">
            <div class="syfe-shellcmd__result-meta">
                <span class="syfe-shellcmd__result-status ${result.code === 0 && !result.timedOut ? "is-ok" : "is-error"}">${esc(status)}</span>
                <span>${result.durationMs} ms</span>
                ${result.truncated ? "<span>输出已截断</span>" : ""}
            </div>
            <pre class="syfe-shellcmd__output">${esc(output || "（无输出）")}</pre>
            <div class="syfe-shellcmd__result-cmd">$ ${esc(result.command)}</div>
            <div class="syfe-shellcmd__result-cwd">cwd: ${esc(result.cwd || "（默认）")}</div>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="copy">复制输出</button>
                <button class="b3-button b3-button--outline" data-act="insert">插入当前笔记</button>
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
    dialog.element.querySelector('[data-act="insert"]')?.addEventListener("click", () => {
        const body = output || "（无输出）";
        const ok = insertMarkdownIntoVisibleTab(plugin as any, `\n\n\`\`\`text\n${body}\n\`\`\`\n`);
        showMessage(ok ? "已插入当前可见 Markdown 页签" : "没有可见的 Markdown 编辑页签", 3000, ok ? "info" : "error");
    });
    if (def.insertOutput && result.code === 0 && result.stdout.trim()) {
        const ok = insertMarkdownIntoVisibleTab(plugin as any, `\n\n\`\`\`text\n${result.stdout.trim()}\n\`\`\`\n`);
        if (!ok) showMessage("命令已执行，但没有可插入的 Markdown 编辑页签", 3500, "error");
    }
}

export function openShellCommandsDialog(plugin: Plugin): Dialog {
    let editing: ShellCommandDef | null = null;
    const list = getShellCommands();

    const dialog = new Dialog({
        title: "Shell 命令",
        content: `<div class="b3-dialog__content syfe-shellcmd">
            <div class="syfe-shellcmd__hint">
                定义常用系统命令，从命令面板打开本对话框运行；只在本机思源桌面端执行。
                <b>只运行你理解并信任的命令</b>，命令拥有当前用户的文件与进程权限。
            </div>
            <div class="syfe-shellcmd__toolbar">
                <button class="b3-button b3-button--outline" data-act="new">新建命令…</button>
                <span class="syfe-shellcmd__status"></span>
            </div>
            <div class="syfe-shellcmd__list"></div>
            <div class="syfe-shellcmd__editor"></div>
        </div>`,
        width: "820px",
        height: "680px",
    });

    const listEl = dialog.element.querySelector(".syfe-shellcmd__list") as HTMLElement;
    const editorEl = dialog.element.querySelector(".syfe-shellcmd__editor") as HTMLElement;
    const statusEl = dialog.element.querySelector(".syfe-shellcmd__status") as HTMLElement;
    const newBtn = dialog.element.querySelector('[data-act="new"]') as HTMLButtonElement;

    const setStatus = (text: string, error = false) => {
        statusEl.textContent = text;
        statusEl.classList.toggle("is-error", error);
    };

    const renderList = () => {
        const current = getShellCommands();
        if (!current.length) {
            listEl.innerHTML = `<div class="syfe-shellcmd__empty">还没有命令。新建一条后，可从命令面板重新打开本对话框运行。</div>`;
            return;
        }
        listEl.innerHTML = current.map(c => `<div class="syfe-shellcmd__row" data-id="${esc(c.id)}">
            <div class="syfe-shellcmd__main">
                <div class="syfe-shellcmd__name">${esc(c.name)}</div>
                <code class="syfe-shellcmd__cmd">${esc(commandPreview(c.command))}</code>
                <div class="syfe-shellcmd__sub">${esc(shellLabel(c.shell))}${c.cwd ? ` · ${esc(c.cwd)}` : " · 工作空间根目录"}${c.insertOutput ? " · 输出插入笔记" : ""}</div>
            </div>
            <div class="syfe-shellcmd__row-actions">
                <button class="b3-button b3-button--outline" data-act="run">运行</button>
                <button class="b3-button b3-button--outline" data-act="edit">编辑</button>
                <button class="b3-button b3-button--outline" data-act="delete">删除</button>
            </div>
        </div>`).join("");
    };

    const showEditor = (def: ShellCommandDef) => {
        editing = def;
        const title = def.name ? `编辑：${def.name}` : "新建 Shell 命令";
        editorEl.innerHTML = `<div class="syfe-shellcmd__form">
            <div class="syfe-shellcmd__form-title">${esc(title)}</div>
            <label class="syfe-shellcmd__field"><span>名称</span>
                <input class="b3-text-field" data-field="name" value="${esc(def.name)}" placeholder="例如：打开当前目录">
            </label>
            <label class="syfe-shellcmd__field"><span>命令</span>
                <textarea class="b3-text-field fn__block" data-field="command" rows="4" spellcheck="false" placeholder="例如：git status --short">${esc(def.command)}</textarea>
            </label>
            <div class="syfe-shellcmd__form-row">
                <label class="syfe-shellcmd__field"><span>工作目录</span>
                    <input class="b3-text-field" data-field="cwd" value="${esc(def.cwd)}" placeholder="留空 = 工作空间根目录；可写 /data 或 {{file_dir}}">
                </label>
                <label class="syfe-shellcmd__field syfe-shellcmd__field--shell"><span>Shell</span>
                    <select class="b3-select" data-field="shell">${(["auto", "powershell", "pwsh", "cmd", "bash", "sh"] as ShellFlavor[])
                        .map(s => `<option value="${s}"${s === def.shell ? " selected" : ""}>${shellLabel(s)}</option>`).join("")}</select>
                </label>
            </div>
            <label class="syfe-shellcmd__check"><input type="checkbox" data-field="insertOutput"${def.insertOutput ? " checked" : ""}> 运行成功且 stdout 非空时，把输出插入当前 Markdown 笔记</label>
            <div class="syfe-shellcmd__vars">
                变量：<code>{{workspace}}</code> <code>{{data}}</code> <code>{{file}}</code>
                <code>{{file_dir}}</code> <code>{{file_name}}</code> <code>{{date}}</code>
                <code>{{time}}</code> <code>{{date:YYYY-MM-DD}}</code>。变量值会自动按 shell 加引号。
            </div>
            <div class="syfe-shellcmd__actions">
                <button class="b3-button b3-button--outline" data-act="cancel">取消</button>
                <button class="b3-button" data-act="save">保存</button>
            </div>
        </div>`;
        const nameInput = editorEl.querySelector('[data-field="name"]') as HTMLInputElement;
        const commandInput = editorEl.querySelector('[data-field="command"]') as HTMLTextAreaElement;
        const cwdInput = editorEl.querySelector('[data-field="cwd"]') as HTMLInputElement;
        const shellInput = editorEl.querySelector('[data-field="shell"]') as HTMLSelectElement;
        const insertInput = editorEl.querySelector('[data-field="insertOutput"]') as HTMLInputElement;
        editorEl.querySelector('[data-act="cancel"]')?.addEventListener("click", () => {
            editing = null;
            editorEl.innerHTML = "";
        });
        editorEl.querySelector('[data-act="save"]')?.addEventListener("click", async () => {
            const name = nameInput.value.trim();
            const command = commandInput.value.trim();
            if (!name) {
                showMessage("请填写命令名称", 2500, "error");
                nameInput.focus();
                return;
            }
            if (!command) {
                showMessage("请填写要执行的命令", 2500, "error");
                commandInput.focus();
                return;
            }
            const next: ShellCommandDef = {
                ...def,
                name,
                command,
                cwd: cwdInput.value.trim(),
                shell: shellInput.value as ShellFlavor,
                insertOutput: insertInput.checked,
            };
            const all = getShellCommands();
            const index = all.findIndex(c => c.id === next.id);
            if (index >= 0) all[index] = next;
            else all.push(next);
            try {
                await saveShellCommands(plugin, all);
                editing = null;
                editorEl.innerHTML = "";
                renderList();
                setStatus(`已保存：${next.name}`);
            } catch (e) {
                showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        });
        nameInput.focus();
    };

    const run = async (def: ShellCommandDef) => {
        setStatus(`正在运行：${def.name}`);
        try {
            const result = await runShellCommand(def, {file: visibleFile(plugin)});
            setStatus(result.code === 0 && !result.timedOut ? `已完成：${def.name}` : `执行结束（退出码 ${result.code}）：${def.name}`, result.code !== 0 || result.timedOut);
            openResultDialog(plugin, def, result);
        } catch (e) {
            setStatus(`执行失败：${(e as Error)?.message || e}`, true);
            showMessage(`执行失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    listEl.addEventListener("click", (e) => {
        const button = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
        const row = (e.target as HTMLElement).closest(".syfe-shellcmd__row") as HTMLElement | null;
        if (!button || !row) return;
        const def = getShellCommands().find(c => c.id === row.dataset.id);
        if (!def) return;
        const action = button.dataset.act;
        if (action === "run") void run(def);
        else if (action === "edit") showEditor(def);
        else if (action === "delete") {
            if (!window.confirm(`删除命令「${def.name}」？`)) return;
            void saveShellCommands(plugin, getShellCommands().filter(c => c.id !== def.id))
                .then(() => {
                    renderList();
                    setStatus(`已删除：${def.name}`);
                })
                .catch((err) => showMessage(`删除失败：${(err as Error)?.message || err}`, 4000, "error"));
        }
    });

    newBtn.addEventListener("click", () => showEditor(createShellCommand()));

    // 打开时提示工作空间，方便填写 cwd；不自动执行任何命令
    const workspace = getWorkspacePath();
    setStatus(workspace ? `工作空间：${workspace}` : "未读取到工作空间路径");
    renderList();
    markDialogHost(dialog, "shellCommands", "Shell 命令");
    decorateDialogHost(plugin, dialog, {title: "Shell 命令", factoryId: "shellCommands"});
    return dialog;
}
