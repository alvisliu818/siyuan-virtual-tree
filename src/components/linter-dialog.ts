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
            <div class="syfe-docclean__hint">参考 Obsidian Linter 的规则化格式化：勾选规则后即时预览，点击「应用」才会写回并保存当前源码页签。规则偏好会自动保存；代码块内部不处理。</div>
            <div class="syfe-linter__rules" id="syfe-linter-rules"></div>
            <div class="syfe-docclean__bar">
                <span class="syfe-orphan__status" id="syfe-linter-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-linter-copy">复制结果</button>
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
            void plugin?.saveData?.(CONFIG_KEY, cfg);
        } catch {
            // 保存失败不影响本次格式化
        }
    };

    const refresh = () => {
        const result = lintMarkdown(original, cfg);
        cleaned = result.text;
        beforeEl.textContent = previewText(original);
        afterEl.textContent = previewText(cleaned);
        const changed = result.changed;
        applyBtn.disabled = !changed;
        const enabled = LINTER_RULES.filter(r => cfg[r.id]).length;
        if (changed) {
            const delta = original.length - cleaned.length;
            statusEl.textContent = `${result.beforeLines} → ${result.afterLines} 行，${original.length} → ${cleaned.length} 字符${delta > 0 ? `，减少 ${delta}` : delta < 0 ? `，增加 ${-delta}` : ""} · 已启用 ${enabled}/${LINTER_RULES.length} 条规则`;
        } else {
            statusEl.textContent = `没有需要应用的改动 · 已启用 ${enabled}/${LINTER_RULES.length} 条规则`;
        }
    };

    void (async () => {
        try {
            const raw = await plugin?.loadData?.(CONFIG_KEY);
            if (raw && typeof raw === "object") {
                cfg = normalizeLinterConfig(raw);
                rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
                    input.checked = !!cfg[input.dataset.rule as LinterRuleId];
                });
                refresh();
            }
        } catch {
            // 使用默认规则
        }
    })();

    (dialog.element.querySelector("#syfe-linter-reset") as HTMLButtonElement).addEventListener("click", () => {
        cfg = defaultLinterConfig();
        rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
            input.checked = !!cfg[input.dataset.rule as LinterRuleId];
        });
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
    refresh();
}