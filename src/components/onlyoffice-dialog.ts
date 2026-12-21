// OnlyOffice 设置表单。
// 同一份 DOM/事件既用于独立的「OnlyOffice 设置」对话框（兼容旧入口），
// 也嵌入主设置面板的 Office 子页；不再各自维护一套控件。
// 配置独立于 EditorConfig：落在插件数据目录 onlyoffice.json，避免普通设置保存时丢字段。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {requestText} from "../office/onlyoffice/http";
import {lsNotebooks} from "../api/file";
import {
    DEFAULT_ONLYOFFICE_SETTINGS,
    getOnlyOfficeSettings,
    normalizeAnnotationParentPath,
    normalizeOnlyOfficeServerUrl,
    saveOnlyOfficeSettings,
    type OnlyOfficeSettings,
} from "../office/onlyoffice/settings";

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function field(id: string, label: string, value: string, placeholder: string, type = "text"): string {
    return `<label class="syfe-oo__field"><span>${esc(label)}</span><input id="${id}" type="${type}" class="b3-text-field fn__flex-1" value="${esc(value)}" placeholder="${esc(placeholder)}" /></label>`;
}

function area(id: string, label: string, value: string, placeholder: string): string {
    return `<label class="syfe-oo__field syfe-oo__field--area"><span>${esc(label)}</span><textarea id="${id}" class="b3-text-field fn__flex-1" rows="3" placeholder="${esc(placeholder)}">${esc(value)}</textarea></label>`;
}

export interface OnlyOfficeSettingsForm {
    /** 已装配好的设置表单；主设置面板直接挂载，不再弹第二个 Dialog */
    el: HTMLElement;
    /** 重新拉取笔记本列表（重命名后刷新显示；按 id 保留当前选择） */
    refreshNotebooks(): Promise<void>;
    /** 校验并保存 onlyoffice.json；返回 false 时主面板保持打开 */
    save(silent?: boolean): Promise<boolean>;
}

