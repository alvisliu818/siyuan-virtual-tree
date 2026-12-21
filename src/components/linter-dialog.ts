// 笔记格式化（Linter）对话框：规则开关 + 前后预览 + 应用到当前源码页签。
import {Dialog, showMessage} from "siyuan";
import {ensureVisibleMarkdownSource} from "../tabs/markdown-tab";
import {basename} from "../utils/path";
import {copyText} from "./file-tree";
import {
    LINTER_RULES,
    defaultLinterConfig,
    lintMarkdown,
    normalizeLinterConfig,
    type LinterConfig,
    type LinterCustomRule,
    type LinterRuleId,
} from "../utils/linter";

const CONFIG_KEY = "linter.json";
const PREVIEW_LIMIT = 120000;

function previewText(s: string): string {
    if (s.length <= PREVIEW_LIMIT) return s;
    return s.slice(0, PREVIEW_LIMIT) + `\n\n…（预览截断，原文 ${s.length} 字符，应用时仍处理全文）`;
}

export function openLinterDialog(plugin: any): void {
    const info = ensureVisibleMarkdownSource(plugin);
    if (!info || !info.path) {
        showMessage("请先打开一个 Markdown 页签", 3000, "info");
        return;
    }
    const tab = info.tab;
    if (tab?._mode !== "source" || !tab?._editor) {
        showMessage("当前页签无法切换到源码模式，暂不能整篇格式化", 4000, "error");
        return;
    }
    const original = tab._editor.getModel()?.getValue() ?? info.text ?? "";
    let cfg: LinterConfig = defaultLinterConfig();
    let cleaned = original;

    const dialog = new Dialog({
        title: `笔记格式化（Linter） · ${basename(info.path)}`,
        content: `<div class="b3-dialog__content syfe-docclean syfe-linter">
            <div class="syfe-docclean__hint">参考 Obsidian Linter 的规则化格式化：覆盖 YAML / 标题 / 列表 / 链接引用 / 脚注 / 空白 / 拼写 / 粘贴清理共 ${LINTER_RULES.length} 条规则。勾选后即时预览，点击「应用」才会写回并保存当前源码页签；代码块内部不处理。「粘贴清理」组规则不参与整篇预览，在源码/实时编辑面粘贴时自动生效。</div>
            <div class="syfe-linter__rules" id="syfe-linter-rules"></div>
            <div class="syfe-linter__options" id="syfe-linter-options">
                <div class="syfe-linter__custom-title">规则参数（仅影响已启用的对应规则）</div>
                <div class="syfe-linter__opt-grid">
                    <label class="syfe-linter__opt-item"><span>移除 YAML 键</span><input class="b3-text-field" id="syfe-opt-yaml-remove" placeholder="date created, aliases"></label>
                    <label class="syfe-linter__opt-item"><span>强制加引号的 YAML 键</span><input class="b3-text-field" id="syfe-opt-yaml-escape-keys" placeholder="title, cssclasses"></label>
                    <label class="syfe-linter__opt-item"><span>强制引号样式</span><select class="b3-select" id="syfe-opt-yaml-escape-char"><option value='"'>双引号 "…"</option><option value="'">单引号 '…'</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 数组默认样式</span><select class="b3-select" id="syfe-opt-yaml-array-style"><option value="preserve">保持原写法</option><option value="single-line">单行 [a, b]</option><option value="multi-line">多行 - a</option></select></label>
                    <label class="syfe-linter__opt-item"><span>强制单行的数组键</span><input class="b3-text-field" id="syfe-opt-yaml-array-single" placeholder="tags, aliases"></label>
                    <label class="syfe-linter__opt-item"><span>强制多行的数组键</span><input class="b3-text-field" id="syfe-opt-yaml-array-multi" placeholder="cssclasses"></label>
                    <label class="syfe-linter__opt-item"><span>引用块样式</span><select class="b3-select" id="syfe-opt-blockquote-style"><option value="space">&gt; 文本（留空格）</option><option value="no-space">&gt;文本（不留空格）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>加粗标记样式</span><select class="b3-select" id="syfe-opt-strong-style"><option value="consistent">自动（跟随首次出现）</option><option value="asterisk">**文本**</option><option value="underscore">__文本__</option></select></label>
                    <label class="syfe-linter__opt-item"><span>斜体标记样式</span><select class="b3-select" id="syfe-opt-emphasis-style"><option value="consistent">自动（跟随首次出现）</option><option value="asterisk">*文本*</option><option value="underscore">_文本_</option></select></label>
                    <label class="syfe-linter__opt-item"><span>标题大小写风格</span><select class="b3-select" id="syfe-opt-capitalize-style"><option value="title">Title Case 标题式</option><option value="all-caps">ALL CAPS 全大写</option><option value="first-letter">仅首字母大写</option></select></label>
                    <label class="syfe-linter__opt-item"><span>引号转换模式</span><select class="b3-select" id="syfe-opt-quote-mode"><option value="straight">弯引号 → 直引号</option><option value="smart-double">直双引号 → “中文双引号”</option><option value="smart-single">直单引号 → ‘中文单引号’</option><option value="smart-both">直双/单引号 → 中文弯引号</option></select></label>
                    <label class="syfe-linter__opt-item"><span>有序列表保留起始编号</span><select class="b3-select" id="syfe-opt-ordered-preserve"><option value="false">否（每段从 1 重排）</option><option value="true">是（保留每段起始编号）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>标题末尾去除标点集合</span><input class="b3-text-field" id="syfe-opt-heading-punct" placeholder=".,;:!?，。；：！？、"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 创建时间键</span><input class="b3-text-field" id="syfe-opt-yaml-created-key" placeholder="date created"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 修改时间键</span><input class="b3-text-field" id="syfe-opt-yaml-modified-key" placeholder="date modified"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 时间格式</span><input class="b3-text-field" id="syfe-opt-yaml-time-format" placeholder="YYYY-MM-DDTHH:mm:ss"></label>
                    <label class="syfe-linter__opt-item"><span>这些字符前去掉空格</span><input class="b3-text-field" id="syfe-opt-space-before-chars" placeholder="，。！？；：、"></label>
                    <label class="syfe-linter__opt-item"><span>这些字符后去掉空格</span><input class="b3-text-field" id="syfe-opt-space-after-chars" placeholder="（【《「“"></label>
                </div>
                <label class="syfe-linter__opt-item syfe-linter__opt-wide"><span>自定义拼写纠错（每行 错误=正确）</span><textarea class="b3-text-field" id="syfe-opt-misspellings" rows="2" placeholder="obsidain=Obsidian"></textarea></label>
            </div>
            <div class="syfe-linter__custom" data-role="custom-panel">
                <div class="syfe-linter__custom-head">
                    <span class="syfe-linter__custom-title">自定义正则替换（按顺序应用，支持 $1 捕获组）</span>
                    <button class="b3-button b3-button--outline" data-act="add-custom">新增规则</button>
                </div>
                <div class="syfe-linter__custom-list" data-role="custom-list"></div>
            </div>
            <div class="syfe-docclean__bar">
                <span class="syfe-orphan__status" id="syfe-linter-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-linter-copy">复制结果</button>
                <button class="b3-button b3-button--text" id="syfe-linter-enable-all">全选</button>
                <button class="b3-button b3-button--text" id="syfe-linter-disable-all">全不选</button>
                <button class="b3-button b3-button--text" id="syfe-linter-reset">恢复默认</button>
                <button class="b3-button" id="syfe-linter-apply">应用并保存</button>
            </div>
            <div class="syfe-docclean__preview">
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">原文</div>
                    <pre class="syfe-docclean__text" id="syfe-linter-before"></pre>
                </div>
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">格式化后</div>
                    <pre class="syfe-docclean__text" id="syfe-linter-after"></pre>
                </div>
            </div>
        </div>`,
        width: "980px",
        height: "680px",
    });
    const rulesEl = dialog.element.querySelector("#syfe-linter-rules") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-linter-status") as HTMLElement;
    const beforeEl = dialog.element.querySelector("#syfe-linter-before") as HTMLElement;
    const afterEl = dialog.element.querySelector("#syfe-linter-after") as HTMLElement;
    const applyBtn = dialog.element.querySelector("#syfe-linter-apply") as HTMLButtonElement;
    const customListEl = dialog.element.querySelector('[data-role="custom-list"]') as HTMLElement;
    const customPanelEl = dialog.element.querySelector('[data-role="custom-panel"]') as HTMLElement;
    const optYamlRemove = dialog.element.querySelector("#syfe-opt-yaml-remove") as HTMLInputElement;
    const optYamlEscapeKeys = dialog.element.querySelector("#syfe-opt-yaml-escape-keys") as HTMLInputElement;
    const optYamlEscapeChar = dialog.element.querySelector("#syfe-opt-yaml-escape-char") as HTMLSelectElement;
    const optYamlArrayStyle = dialog.element.querySelector("#syfe-opt-yaml-array-style") as HTMLSelectElement;
    const optYamlArraySingle = dialog.element.querySelector("#syfe-opt-yaml-array-single") as HTMLInputElement;
    const optYamlArrayMulti = dialog.element.querySelector("#syfe-opt-yaml-array-multi") as HTMLInputElement;
    const optMisspellings = dialog.element.querySelector("#syfe-opt-misspellings") as HTMLTextAreaElement;
    const optBlockquoteStyle = dialog.element.querySelector("#syfe-opt-blockquote-style") as HTMLSelectElement;
    const optStrongStyle = dialog.element.querySelector("#syfe-opt-strong-style") as HTMLSelectElement;
    const optEmphasisStyle = dialog.element.querySelector("#syfe-opt-emphasis-style") as HTMLSelectElement;
    const optCapitalizeStyle = dialog.element.querySelector("#syfe-opt-capitalize-style") as HTMLSelectElement;
    const optQuoteMode = dialog.element.querySelector("#syfe-opt-quote-mode") as HTMLSelectElement;
    const optOrderedPreserve = dialog.element.querySelector("#syfe-opt-ordered-preserve") as HTMLSelectElement;
    const optHeadingPunct = dialog.element.querySelector("#syfe-opt-heading-punct") as HTMLInputElement;
    const optYamlCreatedKey = dialog.element.querySelector("#syfe-opt-yaml-created-key") as HTMLInputElement;
    const optYamlModifiedKey = dialog.element.querySelector("#syfe-opt-yaml-modified-key") as HTMLInputElement;
    const optYamlTimeFormat = dialog.element.querySelector("#syfe-opt-yaml-time-format") as HTMLInputElement;
    const optSpaceBeforeChars = dialog.element.querySelector("#syfe-opt-space-before-chars") as HTMLInputElement;
    const optSpaceAfterChars = dialog.element.querySelector("#syfe-opt-space-after-chars") as HTMLInputElement;
    const splitOptList = (value: string) => Array.from(new Set(value.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean)));
    const renderOptions = () => {
        const opt = cfg.options!;
        optYamlRemove.value = opt.yamlKeysToRemove.join(", ");
        optYamlEscapeKeys.value = opt.forceYamlEscapeKeys.join(", ");
        optYamlEscapeChar.value = opt.forceYamlEscapeChar;
        optYamlArrayStyle.value = opt.yamlArrayDefaultStyle;
        optYamlArraySingle.value = opt.yamlArraySingleKeys.join(", ");
        optYamlArrayMulti.value = opt.yamlArrayMultiKeys.join(", ");
        optMisspellings.value = opt.customMisspellings.join("\n");
        optBlockquoteStyle.value = opt.blockquoteStyle;
        optStrongStyle.value = opt.strongStyle;
        optEmphasisStyle.value = opt.emphasisStyle;
        optCapitalizeStyle.value = opt.capitalizeHeadingsStyle;
        optQuoteMode.value = opt.quoteStyleMode;
        optOrderedPreserve.value = opt.orderedListPreserveStart ? "true" : "false";
        optHeadingPunct.value = opt.headingTrailingPunctuation;
        optYamlCreatedKey.value = opt.yamlTimestampCreatedKey;
        optYamlModifiedKey.value = opt.yamlTimestampModifiedKey;
        optYamlTimeFormat.value = opt.yamlTimestampFormat;
        optSpaceBeforeChars.value = opt.removeSpaceBeforeChars;
        optSpaceAfterChars.value = opt.removeSpaceAfterChars;
    };
    const bindOptInput = (el: HTMLInputElement | HTMLTextAreaElement, apply: (value: string) => void) => {
        el.addEventListener("input", () => {
            apply(el.value);
            refresh();
        });
        el.addEventListener("change", () => persist());
    };
    bindOptInput(optYamlRemove, v => { cfg.options!.yamlKeysToRemove = splitOptList(v); });
    bindOptInput(optYamlEscapeKeys, v => { cfg.options!.forceYamlEscapeKeys = splitOptList(v); });
    bindOptInput(optYamlArraySingle, v => { cfg.options!.yamlArraySingleKeys = splitOptList(v); });
    bindOptInput(optYamlArrayMulti, v => { cfg.options!.yamlArrayMultiKeys = splitOptList(v); });
    bindOptInput(optMisspellings, v => { cfg.options!.customMisspellings = v.split(/\r?\n/).map(s => s.trim()).filter(Boolean); });
    optYamlEscapeChar.addEventListener("change", () => {
        cfg.options!.forceYamlEscapeChar = optYamlEscapeChar.value === "'" ? "'" : "\"";
        persist();
        refresh();
    });
    optYamlArrayStyle.addEventListener("change", () => {
        const v = optYamlArrayStyle.value;
        cfg.options!.yamlArrayDefaultStyle = v === "single-line" || v === "multi-line" ? v : "preserve";
        persist();
        refresh();
    });
    optBlockquoteStyle.addEventListener("change", () => {
        cfg.options!.blockquoteStyle = optBlockquoteStyle.value === "no-space" ? "no-space" : "space";
        persist();
        refresh();
    });
    optStrongStyle.addEventListener("change", () => {
        const v = optStrongStyle.value;
        cfg.options!.strongStyle = v === "asterisk" || v === "underscore" ? v : "consistent";
        persist();
        refresh();
    });
    optEmphasisStyle.addEventListener("change", () => {
        const v = optEmphasisStyle.value;
        cfg.options!.emphasisStyle = v === "asterisk" || v === "underscore" ? v : "consistent";
        persist();
        refresh();
    });
    optCapitalizeStyle.addEventListener("change", () => {
        const v = optCapitalizeStyle.value;
        cfg.options!.capitalizeHeadingsStyle = v === "all-caps" || v === "first-letter" ? v : "title";
        persist();
        refresh();
    });
    optQuoteMode.addEventListener("change", () => {
        const v = optQuoteMode.value;
        cfg.options!.quoteStyleMode = v === "smart-double" || v === "smart-single" || v === "smart-both" ? v : "straight";
        persist();
        refresh();
    });
    optOrderedPreserve.addEventListener("change", () => {
        cfg.options!.orderedListPreserveStart = optOrderedPreserve.value === "true";
        persist();
        refresh();
    });
    bindOptInput(optHeadingPunct, v => { cfg.options!.headingTrailingPunctuation = v; });
    bindOptInput(optYamlCreatedKey, v => { cfg.options!.yamlTimestampCreatedKey = v; });
    bindOptInput(optYamlModifiedKey, v => { cfg.options!.yamlTimestampModifiedKey = v; });
    bindOptInput(optYamlTimeFormat, v => { cfg.options!.yamlTimestampFormat = v; });
    bindOptInput(optSpaceBeforeChars, v => { cfg.options!.removeSpaceBeforeChars = v; });
    bindOptInput(optSpaceAfterChars, v => { cfg.options!.removeSpaceAfterChars = v; });

    const renderCustom = () => {
        const rules = cfg.customRules || [];
        customListEl.innerHTML = "";
        if (!rules.length) {
            customListEl.innerHTML = `<div class="syfe-linter__custom-empty">还没有自定义规则。可添加如 正则 <code>\\s+$</code> → 空替换 来清理行尾空白。</div>`;
            return;
        }
        rules.forEach((rule, idx) => {
            const item = document.createElement("div");
            item.className = "syfe-linter__custom-item";
            item.dataset.id = rule.id;
            const head = document.createElement("div");
            head.className = "syfe-linter__custom-row";
            const enabledLabel = document.createElement("label");
            enabledLabel.className = "syfe-docclean__chk";
            const enabled = document.createElement("input");
            enabled.type = "checkbox";
            enabled.checked = rule.enabled;
            enabled.dataset.field = "enabled";
            enabled.addEventListener("change", () => {
                rule.enabled = enabled.checked;
                persist();
                refresh();
            });
            const enabledText = document.createElement("span");
            enabledText.textContent = `#${idx + 1} 启用`;
            enabledLabel.append(enabled, enabledText);
            const nameInput = document.createElement("input");
            nameInput.className = "b3-text-field fn__flex-1";
            nameInput.placeholder = "规则名称（可选）";
            nameInput.value = rule.name;
            nameInput.dataset.field = "name";
            nameInput.addEventListener("input", () => {
                rule.name = nameInput.value;
            });
            nameInput.addEventListener("change", () => persist());
            const delBtn = document.createElement("button");
            delBtn.className = "b3-button b3-button--outline";
            delBtn.textContent = "删除";
            delBtn.dataset.act = "del-custom";
            delBtn.addEventListener("click", () => {
                cfg.customRules = (cfg.customRules || []).filter(r => r.id !== rule.id);
                persist();
                renderCustom();
                refresh();
            });
            head.append(enabledLabel, nameInput, delBtn);
            const body = document.createElement("div");
            body.className = "syfe-linter__custom-row";
            const patternInput = document.createElement("input");
            patternInput.className = "b3-text-field syfe-linter__custom-pattern";
            patternInput.placeholder = "正则，如 (foo)\\s+bar";
            patternInput.value = rule.pattern;
            patternInput.dataset.field = "pattern";
            patternInput.addEventListener("input", () => {
                rule.pattern = patternInput.value;
                refresh();
            });
            patternInput.addEventListener("change", () => persist());
            const arrow = document.createElement("span");
            arrow.className = "syfe-linter__custom-arrow";
            arrow.textContent = "→";
            const replacementInput = document.createElement("input");
            replacementInput.className = "b3-text-field fn__flex-1";
            replacementInput.placeholder = "替换为，如 $1";
            replacementInput.value = rule.replacement;
            replacementInput.dataset.field = "replacement";
            replacementInput.addEventListener("input", () => {
                rule.replacement = replacementInput.value;
                refresh();
            });
            replacementInput.addEventListener("change", () => persist());
            const flagsInput = document.createElement("input");
            flagsInput.className = "b3-text-field syfe-linter__custom-flags";
            flagsInput.placeholder = "flags";
            flagsInput.value = rule.flags;
            flagsInput.dataset.field = "flags";
            flagsInput.addEventListener("input", () => {
                rule.flags = flagsInput.value;
                refresh();
            });
            flagsInput.addEventListener("change", () => {
                rule.flags = flagsInput.value;
                persist();
            });
            const codeLabel = document.createElement("label");
            codeLabel.className = "syfe-docclean__chk";
            const codeCb = document.createElement("input");
            codeCb.type = "checkbox";
            codeCb.checked = rule.includeCode;
            codeCb.dataset.field = "includeCode";
            codeCb.addEventListener("change", () => {
                rule.includeCode = codeCb.checked;
                persist();
                refresh();
            });
            const codeText = document.createElement("span");
            codeText.textContent = "含代码块";
            codeLabel.append(codeCb, codeText);
            body.append(patternInput, arrow, replacementInput, flagsInput, codeLabel);
            item.append(head, body);
            customListEl.appendChild(item);
        });
    };
    customPanelEl.querySelector('[data-act="add-custom"]')?.addEventListener("click", () => {
        const rules = cfg.customRules || (cfg.customRules = []);
        let id = `custom-${Date.now().toString(36)}-${rules.length + 1}`;
        while (rules.some(r => r.id === id)) id += "x";
        const rule: LinterCustomRule = {id, name: "", pattern: "", replacement: "", flags: "g", enabled: true, includeCode: false};
        rules.push(rule);
        renderCustom();
        const last = customListEl.querySelector(`[data-id="${id}"] [data-field="pattern"]`) as HTMLInputElement | null;
        last?.focus();
    });

    const groups = new Map<string, typeof LINTER_RULES>();
    for (const rule of LINTER_RULES) {
        const list = groups.get(rule.group) || [];
        list.push(rule);
        groups.set(rule.group, list);
    }
    for (const [group, rules] of groups) {
        const title = document.createElement("div");
        title.className = "syfe-linter__group";
        title.textContent = group;
        rulesEl.appendChild(title);
        const grid = document.createElement("div");
        grid.className = "syfe-linter__grid";
        for (const rule of rules) {
            const label = document.createElement("label");
            label.className = "syfe-docclean__chk";
            label.title = rule.description;
            const input = document.createElement("input");
            input.type = "checkbox";
            input.checked = cfg[rule.id];
            input.dataset.rule = rule.id;
            input.addEventListener("change", () => {
                cfg[rule.id] = input.checked;
                persist();
                refresh();
            });
            const text = document.createElement("span");
            text.textContent = rule.label;
            label.append(input, text);
            grid.appendChild(label);
        }
        rulesEl.appendChild(grid);
    }

    const persist = () => {
        try {
            if (typeof plugin?.saveLinterConfig === "function") void plugin.saveLinterConfig(cfg);
            else void plugin?.saveData?.(CONFIG_KEY, cfg);
        } catch {
            // 保存失败不影响本次格式化
        }
    };

    const refresh = () => {
        const result = lintMarkdown(original, cfg, {fileName: basename(info.path)});
        cleaned = result.text;
        beforeEl.textContent = previewText(original);
        afterEl.textContent = previewText(cleaned);
        const changed = result.changed;
        applyBtn.disabled = !changed;
        const enabled = LINTER_RULES.filter(r => cfg[r.id]).length;
        const customEnabled = (cfg.customRules || []).filter(r => r.enabled && r.pattern.trim()).length;
        const customNote = (cfg.customRules || []).length ? ` · 自定义 ${customEnabled}/${(cfg.customRules || []).length} 条` : "";
        if (changed) {
            const delta = original.length - cleaned.length;
            statusEl.textContent = `${result.beforeLines} → ${result.afterLines} 行，${original.length} → ${cleaned.length} 字符${delta > 0 ? `，减少 ${delta}` : delta < 0 ? `，增加 ${-delta}` : ""} · 已启用 ${enabled}/${LINTER_RULES.length} 条规则${customNote}`;
        } else {
            statusEl.textContent = `没有需要应用的改动 · 已启用 ${enabled}/${LINTER_RULES.length} 条规则${customNote}`;
        }
    };

    void (async () => {
        try {
            const raw = typeof plugin?.loadLinterConfig === "function" ? await plugin.loadLinterConfig() : await plugin?.loadData?.(CONFIG_KEY);
            if (raw && typeof raw === "object") {
                cfg = normalizeLinterConfig(raw);
                rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
                    input.checked = !!cfg[input.dataset.rule as LinterRuleId];
                });
                renderOptions();
                renderCustom();
                refresh();
            }
        } catch {
            // 使用默认规则
        }
    })();

    const setAllRules = (value: boolean) => {
        for (const rule of LINTER_RULES) cfg[rule.id] = value;
        rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
            input.checked = value;
        });
        persist();
        refresh();
    };
    (dialog.element.querySelector("#syfe-linter-enable-all") as HTMLButtonElement).addEventListener("click", () => setAllRules(true));
    (dialog.element.querySelector("#syfe-linter-disable-all") as HTMLButtonElement).addEventListener("click", () => setAllRules(false));
    (dialog.element.querySelector("#syfe-linter-reset") as HTMLButtonElement).addEventListener("click", () => {
        cfg = defaultLinterConfig();
        rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
            input.checked = !!cfg[input.dataset.rule as LinterRuleId];
        });
        renderOptions();
        renderCustom();
        persist();
        refresh();
    });
    (dialog.element.querySelector("#syfe-linter-copy") as HTMLButtonElement).addEventListener("click", async () => {
        await copyText(cleaned);
        showMessage("已复制格式化结果", 2000, "info");
    });
    applyBtn.addEventListener("click", async () => {
        if (cleaned === original) return;
        applyBtn.disabled = true;
        try {
            const ok = await tab._applyDocumentText?.(cleaned);
            if (!ok) {
                showMessage("写回失败：页签可能已切换模式，请重新打开笔记格式化", 4000, "error");
                applyBtn.disabled = false;
                return;
            }
            dialog.destroy();
            showMessage("笔记已格式化并保存", 2500, "info");
        } catch (e) {
            showMessage(`写回失败：${(e as Error)?.message || e}`, 5000, "error");
            applyBtn.disabled = false;
        }
    });
    renderCustom();
    refresh();
}