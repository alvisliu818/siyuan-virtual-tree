// 外观变量对话框:实时预览 + 自动保存 + 一键重置。
import {Dialog, showMessage} from "siyuan";
import {STYLE_VARS, getStyleValue, setStyleValue, resetStyleSettings, type StyleVarDef} from "../utils/style-settings";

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

export function openStyleSettingsDialog(): void {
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

    const dialog = new Dialog({
        title: "外观变量",
        content: `<div class="b3-dialog__content syfe-style">
            <div class="syfe-orphan__hint">直接覆盖思源主题 CSS 变量，改动实时生效并自动保存；清空输入框恢复主题默认值。只覆盖下面列出的变量，不改主题文件。</div>
            <div class="syfe-style__list">${rows}</div>
            <div class="syfe-style__actions">
                <button class="b3-button b3-button--outline" id="syfe-style-reset">全部重置</button>
                <span class="syfe-orphan__status" id="syfe-style-status">已自动保存</span>
            </div>
        </div>`,
        width: "720px",
        height: "680px",
    });

    const statusEl = dialog.element.querySelector("#syfe-style-status") as HTMLElement;
    const markSaved = () => {
        statusEl.textContent = "已自动保存";
    };

    dialog.element.querySelectorAll<HTMLElement>(".syfe-style__row").forEach(row => {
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

    dialog.element.querySelector("#syfe-style-reset")?.addEventListener("click", () => {
        resetStyleSettings();
        dialog.destroy();
        showMessage("外观变量已恢复主题默认值", 2000, "info");
    });
}
