// 状态栏整理对话框（ribbon-organizer 状态栏部分按功能并入）
// 隐藏 / 显示 + 左右排序 + 显示模式（完整/紧凑/仅图标）+ 文本改写规则 + 布局 + 诊断。
import {Dialog, showMessage} from "siyuan";
import {
    getStatusBarLayout,
    listStatusItems,
    moveStatusItem,
    setStatusBarLayout,
    setStatusItemHidden,
    setStatusItemMode,
    setStatusItemRules,
    showAllStatusItems,
    type StatusBarMode,
    type StatusBarRule,
    type StatusItemInfo,
} from "../utils/status-organizer";
import {autoTemplateRule} from "../utils/status-bar-rules";
import {copyRibbonDiagnostics} from "../utils/ribbon-diagnostics";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function ruleRowHTML(rule: StatusBarRule, index: number, total: number): string {
    return `<div class="syfe-status-organizer__rule" data-rule-index="${index}">
    <div class="syfe-status-organizer__rule-line">
        <label title="find 模板：字面量 + {名称} 捕获占位符，例如 {x} 小时前">find
            <input class="b3-text-field" data-rule-field="find" value="${escapeHTML(rule.find)}" placeholder="如 {x} 小时前" spellcheck="false">
        </label>
        <label title="replace 输出：{名称} 会回填 find 捕获的文本；留空表示只显示图标">replace
            <input class="b3-text-field" data-rule-field="replace" value="${escapeHTML(rule.replace)}" placeholder="如 {x} 分钟" spellcheck="false">
        </label>
        <span class="syfe-status-organizer__rule-move">
            <button class="b3-button b3-button--text" data-rule-action="up" title="上移"${index <= 0 ? " disabled" : ""}>↑</button>
            <button class="b3-button b3-button--text" data-rule-action="down" title="下移"${index >= total - 1 ? " disabled" : ""}>↓</button>
            <button class="b3-button b3-button--text" data-rule-action="remove" title="删除规则">✕</button>
        </span>
    </div>
    <div class="syfe-status-organizer__rule-line syfe-status-organizer__rule-line--sub">
        <label title="显示在文本前的图标：emoji（如 📝）或思源图标名（如 iconSearch）">图标
            <input class="b3-text-field" data-rule-field="icon" value="${escapeHTML(rule.icon || "")}" placeholder="emoji 或 iconSearch" spellcheck="false">
        </label>
        <label title="图标颜色（CSS 颜色，如 #e67e22）">图标色
            <input class="b3-text-field" data-rule-field="iconColor" value="${escapeHTML(rule.iconColor || "")}" placeholder="可选，如 #e67e22" spellcheck="false">
        </label>
        <label title="文字颜色（CSS 颜色，如 #2ecc71）">文字色
            <input class="b3-text-field" data-rule-field="textColor" value="${escapeHTML(rule.textColor || "")}" placeholder="可选，如 #2ecc71" spellcheck="false">
        </label>
    </div>
</div>`;
}

