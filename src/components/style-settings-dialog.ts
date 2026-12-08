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
    type StyleVarDef,
} from "../utils/style-settings";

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
        <div class="syfe-style__actions">
            <button class="b3-button b3-button--outline" id="syfe-style-reset">全部重置</button>
            <span class="syfe-orphan__status" id="syfe-style-status">已自动保存</span>
        </div>`;

    const statusEl = host.querySelector("#syfe-style-status") as HTMLElement;
    const markSaved = () => {
        statusEl.textContent = "已自动保存";
    };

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
