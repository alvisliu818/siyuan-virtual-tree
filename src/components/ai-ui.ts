// AI 对话 / 工作流共用的轻量确认与文本输入对话框。
import {Dialog} from "siyuan";

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export interface AiConfirmOptions {
    title: string;
    detail: string;
    path?: string;
    okText?: string;
    cancelText?: string;
    danger?: boolean;
}

export function aiConfirm(options: AiConfirmOptions): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: boolean) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const dlg = new Dialog({
            title: options.title || "确认操作",
            width: "620px",
            content: `<div class="b3-dialog__content syfe-ai-confirm">
    ${options.path ? `<div class="syfe-ai-confirm__path">${escapeHTML(options.path)}</div>` : ""}
    <pre class="syfe-ai-confirm__pre">${escapeHTML(options.detail || "")}</pre>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-ai-confirm-cancel" type="button">${escapeHTML(options.cancelText || "放弃")}</button>
    <button class="b3-button ${options.danger ? "b3-button--remove" : "b3-button--text"}" id="syfe-ai-confirm-ok" type="button">${escapeHTML(options.okText || "应用")}</button>
</div>`,
        });
        dlg.element.querySelector("#syfe-ai-confirm-ok")?.addEventListener("click", () => done(true));
        dlg.element.querySelector("#syfe-ai-confirm-cancel")?.addEventListener("click", () => done(false));
        dlg.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => done(false));
    });
}

export interface AiPromptOptions {
    title: string;
    message?: string;
    defaultValue?: string;
    placeholder?: string;
    /** 可选快捷提示词，点击后填入输入框（不自动提交）。 */
    suggestions?: Array<string | {label: string; value?: string}>;
}

export function aiPromptText(options: AiPromptOptions): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: string | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const suggestionItems = (options.suggestions || []).map(item => {
            if (typeof item === "string") return {label: item, value: item};
            return {label: item.label, value: item.value ?? item.label};
        }).filter(item => item.label.trim());
        const dlg = new Dialog({
            title: options.title || "输入",
            width: "560px",
            content: `<div class="b3-dialog__content syfe-ai-prompt">
    ${options.message ? `<div class="syfe-ai-prompt__msg">${escapeHTML(options.message)}</div>` : ""}
    ${suggestionItems.length ? `<div class="syfe-ai-prompt__suggestions">${suggestionItems.map((item, index) => `<button type="button" class="b3-button b3-button--outline syfe-ai-prompt__suggestion" data-suggestion-index="${index}">${escapeHTML(item.label)}</button>`).join("")}</div>` : ""}
    <textarea class="b3-text-field syfe-ai-prompt__input" id="syfe-ai-prompt-input" rows="5" placeholder="${escapeHTML(options.placeholder || "")}"></textarea>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-ai-prompt-cancel" type="button">取消</button>
    <button class="b3-button b3-button--text" id="syfe-ai-prompt-ok" type="button">确定</button>
</div>`,
        });
        const input = dlg.element.querySelector("#syfe-ai-prompt-input") as HTMLTextAreaElement;
        input.value = options.defaultValue || "";
        dlg.element.querySelectorAll<HTMLButtonElement>("[data-suggestion-index]").forEach(btn => {
            btn.addEventListener("click", () => {
                const item = suggestionItems[Number(btn.dataset.suggestionIndex)];
                if (!item) return;
                input.value = item.value;
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            });
        });
        dlg.element.querySelector("#syfe-ai-prompt-ok")?.addEventListener("click", () => done(input.value));
        dlg.element.querySelector("#syfe-ai-prompt-cancel")?.addEventListener("click", () => done(null));
        dlg.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => done(null));
        input.addEventListener("keydown", e => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                done(input.value);
            } else if (e.key === "Escape") {
                e.preventDefault();
                done(null);
            }
        });
        setTimeout(() => {
            try {
                input.focus();
                input.select();
            } catch { /* ignore */ }
        }, 0);
    });
}