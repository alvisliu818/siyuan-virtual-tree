// 终端按键映射管理弹窗（对齐参考 terminal 的 KeymappingsModal）：
// 支持新增/编辑/删除/上移下移/恢复默认；按键可录制，动作与参数按类型切换。
import {Dialog, showMessage} from "siyuan";
import {
    cloneTerminalKeymaps,
    DEFAULT_TERMINAL_KEYMAPS,
    formatTerminalKeymapShortcut,
    sanitizeTerminalKeymap,
    sanitizeTerminalKeymaps,
    TERMINAL_KEYMAP_ACTION_LABELS,
    TERMINAL_KEYMAP_ACTIONS,
    TERMINAL_KEYMAP_PLATFORMS,
    terminalKeymapsConflict,
    type TerminalKeymap,
    type TerminalKeymapAction,
    type TerminalKeymapPlatform,
} from "../utils/terminal-keymaps";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function keyLabel(key: string): string {
    if (key === " ") return "Space";
    return key || "?";
}

function shortcutLabel(m: TerminalKeymap): string {
    return formatTerminalKeymapShortcut({...m, key: keyLabel(m.key)});
}

function platformLabel(p: TerminalKeymapPlatform): string {
    if (p === "darwin") return "macOS";
    if (p === "win32") return "Windows";
    if (p === "linux") return "Linux";
    return "所有平台";
}

function argPlaceholder(action: TerminalKeymapAction): string {
    switch (action) {
        case "scrollLines":
        case "scrollPages":
            return "例如 -1 / 1（负数向上）";
        case "sendEscapeSequence":
            return "例如 b / d / \\r（自动前置 ESC）";
        case "sendHexCode":
            return "例如 01 0d（空格分隔十六进制）";
        case "sendText":
            return "例如 ls -la\\n";
        default:
            return "此动作无需参数";
    }
}

function actionNeedsArg(action: TerminalKeymapAction): boolean {
    return action === "scrollLines" || action === "scrollPages"
        || action === "sendEscapeSequence" || action === "sendHexCode" || action === "sendText";
}

function actionArgText(m: TerminalKeymap): string {
    if (!actionNeedsArg(m.action)) return "";
    return m.actionArg == null ? "" : String(m.actionArg);
}

