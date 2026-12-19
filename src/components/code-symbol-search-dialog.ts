// 全库代码符号搜索对话框。
import {Dialog, showMessage} from "siyuan";
import {basename} from "../utils/path";
import {filterCodeSymbols, scanCodeSymbols, type CodeSymbolRef} from "../utils/code-symbols";
import {daemonRpc} from "../utils/daemon-client";
import {saveConfig} from "../utils/config";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openCodeSymbolSearchDialog(plugin: any): Promise<void> {
    let items: CodeSymbolRef[] = [];
    let scanned = false;
    const dialog = new Dialog({
        title: "代码符号搜索",
        content: `<div class="b3-dialog__content syfe-symbols">
            <div class="syfe-symbols__bar">
                <input class="b3-text-field syfe-symbols__query" id="syfe-symbols-query" placeholder="输入函数/类/方法名…" spellcheck="false">
                <button class="b3-button b3-button--outline" id="syfe-symbols-rescan">重新扫描</button>
            </div>
            <div class="syfe-symbols__status syfe-orphan__status" id="syfe-symbols-status">准备扫描…</div>
            <div class="syfe-symbols__list" id="syfe-symbols-list"></div>
        </div>`,
        width: "780px",
        height: "680px",
    });
    const queryEl = dialog.element.querySelector("#syfe-symbols-query") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-symbols-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-symbols-status") as HTMLElement;
    const rescanEl = dialog.element.querySelector("#syfe-symbols-rescan") as HTMLButtonElement;

    const render = () => {
        const rows = filterCodeSymbols(items, queryEl.value, 300);
        if (!rows.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">${scanned ? "没有匹配的符号" : "正在扫描源码文件…"}</div>`;
            return;
        }
        listEl.innerHTML = rows.map((r, idx) => `<button class="syfe-symbols__item" data-idx="${idx}">
            <span class="syfe-symbols__kind">${escapeHTML(r.kind)}</span>
            <span class="syfe-symbols__name">${escapeHTML(r.name)}</span>
            <span class="syfe-symbols__file">${escapeHTML(basename(r.path))}:${r.line}</span>
            <span class="syfe-symbols__path">${escapeHTML(r.path)}</span>
        </button>`).join("");
        // 用当前筛选结果映射,避免 query 变化后 idx 指向旧数组
        (listEl as any)._rows = rows;
    };

    const scan = async (force: boolean) => {
        rescanEl.disabled = true;
        statusEl.textContent = force ? "正在重新扫描全库源码…" : "正在扫描全库源码…";
        try {
            const res = await scanCodeSymbols(force);
            items = res.items;
            scanned = true;
            statusEl.textContent = `扫描 ${res.files} 个源码文件，${items.length} 个符号${res.truncated ? "（达到扫描上限，部分文件未纳入）" : ""}`;
            render();
        } catch (e) {
            statusEl.textContent = `扫描失败：${e instanceof Error ? e.message : String(e)}`;
        } finally {
            rescanEl.disabled = false;
        }
    };

    queryEl.addEventListener("input", render);
    rescanEl.addEventListener("click", () => void scan(true));
    listEl.addEventListener("click", (ev) => {
        const el = (ev.target as HTMLElement).closest(".syfe-symbols__item") as HTMLElement | null;
        if (!el) return;
        const rows = ((listEl as any)._rows || []) as CodeSymbolRef[];
        const item = rows[Number(el.dataset.idx)];
        if (!item) return;
        dialog.destroy();
        try {
            plugin.openFileAtLine(item.path, item.line);
        } catch (e) {
            showMessage(`打开失败：${e instanceof Error ? e.message : e}`, 4000, "error");
        }
    });

    render();
    void scan(false);
    queryEl.focus();
}

