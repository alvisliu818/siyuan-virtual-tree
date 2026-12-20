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

export interface AiSelectItem {
    id: string;
    label: string;
    detail?: string;
}

export interface AiSelectOptions {
    title: string;
    message?: string;
    items: AiSelectItem[];
    okText?: string;
    cancelText?: string;
    danger?: boolean;
}

/** 多项选择确认（AI 批量编辑/删除/重命名）：返回勾选的 id 列表；取消返回 null。 */
export function aiSelectItems(options: AiSelectOptions): Promise<string[] | null> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: string[] | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const items = options.items || [];
        const listHTML = items.map(item => `<label class="syfe-ai-select__item">
    <input type="checkbox" data-select-id="${escapeHTML(item.id)}" checked>
    <span class="syfe-ai-select__body">
        <span class="syfe-ai-select__label">${escapeHTML(item.label)}</span>
        ${item.detail ? `<span class="syfe-ai-select__detail">${escapeHTML(item.detail)}</span>` : ""}
    </span>
</label>`).join("");
        const dlg = new Dialog({
            title: options.title || "确认操作",
            width: "680px",
            content: `<div class="b3-dialog__content syfe-ai-select">
    ${options.message ? `<div class="syfe-ai-select__msg">${escapeHTML(options.message)}</div>` : ""}
    <label class="syfe-ai-select__all"><input type="checkbox" id="syfe-ai-select-all" checked> 全选（${items.length} 项）</label>
    <div class="syfe-ai-select__list" id="syfe-ai-select-list">${listHTML}</div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-ai-select-cancel" type="button">${escapeHTML(options.cancelText || "放弃")}</button>
    <button class="b3-button ${options.danger ? "b3-button--remove" : "b3-button--text"}" id="syfe-ai-select-ok" type="button">${escapeHTML(options.okText || "应用勾选项")}</button>
</div>`,
        });
        const boxes = Array.from(dlg.element.querySelectorAll<HTMLInputElement>("input[data-select-id]"));
        const selectAll = dlg.element.querySelector("#syfe-ai-select-all") as HTMLInputElement | null;
        const okBtn = dlg.element.querySelector("#syfe-ai-select-ok") as HTMLButtonElement | null;
        const syncState = () => {
            const checked = boxes.filter(b => b.checked).length;
            if (selectAll) {
                selectAll.checked = checked === boxes.length && boxes.length > 0;
                selectAll.indeterminate = checked > 0 && checked < boxes.length;
            }
            if (okBtn) okBtn.disabled = checked === 0;
        };
        selectAll?.addEventListener("change", () => {
            boxes.forEach(b => { b.checked = !!selectAll.checked; });
            syncState();
        });
        boxes.forEach(b => b.addEventListener("change", syncState));
        syncState();
        okBtn?.addEventListener("click", () => done(boxes.filter(b => b.checked).map(b => b.dataset.selectId || "").filter(Boolean)));
        dlg.element.querySelector("#syfe-ai-select-cancel")?.addEventListener("click", () => done(null));
        dlg.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => done(null));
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