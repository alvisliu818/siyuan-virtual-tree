// 外观变量设置：实时预览 + 自动保存 + 一键重置。
// 表单本身可嵌入主设置面板；独立对话框只是薄壳，不再各自维护一套控件。
import {Dialog} from "siyuan";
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
    resetCssStyleSettingSection,
    refreshCssStyleSettings,
    type StyleVarDef,
} from "../utils/style-settings";
import {
    cssColorLooksValid,
    type StyleSettingDef,
    type StyleSettingSection,
} from "../utils/style-settings-scan";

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
        input.addEventListener("change", () => emit(input.checked));
        const text = document.createElement("span");
        text.textContent = input.checked ? "已启用" : "未启用";
        input.addEventListener("change", () => {
            text.textContent = input.checked ? "已启用" : "未启用";
        });
        label.append(input, text);
        wrap.appendChild(label);
        return wrap;
    }
    if (def.type === "class-select" || def.type === "variable-select") {
        const select = document.createElement("select");
        select.className = "b3-select syfe-cssset__select";
        const current = String(value ?? "");
        if (def.type === "class-select" || def.allowEmpty || !def.options.some(o => o.value === current)) {
            const blank = document.createElement("option");
            blank.value = "";
            blank.textContent = def.type === "class-select" ? "（不启用）" : "（默认）";
            select.appendChild(blank);
        }
        for (const option of def.options) {
            const opt = document.createElement("option");
            opt.value = option.value;
            opt.textContent = option.label;
            select.appendChild(opt);
        }
        select.value = current;
        select.addEventListener("change", () => emit(select.value));
        wrap.appendChild(select);
        return wrap;
    }
    if (def.type === "variable-number" || def.type === "variable-number-slider") {
        const raw = String(value ?? def.defaultValue ?? "0");
        const num = document.createElement("input");
        num.type = def.type === "variable-number-slider" ? "range" : "number";
        num.className = def.type === "variable-number-slider" ? "syfe-cssset__range" : "b3-text-field syfe-cssset__number";
        if (def.min !== undefined) num.min = String(def.min);
        if (def.max !== undefined) num.max = String(def.max);
        num.step = String(def.step ?? (def.type === "variable-number-slider" ? 1 : "any"));
        num.value = raw;
        const readout = document.createElement("span");
        readout.className = "syfe-cssset__readout";
        readout.textContent = raw;
        num.addEventListener("input", () => {
            readout.textContent = num.value;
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
        text.placeholder = def.format === "hsl" ? "hsl(...)" : "#RRGGBB / rgb(...)";
        text.value = String(value ?? "");
        const hex = normalizeHex(String(value ?? ""));
        color.value = hex || "#000000";
        let timer: number | undefined;
        const commit = (next: string) => {
            if (!next.trim()) {
                emit("");
                return;
            }
            if (!cssColorLooksValid(next)) return;
            emit(next);
            if (cssColorLooksValid(next)) {
                const parsed = normalizeHex(next);
                if (parsed) color.value = parsed;
            }
        };
        text.addEventListener("input", () => {
            if (timer) window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                timer = undefined;
                commit(text.value);
            }, 250);
        });
        color.addEventListener("input", () => {
            text.value = color.value;
            emit(color.value);
        });
        wrap.append(color, text);
        return wrap;
    }
    // variable-text 与未知变量类型统一按文本输入
    const input = document.createElement("input");
    input.type = "text";
    input.className = "b3-text-field syfe-cssset__text";
    input.spellcheck = false;
    input.value = String(value ?? "");
    input.placeholder = def.format || "值";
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

function renderCssSettingsPanel(host: HTMLElement): void {
    host.innerHTML = "";
    const meta = getCssStyleSettingMeta();
    const sections = getCssStyleSettingSections();
    const head = document.createElement("div");
    head.className = "syfe-cssset__head";
    const info = document.createElement("div");
    info.className = "syfe-cssset__title";
    info.textContent = "CSS 片段自定义设置（@settings）";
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
    head.append(info, refresh);
    host.appendChild(head);

    if (meta.errors.length) {
        const err = document.createElement("div");
        err.className = "syfe-cssset__error";
        err.textContent = meta.errors.join("；");
        host.appendChild(err);
    }
    if (!sections.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-cssset__hint";
        empty.textContent = "未在已启用的 CSS 片段里发现 /* @settings ... */ 声明。可在 CSS 片段里按 Style Settings 格式添加 @settings 注释后点「重新扫描 CSS 片段」。";
        host.appendChild(empty);
        return;
    }
    for (const section of sections) host.appendChild(renderCssSection(section));
}

function renderCssSection(section: StyleSettingSection): HTMLElement {
    const card = document.createElement("div");
    card.className = "syfe-cssset__section";
    card.dataset.sectionId = section.id;
    const head = document.createElement("div");
    head.className = "syfe-cssset__section-head";
    const title = document.createElement("div");
    title.className = "syfe-cssset__section-title";
    const strong = document.createElement("b");
    strong.textContent = section.name;
    const small = document.createElement("span");
    small.textContent = `来源：${section.sourceName}`;
    title.append(strong, small);
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "b3-button b3-button--text";
    reset.textContent = "重置本段";
    reset.addEventListener("click", () => {
        resetCssStyleSettingSection(section.id);
        const parent = card.parentElement;
        if (parent) renderCssSettingsPanel(parent);
    });
    head.append(title, reset);
    card.appendChild(head);

    for (const def of section.settings) {
        if (def.type === "heading") {
            const h = document.createElement("div");
            h.className = `syfe-cssset__heading syfe-cssset__heading--${def.level || 2}`;
            h.textContent = def.title;
            card.appendChild(h);
            continue;
        }
        if (def.type === "info-text") {
            const p = document.createElement("div");
            p.className = "syfe-cssset__info";
            p.textContent = def.description || def.title;
            card.appendChild(p);
            continue;
        }
        const row = document.createElement("div");
        row.className = "syfe-cssset__row";
        row.dataset.settingId = def.id;
        const label = document.createElement("div");
        label.className = "syfe-cssset__label";
        const name = document.createElement("b");
        name.textContent = def.title;
        const sub = document.createElement("span");
        const kindLabel: Record<string, string> = {
            "class-toggle": `class · ${def.id}`,
            "class-select": `class 选择 · ${def.id}`,
            "variable-text": `--${def.id.replace(/^--/, "")}`,
            "variable-number": `--${def.id.replace(/^--/, "")}`,
            "variable-number-slider": `--${def.id.replace(/^--/, "")}`,
            "variable-select": `--${def.id.replace(/^--/, "")}`,
            "variable-color": `--${def.id.replace(/^--/, "")}`,
        };
        sub.textContent = (kindLabel[def.type] || def.type) + (def.description ? ` · ${def.description}` : "");
        label.append(name, sub);
        row.append(label, controlForSetting(def));
        card.appendChild(row);
    }
    return card;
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
        if (host.isConnected) renderCssSettingsPanel(cssSettingsHost);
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
