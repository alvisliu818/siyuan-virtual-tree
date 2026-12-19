// 外观变量设置：实时预览 + 自动保存 + 一键重置。
// 表单本身可嵌入主设置面板；独立对话框只是薄壳，不再各自维护一套控件。
// Style Settings 部分兼容 @settings 全量类型：明暗双色、8 种颜色输出格式、渐变变量、
// 可折叠分级标题、Markdown 说明、搜索过滤、导入导出与逐项重置。
import {Dialog, showMessage} from "siyuan";
import {
    STYLE_VARS,
    getStyleValue,
    getCustomStyleVars,
    setStyleValue,
    setCustomStyleVars,
    resetStyleSettings,
    getCssStyleSettingSections,
    getCssStyleSettingMeta,
    getCssStyleSettingValue,
    setCssStyleSettingValue,
    resetCssStyleSettingValue,
    resetCssStyleSettingSection,
    refreshCssStyleSettings,
    exportCssStyleSettings,
    importCssStyleSettings,
    type StyleVarDef,
} from "../utils/style-settings";
import {
    cssColorLooksValid,
    parseStyleColor,
    type StyleSettingDef,
    type StyleSettingSection,
} from "../utils/style-settings-scan";

let cssFilter = "";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function normalizeHex(v: string): string {
    const s = v.trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s;
    if (/^#[0-9a-f]{3}$/i.test(s)) {
        return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
    }
    return "";
}

function colorInputHex(v: string): string {
    const direct = normalizeHex(v);
    if (direct) return direct;
    const p = parseStyleColor(v);
    if (!p) return "";
    const part = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0");
    return `#${part(p.r)}${part(p.g)}${part(p.b)}`;
}

function renderInlineMarkdown(raw: string): string {
    const safeUrl = (url: string): string => /^(https?:|mailto:)/i.test(url) ? url : "#";
    return escapeHTML(raw)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/__([^_]+)__/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) =>
            `<a href="${escapeHTML(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${label}</a>`);
}

/** 轻量安全 Markdown（仅加粗/斜体/行内代码/链接/换行），用于 info-text markdown:true。 */
function renderMarkdown(raw: string): string {
    return String(raw || "").split(/\r?\n/).map(line => {
        if (!line.trim()) return "<br>";
        let text = line;
        let prefix = "";
        const heading = /^(#{1,4})\s+(.*)$/.exec(text);
        if (heading) {
            const level = Math.min(6, heading[1].length + 3);
            return `<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`;
        }
        const li = /^\s*[-*+]\s+(.*)$/.exec(text);
        if (li) return `<div class="syfe-cssset__md-li">• ${renderInlineMarkdown(li[1])}</div>`;
        if (text.startsWith("> ")) prefix = "▎ ";
        text = text.replace(/^>\s?/, "");
        return `<div>${prefix}${renderInlineMarkdown(text)}</div>`;
    }).join("");
}

function themedColorRow(def: StyleSettingDef, mode: "light" | "dark"): HTMLElement {
    const row = document.createElement("div");
    row.className = "syfe-cssset__themed-row";
    const tag = document.createElement("span");
    tag.className = "syfe-cssset__themed-tag";
    tag.textContent = mode === "light" ? "浅色" : "深色";
    const color = document.createElement("input");
    color.type = "color";
    color.className = "syfe-cssset__color";
    color.title = mode === "light" ? "浅色主题颜色" : "深色主题颜色";
    const text = document.createElement("input");
    text.type = "text";
    text.className = "b3-text-field syfe-cssset__colortext";
    text.spellcheck = false;
    text.placeholder = "#RRGGBB / rgb(...) / hsl(...)";
    const fallback = String(mode === "light" ? (def.defaultLight ?? "#000000") : (def.defaultDark ?? "#000000"));
    const current = String(getCssStyleSettingValue(def, mode) ?? "");
    text.value = current;
    color.value = colorInputHex(current) || colorInputHex(fallback) || "#000000";
    let timer: number | undefined;
    const commit = (next: string) => {
        if (!next.trim()) {
            setCssStyleSettingValue(def, "", mode);
            return;
        }
        if (!cssColorLooksValid(next)) return;
        setCssStyleSettingValue(def, next, mode);
        const hex = colorInputHex(next);
        if (hex) color.value = hex;
    };
    text.addEventListener("input", () => {
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
            timer = undefined;
            commit(text.value);
        }, 220);
    });
    text.addEventListener("change", () => commit(text.value));
    color.addEventListener("input", () => {
        text.value = color.value;
        setCssStyleSettingValue(def, color.value, mode);
    });
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "syfe-cssset__reset";
    reset.title = "恢复默认";
    reset.textContent = "↺";
    reset.addEventListener("click", () => {
        resetCssStyleSettingValue(def, mode);
        text.value = fallback;
        color.value = colorInputHex(fallback) || "#000000";
    });
    row.append(tag, color, text, reset);
    return row;
}

