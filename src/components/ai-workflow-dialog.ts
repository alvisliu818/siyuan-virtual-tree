// AI 工作流管理与运行对话框（LLM Hub Workflow Builder 按功能并入）。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {
    DEFAULT_WORKFLOW_TEMPLATE,
    deleteWorkflowFile,
    emptyWorkflowMarkdown,
    listWorkflowFiles,
    parseWorkflow,
    renameWorkflowFile,
    runWorkflowMarkdown,
    workflowVariableSpecs,
    WORKFLOW_FOLDER,
    type WorkflowDef,
} from "../utils/ai-workflow";
import {collectActiveSelection, collectActiveTabContext} from "../utils/ai-context";
import {rememberMcpToolApproval} from "../utils/mcp-client";
import {openMcpAppDialog} from "./mcp-app";
import {confirmMcpApproval} from "./mcp-servers-dialog";
import {aiConfirm, aiPromptText} from "./ai-ui";
import {openAiLogSecurityDialog, promptAiLogPassword} from "./ai-log-security-dialog";
import {
    appendAiWorkflowRun,
    clearAiWorkflowHistory,
    getLastAiWorkflowHistoryError,
    isAiWorkflowHistoryLocked,
    loadAiWorkflowHistory,
    type AiWorkflowRunEntry,
} from "../utils/ai-workflow-history";
import {unlockAiLogSecurity} from "../utils/ai-log-security";

function baseName(path: string): string {
    const file = path.split("/").pop() || "workflow.md";
    return file.replace(/\.(md|markdown)$/i, "");
}

function sanitizeFileName(name: string): string {
    return String(name || "").trim().replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").slice(0, 80);
}

