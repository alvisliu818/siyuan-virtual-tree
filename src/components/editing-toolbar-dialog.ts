// Obsidian editing-toolbar 配置管理浮层：工具栏选项、自定义/正则命令增删改排序、JSON 导入导出。
// 与 CM6 格式工具条共用 editing-toolbar.json，保存后通过自定义事件即时刷新已打开的工具条。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {
    cloneEditingToolbarConfig,
    createDefaultToolbarFrontmatterPromptSettings,
    defaultToolbarCommand,
    defaultToolbarPromptTemplates,
    exportEditingToolbarConfig,
    getEditingToolbarConfig,
    importEditingToolbarConfig,
    newToolbarCommandId,
    newToolbarPromptTemplateId,
    saveEditingToolbarConfig,
    type EditingToolbarConfig,
    type ToolbarCustomCommand,
    type ToolbarPromptTemplate,
} from "../utils/editing-toolbar-config";

function esc(s: any): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function commandIcon(cmd: ToolbarCustomCommand): string {
    return (cmd.icon || cmd.name || cmd.id || "?").trim().slice(0, 2);
}

export function openEditingToolbarConfigDialog(plugin: Plugin): Dialog {
    let config = cloneEditingToolbarConfig(getEditingToolbarConfig(plugin));
    let editingId: string | null = null;
    let editingTemplateId: string | null = null;
    let templateDraftId: string | null = null;

    const dialog = new Dialog({
        title: "编辑工具条配置",
        width: "860px",
        content: `<div class="b3-dialog__content syfe-editbar-config">
            <div class="syfe-editbar-config__hint">
                对齐 Obsidian editing-toolbar：自定义命令前缀/后缀、行首与光标偏移、正则替换（条件/忽略大小写/全局/多行）、配置导入导出。
                所有命令保存在插件数据 <code>editing-toolbar.json</code>，修改后立即刷新已打开的 Markdown 工具条。
            </div>
            <div class="syfe-editbar-config__options">
                <label><input type="checkbox" data-opt="enabled"> 启用格式工具条</label>
                <label><input type="checkbox" data-opt="showAi"> 显示 AI 操作</label>
                <label><input type="checkbox" data-opt="enableRewrite"> 启用 AI 改写（续写/润色/精简/扩写/改写/更多/模板）</label>
                <label><input type="checkbox" data-opt="enableInlineCompletion"> 启用 AI 内联补全</label>
                <label><input type="checkbox" data-opt="useCurrentLineForRegex"> 正则无选区时仅作用于当前行（关闭则作用于全文）</label>
            </div>
            <div class="syfe-editbar-config__appearance">
                <div class="syfe-editbar-config__field"><label>工具条位置</label>
                    <select class="b3-select" data-setting="positionStyle">
                        <option value="top">顶部（编辑器上方）</option>
                        <option value="fixed">吸顶固定（滚动时贴在视口顶部）</option>
                        <option value="following">跟随光标（选区附近浮动）</option>
                    </select>
                </div>
                <div class="syfe-editbar-config__field"><label>外观风格</label>
                    <select class="b3-select" data-setting="aestheticStyle">
                        <option value="default">默认</option>
                        <option value="compact">紧凑</option>
                        <option value="glass">玻璃</option>
                    </select>
                </div>
                <div class="syfe-editbar-config__field"><label>图标大小（12–28 px）</label>
                    <input class="b3-text-field" type="number" min="12" max="28" step="1" data-setting="toolbarIconSize">
                </div>
                <div class="syfe-editbar-config__field"><label>背景色（留空跟随主题）</label>
                    <input class="b3-text-field" data-setting="toolbarBackgroundColor" placeholder="如 #ffffff 或 var(--b3-theme-background)">
                </div>
                <div class="syfe-editbar-config__field"><label>图标/文字颜色（留空跟随主题）</label>
                    <input class="b3-text-field" data-setting="toolbarIconColor" placeholder="如 #333333 或 var(--b3-theme-on-surface)">
                </div>
                <div class="syfe-editbar-config__field syfe-editbar-config__field--btn"><label>&nbsp;</label>
                    <button class="b3-button b3-button--outline" data-act="reset-appearance">恢复默认外观</button>
                </div>
            </div>
            <details class="syfe-editbar-config__ai" open>
                <summary>AI 提示词、模板与补全触发</summary>
                <div class="syfe-editbar-config__ai-grid">
                    <div class="syfe-editbar-config__ai-block">
                        <div class="syfe-editbar-config__field"><label>内联补全触发方式</label>
                            <select class="b3-select" data-ai="completionTrigger">
                                <option value="manual">手动（点击 ✨补全）</option>
                                <option value="auto">自动（停止输入后延迟触发，静默生成）</option>
                            </select>
                        </div>
                        <div class="syfe-editbar-config__field"><label>自动补全延迟（100–5000 ms）</label>
                            <input class="b3-text-field" type="number" min="100" max="5000" step="50" data-ai="completionDelay">
                        </div>
                        <div class="syfe-editbar-config__hint">自动补全要求已配置可用的对话模型；触发后按 Tab 接受 Ghost 建议，Esc 取消。</div>
                    </div>
                    <div class="syfe-editbar-config__ai-block">
                        <div class="syfe-editbar-config__field"><label>Frontmatter 生成提示词</label>
                            <select class="b3-select" data-ai="frontmatterMode">
                                <option value="auto">内置自动提示词</option>
                                <option value="custom">自定义提示词</option>
                            </select>
                        </div>
                        <div data-role="frontmatter-custom-fields">
                            <div class="syfe-editbar-config__field"><label>请求属性（每行一条）</label>
                                <textarea class="b3-text-field fn__block" data-ai="frontmatterProperties" rows="3"></textarea>
                            </div>
                            <div class="syfe-editbar-config__field"><label>输出语言</label>
                                <input class="b3-text-field" data-ai="frontmatterLanguage" placeholder="auto / 中文 / English">
                            </div>
                            <div class="syfe-editbar-config__field"><label>自定义提示词（支持 {properties} / {language} / {note}）</label>
                                <textarea class="b3-text-field fn__block" data-ai="frontmatterPrompt" rows="5"></textarea>
                            </div>
                            <button class="b3-button b3-button--outline" data-act="reset-frontmatter">恢复默认 Frontmatter 提示词</button>
                        </div>
                    </div>
                </div>
                <div class="syfe-editbar-config__templates">
                    <div class="syfe-editbar-config__side-head">
                        <b>自定义提示词模板（最多 9 个，在 AI 改写 / 工具条「模板」中一键套用）</b>
                        <span>
                            <button class="b3-button b3-button--outline" data-act="add-template">＋ 新增模板</button>
                            <button class="b3-button b3-button--outline" data-act="reset-templates">恢复默认模板</button>
                        </span>
                    </div>
                    <div class="syfe-editbar-config__tpl-list" data-role="template-list"></div>
                    <div class="syfe-editbar-config__tpl-form" data-role="template-form" style="display:none;">
                        <div class="syfe-editbar-config__field"><label>模板名称</label>
                            <input class="b3-text-field" data-tpl-field="name" maxlength="80" placeholder="如：总结要点">
                        </div>
                        <div class="syfe-editbar-config__field"><label>提示词内容</label>
                            <textarea class="b3-text-field fn__block" data-tpl-field="prompt" rows="5" placeholder="分析 {{file:content}}，重点关注 {{selection}}"></textarea>
                        </div>
                        <div class="syfe-editbar-config__hint">可用变量：{{selection}} {{file:content}} {{file:path}} {{file:name}} {{vault:name}} {{date}} {{time}} {{datetime}}</div>
                        <div class="syfe-editbar-config__io-actions">
                            <button class="b3-button b3-button--text" data-act="save-template">保存模板</button>
                            <button class="b3-button b3-button--cancel" data-act="cancel-template">取消</button>
                            <button class="b3-button b3-button--outline" data-act="delete-template">删除模板</button>
                        </div>
                    </div>
                </div>
            </details>
            <div class="syfe-editbar-config__cols">
                <div class="syfe-editbar-config__side">
                    <div class="syfe-editbar-config__side-head">
                        <b>自定义命令</b>
                        <button class="b3-button b3-button--outline" data-act="add">＋ 新增</button>
                    </div>
                    <div class="syfe-editbar-config__list" data-role="list"></div>
                </div>
                <div class="syfe-editbar-config__form" data-role="form">
                    <div class="syfe-editbar-config__empty">选择左侧命令编辑，或点击「新增」创建自定义命令。</div>
                </div>
            </div>
            <details class="syfe-editbar-config__io">
                <summary>导入 / 导出配置 JSON</summary>
                <textarea class="b3-text-field fn__block syfe-editbar-config__textarea" data-role="io" rows="7" placeholder="导出的配置会显示在这里；也可以粘贴 JSON 后导入"></textarea>
                <div class="syfe-editbar-config__io-actions">
                    <button class="b3-button b3-button--outline" data-act="export">导出到文本框</button>
                    <button class="b3-button b3-button--outline" data-act="copy">复制 JSON</button>
                    <button class="b3-button b3-button--outline" data-act="download">下载 JSON</button>
                    <select class="b3-select" data-role="import-mode">
                        <option value="update">更新导入（按 id 合并）</option>
                        <option value="overwrite">覆盖导入（替换全部配置）</option>
                    </select>
                    <button class="b3-button b3-button--text" data-act="import">导入配置</button>
                </div>
            </details>
        </div>`,
    });

    const root = dialog.element;
    const listEl = root.querySelector('[data-role="list"]') as HTMLElement;
    const formEl = root.querySelector('[data-role="form"]') as HTMLElement;
    const ioEl = root.querySelector('[data-role="io"]') as HTMLTextAreaElement;
    const templateListEl = root.querySelector('[data-role="template-list"]') as HTMLElement;
    const templateFormEl = root.querySelector('[data-role="template-form"]') as HTMLElement;
    const aiEl = (name: string) => root.querySelector(`[data-ai="${name}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    const tplEl = (name: string) => root.querySelector(`[data-tpl-field="${name}"]`) as HTMLInputElement | HTMLTextAreaElement | null;

    const settingEl = (name: string) => root.querySelector(`[data-setting="${name}"]`) as HTMLInputElement | HTMLSelectElement | null;
    const syncOptions = () => {
        (root.querySelector('[data-opt="enabled"]') as HTMLInputElement).checked = config.enabled;
        (root.querySelector('[data-opt="showAi"]') as HTMLInputElement).checked = config.showAi;
        (root.querySelector('[data-opt="enableRewrite"]') as HTMLInputElement).checked = config.enableRewrite;
        (root.querySelector('[data-opt="enableInlineCompletion"]') as HTMLInputElement).checked = config.enableInlineCompletion;
        (root.querySelector('[data-opt="useCurrentLineForRegex"]') as HTMLInputElement).checked = config.useCurrentLineForRegex;
        const position = settingEl("positionStyle");
        if (position) position.value = config.positionStyle;
        const aesthetic = settingEl("aestheticStyle");
        if (aesthetic) aesthetic.value = config.aestheticStyle;
        const size = settingEl("toolbarIconSize");
        if (size) size.value = String(config.toolbarIconSize);
        const bg = settingEl("toolbarBackgroundColor");
        if (bg) bg.value = config.toolbarBackgroundColor;
        const fg = settingEl("toolbarIconColor");
        if (fg) fg.value = config.toolbarIconColor;
        const trigger = aiEl("completionTrigger") as HTMLSelectElement | null;
        if (trigger) trigger.value = config.completionTrigger;
        const delay = aiEl("completionDelay") as HTMLInputElement | null;
        if (delay) delay.value = String(config.completionDelay);
        const fmMode = aiEl("frontmatterMode") as HTMLSelectElement | null;
        if (fmMode) fmMode.value = config.frontmatterPrompt.mode;
        const fmProps = aiEl("frontmatterProperties") as HTMLTextAreaElement | null;
        if (fmProps) fmProps.value = config.frontmatterPrompt.properties;
        const fmLang = aiEl("frontmatterLanguage") as HTMLInputElement | null;
        if (fmLang) fmLang.value = config.frontmatterPrompt.language;
        const fmPrompt = aiEl("frontmatterPrompt") as HTMLTextAreaElement | null;
        if (fmPrompt) fmPrompt.value = config.frontmatterPrompt.prompt;
        updateFrontmatterVisibility();
        renderTemplateList();
        if (editingTemplateId) {
            const tpl = config.customPromptTemplates.find(t => t.id === editingTemplateId);
            if (tpl) renderTemplateForm(tpl); else closeTemplateForm();
        }
    };

    let persistChain: Promise<void> = Promise.resolve();
    const persist = (message?: string): Promise<void> => {
        const run = async () => {
            try {
                await saveEditingToolbarConfig(plugin as any, cloneEditingToolbarConfig(config));
                if (message) showMessage(message, 2200, "info");
            } catch (e: any) {
                showMessage(`保存失败：${e?.message || e}`, 4000, "error");
            }
        };
        persistChain = persistChain.then(run, run);
        return persistChain;
    };

    function updateFrontmatterVisibility() {
        const mode = config.frontmatterPrompt.mode === "custom" ? "custom" : "auto";
        const box = root.querySelector('[data-role="frontmatter-custom-fields"]') as HTMLElement | null;
        if (box) box.style.display = mode === "custom" ? "" : "none";
    }

    function closeTemplateForm() {
        editingTemplateId = null;
        templateDraftId = null;
        templateFormEl.style.display = "none";
        templateFormEl.innerHTML = "";
        renderTemplateList();
    }

    function renderTemplateList() {
        const templates = Array.isArray(config.customPromptTemplates) ? config.customPromptTemplates : [];
        const addBtn = root.querySelector('[data-act="add-template"]') as HTMLButtonElement | null;
        if (addBtn) addBtn.disabled = templates.length >= 9;
        if (!templates.length) {
            templateListEl.innerHTML = `<div class="syfe-editbar-config__empty">还没有提示词模板。点击「＋ 新增模板」创建，或「恢复默认模板」载入 7 个内置模板。</div>`;
            return;
        }
        templateListEl.innerHTML = templates.map((tpl, idx) => `
            <div class="syfe-editbar-config__item${tpl.id === editingTemplateId ? " is-active" : ""}" data-template-id="${esc(tpl.id)}">
                <span class="syfe-editbar-config__item-icon">${idx + 1}</span>
                <span class="syfe-editbar-config__item-main">
                    <b>${esc(tpl.name)}</b>
                    <small>${esc(tpl.prompt.replace(/\s+/g, " ").slice(0, 100))}${tpl.prompt.length > 100 ? "…" : ""}</small>
                </span>
                <span class="syfe-editbar-config__item-actions">
                    <button class="b3-button b3-button--outline" data-act="edit-template">编辑</button>
                    <button class="b3-button b3-button--outline" data-act="delete-template-row">删除</button>
                </span>
            </div>
        `).join("");
        templateListEl.querySelectorAll<HTMLElement>(".syfe-editbar-config__item").forEach(row => {
            const id = row.dataset.templateId || "";
            row.addEventListener("click", (ev) => {
                const act = (ev.target as HTMLElement).closest("[data-act]")?.getAttribute("data-act");
                if (act === "delete-template-row") {
                    config.customPromptTemplates = config.customPromptTemplates.filter(t => t.id !== id);
                    if (editingTemplateId === id) closeTemplateForm();
                    void persist("已删除提示词模板").then(() => {
                        renderTemplateList();
                        renderTemplateFormPlaceholder();
                    });
                    return;
                }
                const tpl = config.customPromptTemplates.find(t => t.id === id);
                if (tpl) {
                    editingTemplateId = tpl.id;
                    renderTemplateList();
                    renderTemplateForm(tpl);
                }
            });
        });
    }

    function renderTemplateFormPlaceholder() {
        if (!editingTemplateId) {
            templateFormEl.style.display = "none";
            templateFormEl.innerHTML = "";
        }
    }

    function renderTemplateForm(tpl: ToolbarPromptTemplate) {
        editingTemplateId = tpl.id;
        templateFormEl.style.display = "";
        templateFormEl.innerHTML = `
            <div class="syfe-editbar-config__field"><label>模板名称</label>
                <input class="b3-text-field" data-tpl-field="name" maxlength="80" value="${esc(tpl.name)}" placeholder="如：总结要点">
            </div>
            <div class="syfe-editbar-config__field"><label>提示词内容</label>
                <textarea class="b3-text-field fn__block" data-tpl-field="prompt" rows="5" placeholder="分析 {{file:content}}，重点关注 {{selection}}">${esc(tpl.prompt)}</textarea>
            </div>
            <div class="syfe-editbar-config__hint">可用变量：{{selection}} {{file:content}} {{file:path}} {{file:name}} {{vault:name}} {{date}} {{time}} {{datetime}}</div>
            <div class="syfe-editbar-config__io-actions">
                <button class="b3-button b3-button--text" data-act="save-template">保存模板</button>
                <button class="b3-button b3-button--cancel" data-act="cancel-template">取消</button>
                <button class="b3-button b3-button--outline" data-act="delete-template">删除模板</button>
            </div>
        `;
        templateFormEl.querySelector('[data-act="cancel-template"]')?.addEventListener("click", closeTemplateForm);
        templateFormEl.querySelector('[data-act="delete-template"]')?.addEventListener("click", () => {
            if (!editingTemplateId) return;
            config.customPromptTemplates = config.customPromptTemplates.filter(t => t.id !== editingTemplateId);
            closeTemplateForm();
            void persist("已删除提示词模板").then(renderTemplateList);
        });
        templateFormEl.querySelector('[data-act="save-template"]')?.addEventListener("click", () => {
            const name = String((tplEl("name") as HTMLInputElement | null)?.value ?? "").trim();
            const prompt = String((tplEl("prompt") as HTMLTextAreaElement | null)?.value ?? "").trim();
            if (!name) {
                showMessage("请填写模板名称", 2500, "error");
                return;
            }
            if (!prompt) {
                showMessage("请填写提示词内容", 2500, "error");
                return;
            }
            const next: ToolbarPromptTemplate = {id: editingTemplateId || templateDraftId || newToolbarPromptTemplateId(), name: name.slice(0, 80), prompt};
            const idx = config.customPromptTemplates.findIndex(t => t.id === next.id);
            if (idx >= 0) {
                const current = config.customPromptTemplates[idx];
                config.customPromptTemplates[idx] = {...current, name: next.name, prompt: next.prompt};
            } else {
                if (config.customPromptTemplates.length >= 9) {
                    showMessage("提示词模板最多 9 个，请先删除不用的模板", 3000, "error");
                    return;
                }
                config.customPromptTemplates.push(next);
            }
            editingTemplateId = next.id;
            templateDraftId = null;
            void persist("提示词模板已保存").then(() => {
                renderTemplateList();
                const saved = config.customPromptTemplates.find(t => t.id === next.id);
                if (saved) renderTemplateForm(saved);
            });
        });
    }

    const moveCommand = (id: string, delta: number) => {
        const idx = config.customCommands.findIndex(c => c.id === id);
        if (idx < 0) return;
        const next = idx + delta;
        if (next < 0 || next >= config.customCommands.length) return;
        const arr = config.customCommands.slice();
        const [item] = arr.splice(idx, 1);
        arr.splice(next, 0, item);
        config.customCommands = arr;
        void persist().then(renderList);
    };

    const deleteCommand = (id: string) => {
        config.customCommands = config.customCommands.filter(c => c.id !== id);
        if (editingId === id) {
            editingId = null;
            renderForm(null);
        }
        void persist("已删除命令").then(renderList);
    };

    const openEditor = (id: string | null) => {
        editingId = id;
        const cmd = id ? config.customCommands.find(c => c.id === id) || null : null;
        renderForm(cmd);
        renderList();
    };

    function renderList() {
        if (!config.customCommands.length) {
            listEl.innerHTML = `<div class="syfe-editbar-config__empty">还没有自定义命令。点击「＋ 新增」添加前缀/后缀命令或正则替换命令。</div>`;
            return;
        }
        listEl.innerHTML = config.customCommands.map((cmd, idx) => `
            <div class="syfe-editbar-config__item${cmd.id === editingId ? " is-active" : ""}" data-id="${esc(cmd.id)}">
                <span class="syfe-editbar-config__item-icon">${esc(commandIcon(cmd))}</span>
                <span class="syfe-editbar-config__item-main">
                    <b>${esc(cmd.name)}</b>
                    <small>${cmd.useRegex ? `正则：${esc(cmd.regexPattern || "（空）")}` : `前缀 ${esc(cmd.prefix || "∅")} / 后缀 ${esc(cmd.suffix || "∅")}`}</small>
                </span>
                <span class="syfe-editbar-config__item-actions">
                    <button class="b3-button b3-button--outline" data-act="up" title="上移" ${idx === 0 ? "disabled" : ""}>↑</button>
                    <button class="b3-button b3-button--outline" data-act="down" title="下移" ${idx === config.customCommands.length - 1 ? "disabled" : ""}>↓</button>
                    <button class="b3-button b3-button--outline" data-act="edit">编辑</button>
                    <button class="b3-button b3-button--outline" data-act="del">删除</button>
                </span>
            </div>
        `).join("");
        listEl.querySelectorAll<HTMLElement>(".syfe-editbar-config__item").forEach(row => {
            const id = row.dataset.id || "";
            row.addEventListener("click", (ev) => {
                const target = ev.target as HTMLElement;
                const act = target.closest("[data-act]")?.getAttribute("data-act");
                if (act === "up") return moveCommand(id, -1);
                if (act === "down") return moveCommand(id, 1);
                if (act === "del") return deleteCommand(id);
                openEditor(id);
            });
        });
    }

    function renderForm(cmd: ToolbarCustomCommand | null) {
        if (!cmd) {
            formEl.innerHTML = `<div class="syfe-editbar-config__empty">选择左侧命令编辑，或点击「新增」创建自定义命令。</div>`;
            return;
        }
        const isRegex = cmd.useRegex;
        formEl.innerHTML = `
            <div class="syfe-editbar-config__form-title">${editingId ? "编辑命令" : "新增命令"}</div>
            <div class="syfe-editbar-config__field"><label>命令 ID</label><input class="b3-text-field" data-field="id" value="${esc(cmd.id)}" ${editingId ? "readonly" : ""} placeholder="my-command"></div>
            <div class="syfe-editbar-config__row">
                <div class="syfe-editbar-config__field"><label>名称</label><input class="b3-text-field" data-field="name" value="${esc(cmd.name)}" placeholder="显示在按钮提示里"></div>
                <div class="syfe-editbar-config__field"><label>图标 / 按钮文字</label><input class="b3-text-field" data-field="icon" value="${esc(cmd.icon)}" placeholder="如 ✦ / H / 高亮"></div>
            </div>
            <div class="syfe-editbar-config__field"><label>命令类型</label>
                <select class="b3-select" data-field="kind">
                    <option value="insert"${!isRegex ? " selected" : ""}>前缀 / 后缀插入（可切换撤销包装）</option>
                    <option value="regex"${isRegex ? " selected" : ""}>正则替换</option>
                </select>
            </div>
            <div class="syfe-editbar-config__pane" data-pane="insert"${isRegex ? ' style="display:none"' : ""}>
                <div class="syfe-editbar-config__row">
                    <div class="syfe-editbar-config__field"><label>前缀</label><input class="b3-text-field" data-field="prefix" value="${esc(cmd.prefix)}" placeholder="如 ** 或 &lt;mark&gt;"></div>
                    <div class="syfe-editbar-config__field"><label>后缀</label><input class="b3-text-field" data-field="suffix" value="${esc(cmd.suffix)}" placeholder="如 ** 或 &lt;/mark&gt;"></div>
                </div>
                <div class="syfe-editbar-config__row">
                    <div class="syfe-editbar-config__field"><label>光标行偏移 line</label><input class="b3-text-field" type="number" data-field="line" value="${cmd.line}"></div>
                    <div class="syfe-editbar-config__field"><label>光标字符偏移 char（0 = 选中包装内容）</label><input class="b3-text-field" type="number" data-field="char" value="${cmd.char}"></div>
                </div>
                <label class="syfe-editbar-config__check"><input type="checkbox" data-field="islinehead"${cmd.islinehead ? " checked" : ""}> 行首格式（光标不在行首时先换行）</label>
                <div class="syfe-editbar-config__tip">前缀/后缀支持输入 \\n、\\t 转义；选中文本再次执行相同命令且已有相同前后缀时会撤销包装。</div>
            </div>
            <div class="syfe-editbar-config__pane" data-pane="regex"${!isRegex ? ' style="display:none"' : ""}>
                <div class="syfe-editbar-config__field"><label>正则表达式</label><input class="b3-text-field" data-field="regexPattern" value="${esc(cmd.regexPattern)}" placeholder="如 ^\\s*(TODO)\\s*"></div>
                <div class="syfe-editbar-config__field"><label>替换文本（支持 $1/$&amp; 等捕获引用）</label><textarea class="b3-text-field fn__block" data-field="regexReplacement" rows="3">${esc(cmd.regexReplacement)}</textarea></div>
                <div class="syfe-editbar-config__checks">
                    <label><input type="checkbox" data-field="regexGlobal"${cmd.regexGlobal !== false ? " checked" : ""}> 全局 g</label>
                    <label><input type="checkbox" data-field="regexCaseInsensitive"${cmd.regexCaseInsensitive ? " checked" : ""}> 忽略大小写 i</label>
                    <label><input type="checkbox" data-field="regexMultiline"${cmd.regexMultiline ? " checked" : ""}> 多行 m</label>
                    <label><input type="checkbox" data-field="useCondition"${cmd.useCondition ? " checked" : ""}> 启用条件匹配</label>
                </div>
                <div class="syfe-editbar-config__field" data-cond-field${cmd.useCondition ? "" : ' style="display:none"'}><label>条件正则（选中/作用文本需匹配才执行）</label><input class="b3-text-field" data-field="conditionPattern" value="${esc(cmd.conditionPattern)}"></div>
                <div class="syfe-editbar-config__tip">有选区时作用于选区；无选区时由上方全局选项决定作用于当前行或全文。</div>
            </div>
            <div class="syfe-editbar-config__form-actions">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button b3-button--text" data-act="save">保存命令</button>
            </div>
        `;
        const getField = (name: string) => formEl.querySelector(`[data-field="${name}"]`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement | null;
        const kindEl = getField("kind") as HTMLSelectElement;
        kindEl?.addEventListener("change", () => {
            const regex = kindEl.value === "regex";
            (formEl.querySelector('[data-pane="insert"]') as HTMLElement).style.display = regex ? "none" : "";
            (formEl.querySelector('[data-pane="regex"]') as HTMLElement).style.display = regex ? "" : "none";
        });
        const condEl = getField("useCondition") as HTMLInputElement;
        condEl?.addEventListener("change", () => {
            const field = formEl.querySelector("[data-cond-field]") as HTMLElement;
            if (field) field.style.display = condEl.checked ? "" : "none";
        });
        formEl.querySelector('[data-act="cancel"]')?.addEventListener("click", () => {
            editingId = null;
            renderForm(null);
            renderList();
        });
        formEl.querySelector('[data-act="save"]')?.addEventListener("click", () => {
            const val = (name: string) => String((getField(name) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? "");
            const checked = (name: string) => !!(getField(name) as HTMLInputElement | null)?.checked;
            const kind = val("kind") as "insert" | "regex";
            const id = editingId || (val("id").trim().replace(/\s+/g, "-") || newToolbarCommandId());
            const next: ToolbarCustomCommand = {
                id,
                name: val("name").trim() || id,
                icon: val("icon").trim(),
                prefix: val("prefix"),
                suffix: val("suffix"),
                line: Number(val("line")) || 0,
                char: Number(val("char")) || 0,
                islinehead: checked("islinehead"),
                useRegex: kind === "regex",
                regexPattern: val("regexPattern"),
                regexReplacement: val("regexReplacement"),
                regexCaseInsensitive: checked("regexCaseInsensitive"),
                regexGlobal: checked("regexGlobal"),
                regexMultiline: checked("regexMultiline"),
                useCondition: checked("useCondition"),
                conditionPattern: val("conditionPattern"),
            };
            if (next.useRegex) {
                if (!next.regexPattern.trim()) {
                    showMessage("请填写正则表达式", 3000, "error");
                    return;
                }
                try {
                    let flags = next.regexGlobal ? "g" : "";
                    if (next.regexCaseInsensitive) flags += "i";
                    if (next.regexMultiline) flags += "m";
                    new RegExp(next.regexPattern, flags);
                    if (next.useCondition && next.conditionPattern) new RegExp(next.conditionPattern);
                } catch (e: any) {
                    showMessage(`正则表达式无效：${e?.message || e}`, 4000, "error");
                    return;
                }
            } else if (!next.prefix && !next.suffix) {
                showMessage("前缀和后缀不能同时为空", 3000, "error");
                return;
            }
            const idx = config.customCommands.findIndex(c => c.id === id);
            if (idx >= 0) config.customCommands[idx] = next;
            else config.customCommands.push(next);
            editingId = id;
            void persist("已保存命令").then(() => {
                renderList();
                renderForm(next);
            });
        });
    }

    // 全局选项
    root.querySelectorAll<HTMLInputElement>("[data-opt]").forEach(input => {
        input.addEventListener("change", () => {
            const key = input.getAttribute("data-opt") as keyof EditingToolbarConfig;
            if (key === "enabled" || key === "showAi" || key === "useCurrentLineForRegex" || key === "enableRewrite" || key === "enableInlineCompletion") {
                (config as any)[key] = input.checked;
                void persist("设置已保存");
            }
        });
    });

    // AI 补全 / Frontmatter 提示词设置
    root.querySelectorAll<HTMLElement>("[data-ai]").forEach(input => {
        input.addEventListener("change", () => {
            const key = input.getAttribute("data-ai") || "";
            const value = (input as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value;
            if (key === "completionTrigger") {
                config.completionTrigger = value === "auto" ? "auto" : "manual";
            } else if (key === "completionDelay") {
                config.completionDelay = Math.max(100, Math.min(5000, Math.round(Number(value) || 500)));
                (input as HTMLInputElement).value = String(config.completionDelay);
            } else if (key === "frontmatterMode") {
                config.frontmatterPrompt.mode = value === "custom" ? "custom" : "auto";
                updateFrontmatterVisibility();
            } else if (key === "frontmatterProperties") {
                config.frontmatterPrompt.properties = value;
            } else if (key === "frontmatterLanguage") {
                config.frontmatterPrompt.language = value.trim() || "auto";
            } else if (key === "frontmatterPrompt") {
                config.frontmatterPrompt.prompt = value;
            } else {
                return;
            }
            void persist();
        });
    });
    root.querySelector('[data-act="reset-frontmatter"]')?.addEventListener("click", () => {
        config.frontmatterPrompt = createDefaultToolbarFrontmatterPromptSettings();
        void persist("已恢复默认 Frontmatter 提示词").then(() => syncOptions());
    });
    root.querySelector('[data-act="add-template"]')?.addEventListener("click", () => {
        if (config.customPromptTemplates.length >= 9) {
            showMessage("提示词模板最多 9 个，请先删除不用的模板", 3000, "info");
            return;
        }
        editingTemplateId = null;
        templateDraftId = newToolbarPromptTemplateId();
        renderTemplateList();
        renderTemplateForm({id: templateDraftId, name: "", prompt: ""});
        (tplEl("name") as HTMLInputElement | null)?.focus();
    });
    root.querySelector('[data-act="reset-templates"]')?.addEventListener("click", () => {
        if (!window.confirm("恢复 7 个默认提示词模板？当前自定义模板将被覆盖。")) return;
        config.customPromptTemplates = defaultToolbarPromptTemplates();
        closeTemplateForm();
        void persist("已恢复默认提示词模板").then(renderTemplateList);
    });

    // 位置 / 外观选项
    root.querySelectorAll<HTMLElement>("[data-setting]").forEach(input => {
        input.addEventListener("change", () => {
            const key = input.getAttribute("data-setting") || "";
            const value = (input as HTMLInputElement).value;
            if (key === "positionStyle") config.positionStyle = value === "following" || value === "fixed" ? value : "top";
            else if (key === "aestheticStyle") config.aestheticStyle = value === "compact" || value === "glass" ? value : "default";
            else if (key === "toolbarIconSize") config.toolbarIconSize = Math.max(12, Math.min(28, Math.round(Number(value) || 18)));
            else if (key === "toolbarBackgroundColor" || key === "toolbarIconColor") {
                (config as any)[key] = value;
            }
            void persist("外观设置已保存").then(() => syncOptions());
        });
    });
    root.querySelector('[data-act="reset-appearance"]')?.addEventListener("click", () => {
        config.positionStyle = "top";
        config.aestheticStyle = "default";
        config.toolbarIconSize = 18;
        config.toolbarBackgroundColor = "";
        config.toolbarIconColor = "";
        void persist("已恢复默认外观").then(() => syncOptions());
    });

    root.querySelector('[data-act="add"]')?.addEventListener("click", () => {
        const cmd = defaultToolbarCommand();
        editingId = null;
        renderForm(cmd);
    });

    const getIoMode = () => (root.querySelector('[data-role="import-mode"]') as HTMLSelectElement).value as "update" | "overwrite";

    root.querySelector('[data-act="export"]')?.addEventListener("click", () => {
        ioEl.value = exportEditingToolbarConfig(config);
        showMessage("已导出到文本框", 2000, "info");
    });
    root.querySelector('[data-act="copy"]')?.addEventListener("click", async () => {
        if (!ioEl.value.trim()) ioEl.value = exportEditingToolbarConfig(config);
        try {
            await navigator.clipboard.writeText(ioEl.value);
            showMessage("配置已复制到剪贴板", 2200, "info");
        } catch {
            ioEl.select();
            document.execCommand("copy");
            showMessage("已尝试复制配置", 2200, "info");
        }
    });
    root.querySelector('[data-act="download"]')?.addEventListener("click", () => {
        if (!ioEl.value.trim()) ioEl.value = exportEditingToolbarConfig(config);
        const blob = new Blob([ioEl.value], {type: "application/json;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "editing-toolbar-config.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    root.querySelector('[data-act="import"]')?.addEventListener("click", async () => {
        try {
            config = importEditingToolbarConfig(config, ioEl.value, getIoMode());
            editingId = null;
            editingTemplateId = null;
            templateDraftId = null;
            await persist("配置已导入");
            closeTemplateForm();
            syncOptions();
            renderList();
            renderForm(null);
        } catch (e: any) {
            showMessage(`导入失败：${e?.message || e}`, 5000, "error");
        }
    });

    syncOptions();
    renderList();
    renderForm(null);
    markDialogHost(dialog, "editingToolbarConfig", "编辑工具条配置");
    decorateDialogHost(plugin, dialog, {title: "编辑工具条配置", factoryId: "editingToolbarConfig"});
    return dialog;
}