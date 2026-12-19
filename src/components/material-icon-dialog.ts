// Material 文件图标设置对话框（Obsidian material-icon-theme 按功能合入）。
// 支持应用范围开关、自定义扩展名规则、图标选择器与一键启用内置主题。
import {Dialog, showMessage} from "siyuan";
import {
    BUILTIN_MATERIAL_ICON_THEME_ID,
    activateIconThemeByPreference,
    getActiveIconThemeId,
    getMaterialIconKeys,
    getMaterialIconPreview,
    getMaterialIconSettings,
    saveMaterialIconSettings,
} from "../extensions/icon-theme-loader";
import type {MaterialIconRule, MaterialIconSettings} from "../extensions/icon-theme-loader";
import {saveConfig} from "../utils/config";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function normalizeExtension(raw: string): string {
    return String(raw || "").trim().replace(/^\.+/, "").toLowerCase();
}

export function openMaterialIconDialog(plugin: any): void {
    let settings: MaterialIconSettings = getMaterialIconSettings();
    let editingIndex: number | null = null;
    let draftExtension = "";
    let draftIconKey = "";
    let draftQuery = "";
    const allKeys = getMaterialIconKeys();

    const dialog = new Dialog({
        title: "Material 文件图标（内置图标集）",
        width: "760px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-mfi">
            <div class="syfe-mfi__hero">
                <div>
                    <strong>Material Icon Theme（内置）</strong>
                    <div class="syfe-mfi__sub">${allKeys.length} 个图标 · 跟随思源明暗主题切换配色</div>
                </div>
                <div class="syfe-mfi__hero-right">
                    <span class="syfe-mfi__status" data-role="status"></span>
                    <button class="b3-button b3-button--outline" data-act="use-theme">启用内置主题</button>
                </div>
            </div>

            <div class="syfe-mfi__section">
                <div class="syfe-mfi__section-title">应用范围</div>
                <div class="syfe-mfi__checks">
                    <label><input type="checkbox" data-set="applyToFiles" /> 文件树 / 列表中的文件图标</label>
                    <label><input type="checkbox" data-set="applyToFolders" /> 文件夹图标（含展开态）</label>
                    <label><input type="checkbox" data-set="applyToTabs" /> 编辑器标签页头图标</label>
                </div>
            </div>

            <div class="syfe-mfi__section">
                <div class="syfe-mfi__section-title">自定义规则</div>
                <label class="syfe-mfi__check-line"><input type="checkbox" data-set="enableCustomRules" /> 启用自定义规则（优先级最高，支持 d.ts 这类复合扩展名）</label>
                <div data-role="rules-area" hidden>
                    <div class="syfe-mfi__rules" data-role="rules"></div>
                    <div class="syfe-mfi__rules-foot">
                        <button class="b3-button b3-button--outline" data-act="add-rule">＋ 添加规则</button>
                        <span class="syfe-mfi__tip">例如扩展名 vue 映射到图标 vue，扩展名 d.ts 映射到 typescript</span>
                    </div>
                </div>
                <div class="syfe-mfi__editor" data-role="editor" hidden>
                    <div class="syfe-mfi__editor-head">
                        <label>扩展名 <input class="b3-text-field" data-role="rule-ext" placeholder="如 vue 或 d.ts" /></label>
                        <div class="syfe-mfi__picked">
                            <span>已选图标：</span>
                            <span class="syfe-mfi__picked-icon" data-role="rule-preview"></span>
                            <span data-role="rule-key">未选择</span>
                        </div>
                    </div>
                    <input class="b3-text-field syfe-mfi__search" data-role="rule-search" placeholder="搜索图标名称，例如 typescript / folder-src / markdown…" />
                    <div class="syfe-mfi__picker-meta" data-role="picker-meta"></div>
                    <div class="syfe-mfi__picker" data-role="picker"></div>
                    <div class="syfe-mfi__editor-actions">
                        <button class="b3-button b3-button--text" data-act="rule-cancel">取消</button>
                        <button class="b3-button b3-button--outline" data-act="rule-save">保存规则</button>
                    </div>
                </div>
            </div>

            <div class="syfe-mfi__hint">设置保存在插件存储 material-icon-theme.json，修改后立即刷新文件树、列表与页签图标。也可在「设置 → 外观 → 图标主题」中选择「Material Icon Theme（内置）」，或设为自动（无扩展主题时自动使用内置）。</div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const useThemeBtn = q<HTMLButtonElement>('[data-act="use-theme"]');
    const rulesAreaEl = q<HTMLElement>('[data-role="rules-area"]');
    const rulesEl = q<HTMLElement>('[data-role="rules"]');
    const editorEl = q<HTMLElement>('[data-role="editor"]');
    const ruleExtInput = q<HTMLInputElement>('[data-role="rule-ext"]');
    const ruleSearchInput = q<HTMLInputElement>('[data-role="rule-search"]');
    const rulePreviewEl = q<HTMLElement>('[data-role="rule-preview"]');
    const ruleKeyEl = q<HTMLElement>('[data-role="rule-key"]');
    const pickerMetaEl = q<HTMLElement>('[data-role="picker-meta"]');
    const pickerEl = q<HTMLElement>('[data-role="picker"]');

    const refreshStatus = () => {
        const active = getActiveIconThemeId();
        const isBuiltin = active === BUILTIN_MATERIAL_ICON_THEME_ID;
        statusEl.textContent = isBuiltin
            ? "正在使用内置 Material 图标"
            : active === "__none__" || !active
                ? "当前使用思源内置图标"
                : "当前使用其他图标主题";
        statusEl.classList.toggle("is-active", isBuiltin);
        useThemeBtn.style.display = isBuiltin ? "none" : "";
    };

    const refreshToggles = () => {
        const map: Record<string, HTMLInputElement | null> = {
            applyToFiles: root.querySelector<HTMLInputElement>('[data-set="applyToFiles"]'),
            applyToFolders: root.querySelector<HTMLInputElement>('[data-set="applyToFolders"]'),
            applyToTabs: root.querySelector<HTMLInputElement>('[data-set="applyToTabs"]'),
            enableCustomRules: root.querySelector<HTMLInputElement>('[data-set="enableCustomRules"]'),
        };
        if (map.applyToFiles) map.applyToFiles.checked = settings.applyToFiles;
        if (map.applyToFolders) map.applyToFolders.checked = settings.applyToFolders;
        if (map.applyToTabs) map.applyToTabs.checked = settings.applyToTabs;
        if (map.enableCustomRules) map.enableCustomRules.checked = settings.enableCustomRules;
        rulesAreaEl.hidden = !settings.enableCustomRules;
    };

    const renderRules = () => {
        if (settings.customRules.length === 0) {
            rulesEl.innerHTML = `<div class="syfe-mfi__empty">还没有自定义规则</div>`;
            return;
        }
        rulesEl.innerHTML = settings.customRules.map((rule, i) => {
            const preview = getMaterialIconPreview(rule.iconKey);
            return `<div class="syfe-mfi__rule" data-index="${i}">
                <span class="syfe-mfi__rule-icon">${preview ? `<img src="${preview}" alt="" />` : ""}</span>
                <span class="syfe-mfi__rule-ext">.${esc(rule.extension)}</span>
                <span class="syfe-mfi__rule-key">${esc(rule.iconKey)}</span>
                <button class="b3-button b3-button--text" data-act="edit-rule" data-index="${i}">编辑</button>
                <button class="b3-button b3-button--text" data-act="delete-rule" data-index="${i}">删除</button>
            </div>`;
        }).join("");
    };

    const refreshPicked = () => {
        if (draftIconKey) {
            const preview = getMaterialIconPreview(draftIconKey);
            rulePreviewEl.innerHTML = preview ? `<img src="${preview}" alt="" />` : "";
            ruleKeyEl.textContent = draftIconKey;
        } else {
            rulePreviewEl.innerHTML = "";
            ruleKeyEl.textContent = "未选择";
        }
    };

    const renderPicker = () => {
        const query = draftQuery.trim().toLowerCase();
        const filtered = query ? allKeys.filter(k => k.toLowerCase().includes(query)) : allKeys;
        const limit = 160;
        const shown = filtered.slice(0, limit);
        pickerMetaEl.textContent = filtered.length > limit
            ? `匹配 ${filtered.length} 个图标，先显示前 ${limit} 个，请输入关键词缩小范围`
            : `共 ${filtered.length} 个图标`;
        pickerEl.innerHTML = shown.map(key => {
            const preview = getMaterialIconPreview(key);
            const active = key === draftIconKey ? " is-selected" : "";
            return `<button class="syfe-mfi__pick${active}" data-icon="${esc(key)}" title="${esc(key)}">
                ${preview ? `<img src="${preview}" alt="" loading="lazy" />` : ""}
                <span>${esc(key)}</span>
            </button>`;
        }).join("") || `<div class="syfe-mfi__empty">没有匹配的图标</div>`;
    };

    const closeEditor = () => {
        editingIndex = null;
        draftExtension = "";
        draftIconKey = "";
        draftQuery = "";
        editorEl.hidden = true;
        refreshPicked();
    };

    const openEditor = (index?: number) => {
        editingIndex = index === undefined ? null : index;
        const existing = index === undefined ? null : settings.customRules[index];
        draftExtension = existing?.extension || "";
        draftIconKey = existing?.iconKey || "";
        draftQuery = "";
        ruleExtInput.value = draftExtension;
        if (existing) ruleExtInput.disabled = true;
        else ruleExtInput.disabled = false;
        ruleSearchInput.value = "";
        editorEl.hidden = false;
        refreshPicked();
        renderPicker();
        window.setTimeout(() => ruleSearchInput.focus(), 30);
    };

    const persist = async (next: MaterialIconSettings) => {
        settings = next;
        refreshToggles();
        renderRules();
        await saveMaterialIconSettings(plugin, next);
        settings = getMaterialIconSettings();
        refreshToggles();
        renderRules();
    };

    refreshStatus();
    refreshToggles();
    renderRules();

    root.addEventListener("change", (ev) => {
        const target = ev.target as HTMLInputElement | null;
        if (!target || !target.dataset?.set) return;
        const key = target.dataset.set as keyof MaterialIconSettings;
        void persist({...settings, [key]: target.checked});
    });

    root.addEventListener("click", (ev) => {
        const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-act], [data-icon]");
        if (!target) return;
        if (target.dataset.icon) {
            draftIconKey = target.dataset.icon;
            refreshPicked();
            pickerEl.querySelectorAll(".syfe-mfi__pick").forEach(el => {
                el.classList.toggle("is-selected", (el as HTMLElement).dataset.icon === draftIconKey);
            });
            return;
        }
        const act = target.dataset.act;
        if (act === "use-theme") {
            void (async () => {
                try {
                    if (plugin && plugin.config) {
                        plugin.config.iconTheme = BUILTIN_MATERIAL_ICON_THEME_ID;
                        await saveConfig(plugin, plugin.config);
                    }
                    activateIconThemeByPreference(BUILTIN_MATERIAL_ICON_THEME_ID);
                    const refresh = (plugin as any)?.refreshThemeSettingUI;
                    if (typeof refresh === "function") refresh.call(plugin);
                    refreshStatus();
                    showMessage("已启用内置 Material 图标主题", 2000, "info");
                } catch (e) {
                    showMessage(`启用失败：${(e as Error)?.message || e}`, 3500, "error");
                }
            })();
            return;
        }
        if (act === "add-rule") {
            openEditor();
            return;
        }
        if (act === "edit-rule") {
            const index = Number(target.dataset.index);
            if (Number.isInteger(index) && settings.customRules[index]) openEditor(index);
            return;
        }
        if (act === "delete-rule") {
            const index = Number(target.dataset.index);
            if (!Number.isInteger(index) || !settings.customRules[index]) return;
            const nextRules = settings.customRules.filter((_, i) => i !== index);
            void persist({...settings, customRules: nextRules}).then(() => {
                if (editingIndex === index) closeEditor();
                showMessage("已删除自定义规则", 1500, "info");
            });
            return;
        }
        if (act === "rule-cancel") {
            closeEditor();
            return;
        }
        if (act === "rule-save") {
            const extension = normalizeExtension(ruleExtInput.value);
            if (!extension) {
                showMessage("请输入扩展名（不需要开头的点）", 2500, "error");
                return;
            }
            if (!draftIconKey) {
                showMessage("请选择一个图标", 2500, "error");
                return;
            }
            const nextRules: MaterialIconRule[] = settings.customRules.map(r => ({...r}));
            const duplicate = nextRules.some((r, i) => i !== editingIndex && r.extension === extension);
            if (duplicate) {
                showMessage(`扩展名 .${extension} 已存在规则`, 2500, "error");
                return;
            }
            const rule = {extension, iconKey: draftIconKey};
            const isEdit = editingIndex !== null;
            if (editingIndex === null) nextRules.push(rule);
            else nextRules[editingIndex] = rule;
            void persist({...settings, customRules: nextRules}).then(() => {
                closeEditor();
                showMessage(isEdit ? "已更新自定义规则" : "已添加自定义规则", 1800, "info");
            });
        }
    });

    ruleSearchInput.addEventListener("input", () => {
        draftQuery = ruleSearchInput.value;
        renderPicker();
    });
}