/** 构建可嵌入的设置表单（独立对话框与主设置面板共用）。 */
export function createOnlyOfficeSettingsForm(plugin?: Plugin): OnlyOfficeSettingsForm {
    const p = plugin || (window as any).syfePlugin;
    if (!p) throw new Error("OnlyOffice 设置需要插件实例");
    const cfg = getOnlyOfficeSettings();
    const root = document.createElement("div");
    root.className = "syfe-oo syfe-oo--embedded";
    root.innerHTML = `
        <div class="syfe-oo__hint">
            <b>OnlyOffice Document Server</b> 需要单独运行（Docker 推荐）：
            <code>docker run -i -t -d -p 8080:80 --restart=always -e JWT_ENABLED=true -e JWT_SECRET=你的密钥 onlyoffice/documentserver</code><br>
            本机/局域网地址填 Document Server 地址；<b>回调主机</b>是容器访问思源所在电脑的地址，Docker Desktop 用 <code>host.docker.internal</code>，Linux 填宿主机局域网 IP。<br>
            <b>JWT 密钥必须与容器启动参数 <code>JWT_SECRET</code> 完全一致</b>；只有容器用 <code>JWT_ENABLED=false</code> 启动时才能留空。密钥不一致会提示“文档安全令牌的格式不正确”。
        </div>
        <label class="syfe-oo__check"><input id="syfe-oo-enabled" type="checkbox" class="b3-switch" ${cfg.enabled ? "checked" : ""}/> 启用 OnlyOffice（docx/xlsx/pptx/pdf 优先用 Document Server 打开）</label>
        <label class="syfe-oo__field"><span>Word（.docx）默认打开方式</span><select id="syfe-oo-docx-mode" class="b3-select fn__flex-1">
            <option value="onlyoffice"${cfg.docxOpenMode !== "docx-preview" ? " selected" : ""}>OnlyOffice（未启用时回退插件编辑器）</option>
            <option value="docx-preview"${cfg.docxOpenMode === "docx-preview" ? " selected" : ""}>docx-preview 排版预览（只读，保留分页/页眉页脚）</option>
        </select></label>
        <div class="syfe-oo__hint">只影响双击 .docx 的默认行为；右键「打开方式」仍可随时改用 OnlyOffice / 插件编辑器或 docx-preview 排版预览。移动端没有 docx-preview，会回退到内置 Office 查看器。</div>
        ${field("syfe-oo-server", "Document Server 地址", cfg.serverUrl, "http://127.0.0.1:8080")}
        ${field("syfe-oo-secret", "JWT 密钥", cfg.jwtSecret, "必须与容器 JWT_SECRET 一致；JWT_ENABLED=false 时才留空", "password")}
        ${field("syfe-oo-local", "回调主机", cfg.localAddress, "host.docker.internal")}
        <label class="syfe-oo__check"><input id="syfe-oo-spellcheck" type="checkbox" class="b3-switch" ${cfg.spellcheck ? "checked" : ""}/> 拼写检查（关闭后文档不再显示红色波浪线）</label>
        <label class="syfe-oo__check"><input id="syfe-oo-comments" type="checkbox" class="b3-switch" ${cfg.comments ? "checked" : ""}/> 自定义标注（选中正文浮出“标注”气泡，批注写入思源标注文档；右侧栏可定位和编辑；不再使用 ONLYOFFICE 原生批注）</label>
        <label class="syfe-oo__field"><span>标注存放笔记本</span><select id="syfe-oo-ann-nb" class="b3-select fn__flex-1"><option value="">加载中…</option></select></label>
        ${field("syfe-oo-ann-path", "标注存放路径", cfg.annotationParentPath || DEFAULT_ONLYOFFICE_SETTINGS.annotationParentPath, "/Office标注")}
        <div class="syfe-oo__hint">
            标注文档结构：<code>路径/Word|PPT · 文件名（路径短哈希）</code>。路径留空恢复 <code>/Office标注</code>；只影响新建文档，已有标注会按当前路径和文档标题兜底查找，改设置不会让旧批注消失。
        </div>
        ${area("syfe-oo-folders", "只读目录（每行一个）", cfg.readOnlyFolders, "例如：资料/归档")}
        ${area("syfe-oo-white", "只读正则白名单（每行一个）", cfg.readOnlyWhitelist, "例如：^保密/")}
        ${area("syfe-oo-black", "可编辑正则黑名单（每行一个，优先级最高）", cfg.readOnlyBlacklist, "例如：^公开/")}
        <div class="syfe-oo__hint"><b>新建与本地服务</b>：新建文档命令使用内嵌的 Start 模板（DOCX/XLSX/PPTX）；回调服务默认绑定 0.0.0.0 供 Document Server 容器访问，仅本机使用时才建议限制到 127.0.0.1。</div>
        <label class="syfe-oo__check"><input id="syfe-oo-prompt-name" type="checkbox" class="b3-switch" ${cfg.promptNameOnCreate !== false ? "checked" : ""}/> 新建文档时询问文件名、类型与目录（关闭后用默认「未命名文档」直接创建 DOCX）</label>
        <label class="syfe-oo__check"><input id="syfe-oo-restrict-local" type="checkbox" class="b3-switch" ${cfg.restrictToLocalhost ? "checked" : ""}/> 本地服务仅绑定 127.0.0.1（Docker 容器可能无法回调；局域网共享/容器访问时保持关闭）</label>
        <label class="syfe-oo__check"><input id="syfe-oo-debug" type="checkbox" class="b3-switch" ${cfg.debugLogging ? "checked" : ""}/> 输出调试日志</label>
        <div class="syfe-oo__actions">
            <button class="b3-button b3-button--outline" id="syfe-oo-test" type="button">测试连接</button>
            <span class="syfe-oo__status" id="syfe-oo-status"></span>
        </div>`;

    const q = (id: string) => root.querySelector("#" + id) as HTMLInputElement | HTMLTextAreaElement;
    const docxMode = root.querySelector("#syfe-oo-docx-mode") as HTMLSelectElement;
    const annNotebook = root.querySelector("#syfe-oo-ann-nb") as HTMLSelectElement;
    let notebookReady = false;
    let notebookLoadSeq = 0;

    /**
     * 笔记本列表不能只在表单创建时拉一次：思源里重命名笔记本后，列表项名称
     * 会过期，用户会看到旧名字。每次页面显示 / 打开下拉 / 保存前都重新拉取；
     * 按笔记本 id（而不是名称）回填选中项，所以重命名后仍能识别同一个本。
     */
    const refreshNotebooks = async (): Promise<void> => {
        const seq = ++notebookLoadSeq;
        // 首次加载按磁盘配置回填；后续刷新保留用户当前选择（包括“自动”）
        const initialSelection = cfg.annotationNotebook || "";
        let list: any[] = [];
        try {
            list = (await lsNotebooks()) || [];
        } catch {
            list = [];
        }
        // 并发刷新时只让最后一次结果落地，避免旧请求覆盖新名称
        if (seq !== notebookLoadSeq) return;
        const open = list.filter((n: any) => n && n.id && !n.closed);
        const wanted = notebookReady ? (annNotebook.value || "") : initialSelection;
        annNotebook.innerHTML = `<option value="">自动（新建文档目标笔记本 / 第一个可用）</option>` + open
            .map((n: any) => `<option value="${esc(String(n.id))}">${esc(String(n.name || n.id))}</option>`)
            .join("");
        // 笔记本改名不改 id；只要 id 还在列表里就保持选中，只更新显示名称
        annNotebook.value = open.some((n: any) => String(n.id) === wanted) ? wanted : "";
        notebookReady = true;
    };
    void refreshNotebooks();
    // 页面打开期间思源里改了笔记本名：展开下拉时再刷新一次
    annNotebook.addEventListener("focus", () => {
        void refreshNotebooks();
    });

    const status = root.querySelector("#syfe-oo-status") as HTMLElement;
    const setStatus = (text: string, error = false) => {
        status.textContent = text;
        status.classList.toggle("syfe-oo__status--error", error);
    };
    const read = (): OnlyOfficeSettings => ({
        ...DEFAULT_ONLYOFFICE_SETTINGS,
        enabled: (q("syfe-oo-enabled") as HTMLInputElement).checked,
        docxOpenMode: docxMode?.value === "docx-preview" ? "docx-preview" : "onlyoffice",
        serverUrl: normalizeOnlyOfficeServerUrl(q("syfe-oo-server").value),
        jwtSecret: q("syfe-oo-secret").value.trim(),
        localAddress: q("syfe-oo-local").value.trim() || DEFAULT_ONLYOFFICE_SETTINGS.localAddress,
        spellcheck: (q("syfe-oo-spellcheck") as HTMLInputElement).checked,
        comments: (q("syfe-oo-comments") as HTMLInputElement).checked,
        // 列表还没加载完时保留磁盘上的旧值，避免一次保存把已选笔记本清空
        annotationNotebook: notebookReady ? (annNotebook?.value || "") : getOnlyOfficeSettings().annotationNotebook,
        annotationParentPath: normalizeAnnotationParentPath(q("syfe-oo-ann-path").value),
        readOnlyFolders: q("syfe-oo-folders").value,
        readOnlyWhitelist: q("syfe-oo-white").value,
        readOnlyBlacklist: q("syfe-oo-black").value,
        debugLogging: (q("syfe-oo-debug") as HTMLInputElement).checked,
        promptNameOnCreate: (q("syfe-oo-prompt-name") as HTMLInputElement).checked,
        restrictToLocalhost: (q("syfe-oo-restrict-local") as HTMLInputElement).checked,
    });

    root.querySelector("#syfe-oo-test")?.addEventListener("click", async () => {
        const next = read();
        setStatus("测试中…");
        try {
            const url = `${next.serverUrl}/web-apps/apps/api/documents/api.js`;
            const r = await requestText(url, {method: "HEAD", timeoutMs: 8000});
            if (r.status >= 200 && r.status < 400) setStatus(`连接成功（HTTP ${r.status}）`);
            else setStatus(`服务器返回 HTTP ${r.status}，请检查地址`, true);
        } catch (e) {
            setStatus(`连接失败：${(e as Error)?.message || e}`, true);
        }
    });

    const save = async (silent = false): Promise<boolean> => {
        // 保存前再拉一次列表，确保保存时选择的是当前打开/重命名后的笔记本
        await refreshNotebooks();
        const next = read();
        if (next.enabled && !next.serverUrl) {
            setStatus("启用时必须填写 Document Server 地址", true);
            showMessage("启用 OnlyOffice 时必须填写 Document Server 地址", 3000, "error");
            return false;
        }
        try {
            await saveOnlyOfficeSettings(p, next);
            if (!silent) {
                if (next.enabled && !next.jwtSecret) {
                    showMessage("OnlyOffice 设置已保存。JWT 密钥为空：如果 Document Server 启用了 JWT（默认启用），打开文档会提示“文档安全令牌的格式不正确”；请填写与容器 JWT_SECRET 相同的值，或用 JWT_ENABLED=false 启动容器。", 8000, "info");
                } else {
                    showMessage("OnlyOffice 设置已保存；已打开的 Office 页签重开生效", 3500, "info");
                }
            }
            return true;
        } catch (e) {
            setStatus(`保存失败：${(e as Error)?.message || e}`, true);
            showMessage(`OnlyOffice 设置保存失败：${(e as Error)?.message || e}`, 4000, "error");
            return false;
        }
    };

    return {el: root, refreshNotebooks, save};
}