function rowHTML(item: StatusItemInfo, openKeys: Set<string>): string {
    const key = escapeHTML(item.key);
    const modeOptions: Array<[StatusBarMode, string]> = [
        ["full", "完整"],
        ["compact", "紧凑"],
        ["icon", "仅图标"],
    ];
    const rulesHTML = item.rules.length
        ? item.rules.map((rule, index) => ruleRowHTML(rule, index, item.rules.length)).join("")
        : `<div class="syfe-status-organizer__rules-empty">还没有改写规则。可点「新增规则」手工填写，或点「从当前文本生成模板」自动提取公共前后缀。</div>`;
    const samples = item.seen.length
        ? `<div class="syfe-status-organizer__samples">已采集文本样本（点击可生成模板并加入规则）：${item.seen.map(sample => `<button type="button" class="syfe-status-organizer__sample" data-rule-sample="${escapeHTML(sample)}" title="${escapeHTML(sample)}">${escapeHTML(sample.length > 28 ? sample.slice(0, 28) + "…" : sample)}</button>`).join("")}</div>`
        : "";
    const preview = item.rules.length || item.mode !== "full"
        ? `<span class="syfe-status-organizer__preview">当前显示：<b>${escapeHTML(item.displayed || "（空）")}</b>${item.text ? ` · 原始：<code>${escapeHTML(item.text)}</code>` : ""}</span>`
        : "";
    return `<div class="syfe-status-organizer__card" data-status-row="${key}">
    <div class="syfe-status-organizer__row">
        <label class="syfe-status-organizer__check">
            <input type="checkbox" class="b3-switch" data-status-key="${key}"${item.hidden ? " checked" : ""} title="隐藏该状态栏条目" />
            <span class="syfe-status-organizer__name">${escapeHTML(item.label)}</span>
        </label>
        <code class="syfe-status-organizer__key">${key}</code>
        <label class="syfe-status-organizer__mode">显示
            <select class="b3-select syfe-select--compact" data-status-mode="${key}" title="完整 / 紧凑（12em 省略，悬停看原文）/ 仅图标">
                ${modeOptions.map(([v, label]) => `<option value="${v}"${item.mode === v ? " selected" : ""}>${label}</option>`).join("")}
            </select>
        </label>
        <span class="syfe-status-organizer__move">
            <button class="b3-button b3-button--text" data-status-move="up" data-status-key="${key}"${item.canUp ? "" : " disabled"} title="上移">↑</button>
            <button class="b3-button b3-button--text" data-status-move="down" data-status-key="${key}"${item.canDown ? "" : " disabled"} title="下移">↓</button>
        </span>
    </div>
    <details class="syfe-status-organizer__rules" data-status-rules="${key}"${openKeys.has(item.key) ? " open" : ""}>
        <summary>文本改写规则（${item.rules.length}）${preview}</summary>
        <div class="syfe-status-organizer__rules-body">
            ${rulesHTML}
            <div class="syfe-status-organizer__rules-actions">
                <button type="button" class="b3-button b3-button--outline" data-rule-action="add" data-status-key="${key}">＋ 新增规则</button>
                <button type="button" class="b3-button b3-button--outline" data-rule-action="template" data-status-key="${key}"${item.text || item.seen.length ? "" : " disabled"}>从当前文本生成模板</button>
                <span class="syfe-status-organizer__rules-tip">规则按从上到下顺序，第一条匹配生效；find 中的 {名称} 会捕获文本并在 replace 中回填。</span>
            </div>
            ${samples}
        </div>
    </details>
</div>`;
}