function controlForSetting(def: StyleSettingDef): HTMLElement {
    const value = getCssStyleSettingValue(def);
    const wrap = document.createElement("div");
    wrap.className = "syfe-cssset__control";
    const emit = (next: string | boolean) => setCssStyleSettingValue(def, next);

    if (def.type === "class-toggle") {
        const label = document.createElement("label");
        label.className = "syfe-cssset__switch";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.className = "b3-switch";
        input.checked = value === true;
        const text = document.createElement("span");
        text.textContent = input.checked ? "已启用" : "未启用";
        input.addEventListener("change", () => {
            text.textContent = input.checked ? "已启用" : "未启用";
            emit(input.checked);
        });
        label.append(input, text);
        wrap.appendChild(label);
        return wrap;
    }
    if (def.type === "class-select" || def.type === "variable-select") {
        const select = document.createElement("select");
        select.className = "b3-select syfe-cssset__select";
        const current = String(value ?? "");
        if ((def.type === "class-select" && def.allowEmpty) || (def.type === "variable-select" && (def.allowEmpty || !def.options.some(o => o.value === current)))) {
            const blank = document.createElement("option");
            blank.value = def.type === "class-select" ? "none" : "";
            blank.textContent = def.type === "class-select" ? "（不启用）" : "（默认）";
            select.appendChild(blank);
        }
        for (const option of def.options) {
            const opt = document.createElement("option");
            opt.value = option.value;
            opt.textContent = option.label;
            select.appendChild(opt);
        }
        select.value = current === "" && def.type === "class-select" && def.allowEmpty ? "none" : current;
        select.addEventListener("change", () => emit(select.value));
        wrap.appendChild(select);
        return wrap;
    }
    if (def.type === "variable-number" || def.type === "variable-number-slider") {
        const raw = String(value ?? def.defaultValue ?? "0");
        const suffix = def.format || "";
        const num = document.createElement("input");
        num.type = def.type === "variable-number-slider" ? "range" : "number";
        num.className = def.type === "variable-number-slider" ? "syfe-cssset__range" : "b3-text-field syfe-cssset__number";
        if (def.min !== undefined) num.min = String(def.min);
        if (def.max !== undefined) num.max = String(def.max);
        num.step = String(def.step ?? (def.type === "variable-number-slider" ? 1 : "any"));
        num.value = raw;
        const readout = document.createElement("span");
        readout.className = "syfe-cssset__readout";
        readout.textContent = `${raw}${suffix}`;
        num.addEventListener("input", () => {
            readout.textContent = `${num.value}${suffix}`;
            emit(num.value);
        });
        wrap.append(num, readout);
        return wrap;
    }
    if (def.type === "variable-color") {
        const color = document.createElement("input");
        color.type = "color";
        color.className = "syfe-cssset__color";
        const text = document.createElement("input");
        text.type = "text";
        text.className = "b3-text-field syfe-cssset__colortext";
        text.spellcheck = false;
        text.placeholder = def.format === "hsl" || String(def.format || "").startsWith("hsl")
            ? "hsl(...)"
            : "#RRGGBB / rgb(...)";
        text.value = String(value ?? "");
        const hex = colorInputHex(String(value ?? "")) || colorInputHex(String(def.defaultValue ?? "")) || "#000000";
        color.value = hex;
        let timer: number | undefined;
        const commit = (next: string) => {
            if (!next.trim()) {
                emit("");
                return;
            }
            if (!cssColorLooksValid(next)) return;
            emit(next);
            const parsed = colorInputHex(next);
            if (parsed) color.value = parsed;
        };
        text.addEventListener("input", () => {
            if (timer) window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                timer = undefined;
                commit(text.value);
            }, 220);
        });
        text.addEventListener("change", () => commit(text.value));
        color.addEventListener("input", () => {
            text.value = color.value;
            emit(color.value);
        });
        wrap.append(color, text);
        return wrap;
    }
    if (def.type === "variable-themed-color") {
        const themed = document.createElement("div");
        themed.className = "syfe-cssset__themed";
        themed.append(themedColorRow(def, "light"), themedColorRow(def, "dark"));
        wrap.appendChild(themed);
        return wrap;
    }
    if (def.type === "color-gradient") {
        const preview = document.createElement("div");
        preview.className = "syfe-cssset__gradient";
        const from = def.gradientFrom || "";
        const to = def.gradientTo || "";
        const swatch = document.createElement("span");
        swatch.className = "syfe-cssset__gradient-swatch";
        swatch.style.background = `linear-gradient(90deg, var(--${from.replace(/^--/, "")}), var(--${to.replace(/^--/, "")}))`;
        const label = document.createElement("span");
        label.className = "syfe-cssset__gradient-label";
        const pad = def.gradientPad ?? 0;
        const firstKey = String(0).padStart(pad, "0");
        const lastKey = String(100).padStart(pad, "0");
        label.textContent = `→ --${def.id}-${firstKey} … --${def.id}-${lastKey}（步长 ${def.gradientStep || 1}）`;
        preview.append(swatch, label);
        return preview;
    }
    // variable-text 与未知变量类型统一按文本输入
    const input = document.createElement("input");
    input.type = "text";
    input.className = "b3-text-field syfe-cssset__text";
    input.spellcheck = false;
    input.value = String(value ?? "");
    input.placeholder = def.quotes ? "值（输出会加引号）" : "值";
    let timer: number | undefined;
    input.addEventListener("input", () => {
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
            timer = undefined;
            emit(input.value);
        }, 200);
    });
    input.addEventListener("change", () => emit(input.value));
    wrap.appendChild(input);
    return wrap;
}