/** 兼容入口：命令/旧按钮仍可打开独立对话框；主设置面板用 createOnlyOfficeSettingsForm 内嵌。 */
export function openOnlyOfficeSettingsDialog(plugin?: Plugin): void {
    let form: OnlyOfficeSettingsForm;
    try {
        form = createOnlyOfficeSettingsForm(plugin);
    } catch (e) {
        showMessage((e as Error)?.message || "OnlyOffice 设置需要插件实例", 3000, "error");
        return;
    }
    const dialog = new Dialog({
        title: "OnlyOffice 设置",
        content: `<div class="b3-dialog__content syfe-oo__host"></div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-oo-dlg-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-oo-dlg-save">保存</button>
            </div>`,
        width: "680px",
    });
    const host = dialog.element.querySelector(".syfe-oo__host") as HTMLElement;
    host.appendChild(form.el);
    const saveBtn = dialog.element.querySelector("#syfe-oo-dlg-save") as HTMLButtonElement;
    saveBtn.addEventListener("click", async () => {
        saveBtn.disabled = true;
        const ok = await form.save();
        saveBtn.disabled = false;
        if (ok) dialog.destroy();
    });
    dialog.element.querySelector("#syfe-oo-dlg-cancel")?.addEventListener("click", () => dialog.destroy());
}