export function openAiWorkflowDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "AI 工作流",
        width: "980px",
        height: "760px",
        content: `<div class="b3-dialog__content syfe-wf">
            <div class="syfe-wf__top">
                <span class="syfe-wf__hint">工作流保存在 ${WORKFLOW_FOLDER}，在 Markdown 的 \`hub-workflow\` 代码块中编写 YAML；写笔记节点默认先确认。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-wf-history-btn" type="button">历史 (0)</button>
                <button class="b3-button b3-button--text" id="syfe-wf-security-btn" type="button">安全</button>
                <button class="b3-button b3-button--text" id="syfe-wf-template" type="button">插入示例</button>
                <button class="b3-button b3-button--text" id="syfe-wf-new" type="button">新建</button>
                <button class="b3-button b3-button--text" id="syfe-wf-refresh" type="button">刷新</button>
            </div>
            <div class="syfe-wf__body">
                <div class="syfe-wf__side" id="syfe-wf-list"></div>
                <div class="syfe-wf__main">
                    <div class="syfe-wf__row">
                        <input class="b3-text-field syfe-wf__name" id="syfe-wf-name" type="text" placeholder="文件名（不含 .md）" />
                        <button class="b3-button b3-button--text" id="syfe-wf-save" type="button">保存</button>
                        <button class="b3-button b3-button--text" id="syfe-wf-delete" type="button">删除</button>
                    </div>
                    <textarea class="b3-text-field syfe-wf__editor" id="syfe-wf-textarea" spellcheck="false" placeholder="在此编写 hub-workflow 工作流…"></textarea>
                    <div class="syfe-wf__runpanel">
                        <div class="syfe-wf__vars" id="syfe-wf-vars"></div>
                        <div class="syfe-wf__actions">
                            <button class="b3-button b3-button--text" id="syfe-wf-run" type="button">运行</button>
                            <button class="b3-button b3-button--cancel" id="syfe-wf-stop" type="button" disabled>停止</button>
                            <span class="syfe-wf__status" id="syfe-wf-status"></span>
                        </div>
                        <pre class="syfe-wf__log" id="syfe-wf-log"></pre>
                        <details class="syfe-wf__result" id="syfe-wf-result" hidden>
                            <summary>运行结果变量</summary>
                            <pre id="syfe-wf-result-pre"></pre>
                        </details>
                    </div>
                </div>
            </div>
            <div class="syfe-wf__history" id="syfe-wf-history" hidden>
                <div class="syfe-wf__history-head">
                    <span>最近执行记录（最多 40 条，可加密）</span>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text" id="syfe-wf-history-clear" type="button">清空</button>
                    <button class="b3-button b3-button--text" id="syfe-wf-history-close" type="button">收起</button>
                </div>
                <div class="syfe-wf__history-body">
                    <div class="syfe-wf__history-list" id="syfe-wf-history-list"></div>
                    <pre class="syfe-wf__history-detail" id="syfe-wf-history-detail"></pre>
                </div>
            </div>
        </div>`,
    });

    const listEl = dialog.element.querySelector("#syfe-wf-list") as HTMLElement;
    const nameEl = dialog.element.querySelector("#syfe-wf-name") as HTMLInputElement;
    const editorEl = dialog.element.querySelector("#syfe-wf-textarea") as HTMLTextAreaElement;
    const varsEl = dialog.element.querySelector("#syfe-wf-vars") as HTMLElement;
    const logEl = dialog.element.querySelector("#syfe-wf-log") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-wf-status") as HTMLElement;
    const runBtn = dialog.element.querySelector("#syfe-wf-run") as HTMLButtonElement;
    const stopBtn = dialog.element.querySelector("#syfe-wf-stop") as HTMLButtonElement;
    const resultEl = dialog.element.querySelector("#syfe-wf-result") as HTMLDetailsElement;
    const resultPre = dialog.element.querySelector("#syfe-wf-result-pre") as HTMLElement;
    const historyBtn = dialog.element.querySelector("#syfe-wf-history-btn") as HTMLButtonElement;
    const historyEl = dialog.element.querySelector("#syfe-wf-history") as HTMLElement;
    const historyListEl = dialog.element.querySelector("#syfe-wf-history-list") as HTMLElement;
    const historyDetailEl = dialog.element.querySelector("#syfe-wf-history-detail") as HTMLElement;

    let files: string[] = [];
    let currentPath = "";
    let running = false;
    let abortController: AbortController | null = null;
    let lastVars: Record<string, string> = {};
    let runLogs: string[] = [];
    let historyEntries: AiWorkflowRunEntry[] = [];
    let selectedRunId = "";
    let showHistory = false;

    const setStatus = (text: string) => {
        statusEl.textContent = text;
    };

    const appendLog = (line: string, level: "info" | "ok" | "error" = "info") => {
        const row = document.createElement("div");
        row.className = `syfe-wf__logline syfe-wf__logline--${level}`;
        row.textContent = line;
        logEl.appendChild(row);
        logEl.scrollTop = logEl.scrollHeight;
        runLogs.push(level === "error" ? `[错误] ${line}` : (level === "ok" ? `[完成] ${line}` : line));
        if (runLogs.length > 260) runLogs = runLogs.slice(-260);
    };

    const formatRunTime = (ts: number): string => {
        const d = new Date(ts);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };

    const saveHistoryButton = () => {
        historyBtn.textContent = `历史 (${historyEntries.length})`;
    };

    const renderHistoryList = () => {
        historyEl.hidden = !showHistory;
        saveHistoryButton();
        if (!showHistory) return;
        if (isAiWorkflowHistoryLocked()) {
            historyListEl.innerHTML = `<div class="syfe-wf__empty">工作流历史已加密，请先点「安全」解锁或输入密码。</div>`;
            historyDetailEl.textContent = "";
            return;
        }
        if (!historyEntries.length) {
            historyListEl.innerHTML = `<div class="syfe-wf__empty">还没有执行记录；运行一次工作流后会显示在这里。</div>`;
            historyDetailEl.textContent = "";
            return;
        }
        if (!selectedRunId || !historyEntries.some(e => e.id === selectedRunId)) {
            selectedRunId = historyEntries[0].id;
        }
        historyListEl.innerHTML = "";
        for (const entry of historyEntries) {
            const row = document.createElement("div");
            row.className = `syfe-wf__history-row${entry.id === selectedRunId ? " is-active" : ""}${entry.ok ? "" : " is-failed"}`;
            row.dataset.id = entry.id;
            const title = document.createElement("div");
            title.className = "syfe-wf__history-title";
            title.textContent = `${entry.ok ? "✓" : "✗"} ${entry.name}`;
            const meta = document.createElement("div");
            meta.className = "syfe-wf__history-meta";
            meta.textContent = `${formatRunTime(entry.startedAt)} · ${(entry.durationMs / 1000).toFixed(1)}s${entry.error ? ` · ${entry.error.slice(0, 48)}` : ""}`;
            row.append(title, meta);
            row.addEventListener("click", () => {
                selectedRunId = entry.id;
                renderHistoryList();
            });
            historyListEl.appendChild(row);
        }
        const selected = historyEntries.find(e => e.id === selectedRunId) || historyEntries[0];
        const parts: string[] = [];
        if (selected.path) parts.push(`工作流：${selected.name}（${selected.path}）`);
        else parts.push(`工作流：${selected.name}`);
        parts.push(`开始：${new Date(selected.startedAt).toLocaleString()} · 耗时：${selected.durationMs}ms · 结果：${selected.ok ? "成功" : "失败"}`);
        if (selected.error) parts.push(`错误：${selected.error}`);
        parts.push("");
        parts.push(selected.logs.length ? selected.logs.join("\n") : "（没有日志）");
        if (selected.vars && Object.keys(selected.vars).length) {
            parts.push("", "结果变量：", JSON.stringify(selected.vars, null, 2));
        }
        historyDetailEl.textContent = parts.join("\n");
    };

    const refreshHistory = async (forceReload = true) => {
        if (forceReload) {
            const store = await loadAiWorkflowHistory();
            historyEntries = store.entries;
        }
        renderHistoryList();
    };

    const toggleHistory = async () => {
        showHistory = !showHistory;
        if (showHistory && isAiWorkflowHistoryLocked()) {
            const pwd = await promptAiLogPassword("解锁工作流执行日志", "工作流执行日志已加密，请输入日志加密密码。");
            if (pwd) {
                const ok = await unlockAiLogSecurity(pwd);
                if (!ok) showMessage("密码错误，无法读取工作流历史", 3000, "error");
            }
        }
        await refreshHistory(true);
    };

    const getVarInputs = (): Record<string, string> => {
        const out: Record<string, string> = {};
        varsEl.querySelectorAll<HTMLInputElement>("[data-var-name]").forEach(input => {
            out[input.dataset.varName || ""] = input.value;
        });
        return out;
    };

    const currentDef = (): WorkflowDef | null => {
        try {
            return parseWorkflow(editorEl.value);
        } catch {
            return null;
        }
    };

    const renderVars = () => {
        lastVars = {...lastVars, ...getVarInputs()};
        let def: WorkflowDef | null = null;
        let parseError = "";
        try {
            def = parseWorkflow(editorEl.value);
        } catch (e) {
            parseError = (e as Error)?.message || String(e);
        }
        varsEl.innerHTML = "";
        if (!def) {
            const tip = document.createElement("div");
            tip.className = "syfe-wf__parseerr";
            tip.textContent = parseError ? `解析失败：${parseError}` : "";
            if (parseError) varsEl.appendChild(tip);
            return;
        }
        const specs = workflowVariableSpecs(def);
        if (!specs.length) {
            const tip = document.createElement("div");
            tip.className = "syfe-wf__novars";
            tip.textContent = `已解析工作流「${def.name}」：没有输入变量，直接点「运行」。`;
            varsEl.appendChild(tip);
            return;
        }
        for (const spec of specs) {
            const label = document.createElement("label");
            label.className = "syfe-wf__var";
            const span = document.createElement("span");
            span.textContent = spec.label === spec.name ? spec.name : `${spec.label}（${spec.name}）`;
            const input = document.createElement("input");
            input.className = "b3-text-field";
            input.type = "text";
            input.dataset.varName = spec.name;
            input.id = `syfe-wf-input-${spec.name}`;
            input.placeholder = spec.name;
            input.value = lastVars[spec.name] ?? spec.defaultValue;
            label.appendChild(span);
            label.appendChild(input);
            varsEl.appendChild(label);
        }
    };

    const renderList = () => {
        listEl.innerHTML = "";
        if (!files.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-wf__empty";
            empty.textContent = "还没有工作流，点右上角「新建」开始。";
            listEl.appendChild(empty);
            return;
        }
        for (const path of files) {
            const item = document.createElement("div");
            item.className = `syfe-wf__item${path === currentPath ? " is-active" : ""}`;
            item.dataset.path = path;
            item.textContent = baseName(path);
            item.title = path;
            item.addEventListener("click", () => void selectFile(path));
            listEl.appendChild(item);
        }
    };

    const selectFile = async (path: string) => {
        if (running) return;
        currentPath = path;
        try {
            editorEl.value = await readTextFile(path);
        } catch (e) {
            showMessage(`读取工作流失败：${(e as Error)?.message || e}`, 3000, "error");
            return;
        }
        nameEl.value = baseName(path);
        logEl.innerHTML = "";
        resultEl.hidden = true;
        resultPre.textContent = "";
        setStatus("");
        lastVars = {};
        renderList();
        renderVars();
    };

    const reloadFiles = async (preferPath = "") => {
        files = (await listWorkflowFiles()).sort((a, b) => a.localeCompare(b));
        renderList();
        const target = preferPath || currentPath;
        if (target && files.includes(target)) {
            await selectFile(target);
        } else if (files.length) {
            await selectFile(files[0]);
        } else {
            currentPath = "";
            nameEl.value = "";
            editorEl.value = "";
            varsEl.innerHTML = "";
        }
    };

    const saveWorkflow = async (): Promise<string | null> => {
        const name = sanitizeFileName(nameEl.value);
        if (!name) {
            setStatus("请填写文件名");
            return null;
        }
        try {
            await mkdir(WORKFLOW_FOLDER).catch(() => undefined);
            let target = currentPath || `${WORKFLOW_FOLDER}/${name}.md`;
            if (currentPath && baseName(currentPath) !== name) {
                target = await renameWorkflowFile(currentPath, name);
            } else if (!currentPath) {
                target = `${WORKFLOW_FOLDER}/${name.endsWith(".md") ? name : `${name}.md`}`;
            }
            await writeFile(target, editorEl.value);
            currentPath = target;
            nameEl.value = baseName(target);
            const list = (await listWorkflowFiles()).sort((a, b) => a.localeCompare(b));
            files = list;
            renderList();
            setStatus("已保存");
            return target;
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            setStatus(`保存失败：${msg}`);
            showMessage(`保存失败：${msg}`, 3000, "error");
            return null;
        }
    };

    const newWorkflow = async () => {
        try {
            await mkdir(WORKFLOW_FOLDER).catch(() => undefined);
            let base = "新工作流";
            let path = `${WORKFLOW_FOLDER}/${base}.md`;
            let n = 2;
            while (files.includes(path)) {
                path = `${WORKFLOW_FOLDER}/${base}-${n++}.md`;
            }
            await writeFile(path, emptyWorkflowMarkdown(baseName(path)));
            currentPath = path;
            await reloadFiles(path);
            setStatus("已新建");
            try { nameEl.focus(); nameEl.select(); } catch { /* ignore */ }
        } catch (e) {
            showMessage(`新建工作流失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    const runCurrent = async () => {
        if (running) return;
        const markdown = editorEl.value;
        try {
            parseWorkflow(markdown);
        } catch (e) {
            statusEl.textContent = `解析失败：${(e as Error)?.message || e}`;
            logEl.innerHTML = "";
            appendLog(`解析失败：${(e as Error)?.message || e}`, "error");
            return;
        }
        let defName = nameEl.value.trim() || baseName(currentPath);
        try { defName = parseWorkflow(markdown).name || defName; } catch { /* already validated above */ }
        running = true;
        abortController = new AbortController();
        runBtn.disabled = true;
        stopBtn.disabled = false;
        logEl.innerHTML = "";
        resultEl.hidden = true;
        resultPre.textContent = "";
        setStatus("运行中…");
        const inputs = getVarInputs();
        lastVars = {...lastVars, ...inputs};
        runLogs = [];
        const startedAt = Date.now();
        let runOk = false;
        let runError = "";
        let runVars: Record<string, any> = {};
        try {
            const result = await runWorkflowMarkdown(markdown, {
                plugin: plugin as any,
                inputs,
                signal: abortController.signal,
                confirm: req => aiConfirm({
                    title: req.title,
                    detail: req.detail,
                    path: req.path,
                    danger: /删除/.test(req.title),
                }),
                promptText: aiPromptText,
                activeFile: () => collectActiveTabContext(plugin as any)?.path || "",
                activeSelection: () => {
                    const ctx = collectActiveTabContext(plugin as any);
                    return collectActiveSelection(plugin as any) || ctx?.text || "";
                },
                openPath: async (path: string) => {
                    const p = plugin as any;
                    if (typeof p.openMarkdown === "function") await p.openMarkdown(path);
                    else if (typeof p.openFile === "function") await p.openFile(path);
                },
                mcpApproval: {
                    request: confirmMcpApproval,
                    remember: (server, tool) => rememberMcpToolApproval(server, tool),
                },
                onMcpApp: async (app) => {
                    const resource = app.uiResource || null;
                    const uri = resource?.uri || app.toolResult?._meta?.ui?.resourceUri || app.toolResult?._meta?.["ui/resourceUri"] || "";
                    if (!uri) return;
                    openMcpAppDialog({
                        server: app.serverConfig,
                        serverName: app.serverConfig.name,
                        toolName: app.usedToolName || "MCP App",
                        uri,
                        resource,
                        toolResult: app.toolResult,
                    }, {
                        approvalHandler: {
                            request: confirmMcpApproval,
                            remember: (server, tool) => rememberMcpToolApproval(server, tool),
                        },
                    });
                },
                onLog: (line, level) => appendLog(line, level || "info"),
            });
            if (result.ok) {
                runOk = true;
                runVars = result.vars || {};
                setStatus("完成");
                const summary: Record<string, any> = {};
                for (const [k, v] of Object.entries(result.vars || {})) {
                    if (v === undefined) continue;
                    if (typeof v === "string" && v.length > 4000) summary[k] = `${v.slice(0, 4000)}…（共 ${v.length} 字）`;
                    else summary[k] = v;
                }
                resultPre.textContent = JSON.stringify(summary, null, 2);
                resultEl.hidden = false;
            } else {
                runOk = false;
                runError = result.error || "未知错误";
                runVars = result.vars || {};
                setStatus(`失败：${result.error || "未知错误"}`);
            }
        } catch (e) {
            runOk = false;
            runError = (e as Error)?.message || String(e);
            setStatus(`失败：${runError}`);
            appendLog(`错误：${runError}`, "error");
        } finally {
            running = false;
            abortController = null;
            runBtn.disabled = false;
            stopBtn.disabled = true;
            const entry = await appendAiWorkflowRun({
                name: defName,
                path: currentPath || undefined,
                startedAt,
                durationMs: Date.now() - startedAt,
                ok: runOk,
                error: runError || undefined,
                logs: runLogs.slice(),
                vars: runVars,
            });
            if (!entry) {
                const reason = getLastAiWorkflowHistoryError();
                if (reason) {
                    showMessage(`工作流历史未保存：${reason}`, 3500, "error");
                    if (showHistory) setStatus(`完成（历史未保存：${reason}）`);
                }
            }
            await refreshHistory(true);
        }
    };

    nameEl.addEventListener("input", () => {
        // 仅改输入框；保存时再重命名
    });
    editorEl.addEventListener("input", () => {
        renderVars();
        setStatus("");
    });
    dialog.element.querySelector("#syfe-wf-new")?.addEventListener("click", () => void newWorkflow());
    dialog.element.querySelector("#syfe-wf-refresh")?.addEventListener("click", () => void reloadFiles());
    historyBtn.addEventListener("click", () => void toggleHistory());
    dialog.element.querySelector("#syfe-wf-history-close")?.addEventListener("click", () => {
        showHistory = false;
        renderHistoryList();
    });
    dialog.element.querySelector("#syfe-wf-history-clear")?.addEventListener("click", () => {
        void aiConfirm({
            title: "清空工作流执行日志",
            detail: "将删除所有已保存的工作流执行记录（不影响工作流文件本身），无法恢复。",
            okText: "清空",
            danger: true,
        }).then(async ok => {
            if (!ok) return;
            const cleared = await clearAiWorkflowHistory();
            if (!cleared) {
                showMessage(`清空失败：${getLastAiWorkflowHistoryError() || "请先解锁加密"}`, 3500, "error");
                return;
            }
            historyEntries = [];
            selectedRunId = "";
            renderHistoryList();
            showMessage("已清空工作流执行日志", 2500, "info");
        });
    });
    dialog.element.querySelector("#syfe-wf-security-btn")?.addEventListener("click", () => {
        openAiLogSecurityDialog(() => void refreshHistory(true));
    });
    dialog.element.querySelector("#syfe-wf-template")?.addEventListener("click", () => {
        editorEl.value = DEFAULT_WORKFLOW_TEMPLATE;
        if (!nameEl.value.trim()) nameEl.value = "总结当前笔记";
        renderVars();
        setStatus("已插入示例，可保存或直接运行");
    });
    dialog.element.querySelector("#syfe-wf-save")?.addEventListener("click", () => void saveWorkflow());
    dialog.element.querySelector("#syfe-wf-delete")?.addEventListener("click", () => {
        if (running) return;
        if (!currentPath) {
            setStatus("没有可删除的工作流");
            return;
        }
        void aiConfirm({
            title: "删除工作流",
            path: currentPath,
            detail: "删除后无法恢复，确定删除这个工作流文件吗？",
            okText: "删除",
            danger: true,
        }).then(async ok => {
            if (!ok) return;
            try {
                await deleteWorkflowFile(currentPath);
                currentPath = "";
                await reloadFiles();
                setStatus("已删除");
            } catch (e) {
                showMessage(`删除失败：${(e as Error)?.message || e}`, 3000, "error");
            }
        });
    });
    runBtn.addEventListener("click", () => void runCurrent());
    stopBtn.addEventListener("click", () => {
        if (!running) return;
        abortController?.abort();
        setStatus("已请求停止…");
    });

    void (async () => {
        await mkdir(WORKFLOW_FOLDER).catch(() => undefined);
        await refreshHistory(true);
        await reloadFiles();
        if (!files.length) {
            // 首次打开自动生成一个示例，降低上手成本
            try {
                const path = `${WORKFLOW_FOLDER}/示例-总结当前笔记.md`;
                await writeFile(path, DEFAULT_WORKFLOW_TEMPLATE);
                await reloadFiles(path);
            } catch {
                // 写失败时保留空态
            }
        }
    })();
}