const KIND_LABELS: Record<string, string> = {
    "class-toggle": "class · ",
    "class-select": "class 选择 · ",
    "variable-text": "--",
    "variable-number": "--",
    "variable-number-slider": "--",
    "variable-select": "--",
    "variable-color": "--",
    "variable-themed-color": "--",
    "color-gradient": "渐变变量 · --",
};

function kindSubtitle(def: StyleSettingDef): string {
    const prefix = KIND_LABELS[def.type] || def.type;
    const idPart = def.type.startsWith("class") ? def.id : `${prefix}${def.id.replace(/^--/, "")}`;
    const bits: string[] = [def.type.startsWith("class") ? `${KIND_LABELS[def.type]}${def.id}` : idPart];
    if (def.type === "variable-color" || def.type === "variable-themed-color") {
        bits.push(`格式 ${def.format || "hex"}${def.opacity ? " · 带透明度" : ""}`);
        if (def.altFormat.length) bits.push(`备用格式 ${def.altFormat.map(a => `${a.id}:${a.format}`).join(", ")}`);
    } else if (def.type === "color-gradient") {
        bits.push(`${def.gradientFrom || "?"} → ${def.gradientTo || "?"}${def.gradientPad ? ` · 补零 ${def.gradientPad}` : ""}`);
    } else if (def.type === "variable-number" || def.type === "variable-number-slider") {
        if (def.format) bits.push(`后缀 ${def.format}`);
    } else if (def.quotes) {
        bits.push("输出加引号");
    }
    return bits.filter(Boolean).join(" · ");
}

