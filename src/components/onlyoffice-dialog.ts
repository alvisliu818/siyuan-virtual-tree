// OnlyOffice 设置对话框。
// 独立于 EditorConfig：配置落在插件数据目录 onlyoffice.json，避免普通设置保存时丢字段。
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

export function openOnlyOfficeSettingsDialog(plugin?: Plugin): void {
    const p = plugin || (window as any).syfePlugin;
    if (!p) {
        showMessage("OnlyOffice 设置需要插件实例", 3000, "error");
        return;
    }
    const cfg = getOnlyOfficeSettings();
    const dialog = new Dialog({
        title: "OnlyOffice 设置",
        content: `<div class="b3-dialog__content syfe-oo">
            <div class="syfe-oo__hint">
                <b>OnlyOffice Document Server</b> 需要单独运行（Docker 推荐）：
                <code>docker run -i -t -d -p 8080:80 --restart=always -e JWT_ENABLED=true -e JWT_SECRET=你的密钥 onlyoffice/documentserver</code><br>
                本机/局域网地址填 Document Server 地址；<b>回调主机</b>是容器访问思源所在电脑的地址，Docker Desktop 用 <code>host.docker.internal</code>，Linux 填宿主机局域网 IP。<br>
                <b>JWT 密钥必须与容器启动参数 <code>JWT_SECRET</code> 完全一致</b>；只有容器用 <code>JWT_ENABLED=false</code> 启动时才能留空。密钥不一致会提示“文档安全令牌的格式不正确”。
            </div>
            <label class="syfe-oo__check"><input id="syfe-oo-enabled" type="checkbox" class="b3-switch" ${cfg.enabled ? "checked" : ""}/> 启用 OnlyOffice（docx/xlsx/pptx/pdf 优先用 Document Server 打开）</label>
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
            <label class="syfe-oo__check"><input id="syfe-oo-debug" type="checkbox" class="b3-switch" ${cfg.debugLogging ? "checked" : ""}/> 输出调试日志</label>
            <div class="syfe-oo__actions">
                <button class="b3-button b3-button--outline" id="syfe-oo-test">测试连接</button>
                <button class="b3-button b3-button--text" id="syfe-oo-save">保存</button>
                <span class="syfe-oo__status" id="syfe-oo-status"></span>
            </div>
        </div>`,
        width: "680px",
    });
    const q = (id: string) => dialog.element.querySelector("#" + id) as HTMLInputElement | HTMLTextAreaElement;
    const annNotebook = dialog.element.querySelector("#syfe-oo-ann-nb") as HTMLSelectElement;
    // 笔记本列表要等宿主返回；先占位，加载失败也保留“自动”选项，不阻塞保存。
    void (async () => {
        let list: any[] = [];
        try {
            list = (await lsNotebooks()) || [];
        } catch {
            list = [];
        }
        const open = list.filter((n: any) => n && n.id && !n.closed);
        annNotebook.innerHTML = `<option value="">自动（新建文档目标笔记本 / 第一个可用）</option>` + open
            .map((n: any) => `<option value="${esc(String(n.id))}">${esc(String(n.name || n.id))}</option>`)
            .join("");
        annNotebook.value = open.some((n: any) => String(n.id) === cfg.annotationNotebook) ? cfg.annotationNotebook : "";
    })();
    const status = dialog.element.querySelector("#syfe-oo-status") as HTMLElement;
    const setStatus = (text: string, error = false) => {
        status.textContent = text;
        status.classList.toggle("syfe-oo__status--error", error);
    };
    const read = (): OnlyOfficeSettings => ({
        ...DEFAULT_ONLYOFFICE_SETTINGS,
        enabled: (q("syfe-oo-enabled") as HTMLInputElement).checked,
        serverUrl: normalizeOnlyOfficeServerUrl(q("syfe-oo-server").value),
        jwtSecret: q("syfe-oo-secret").value.trim(),
        localAddress: q("syfe-oo-local").value.trim() || DEFAULT_ONLYOFFICE_SETTINGS.localAddress,
        spellcheck: (q("syfe-oo-spellcheck") as HTMLInputElement).checked,
        comments: (q("syfe-oo-comments") as HTMLInputElement).checked,
        annotationNotebook: annNotebook?.value || "",
        annotationParentPath: normalizeAnnotationParentPath(q("syfe-oo-ann-path").value),
        readOnlyFolders: q("syfe-oo-folders").value,
        readOnlyWhitelist: q("syfe-oo-white").value,
        readOnlyBlacklist: q("syfe-oo-black").value,
        debugLogging: (q("syfe-oo-debug") as HTMLInputElement).checked,
    });
    dialog.element.querySelector("#syfe-oo-test")?.addEventListener("click", async () => {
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
    dialog.element.querySelector("#syfe-oo-save")?.addEventListener("click", async () => {
        const next = read();
        if (next.enabled && !next.serverUrl) {
            setStatus("启用时必须填写 Document Server 地址", true);
            return;
        }
        try {
            await saveOnlyOfficeSettings(p, next);
            if (next.enabled && !next.jwtSecret) {
                showMessage("OnlyOffice 设置已保存。JWT 密钥为空：如果 Document Server 启用了 JWT（默认启用），打开文档会提示“文档安全令牌的格式不正确”；请填写与容器 JWT_SECRET 相同的值，或用 JWT_ENABLED=false 启动容器。", 8000, "info");
            } else {
                showMessage("OnlyOffice 设置已保存；已打开的 Office 页签重开生效", 3500, "info");
            }
            dialog.destroy();
        } catch (e) {
            setStatus(`保存失败：${(e as Error)?.message || e}`, true);
        }
    });
}
