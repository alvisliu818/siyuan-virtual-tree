// MCP 服务器管理、工具调用审批与测试连接（按功能并入 LLM Hub MCP 能力）。
import {Dialog, showMessage} from "siyuan";
import {
    clearMcpToolsCache,
    loadMcpServers,
    newMcpServerId,
    normalizeMcpServer,
    saveMcpServers,
    serverConnectionKey,
    testMcpServer,
    validateMcpServer,
    type McpApprovalDecision,
    type McpApprovalRequest,
    type McpFraming,
    type McpServerConfig,
    type McpToolInfo,
    type McpTransport,
} from "../utils/mcp-client";
import {aiConfirm} from "./ai-ui";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function cloneServer(server: McpServerConfig): McpServerConfig {
    return JSON.parse(JSON.stringify(server));
}

function parseJsonRecord(text: string, label: string): Record<string, string> {
    const raw = String(text || "").trim();
    if (!raw) return {};
    let parsed: any;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error(`${label}不是合法 JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${label}必须是 JSON 对象`);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (!k.trim()) continue;
        out[k.trim()] = typeof v === "string" ? v : JSON.stringify(v);
    }
    return out;
}

/** 单个工具调用审批：拒绝 / 仅本次允许 / 始终允许。 */
export function confirmMcpApproval(req: McpApprovalRequest): Promise<McpApprovalDecision> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: McpApprovalDecision) => {
            if (settled) return;
            settled = true;
            try { dlg?.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const target = req.server.transport === "stdio"
            ? (req.server.command || "") + (req.server.args?.length ? ` ${req.server.args.join(" ")}` : "")
            : req.server.url || "";
        let argsText = "";
        try {
            argsText = JSON.stringify(req.args || {}, null, 2);
        } catch {
            argsText = String(req.args);
        }
        if (argsText.length > 6000) argsText = argsText.slice(0, 6000) + "\n…";
        const dlg = new Dialog({
            title: "允许调用 MCP 工具？",
            width: "640px",
            content: `<div class="b3-dialog__content syfe-mcp-approval">
    <div class="syfe-mcp-approval__server"><b>${esc(req.server.name)}</b><span>${req.server.transport === "stdio" ? "stdio" : "HTTP"}</span></div>
    <div class="syfe-mcp-approval__target">${esc(target)}</div>
    <div class="syfe-mcp-approval__tool">工具：<code>${esc(req.tool)}</code></div>
    <pre class="syfe-mcp-approval__args">${esc(argsText || "{}")}</pre>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-mcp-approval-deny" type="button">拒绝</button>
    ${req.canRemember ? `<button class="b3-button b3-button--outline" id="syfe-mcp-approval-always" type="button">始终允许该工具</button>` : ""}
    <button class="b3-button b3-button--text" id="syfe-mcp-approval-once" type="button">仅本次允许</button>
</div>`,
        });
        dlg.element.querySelector("#syfe-mcp-approval-deny")?.addEventListener("click", () => done("deny"));
        dlg.element.querySelector("#syfe-mcp-approval-once")?.addEventListener("click", () => done("once"));
        dlg.element.querySelector("#syfe-mcp-approval-always")?.addEventListener("click", () => done("always"));
        dlg.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => done("deny"));
    });
}

export interface OpenMcpServersDialogOptions {
    onChanged?: () => void;
}