function isEditableDef(def: StyleSettingDef): boolean {
    return def.type !== "heading" && def.type !== "info-text" && def.type !== "color-gradient";
}

function buildRow(def: StyleSettingDef, onReset: () => void): HTMLElement {
    const row = document.createElement("div");
    row.className = "syfe-cssset__row";
    row.dataset.settingId = def.id;
    row.dataset.settingType = def.type;
    const label = document.createElement("div");
    label.className = "syfe-cssset__label";
    const name = document.createElement("b");
    name.textContent = def.title;
    const sub = document.createElement("span");
    sub.textContent = kindSubtitle(def) + (def.description ? ` · ${def.description}` : "");
    label.append(name, sub);
    const controlWrap = document.createElement("div");
    controlWrap.className = "syfe-cssset__controlwrap";
    controlWrap.appendChild(controlForSetting(def));
    if (isEditableDef(def) && def.type !== "variable-themed-color") {
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "syfe-cssset__reset";
        reset.title = "恢复默认";
        reset.setAttribute("aria-label", `恢复 ${def.title} 默认值`);
        reset.textContent = "↺";
        reset.addEventListener("click", () => {
            resetCssStyleSettingValue(def);
            onReset();
        });
        controlWrap.appendChild(reset);
    }
    row.append(label, controlWrap);
    return row;
}

interface GroupNode {
    def?: StyleSettingDef;
    children: GroupNode[];
}

function buildSettingTree(settings: StyleSettingDef[]): GroupNode[] {
    const root: GroupNode = {children: []};
    const stack: GroupNode[] = [root];
    for (const def of settings) {
        if (def.type === "heading") {
            const level = def.level || 2;
            while (stack.length > 1 && ((stack[stack.length - 1].def?.level || 0) >= level)) {
                stack.pop();
            }
            const node: GroupNode = {def, children: []};
            stack[stack.length - 1].children.push(node);
            stack.push(node);
        } else {
            stack[stack.length - 1].children.push({def, children: []});
        }
    }
    return root.children;
}

function defMatches(def: StyleSettingDef, q: string): boolean {
    if (!q) return true;
    const hay = [def.title, def.description, def.id, def.type, def.sectionName, def.format || "", def.gradientFrom || "", def.gradientTo || ""]
        .join(" ").toLowerCase();
    return q.split(/\s+/).filter(Boolean).every(part => hay.includes(part));
}

function nodeVisible(node: GroupNode, q: string): boolean {
    if (!q) return true;
    if (node.def && defMatches(node.def, q)) return true;
    return node.children.some(child => nodeVisible(child, q));
}

function renderNode(node: GroupNode, q: string, onReset: () => void, forceAll = false): HTMLElement | null {
    if (!node.def) {
        // 不应出现的空节点
        const frag = document.createElement("div");
        for (const child of node.children) {
            const el = renderNode(child, q, onReset, forceAll);
            if (el) frag.appendChild(el);
        }
        return frag.childElementCount ? frag : null;
    }
    const def = node.def;
    if (def.type === "heading") {
        const ownMatch = forceAll || defMatches(def, q);
        if (q && !ownMatch && !nodeVisible(node, q)) return null;
        const group = document.createElement("details");
        group.className = "syfe-cssset__group";
        group.dataset.headingId = def.id;
        group.open = q ? true : !(def.collapsed === true);
        const summary = document.createElement("summary");
        summary.className = `syfe-cssset__heading syfe-cssset__heading--${def.level || 2}`;
        summary.textContent = def.title;
        group.appendChild(summary);
        const body = document.createElement("div");
        body.className = "syfe-cssset__group-body";
        const childForce = forceAll || (!!q && ownMatch);
        for (const child of node.children) {
            const el = renderNode(child, q, onReset, childForce);
            if (el) body.appendChild(el);
        }
        if (!body.childElementCount && q && !ownMatch) return null;
        group.appendChild(body);
        return group;
    }
    if (q && !forceAll && !defMatches(def, q)) return null;
    if (def.type === "info-text") {
        const p = document.createElement("div");
        p.className = "syfe-cssset__info" + (def.markdown ? " syfe-cssset__info--md" : "");
        p.dataset.settingId = def.id;
        if (def.markdown) {
            p.innerHTML = renderMarkdown(def.description || def.title);
        } else {
            p.textContent = def.description || def.title;
        }
        return p;
    }
    return buildRow(def, onReset);
}