export async function openTerminalKeymapDialog(
    getKeymaps: () => TerminalKeymap[],
    onSave: (list: TerminalKeymap[]) => Promise<void> | void,
): Promise<void> {
    let drafts: TerminalKeymap[] = cloneTerminalKeymaps(sanitizeTerminalKeymaps(getKeymaps()));
    let editor: TerminalKeymap | null = null;
    let editingIndex = -1;

    const actionOptions = TERMINAL_KEYMAP_ACTIONS
        .map(a => `<option value="${a}">${esc(TERMINAL_KEYMAP_ACTION_LABELS[a])}</option>`)
        .join("");
    const platformOptions = TERMINAL_KEYMAP_PLATFORMS
        .map(p => `<option value="${p ?? ""}">${esc(platformLabel(p))}</option>`)
        .join("");

    const dialog = new Dialog({
        title: "终端按键映射",
        content: `<div class="b3-dialog__content syfe-tkeymap" style="min-width:min(760px,86vw);">
            <div class="syfe-tkeymap__hint" style="margin-bottom:8px;color:var(--b3-theme-on-surface-light);font-size:12px;line-height:1.5;">
                自定义终端内按键组合：可忽略、交给终端、滚动视口，或发送 ESC 序列 / 十六进制字节 / 文本。列表从上到下匹配，首条命中生效；未列出的组合走终端默认行为。
            </div>
            <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;">
                <button type="button" class="b3-button b3-button--outline" data-km-action="add">新增映射</button>
                <span class="syfe-tkeymap__count" style="font-size:12px;color:var(--b3-theme-on-surface-light);"></span>
            </div>
            <div class="syfe-tkeymap__list" style="display:flex;flex-direction:column;gap:4px;max-height:42vh;overflow:auto;border:1px solid var(--b3-border-color);border-radius:4px;padding:6px;"></div>
            <div class="syfe-tkeymap__editor" hidden style="margin-top:10px;padding:10px;border:1px solid var(--b3-border-color);border-radius:4px;display:flex;flex-direction:column;gap:8px;">
                <div style="font-weight:600;">编辑映射</div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                    <label style="display:flex;flex-direction:column;gap:4px;"><span>按键</span><input class="b3-text-field" data-km-field="key" readonly placeholder="点击后按下按键组合"></label>
                    <label style="display:flex;flex-direction:column;gap:4px;"><span>平台</span><select class="b3-select" data-km-field="platform">${platformOptions}</select></label>
                    <label style="display:flex;flex-direction:column;gap:4px;"><span>动作</span><select class="b3-select" data-km-field="action">${actionOptions}</select></label>
                    <label style="display:flex;flex-direction:column;gap:4px;"><span>参数</span><input class="b3-text-field" data-km-field="arg"></label>
                </div>
                <div class="syfe-tkeymap__mods" style="display:flex;gap:14px;flex-wrap:wrap;">
                    <label><input type="checkbox" data-km-mod="ctrl"> Ctrl</label>
                    <label><input type="checkbox" data-km-mod="alt"> Alt</label>
                    <label><input type="checkbox" data-km-mod="meta"> Meta</label>
                    <label><input type="checkbox" data-km-mod="shift"> Shift</label>
                </div>
                <div style="display:flex;gap:8px;justify-content:flex-end;">
                    <button type="button" class="b3-button b3-button--cancel" data-km-action="cancel-edit">取消</button>
                    <button type="button" class="b3-button b3-button--text" data-km-action="apply-edit">应用</button>
                </div>
            </div>
        </div>
        <div class="b3-dialog__action">
            <button type="button" class="b3-button b3-button--outline" data-km-action="reset">恢复默认</button>
            <button type="button" class="b3-button b3-button--cancel" data-km-action="close">关闭</button>
            <button type="button" class="b3-button b3-button--text" data-km-action="save">保存</button>
        </div>`,
    });

    const root = dialog.element;
    root.classList.add("syfe-tkeymap-dialog");
    const listEl = root.querySelector(".syfe-tkeymap__list") as HTMLElement;
    const countEl = root.querySelector(".syfe-tkeymap__count") as HTMLElement;
    const editorEl = root.querySelector(".syfe-tkeymap__editor") as HTMLElement;
    const keyInput = root.querySelector('[data-km-field="key"]') as HTMLInputElement;
    const platformSelect = root.querySelector('[data-km-field="platform"]') as HTMLSelectElement;
    const actionSelect = root.querySelector('[data-km-field="action"]') as HTMLSelectElement;
    const argInput = root.querySelector('[data-km-field="arg"]') as HTMLInputElement;
    const modBox = (name: string): HTMLInputElement => root.querySelector(`[data-km-mod="${name}"]`) as HTMLInputElement;

    const syncArgField = (): void => {
        const action = actionSelect.value as TerminalKeymapAction;
        const need = actionNeedsArg(action);
        argInput.disabled = !need;
        argInput.placeholder = argPlaceholder(action);
    };

    const syncEditorFields = (): void => {
        if (!editor) return;
        keyInput.value = keyLabel(editor.key);
        platformSelect.value = editor.platform ?? "";
        actionSelect.value = editor.action;
        argInput.value = actionArgText(editor);
        modBox("ctrl").checked = editor.ctrl;
        modBox("alt").checked = editor.alt;
        modBox("meta").checked = editor.meta;
        modBox("shift").checked = editor.shift;
        syncArgField();
    };

    const renderList = (): void => {
        countEl.textContent = `共 ${drafts.length} 条映射`;
        if (!drafts.length) {
            listEl.innerHTML = `<div style="padding:12px;text-align:center;color:var(--b3-theme-on-surface-light);">暂无自定义映射；未列出的按键按终端默认行为处理。</div>`;
            return;
        }
        listEl.innerHTML = drafts.map((m, idx) => {
            const arg = actionArgText(m);
            const detail = `${TERMINAL_KEYMAP_ACTION_LABELS[m.action]}${arg ? ` · ${esc(arg)}` : ""}`;
            return `<div class="syfe-tkeymap__row" data-km-index="${idx}" style="display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:4px;background:var(--b3-theme-surface-lighter);">
                <code style="min-width:150px;font-weight:600;">${esc(shortcutLabel(m))}</code>
                <span style="flex:1;font-size:12px;color:var(--b3-theme-on-surface-light);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${detail}</span>
                <span style="font-size:12px;color:var(--b3-theme-on-surface-light);min-width:64px;">${esc(platformLabel(m.platform))}</span>
                <button type="button" class="b3-button b3-button--text" data-km-row-action="edit">编辑</button>
                <button type="button" class="b3-button b3-button--text" data-km-row-action="up" title="上移">↑</button>
                <button type="button" class="b3-button b3-button--text" data-km-row-action="down" title="下移">↓</button>
                <button type="button" class="b3-button b3-button--text" data-km-row-action="delete">删除</button>
            </div>`;
        }).join("");
    };

    const closeEditor = (): void => {
        editor = null;
        editingIndex = -1;
        editorEl.hidden = true;
    };

    const openEditor = (index: number): void => {
        editingIndex = index;
        editor = index >= 0
            ? {...drafts[index]}
            : {
                key: "",
                ctrl: false,
                alt: false,
                meta: false,
                shift: false,
                platform: null,
                action: "ignore",
                actionArg: null,
            };
        editorEl.hidden = false;
        syncEditorFields();
    };

    const readEditorInto = (): void => {
        if (!editor) return;
        editor.key = keyInput.value === "Space" ? " " : keyInput.value;
        editor.ctrl = modBox("ctrl").checked;
        editor.alt = modBox("alt").checked;
        editor.meta = modBox("meta").checked;
        editor.shift = modBox("shift").checked;
        editor.platform = (platformSelect.value || null) as TerminalKeymapPlatform;
        editor.action = actionSelect.value as TerminalKeymapAction;
        editor.actionArg = actionNeedsArg(editor.action) ? argInput.value : null;
    };

    root.addEventListener("keydown", (e) => {
        if (e.target !== keyInput) return;
        e.preventDefault();
        e.stopPropagation();
        if (["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"].includes(e.key)) {
            modBox("ctrl").checked = e.ctrlKey;
            modBox("alt").checked = e.altKey;
            modBox("meta").checked = e.metaKey;
            modBox("shift").checked = e.shiftKey;
            return;
        }
        keyInput.value = keyLabel(e.key);
        modBox("ctrl").checked = e.ctrlKey;
        modBox("alt").checked = e.altKey;
        modBox("meta").checked = e.metaKey;
        modBox("shift").checked = e.shiftKey;
    });

    actionSelect.addEventListener("change", syncArgField);

    root.addEventListener("click", async (e) => {
        const btn = (e.target as HTMLElement)?.closest("[data-km-action],[data-km-row-action]") as HTMLElement | null;
        if (!btn) return;
        const rowEl = btn.closest("[data-km-index]") as HTMLElement | null;
        const idx = rowEl ? Number(rowEl.dataset.kmIndex) : -1;
        const rowAction = btn.dataset.kmRowAction;
        if (rowAction) {
            if (!Number.isFinite(idx) || idx < 0 || idx >= drafts.length) return;
            if (rowAction === "edit") {
                openEditor(idx);
            } else if (rowAction === "delete") {
                drafts.splice(idx, 1);
                if (editingIndex === idx) closeEditor();
                else if (editingIndex > idx) editingIndex--;
                renderList();
            } else if (rowAction === "up" && idx > 0) {
                const tmp = drafts[idx - 1];
                drafts[idx - 1] = drafts[idx];
                drafts[idx] = tmp;
                if (editingIndex === idx) editingIndex = idx - 1;
                else if (editingIndex === idx - 1) editingIndex = idx;
                renderList();
            } else if (rowAction === "down" && idx < drafts.length - 1) {
                const tmp = drafts[idx + 1];
                drafts[idx + 1] = drafts[idx];
                drafts[idx] = tmp;
                if (editingIndex === idx) editingIndex = idx + 1;
                else if (editingIndex === idx + 1) editingIndex = idx;
                renderList();
            }
            return;
        }

        const action = btn.dataset.kmAction;
        if (action === "add") {
            openEditor(-1);
        } else if (action === "cancel-edit") {
            closeEditor();
        } else if (action === "apply-edit") {
            if (!editor) return;
            readEditorInto();
            const normalized = sanitizeTerminalKeymap(editor);
            if (!normalized) {
                showMessage("请先录制一个按键", 2200, "error");
                return;
            }
            if (normalized.action === "sendHexCode") {
                const tokens = String(normalized.actionArg || "").trim().split(/\s+/).filter(Boolean);
                if (!tokens.length || tokens.some(t => !/^[0-9a-f]{1,2}$/i.test(t))) {
                    showMessage("十六进制字节格式应为空格分隔的两位内十六进制，例如 01 0d", 2600, "error");
                    return;
                }
            }
            const conflictIdx = drafts.findIndex((m, i) => i !== editingIndex && terminalKeymapsConflict(m, normalized));
            if (conflictIdx >= 0) {
                showMessage(`按键组合与第 ${conflictIdx + 1} 条映射冲突：${shortcutLabel(drafts[conflictIdx])}`, 2600, "error");
                return;
            }
            if (editingIndex >= 0 && editingIndex < drafts.length) drafts[editingIndex] = normalized;
            else drafts.push(normalized);
            renderList();
            closeEditor();
        } else if (action === "reset") {
            drafts = cloneTerminalKeymaps(DEFAULT_TERMINAL_KEYMAPS);
            closeEditor();
            renderList();
            showMessage("已恢复默认按键映射（保存后生效）", 2200, "info");
        } else if (action === "save") {
            try {
                const saved = sanitizeTerminalKeymaps(drafts);
                await onSave(saved);
                drafts = cloneTerminalKeymaps(saved);
                renderList();
                showMessage("终端按键映射已保存", 2200, "info");
            } catch (err: any) {
                showMessage(`保存失败：${err?.message || err}`, 3000, "error");
            }
        } else if (action === "close") {
            dialog.destroy();
        }
    });

    renderList();
}