/** 打开 MCP 服务器管理面板。 */
export function openMcpServersDialog(plugin?: any, options?: OpenMcpServersDialogOptions): Dialog {
    let servers: McpServerConfig[] = [];
    let editing: McpServerConfig | null = null;
    let isNew = false;
    let testing = false;
    let lastTest: {key: string; tools: McpToolInfo[]} | null = null;

    const dialog = new Dialog({
        title: "MCP 服务器",
        width: "940px",
        height: "82vh",
        content: `<div class="b3-dialog__content syfe-mcp">
    <div class="syfe-mcp__top">
        <div>
            <div class="syfe-mcp__hint">连接外部 MCP 工具服务器（Streamable HTTP / stdio）。配置保存至 mcp-servers.json；启用后在 AI 对话与工作流中可用。</div>
            <div class="syfe-mcp__meta" id="syfe-mcp-meta">正在读取配置…</div>
        </div>
        <div class="syfe-mcp__top-actions">
            <button class="b3-button b3-button--outline" id="syfe-mcp-clear-cache" type="button">清空工具缓存</button>
            <button class="b3-button b3-button--text" id="syfe-mcp-add" type="button">＋ 新增服务器</button>
        </div>
    </div>
    <div class="syfe-mcp__layout">
        <div class="syfe-mcp__list" id="syfe-mcp-list"></div>
        <div class="syfe-mcp__editor" id="syfe-mcp-editor"></div>
    </div>
</div>`,
    });

    const listEl = dialog.element.querySelector("#syfe-mcp-list") as HTMLElement;
    const editorEl = dialog.element.querySelector("#syfe-mcp-editor") as HTMLElement;
    const metaEl = dialog.element.querySelector("#syfe-mcp-meta") as HTMLElement;
    const addBtn = dialog.element.querySelector("#syfe-mcp-add") as HTMLButtonElement;
    const clearCacheBtn = dialog.element.querySelector("#syfe-mcp-clear-cache") as HTMLButtonElement;

    const notifyChanged = () => {
        try { options?.onChanged?.(); } catch { /* ignore */ }
        try { (plugin as any)?.eventBus?.emit?.("syfe-mcp-changed"); } catch { /* ignore */ }
    };

    const persist = async (next: McpServerConfig[], message?: string) => {
        servers = await saveMcpServers(next);
        lastTest = null;
        renderList();
        notifyChanged();
        if (message) {
            try { showMessage(message, 2200, "info"); } catch { /* ignore */ }
        }
    };

    const renderMeta = () => {
        const enabled = servers.filter(s => s.enabled).length;
        const hints = servers.reduce((sum, s) => sum + (s.toolHints?.length || 0), 0);
        metaEl.textContent = servers.length
            ? `共 ${servers.length} 个服务器 · 已启用 ${enabled} 个 · 缓存工具提示 ${hints} 个`
            : "尚未配置 MCP 服务器";
    };

    const renderList = () => {
        renderMeta();
        if (servers.length === 0) {
            listEl.innerHTML = `<div class="syfe-mcp__empty">还没有 MCP 服务器。<br>点击右上角「新增服务器」配置 HTTP 或 stdio 服务。</div>`;
            return;
        }
        listEl.innerHTML = servers.map(server => {
            const active = editing && editing.id === server.id;
            const target = server.transport === "stdio"
                ? `${server.command || ""}${server.args?.length ? " " + server.args.join(" ") : ""}`
                : (server.url || "");
            const badges = [
                `<span class="syfe-mcp__badge">${server.transport === "stdio" ? "stdio" : "HTTP"}</span>`,
                server.autoApprove ? `<span class="syfe-mcp__badge syfe-mcp__badge--warn">自动批准</span>` : "",
                server.allowedTools?.length ? `<span class="syfe-mcp__badge">已允许 ${server.allowedTools.length} 工具</span>` : "",
            ].filter(Boolean).join("");
            return `<div class="syfe-mcp__card${active ? " is-active" : ""}${server.enabled ? "" : " is-disabled"}" data-id="${esc(server.id)}">
    <div class="syfe-mcp__card-main">
        <div class="syfe-mcp__card-title">${esc(server.name)} ${badges}</div>
        <div class="syfe-mcp__card-target" title="${esc(target)}">${esc(target)}</div>
        <div class="syfe-mcp__card-hints">${server.toolHints?.length ? `工具：${esc(server.toolHints.slice(0, 8).join("、"))}${server.toolHints.length > 8 ? ` 等 ${server.toolHints.length} 个` : ""}` : "尚未测试连接"}</div>
    </div>
    <div class="syfe-mcp__card-actions">
        <label class="syfe-mcp__switch" title="启用/停用该服务器"><input type="checkbox" data-act="toggle" ${server.enabled ? "checked" : ""}><span>启用</span></label>
        <button class="b3-button b3-button--outline" data-act="edit" type="button">编辑</button>
        <button class="b3-button b3-button--outline" data-act="delete" type="button">删除</button>
    </div>
</div>`;
        }).join("");
        listEl.querySelectorAll(".syfe-mcp__card").forEach(card => {
            const id = (card as HTMLElement).dataset.id || "";
            const server = servers.find(s => s.id === id);
            if (!server) return;
            card.querySelector('[data-act="edit"]')?.addEventListener("click", () => {
                editing = cloneServer(server);
                isNew = false;
                lastTest = null;
                renderList();
                renderEditor();
            });
            card.querySelector('[data-act="toggle"]')?.addEventListener("change", async (ev) => {
                const checked = (ev.target as HTMLInputElement).checked;
                const next = servers.map(s => s.id === id ? {...s, enabled: checked, updatedAt: Date.now()} : s);
                await persist(next, checked ? `已启用 ${server.name}` : `已停用 ${server.name}`);
                if (editing?.id === id) editing.enabled = checked;
            });
            card.querySelector('[data-act="delete"]')?.addEventListener("click", async () => {
                const ok = await aiConfirm({
                    title: "删除 MCP 服务器",
                    detail: `确定删除「${server.name}」？\n${server.transport === "stdio" ? server.command : server.url}\n删除后其工具将不再出现在 AI 对话与工作流中。`,
                    okText: "删除",
                    cancelText: "取消",
                    danger: true,
                });
                if (!ok) return;
                const next = servers.filter(s => s.id !== id);
                if (editing?.id === id) {
                    editing = null;
                    isNew = false;
                    renderEditor();
                }
                await persist(next, `已删除 ${server.name}`);
            });
        });
    };

    const readEditorForm = (): {server: McpServerConfig; error?: string} => {
        const q = (selector: string) => editorEl.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
        const base: McpServerConfig = editing ? cloneServer(editing) : {
            id: newMcpServerId(),
            name: "",
            transport: "http",
            url: "",
            headers: {},
            enabled: true,
            autoApprove: false,
            allowedTools: [],
            toolHints: [],
        };
        const transport = ((q('[data-field="transport"]')?.value || base.transport) as McpTransport);
        let headers: Record<string, string> = {};
        let env: Record<string, string> = {};
        try {
            if (transport === "http") headers = parseJsonRecord(q('[data-field="headers"]')?.value || "", "请求头");
            else env = parseJsonRecord(q('[data-field="env"]')?.value || "", "环境变量");
        } catch (e: any) {
            return {server: base, error: String(e?.message || e)};
        }
        const args = transport === "stdio"
            ? String(q('[data-field="args"]')?.value || "").split(/\r?\n/).map(line => {
                const trimmed = line.trim();
                if (!trimmed) return "";
                if (/^".*"$/.test(trimmed) || /^'.*'$/.test(trimmed)) return trimmed.slice(1, -1);
                return line;
            }).filter(line => line.length > 0)
            : [];
        const allowedTools = String(q('[data-field="allowedTools"]')?.value || "")
            .split(/[\n,，]+/)
            .map(s => s.trim())
            .filter(Boolean);
        const candidate: McpServerConfig = {
            ...base,
            id: base.id || newMcpServerId(),
            name: String(q('[data-field="name"]')?.value || "").trim(),
            transport,
            url: transport === "http" ? String(q('[data-field="url"]')?.value || "").trim() : undefined,
            headers: transport === "http" ? headers : undefined,
            command: transport === "stdio" ? String(q('[data-field="command"]')?.value || "").trim() : undefined,
            args: transport === "stdio" ? args : undefined,
            env: transport === "stdio" ? env : undefined,
            framing: transport === "stdio" ? ((q('[data-field="framing"]')?.value || "newline") as McpFraming) : undefined,
            cwd: transport === "stdio" ? (String(q('[data-field="cwd"]')?.value || "").trim() || undefined) : undefined,
            enabled: !!(q('[data-field="enabled"]') as HTMLInputElement | null)?.checked,
            autoApprove: !!(q('[data-field="autoApprove"]') as HTMLInputElement | null)?.checked,
            allowedTools,
            toolHints: editing?.toolHints || [],
        };
        return {server: normalizeMcpServer(candidate) || candidate};
    };

    const showFormMessage = (text: string, kind: "error" | "ok" | "info" = "info") => {
        const box = editorEl.querySelector("#syfe-mcp-form-msg") as HTMLElement | null;
        if (!box) return;
        box.textContent = text;
        box.className = `syfe-mcp__form-msg syfe-mcp__form-msg--${kind}`;
    };

    const renderTestResult = (result: {ok: boolean; tools: McpToolInfo[]; error?: string; serverInfo?: any}) => {
        const box = editorEl.querySelector("#syfe-mcp-test-result") as HTMLElement | null;
        if (!box) return;
        if (result.ok) {
            const names = result.tools.map(t => t.name);
            box.innerHTML = `<div class="syfe-mcp__test-ok">✓ 连接成功${result.serverInfo?.name ? ` · ${esc(String(result.serverInfo.name))}` : ""} · 发现 ${result.tools.length} 个工具</div>
${names.length ? `<div class="syfe-mcp__test-tools">${names.map(n => `<code>${esc(n)}</code>`).join(" ")}</div>` : `<div class="syfe-mcp__test-empty">服务器未声明任何工具</div>`}`;
        } else {
            box.innerHTML = `<div class="syfe-mcp__test-err">✗ 连接失败：${esc(result.error || "未知错误")}</div>`;
        }
    };

    const renderEditor = () => {
        if (!editing) {
            editorEl.innerHTML = `<div class="syfe-mcp__empty">选择左侧服务器进行编辑，或点击「新增服务器」。</div>`;
            return;
        }
        const server = editing;
        const isStdio = server.transport === "stdio";
        const headersText = JSON.stringify(server.headers || {}, null, 2);
        const envText = JSON.stringify(server.env || {}, null, 2);
        const argsText = (server.args || []).map(a => /\s/.test(a) || a === "" ? `"${a.replace(/"/g, '""')}"` : a).join("\n");
        editorEl.innerHTML = `<form class="syfe-mcp__form" id="syfe-mcp-form" autocomplete="off">
    <div class="syfe-mcp__form-title">${isNew ? "新增服务器" : "编辑服务器"} <span class="syfe-mcp__id">${esc(server.id)}</span></div>
    <label class="syfe-mcp__field">名称<input type="text" data-field="name" value="${esc(server.name || "")}" placeholder="例如 filesystem 或本地知识库" required></label>
    <div class="syfe-mcp__row">
        <label class="syfe-mcp__field">传输方式
            <select data-field="transport">
                <option value="http" ${isStdio ? "" : "selected"}>Streamable HTTP</option>
                <option value="stdio" ${isStdio ? "selected" : ""}>stdio（本地进程）</option>
            </select>
        </label>
        <div class="syfe-mcp__checks">
            <label><input type="checkbox" data-field="enabled" ${server.enabled !== false ? "checked" : ""}> 启用</label>
            <label><input type="checkbox" data-field="autoApprove" ${server.autoApprove ? "checked" : ""}> 自动批准工具调用</label>
        </div>
    </div>
    <div class="syfe-mcp__http-fields" style="display:${isStdio ? "none" : "block"}">
        <label class="syfe-mcp__field">服务器 URL<input type="text" data-field="url" value="${esc(server.url || "")}" placeholder="https://example.com/mcp"></label>
        <label class="syfe-mcp__field">请求头（JSON 对象）<textarea data-field="headers" rows="3" spellcheck="false" placeholder='{"Authorization": "Bearer ..."}'>${esc(headersText === "{}" ? "" : headersText)}</textarea></label>
    </div>
    <div class="syfe-mcp__stdio-fields" style="display:${isStdio ? "block" : "none"}">
        <label class="syfe-mcp__field">启动命令<input type="text" data-field="command" value="${esc(server.command || "")}" placeholder='npx -y @modelcontextprotocol/server-filesystem "C:\\notes"'></label>
        <label class="syfe-mcp__field">参数（每行一个，可含空格）<textarea data-field="args" rows="3" spellcheck="false" placeholder="--flag&#10;value with spaces">${esc(argsText)}</textarea></label>
        <div class="syfe-mcp__row">
            <label class="syfe-mcp__field">消息分帧
                <select data-field="framing">
                    <option value="newline" ${(server.framing || "newline") === "newline" ? "selected" : ""}>newline（默认）</option>
                    <option value="content-length" ${server.framing === "content-length" ? "selected" : ""}>content-length</option>
                </select>
            </label>
            <label class="syfe-mcp__field">工作目录（可选）<input type="text" data-field="cwd" value="${esc(server.cwd || "")}" placeholder="留空使用默认目录"></label>
        </div>
        <label class="syfe-mcp__field">环境变量（JSON 对象）<textarea data-field="env" rows="3" spellcheck="false" placeholder='{"API_KEY": "..."}'>${esc(envText === "{}" ? "" : envText)}</textarea></label>
    </div>
    <label class="syfe-mcp__field">始终允许的工具（逗号或换行分隔）<textarea data-field="allowedTools" rows="2" spellcheck="false" placeholder="未列入的工具会在调用前弹出审批">${esc((server.allowedTools || []).join(", "))}</textarea></label>
    <div class="syfe-mcp__form-msg" id="syfe-mcp-form-msg"></div>
    <div class="syfe-mcp__test-result" id="syfe-mcp-test-result"></div>
    <div class="syfe-mcp__form-actions">
        <button class="b3-button b3-button--outline" id="syfe-mcp-test" type="button">测试连接</button>
        <span style="flex:1"></span>
        <button class="b3-button b3-button--cancel" id="syfe-mcp-cancel" type="button">取消</button>
        <button class="b3-button b3-button--text" id="syfe-mcp-save" type="button">保存服务器</button>
    </div>
</form>`;

        const transportSel = editorEl.querySelector('[data-field="transport"]') as HTMLSelectElement;
        transportSel?.addEventListener("change", () => {
            const st = transportSel.value === "stdio";
            const httpBox = editorEl.querySelector(".syfe-mcp__http-fields") as HTMLElement;
            const stdioBox = editorEl.querySelector(".syfe-mcp__stdio-fields") as HTMLElement;
            if (httpBox) httpBox.style.display = st ? "none" : "block";
            if (stdioBox) stdioBox.style.display = st ? "block" : "none";
        });
        editorEl.querySelector("#syfe-mcp-cancel")?.addEventListener("click", () => {
            editing = null;
            isNew = false;
            lastTest = null;
            renderList();
            renderEditor();
        });
        editorEl.querySelector("#syfe-mcp-test")?.addEventListener("click", async () => {
            if (testing) return;
            const {server, error} = readEditorForm();
            if (error) {
                showFormMessage(error, "error");
                return;
            }
            const invalid = validateMcpServer(server);
            if (invalid) {
                showFormMessage(invalid, "error");
                return;
            }
            testing = true;
            const btn = editorEl.querySelector("#syfe-mcp-test") as HTMLButtonElement;
            btn.disabled = true;
            btn.textContent = "测试中…";
            showFormMessage(`正在连接 ${server.name}…`, "info");
            const key = serverConnectionKey(server);
            const result = await testMcpServer(server);
            testing = false;
            btn.disabled = false;
            btn.textContent = "测试连接";
            showFormMessage(result.ok ? `连接成功，发现 ${result.tools.length} 个工具` : "连接失败", result.ok ? "ok" : "error");
            renderTestResult(result);
            if (result.ok) lastTest = {key, tools: result.tools};
            else lastTest = null;
        });
        editorEl.querySelector("#syfe-mcp-save")?.addEventListener("click", async () => {
            const {server, error} = readEditorForm();
            if (error) {
                showFormMessage(error, "error");
                return;
            }
            const invalid = validateMcpServer(server);
            if (invalid) {
                showFormMessage(invalid, "error");
                return;
            }
            const dup = servers.find(s => s.id !== server.id && s.name.toLowerCase() === server.name.toLowerCase());
            if (dup) {
                showFormMessage(`服务器名称「${server.name}」已存在`, "error");
                return;
            }
            if (lastTest && lastTest.key === serverConnectionKey(server)) {
                server.toolHints = lastTest.tools.map(t => t.name).filter(Boolean).slice(0, 60);
            }
            server.updatedAt = Date.now();
            const next = isNew || !servers.some(s => s.id === server.id)
                ? [...servers, server]
                : servers.map(s => s.id === server.id ? server : s);
            try {
                await persist(next, `已保存 ${server.name}`);
            } catch (e: any) {
                showFormMessage(`保存失败：${String(e?.message || e)}`, "error");
                return;
            }
            editing = cloneServer(servers.find(s => s.id === server.id) || server);
            isNew = false;
            renderList();
            renderEditor();
            const box = editorEl.querySelector("#syfe-mcp-test-result") as HTMLElement | null;
            if (box && server.toolHints?.length) {
                renderTestResult({ok: true, tools: server.toolHints.map(name => ({name}))});
            }
        });
    };

    addBtn.addEventListener("click", () => {
        editing = {
            id: newMcpServerId(),
            name: "",
            transport: "http",
            url: "",
            headers: {},
            enabled: true,
            autoApprove: false,
            allowedTools: [],
            toolHints: [],
        };
        isNew = true;
        lastTest = null;
        renderList();
        renderEditor();
        const nameInput = editorEl.querySelector('[data-field="name"]') as HTMLInputElement | null;
        nameInput?.focus();
    });
    clearCacheBtn.addEventListener("click", () => {
        clearMcpToolsCache();
        try { showMessage("已清空 MCP 工具缓存", 1800, "info"); } catch { /* ignore */ }
    });

    renderEditor();
    void (async () => {
        servers = await loadMcpServers();
        if (!editing && servers.length > 0) {
            editing = cloneServer(servers[0]);
            isNew = false;
            renderEditor();
        }
        renderList();
    })();
    return dialog;
}