function openCssImportDialog(onDone: () => void): void {
    const dialog = new Dialog({
        title: "导入样式配置",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-cssset__io">
            <div class="syfe-cssset__io-hint">导入整个或部分 @settings 配置。同名设置会覆盖，未出现的设置保持不变；兼容 Obsidian Style Settings 导出的 @@ 键。</div>
            <textarea class="b3-text-field fn__block syfe-cssset__io-text" id="syfe-css-import-text" rows="9" spellcheck="false" placeholder="粘贴配置 JSON…"></textarea>
            <div class="syfe-cssset__io-row">
                <input type="file" id="syfe-css-import-file" accept=".json,application/json" />
                <span class="syfe-cssset__io-error" id="syfe-css-import-error"></span>
            </div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-css-import-cancel">取消</button>
            <button class="b3-button b3-button--text" id="syfe-css-import-ok">导入</button>
        </div>`,
    });
    const root = dialog.element;
    const textarea = root.querySelector("#syfe-css-import-text") as HTMLTextAreaElement;
    const fileInput = root.querySelector("#syfe-css-import-file") as HTMLInputElement;
    const errorEl = root.querySelector("#syfe-css-import-error") as HTMLElement;
    const doImport = (text: string) => {
        const raw = text.trim();
        if (!raw) {
            errorEl.textContent = "配置为空";
            return;
        }
        try {
            const parsed = JSON.parse(raw);
            const result = importCssStyleSettings(parsed);
            showMessage(`导入完成：更新 ${result.imported} 项${result.ignored ? `，忽略 ${result.ignored} 项` : ""}`);
            dialog.destroy();
            onDone();
        } catch (e) {
            errorEl.textContent = `导入失败：${(e as Error)?.message || e}`;
        }
    };
    root.querySelector("#syfe-css-import-cancel")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-css-import-ok")?.addEventListener("click", () => doImport(textarea.value));
    fileInput?.addEventListener("change", () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            const text = String(reader.result || "");
            textarea.value = text;
            doImport(text);
        };
        reader.onerror = () => { errorEl.textContent = "读取文件失败"; };
        reader.readAsText(file);
    });
}

function openCssExportDialog(): void {
    const output = JSON.stringify(exportCssStyleSettings(), null, 2);
    const dialog = new Dialog({
        title: "导出样式配置",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-cssset__io">
            <div class="syfe-cssset__io-hint">当前已保存的 @settings 配置。可复制或下载为 style-settings.json。</div>
            <textarea class="b3-text-field fn__block syfe-cssset__io-text" id="syfe-css-export-text" rows="11" readonly spellcheck="false"></textarea>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-css-export-close">关闭</button>
            <button class="b3-button b3-button--outline" id="syfe-css-export-download">下载 style-settings.json</button>
            <button class="b3-button b3-button--text" id="syfe-css-export-copy">复制到剪贴板</button>
        </div>`,
    });
    const root = dialog.element;
    const textarea = root.querySelector("#syfe-css-export-text") as HTMLTextAreaElement;
    textarea.value = output;
    root.querySelector("#syfe-css-export-close")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-css-export-copy")?.addEventListener("click", async () => {
        try {
            if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(output);
            } else {
                textarea.select();
                textarea.setSelectionRange(0, 99999);
                document.execCommand("copy");
            }
            showMessage("已复制样式配置");
        } catch {
            textarea.select();
            textarea.setSelectionRange(0, 99999);
            document.execCommand("copy");
            showMessage("已复制样式配置");
        }
    });
    root.querySelector("#syfe-css-export-download")?.addEventListener("click", () => {
        const blob = new Blob([output], {type: "application/json;charset=utf-8"});
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "style-settings.json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
}

function renderCssSettingsPanel(host: HTMLElement): void {
    host.innerHTML = "";
    const meta = getCssStyleSettingMeta();
    const sections = getCssStyleSettingSections();
    const head = document.createElement("div");
    head.className = "syfe-cssset__head";
    const info = document.createElement("div");
    info.className = "syfe-cssset__title";
    info.textContent = "CSS 片段自定义设置（@settings）";
    const actions = document.createElement("div");
    actions.className = "syfe-cssset__actions";
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.id = "syfe-cssset-import";
    importBtn.className = "b3-button b3-button--outline";
    importBtn.textContent = "导入";
    importBtn.addEventListener("click", () => openCssImportDialog(() => renderCssSettingsPanel(host)));
    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.id = "syfe-cssset-export";
    exportBtn.className = "b3-button b3-button--outline";
    exportBtn.textContent = "导出";
    exportBtn.addEventListener("click", () => openCssExportDialog());
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "b3-button b3-button--outline";
    refresh.id = "syfe-cssset-refresh";
    refresh.textContent = "重新扫描 CSS 片段";
    refresh.addEventListener("click", async () => {
        refresh.disabled = true;
        await refreshCssStyleSettings();
        refresh.disabled = false;
        renderCssSettingsPanel(host);
    });
    actions.append(importBtn, exportBtn, refresh);
    head.append(info, actions);
    host.appendChild(head);

    if (meta.errors.length) {
        const err = document.createElement("div");
        err.className = "syfe-cssset__error";
        err.textContent = meta.errors.join("；");
        host.appendChild(err);
    }
    if (meta.warnings?.length) {
        const warn = document.createElement("div");
        warn.className = "syfe-cssset__warnings";
        warn.textContent = `解析提示：${meta.warnings.join("；")}`;
        host.appendChild(warn);
    }
    if (!sections.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-cssset__hint";
        empty.textContent = "未在已启用的 CSS 片段里发现 /* @settings ... */ 声明。可在 CSS 片段里按 Style Settings 格式添加 @settings 注释后点「重新扫描 CSS 片段」。";
        host.appendChild(empty);
        return;
    }

    const searchRow = document.createElement("div");
    searchRow.className = "syfe-cssset__searchrow";
    const search = document.createElement("input");
    search.type = "search";
    search.id = "syfe-cssset-search";
    search.className = "b3-text-field syfe-cssset__search";
    search.placeholder = "搜索 Style Settings…";
    search.value = cssFilter;
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "b3-button b3-button--text syfe-cssset__searchclear";
    clear.textContent = "清除搜索";
    clear.hidden = !cssFilter;
    const count = document.createElement("span");
    count.className = "syfe-cssset__searchcount";
    searchRow.append(search, clear, count);
    host.appendChild(searchRow);

    const list = document.createElement("div");
    list.className = "syfe-cssset__list";
    host.appendChild(list);

    const renderList = () => {
        list.innerHTML = "";
        const q = cssFilter.trim().toLowerCase();
        let shownSections = 0;
        let shownSettings = 0;
        for (const section of sections) {
            const tree = buildSettingTree(section.settings);
            const sectionNameMatch = !!q && section.name.toLowerCase().includes(q);
            const visibleTree = !q || sectionNameMatch ? tree : tree.filter(node => nodeVisible(node, q));
            if (q && !sectionNameMatch && !visibleTree.length) continue;
            shownSections++;
            const card = document.createElement("div");
            card.className = "syfe-cssset__section";
            card.dataset.sectionId = section.id;
            const headEl = document.createElement("div");
            headEl.className = "syfe-cssset__section-head";
            const fold = document.createElement("button");
            fold.type = "button";
            fold.className = "syfe-cssset__section-fold";
            fold.setAttribute("aria-expanded", "true");
            fold.title = "折叠/展开本节";
            fold.textContent = "▾";
            const title = document.createElement("div");
            title.className = "syfe-cssset__section-title";
            const strong = document.createElement("b");
            strong.textContent = section.name;
            const small = document.createElement("span");
            small.textContent = `来源：${section.sourceName}`;
            title.append(strong, small);
            const spacer = document.createElement("div");
            spacer.className = "syfe-cssset__section-spacer";
            const reset = document.createElement("button");
            reset.type = "button";
            reset.className = "b3-button b3-button--text";
            reset.textContent = "重置本段";
            reset.addEventListener("click", () => {
                resetCssStyleSettingSection(section.id);
                renderList();
            });
            headEl.append(fold, title, spacer, reset);
            card.appendChild(headEl);
            const body = document.createElement("div");
            body.className = "syfe-cssset__section-body";
            const rerender = () => renderList();
            for (const node of visibleTree) {
                const el = renderNode(node, q, rerender);
                if (el) body.appendChild(el);
            }
            if (q) {
                shownSettings += body.querySelectorAll(".syfe-cssset__row, .syfe-cssset__info").length;
            } else {
                shownSettings += body.querySelectorAll(".syfe-cssset__row, .syfe-cssset__info").length;
            }
            fold.addEventListener("click", () => {
                const collapsed = card.classList.toggle("is-collapsed");
                fold.textContent = collapsed ? "▸" : "▾";
                fold.setAttribute("aria-expanded", collapsed ? "false" : "true");
                body.style.display = collapsed ? "none" : "";
            });
            card.appendChild(body);
            list.appendChild(card);
        }
        if (q && !shownSections) {
            const none = document.createElement("div");
            none.className = "syfe-cssset__empty";
            none.textContent = `没有匹配「${cssFilter.trim()}」的设置`;
            list.appendChild(none);
        }
        count.textContent = q ? `匹配 ${shownSettings} 项` : `共 ${sections.length} 段 · ${sections.reduce((n, s) => n + s.settings.length, 0)} 项`;
    };
    let searchTimer: number | undefined;
    search.addEventListener("input", () => {
        if (searchTimer) window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(() => {
            searchTimer = undefined;
            cssFilter = search.value;
            clear.hidden = !cssFilter.trim();
            renderList();
        }, 160);
    });
    clear.addEventListener("click", () => {
        cssFilter = "";
        search.value = "";
        clear.hidden = true;
        renderList();
        search.focus();
    });
    renderList();
}

/** 构建外观变量表单；自动保存，无需页面级 save 回调。 */
export function createStyleSettingsPanel(): HTMLElement {
    const rows = STYLE_VARS.map(def => {
        const value = getStyleValue(def.key);
        const shown = value || def.fallback;
        const color = def.kind === "color" ? (normalizeHex(shown) || def.fallback) : "";
        return `<div class="syfe-style__row" data-key="${escapeHTML(def.key)}">
            <div class="syfe-style__label">
                <b>${escapeHTML(def.label)}</b>
                <span>${escapeHTML(def.key)}${def.hint ? ` · ${escapeHTML(def.hint)}` : ""}</span>
            </div>
            <div class="syfe-style__control">
                ${def.kind === "color" ? `<input type="color" class="syfe-style__color" value="${color}" aria-label="${escapeHTML(def.label)}">` : ""}
                <input type="text" class="b3-text-field syfe-style__text" value="${escapeHTML(shown)}" spellcheck="false" aria-label="${escapeHTML(def.label)}">
            </div>
        </div>`;
    }).join("");

    const customText = getCustomStyleVars().map(v => `${v.key}: ${v.value}`).join("\n");
    const host = document.createElement("div");
    host.className = "syfe-style syfe-style--embedded";
    host.innerHTML = `
        <div class="syfe-orphan__hint">直接覆盖思源主题 CSS 变量，改动实时生效并自动保存；清空输入框恢复主题默认值。只覆盖下面列出的变量，不改主题文件。</div>
        <div class="syfe-style__list">${rows}</div>
        <div class="syfe-style__custom">
            <div class="syfe-style__custom-title">自定义变量 <span>每行一个 <code>--变量名: 值</code>，可覆盖任意主题变量；同名时优先于上面的固定项</span></div>
            <textarea class="b3-text-field fn__block syfe-style__custom-text" id="syfe-style-custom" rows="5" spellcheck="false" placeholder="--b3-theme-primary-light: #e8f0fe&#10;--b3-border-radius: 8px">${escapeHTML(customText)}</textarea>
            <div class="syfe-style__custom-actions">
                <button class="b3-button b3-button--outline" id="syfe-style-custom-apply">应用自定义变量</button>
                <span class="syfe-orphan__status" id="syfe-style-custom-status"></span>
            </div>
        </div>
        <div class="syfe-cssset" id="syfe-csssettings"></div>
        <div class="syfe-style__actions">
            <button class="b3-button b3-button--outline" id="syfe-style-reset">全部重置</button>
            <span class="syfe-orphan__status" id="syfe-style-status">已自动保存</span>
        </div>`;

    const statusEl = host.querySelector("#syfe-style-status") as HTMLElement;
    const markSaved = () => {
        statusEl.textContent = "已自动保存";
    };
    const cssSettingsHost = host.querySelector("#syfe-csssettings") as HTMLElement;
    renderCssSettingsPanel(cssSettingsHost);
    void refreshCssStyleSettings().then(() => {
        renderCssSettingsPanel(cssSettingsHost);
    });

    host.querySelectorAll<HTMLElement>(".syfe-style__row").forEach(row => {
        const key = row.dataset.key || "";
        const def = STYLE_VARS.find(v => v.key === key) as StyleVarDef | undefined;
        if (!def) return;
        const colorInput = row.querySelector(".syfe-style__color") as HTMLInputElement | null;
        const textInput = row.querySelector(".syfe-style__text") as HTMLInputElement;
        textInput.addEventListener("input", () => {
            setStyleValue(key, textInput.value);
            if (colorInput) {
                const hex = normalizeHex(textInput.value);
                if (hex) colorInput.value = hex;
            }
            markSaved();
        });
        colorInput?.addEventListener("input", () => {
            textInput.value = colorInput.value;
            setStyleValue(key, colorInput.value);
            markSaved();
        });
    });

    host.querySelector("#syfe-style-custom-apply")?.addEventListener("click", () => {
        const textarea = host.querySelector("#syfe-style-custom") as HTMLTextAreaElement;
        const customStatus = host.querySelector("#syfe-style-custom-status") as HTMLElement;
        const map: Record<string, string> = {};
        for (const line of textarea.value.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const idx = trimmed.indexOf(":");
            if (idx <= 0) continue;
            map[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
        }
        const res = setCustomStyleVars(map);
        markSaved();
        customStatus.textContent = res.ignored.length
            ? `已应用 ${res.applied} 个；忽略 ${res.ignored.length} 个格式不正确的键`
            : `已应用 ${res.applied} 个自定义变量`;
    });

    host.querySelector("#syfe-style-reset")?.addEventListener("click", () => {
        resetStyleSettings();
        renderCssSettingsPanel(cssSettingsHost);
        statusEl.textContent = "已恢复主题默认值";
    });

    return host;
}

/** 兼容入口：命令/旧按钮仍可打开独立对话框；主设置面板用 createStyleSettingsPanel 内嵌。 */
export function openStyleSettingsDialog(): void {
    const panel = createStyleSettingsPanel();
    const dialog = new Dialog({
        title: "外观变量",
        content: `<div class="b3-dialog__content syfe-style__host"></div>`,
        width: "720px",
        height: "680px",
    });
    dialog.element.querySelector(".syfe-style__host")?.appendChild(panel);
}