export function openStatusOrganizerDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "状态栏整理 · 隐藏 / 排序 / 改写规则 / 模式",
        width: "820px",
        height: "78vh",
        content: `<div class="syfe-status-organizer">
    <div class="syfe-status-organizer__hint">勾选隐藏条目，用 ↑ / ↓ 在左侧或右侧内调整顺序；可给每条状态设置显示模式与文本改写规则（例如把「1234 字」改成「📝 1234」）。spacer 不参与排序，插件升级或重新布局后仍会保持，插件停用时自动恢复原样。</div>
    <div class="syfe-status-organizer__global">
        <label>状态栏布局
            <select class="b3-select" id="syfe-status-layout">
                <option value="default">默认（原生宽度）</option>
                <option value="max">宽屏（从主编辑区左边缘延伸到窗口右侧）</option>
            </select>
        </label>
        <button type="button" class="b3-button b3-button--outline" id="syfe-status-diagnostics">复制诊断 JSON</button>
    </div>
    <div class="syfe-status-organizer__list" id="syfe-status-list"></div>
    <div class="syfe-status-organizer__foot">
        <button class="b3-button b3-button--outline" id="syfe-status-show-all">全部显示</button>
        <button class="b3-button b3-button--outline" id="syfe-status-reset-styles">清除全部模式与改写规则</button>
        <span id="syfe-status-count"></span>
    </div>
</div>`,
    });
    const root = dlg.element;
    const list = root.querySelector("#syfe-status-list") as HTMLElement;
    const count = root.querySelector("#syfe-status-count") as HTMLElement;
    const layoutSel = root.querySelector("#syfe-status-layout") as HTMLSelectElement;
    const openKeys = new Set<string>();
    let renderVersion = 0;

    layoutSel.value = getStatusBarLayout();

    const rememberOpen = (): void => {
        list.querySelectorAll<HTMLDetailsElement>("details[data-status-rules][open]").forEach(el => {
            const key = el.dataset.statusRules;
            if (key) openKeys.add(key);
        });
    };

    const readRulesFromDom = (key: string): StatusBarRule[] => {
        const details = Array.from(list.querySelectorAll<HTMLElement>("details[data-status-rules]"))
            .find(el => el.dataset.statusRules === key);
        if (!details) return [];
        const out: StatusBarRule[] = [];
        details.querySelectorAll<HTMLElement>(".syfe-status-organizer__rule").forEach(row => {
            const val = (field: string) => (row.querySelector<HTMLInputElement>(`[data-rule-field="${field}"]`)?.value || "").trim();
            const rule: StatusBarRule = {find: val("find"), replace: val("replace")};
            const icon = val("icon");
            const iconColor = val("iconColor");
            const textColor = val("textColor");
            if (icon) rule.icon = icon;
            if (iconColor) rule.iconColor = iconColor;
            if (textColor) rule.textColor = textColor;
            out.push(rule);
        });
        return out;
    };

    const render = (): void => {
        const version = ++renderVersion;
        const items = listStatusItems();
        const hiddenCount = items.filter(i => i.hidden).length;
        const styledCount = items.filter(i => i.mode !== "full" || i.rules.length > 0).length;
        count.textContent = `${items.length} 个条目${hiddenCount ? `，已隐藏 ${hiddenCount} 个` : ""}${styledCount ? `，已定制 ${styledCount} 个` : ""}`;
        openKeys.forEach(key => {
            if (!items.some(i => i.key === key)) openKeys.delete(key);
        });
        if (!items.length) {
            list.innerHTML = `<div class="syfe-status-organizer__empty">没有找到状态栏条目</div>`;
            return;
        }
        const groups = (["left", "right"] as const).map(side => {
            const rows = items.filter(item => item.side === side);
            if (!rows.length) return "";
            const label = side === "left" ? "左侧" : "右侧";
            return `<div class="syfe-status-organizer__group">${label}</div>${rows.map(item => rowHTML(item, openKeys)).join("")}`;
        }).join("");
        if (version !== renderVersion) return;
        list.innerHTML = groups;
    };

    list.addEventListener("change", (e: Event) => {
        const input = e.target as HTMLInputElement | HTMLSelectElement;
        const modeKey = input?.dataset?.statusMode;
        if (modeKey) {
            void setStatusItemMode(plugin, modeKey, input.value as StatusBarMode).then(() => render());
            return;
        }
        const ruleField = input?.dataset?.ruleField;
        if (ruleField) {
            const details = input.closest<HTMLElement>("details[data-status-rules]");
            const key = details?.dataset.statusRules;
            if (!key) return;
            openKeys.add(key);
            void setStatusItemRules(plugin, key, readRulesFromDom(key)).then(() => render());
            return;
        }
        const key = input?.dataset?.statusKey;
        if (!key) return;
        void setStatusItemHidden(plugin, key, (input as HTMLInputElement).checked).then(() => render());
    });

    const addRule = (key: string, rule: StatusBarRule, focusNew = false): void => {
        openKeys.add(key);
        const next = [...readRulesFromDom(key), rule];
        void setStatusItemRules(plugin, key, next).then(() => {
            render();
            if (focusNew) {
                const details = Array.from(list.querySelectorAll<HTMLElement>("details[data-status-rules]"))
                    .find(el => el.dataset.statusRules === key);
                const rows = details?.querySelectorAll<HTMLElement>(".syfe-status-organizer__rule");
                const last = rows?.[rows.length - 1];
                last?.querySelector<HTMLInputElement>('[data-rule-field="find"]')?.focus();
            }
        });
    };

    list.addEventListener("click", (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;
        const sampleBtn = target.closest<HTMLElement>("[data-rule-sample]");
        if (sampleBtn) {
            e.preventDefault();
            const details = sampleBtn.closest<HTMLElement>("details[data-status-rules]");
            const key = details?.dataset.statusRules;
            if (!key) return;
            const sample = sampleBtn.dataset.ruleSample || "";
            const item = listStatusItems().find(i => i.key === key);
            const others = (item?.seen || []).filter(s => s !== sample);
            addRule(key, autoTemplateRule(sample, others));
            return;
        }
        const btn = target.closest<HTMLElement>("[data-status-move]");
        if (btn) {
            e.preventDefault();
            e.stopPropagation();
            const key = btn.dataset.statusKey || "";
            const delta = btn.dataset.statusMove === "up" ? -1 : 1;
            void moveStatusItem(plugin, key, delta).then(() => render());
            return;
        }
        const actionBtn = target.closest<HTMLElement>("[data-rule-action]");
        if (!actionBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const action = actionBtn.dataset.ruleAction || "";
        const row = actionBtn.closest<HTMLElement>("[data-status-rules]");
        const key = actionBtn.dataset.statusKey || row?.dataset.statusRules || "";
        if (!key) return;
        if (action === "add") {
            addRule(key, {find: "", replace: ""}, true);
            return;
        }
        if (action === "template") {
            const item = listStatusItems().find(i => i.key === key);
            const sample = item?.text || item?.seen[item.seen.length - 1] || item?.displayed || "";
            if (!sample) {
                showMessage("当前条目没有可用的文本样本，请直接新增规则并填写 find / replace", 3200, "info");
                return;
            }
            const others = (item?.seen || []).filter(s => s !== sample);
            addRule(key, autoTemplateRule(sample, others));
            return;
        }
        const ruleEl = actionBtn.closest<HTMLElement>(".syfe-status-organizer__rule");
        const index = Number(ruleEl?.dataset.ruleIndex);
        const rules = readRulesFromDom(key);
        if (action === "remove") {
            if (Number.isFinite(index)) rules.splice(index, 1);
        } else if (action === "up" && index > 0) {
            [rules[index - 1], rules[index]] = [rules[index], rules[index - 1]];
        } else if (action === "down" && index >= 0 && index < rules.length - 1) {
            [rules[index], rules[index + 1]] = [rules[index + 1], rules[index]];
        } else {
            return;
        }
        openKeys.add(key);
        void setStatusItemRules(plugin, key, rules).then(() => render());
    });

    list.addEventListener("toggle", (e: Event) => {
        const el = e.target as HTMLDetailsElement;
        if (!el?.dataset?.statusRules) return;
        if (el.open) openKeys.add(el.dataset.statusRules);
        else openKeys.delete(el.dataset.statusRules);
    }, true);

    root.querySelector("#syfe-status-show-all")?.addEventListener("click", () => {
        void showAllStatusItems(plugin).then(() => {
            render();
            showMessage("已恢复全部状态栏条目", 2000, "info");
        });
    });
    root.querySelector("#syfe-status-reset-styles")?.addEventListener("click", async () => {
        if (!window.confirm("确定清除所有状态栏条目的显示模式与文本改写规则吗？（不会改变隐藏与排序）")) return;
        const items = listStatusItems();
        for (const item of items) {
            if (item.mode !== "full") await setStatusItemMode(plugin, item.key, "full");
            if (item.rules.length) await setStatusItemRules(plugin, item.key, []);
        }
        render();
        showMessage("已清除全部显示模式与改写规则", 2400, "info");
    });
    layoutSel.addEventListener("change", () => {
        const value = layoutSel.value === "max" ? "max" : "default";
        void setStatusBarLayout(plugin, value).then(() => {
            showMessage(value === "max" ? "已切换为宽屏状态栏布局" : "已恢复默认状态栏布局", 2000, "info");
        });
    });
    root.querySelector("#syfe-status-diagnostics")?.addEventListener("click", () => {
        rememberOpen();
        void copyRibbonDiagnostics(plugin);
    });
    render();
}