/** 清洗导入目录：只允许工作区 data 下相对目录，拒绝绝对路径、.. 与非法字符。非法返回空串。 */
export function sanitizeCodeImportFolder(raw: unknown): string {
    let value = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!value) return "projects";
    const parts = value.split("/").filter(Boolean);
    if (!parts.length) return "projects";
    if (parts.some(p => p === "." || p === ".." || p.trim() !== p || /[<>:"|?*\u0000-\u001f]/.test(p))) return "";
    return parts.join("/");
}

/** 导入本机代码项目到工作区 data 目录（目录联接/符号链接或复制）。 */
export async function openCodeProjectImportDialog(plugin: any): Promise<void> {
    const defaultFolder = sanitizeCodeImportFolder(plugin?.config?.codeImportFolder) || "projects";
    const defaultRespect = plugin?.config?.codeImportRespectGitignore !== false;
    const dialog = new Dialog({
        title: "导入代码项目",
        content: `<div class="b3-dialog__content syfe-code-import">
            <div class="syfe-code-import__field">
                <label for="syfe-code-import-source">项目目录（本机绝对路径）</label>
                <input id="syfe-code-import-source" class="b3-text-field syfe-code-import__input" placeholder="例如 D:\\code\\my-project" spellcheck="false" autocomplete="off">
            </div>
            <div class="syfe-code-import__field">
                <label for="syfe-code-import-folder">导入到工作区 data 目录</label>
                <input id="syfe-code-import-folder" class="b3-text-field syfe-code-import__input" value="${escapeHTML(defaultFolder)}" placeholder="projects" spellcheck="false" autocomplete="off">
            </div>
            <div class="syfe-code-import__field">
                <label for="syfe-code-import-mode">导入方式</label>
                <select id="syfe-code-import-mode" class="b3-select syfe-code-import__input">
                    <option value="link">链接（目录联接 / 符号链接，不占空间，原目录改动实时可见）</option>
                    <option value="copy">复制（拷贝文件进工作区）</option>
                </select>
            </div>
            <label class="syfe-code-import__check">
                <input id="syfe-code-import-gitignore" type="checkbox" ${defaultRespect ? "checked" : ""}>
                <span>复制导入时遵循项目根目录 .gitignore（始终跳过 .git / node_modules 等大目录）</span>
            </label>
            <div class="syfe-code-import__hint">导入后位置：<code>/data/&lt;目录&gt;/&lt;项目名&gt;</code>，可直接用 <code>[[项目名/文件.ts#符号]]</code> 创建链接、嵌入或符号补全。</div>
            <div class="syfe-code-import__status" id="syfe-code-import-status"></div>
            <div class="syfe-code-import__actions">
                <button class="b3-button b3-button--cancel" id="syfe-code-import-cancel">关闭</button>
                <button class="b3-button b3-button--text" id="syfe-code-import-submit">开始导入</button>
            </div>
        </div>`,
        width: "620px",
    });
    const sourceEl = dialog.element.querySelector("#syfe-code-import-source") as HTMLInputElement;
    const folderEl = dialog.element.querySelector("#syfe-code-import-folder") as HTMLInputElement;
    const modeEl = dialog.element.querySelector("#syfe-code-import-mode") as HTMLSelectElement;
    const ignoreEl = dialog.element.querySelector("#syfe-code-import-gitignore") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-code-import-status") as HTMLElement;
    const cancelEl = dialog.element.querySelector("#syfe-code-import-cancel") as HTMLButtonElement;
    const submitEl = dialog.element.querySelector("#syfe-code-import-submit") as HTMLButtonElement;

    const setStatus = (text: string, kind: "info" | "error" | "ok" = "info") => {
        statusEl.className = `syfe-code-import__status is-${kind}`;
        statusEl.textContent = text;
    };
    cancelEl.addEventListener("click", () => dialog.destroy());
    sourceEl.focus();
    const submit = async () => {
        const source = sourceEl.value.trim();
        if (!source) {
            setStatus("请填写本机项目目录的绝对路径", "error");
            sourceEl.focus();
            return;
        }
        if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(source)) {
            setStatus("请填写绝对路径（例如 D:\\code\\my-project 或 /home/me/project）", "error");
            sourceEl.focus();
            return;
        }
        const folder = sanitizeCodeImportFolder(folderEl.value);
        if (!folder) {
            setStatus("导入目录不合法：不允许 ..、绝对路径或 < > : \" | ? * 等字符", "error");
            folderEl.focus();
            return;
        }
        submitEl.disabled = true;
        sourceEl.disabled = true;
        folderEl.disabled = true;
        modeEl.disabled = true;
        setStatus("正在导入项目…", "info");
        try {
            const res = await daemonRpc<any>("/code-link/import", {
                source,
                importFolder: folder,
                mode: modeEl.value === "copy" ? "copy" : "link",
                respectGitignore: ignoreEl.checked,
            }, {timeoutMs: 600000});
            if (plugin) {
                plugin.config = {
                    ...plugin.config,
                    codeImportFolder: folder,
                    codeImportRespectGitignore: ignoreEl.checked,
                };
                try {
                    await saveConfig(plugin, plugin.config);
                } catch {
                    // 配置保存失败不阻断导入结果提示
                }
            }
            const importedPath = String(res?.path || "");
            statusEl.dataset.path = importedPath;
            const modeText = res?.mode === "copy" ? "复制" : "链接";
            setStatus(`导入成功（${modeText}${typeof res?.files === "number" ? `，${res.files} 个文件` : ""}）：${importedPath || folder}`, "ok");
            submitEl.textContent = "再次导入";
            showMessage(`代码项目已导入：${importedPath || folder}`, 4500, "info");
            sourceEl.disabled = false;
            folderEl.disabled = false;
            modeEl.disabled = false;
        } catch (e) {
            setStatus(`导入失败：${e instanceof Error ? e.message : String(e)}`, "error");
        } finally {
            submitEl.disabled = false;
            sourceEl.disabled = false;
            folderEl.disabled = false;
            modeEl.disabled = false;
        }
    };
    submitEl.addEventListener("click", () => void submit());
    sourceEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
}
