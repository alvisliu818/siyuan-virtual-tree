// 媒体播放快捷键与切换策略设置（audio-player 快捷键面板 / Playback Settings 按功能并入）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_FLOAT_VIDEO_HEIGHT,
    DEFAULT_FLOAT_VIDEO_WIDTH,
    MAX_FLOAT_VIDEO_HEIGHT,
    MAX_FLOAT_VIDEO_WIDTH,
    MEDIA_SHORTCUT_DEFS,
    MIN_FLOAT_VIDEO_HEIGHT,
    MIN_FLOAT_VIDEO_WIDTH,
    clampFloatVideoHeight,
    clampFloatVideoWidth,
    defaultMediaShortcuts,
    loadMediaPrefs,
    saveMediaPrefs,
    type MediaLeaveBehavior,
    type MediaPrefs,
    type MediaShortcutAction,
} from "../utils/media-prefs";
import {normalizeHotkeyText} from "../utils/hotkey";
import {applyFloatingMediaPrefs} from "../tabs/media-floating";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const LEAVE_LABELS: Record<MediaLeaveBehavior, string> = {
    keep: "继续播放（切换/关闭页签时悬浮）",
    pause: "暂停播放",
    stop: "停止并回到开头",
};

export function openMediaShortcutDialog(): Dialog {
    const prefs = loadMediaPrefs();
    const rows = MEDIA_SHORTCUT_DEFS.map(def => `
        <div class="syfe-media-shortcuts__row" data-action="${esc(def.id)}">
            <span class="syfe-media-shortcuts__label">${esc(def.label)}</span>
            <input class="b3-text-field syfe-media-shortcuts__input" type="text"
                data-action="${esc(def.id)}" value="${esc(prefs.shortcuts[def.id] || "")}"
                placeholder="点击后按键录入" readonly>
            <button type="button" class="b3-button b3-button--text syfe-media-shortcuts__clear" data-action="${esc(def.id)}" title="清空（禁用）">×</button>
            <button type="button" class="b3-button b3-button--text syfe-media-shortcuts__reset" data-action="${esc(def.id)}" title="恢复默认">默认</button>
        </div>`).join("");

    const dialog = new Dialog({
        title: "媒体播放快捷键与切换策略",
        content: `<div class="b3-dialog__content syfe-media-shortcuts">
            <div class="syfe-media-shortcuts__hint">点击输入框后直接按组合键录入（Esc 取消，Backspace 清空）；空 = 禁用该功能。冲突或修饰键组合保存时会提示。</div>
            <div class="syfe-media-shortcuts__grid">${rows}</div>
            <div class="syfe-media-shortcuts__section">切换 / 关闭页签时</div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--select">
                <span class="syfe-media-shortcuts__label">音频页签</span>
                <select class="b3-select" id="syfe-media-leave-audio">
                    ${Object.entries(LEAVE_LABELS).map(([v, label]) => `<option value="${v}"${prefs.leaveAudio === v ? " selected" : ""}>${esc(label)}</option>`).join("")}
                </select>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--select">
                <span class="syfe-media-shortcuts__label">视频页签</span>
                <select class="b3-select" id="syfe-media-leave-video">
                    ${Object.entries(LEAVE_LABELS).map(([v, label]) => `<option value="${v}"${prefs.leaveVideo === v ? " selected" : ""}>${esc(label)}</option>`).join("")}
                </select>
            </div>
            <div class="syfe-media-shortcuts__section">悬浮视频</div>
            <div class="syfe-media-shortcuts__row">
                <span class="syfe-media-shortcuts__label">默认尺寸（宽 × 高，px）</span>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-float-width" type="number"
                    min="${MIN_FLOAT_VIDEO_WIDTH}" max="${MAX_FLOAT_VIDEO_WIDTH}" step="10" value="${prefs.floatVideoWidth}">
                <span>×</span>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-float-height" type="number"
                    min="${MIN_FLOAT_VIDEO_HEIGHT}" max="${MAX_FLOAT_VIDEO_HEIGHT}" step="10" value="${prefs.floatVideoHeight}">
                <button type="button" class="b3-button b3-button--text" id="syfe-media-float-reset">重置尺寸</button>
            </div>
            <div class="syfe-media-shortcuts__row">
                <label class="syfe-media-shortcuts__check">
                    <input type="checkbox" id="syfe-media-float-resize"${prefs.videoResizeEnabled ? " checked" : ""}>
                    允许拖拽右下角调整悬浮视频尺寸（关闭后固定为上方尺寸）
                </label>
            </div>
            <div class="syfe-media-shortcuts__hint">悬浮视频宽 ${MIN_FLOAT_VIDEO_WIDTH}–${MAX_FLOAT_VIDEO_WIDTH}px、高 ${MIN_FLOAT_VIDEO_HEIGHT}–${MAX_FLOAT_VIDEO_HEIGHT}px，默认 ${DEFAULT_FLOAT_VIDEO_WIDTH}×${DEFAULT_FLOAT_VIDEO_HEIGHT}；拖动缩放后会记住当时尺寸。</div>
            <div class="syfe-media-shortcuts__status" id="syfe-media-shortcuts-status"></div>
            <div class="syfe-media-shortcuts__actions">
                <button type="button" class="b3-button b3-button--outline" id="syfe-media-shortcuts-defaults">全部恢复默认</button>
                <button type="button" class="b3-button b3-button--cancel" id="syfe-media-shortcuts-cancel">取消</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-media-shortcuts-save">保存</button>
            </div>
        </div>`,
        width: "680px",
        height: "720px",
    });
    const root = dialog.element;
    const inputs = Array.from(root.querySelectorAll<HTMLInputElement>(".syfe-media-shortcuts__input"));
    const leaveAudioSel = root.querySelector("#syfe-media-leave-audio") as HTMLSelectElement;
    const leaveVideoSel = root.querySelector("#syfe-media-leave-video") as HTMLSelectElement;
    const floatWidthInput = root.querySelector("#syfe-media-float-width") as HTMLInputElement;
    const floatHeightInput = root.querySelector("#syfe-media-float-height") as HTMLInputElement;
    const floatResizeInput = root.querySelector("#syfe-media-float-resize") as HTMLInputElement;
    const statusEl = root.querySelector("#syfe-media-shortcuts-status") as HTMLElement;
    const defaults = defaultMediaShortcuts();

    for (const input of inputs) {
        input.addEventListener("keydown", (e: KeyboardEvent) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") {
                input.blur();
                return;
            }
            if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
                input.value = "";
                return;
            }
            const parts: string[] = [];
            if (e.ctrlKey) parts.push("Ctrl");
            if (e.altKey) parts.push("Alt");
            if (e.shiftKey) parts.push("Shift");
            if (e.metaKey) parts.push("Meta");
            const key = e.key === " " ? "Space" : e.key;
            if (["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(key)) return;
            parts.push(key);
            input.value = normalizeHotkeyText(parts.join("+"));
            input.blur();
        });
        input.addEventListener("click", () => input.focus());
    }
    root.querySelectorAll<HTMLButtonElement>(".syfe-media-shortcuts__clear").forEach(btn => {
        btn.addEventListener("click", () => {
            const id = btn.dataset.action;
            const input = inputs.find(i => i.dataset.action === id);
            if (input) input.value = "";
        });
    });
    root.querySelectorAll<HTMLButtonElement>(".syfe-media-shortcuts__reset").forEach(btn => {
        btn.addEventListener("click", () => {
            const id = btn.dataset.action as MediaShortcutAction;
            const input = inputs.find(i => i.dataset.action === id);
            if (input) input.value = defaults[id] || "";
        });
    });
    root.querySelector("#syfe-media-shortcuts-defaults")?.addEventListener("click", () => {
        for (const input of inputs) input.value = defaults[input.dataset.action as MediaShortcutAction] || "";
        leaveAudioSel.value = "keep";
        leaveVideoSel.value = "keep";
        floatWidthInput.value = String(DEFAULT_FLOAT_VIDEO_WIDTH);
        floatHeightInput.value = String(DEFAULT_FLOAT_VIDEO_HEIGHT);
        floatResizeInput.checked = true;
        statusEl.textContent = "已填入默认值，点击保存生效";
    });
    root.querySelector("#syfe-media-float-reset")?.addEventListener("click", () => {
        floatWidthInput.value = String(DEFAULT_FLOAT_VIDEO_WIDTH);
        floatHeightInput.value = String(DEFAULT_FLOAT_VIDEO_HEIGHT);
        statusEl.textContent = `已重置为默认尺寸 ${DEFAULT_FLOAT_VIDEO_WIDTH}×${DEFAULT_FLOAT_VIDEO_HEIGHT}，点击保存生效`;
    });
    root.querySelector("#syfe-media-shortcuts-cancel")?.addEventListener("click", () => dialog.destroy());
    root.querySelector("#syfe-media-shortcuts-save")?.addEventListener("click", () => {
        const shortcuts = {} as Record<MediaShortcutAction, string>;
        const seen = new Map<string, string>();
        for (const input of inputs) {
            const id = input.dataset.action as MediaShortcutAction;
            const value = normalizeHotkeyText(input.value);
            if (value) {
                const dup = seen.get(value);
                if (dup) {
                    const dupLabel = MEDIA_SHORTCUT_DEFS.find(d => d.id === dup)?.label || dup;
                    const curLabel = MEDIA_SHORTCUT_DEFS.find(d => d.id === id)?.label || id;
                    statusEl.textContent = `快捷键冲突：${curLabel} 与 ${dupLabel} 都使用了 ${value}`;
                    showMessage(statusEl.textContent, 3000, "error");
                    return;
                }
                seen.set(value, id);
            }
            shortcuts[id] = value;
        }
        const next: MediaPrefs = {
            ...loadMediaPrefs(),
            shortcuts,
            leaveAudio: leaveAudioSel.value as MediaLeaveBehavior,
            leaveVideo: leaveVideoSel.value as MediaLeaveBehavior,
            floatVideoWidth: clampFloatVideoWidth(floatWidthInput.value),
            floatVideoHeight: clampFloatVideoHeight(floatHeightInput.value),
            videoResizeEnabled: floatResizeInput.checked,
        };
        saveMediaPrefs(next);
        try {
            window.dispatchEvent(new CustomEvent("syfe-media-prefs-changed"));
        } catch {
            // 忽略
        }
        applyFloatingMediaPrefs();
        showMessage("媒体快捷键与切换策略已保存", 2000, "info");
        dialog.destroy();
    });
    return dialog;
}