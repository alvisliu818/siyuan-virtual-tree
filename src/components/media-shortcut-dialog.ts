// 媒体播放快捷键与切换策略设置（audio-player 快捷键面板 / Playback Settings 按功能并入）。
import {Dialog, showMessage} from "siyuan";
import {
    DEFAULT_FLOAT_VIDEO_HEIGHT,
    DEFAULT_FLOAT_VIDEO_WIDTH,
    DEFAULT_MEDIA_SPEED_STEP,
    DEFAULT_MEDIA_VOLUME,
    MAX_FLOAT_VIDEO_HEIGHT,
    MAX_FLOAT_VIDEO_WIDTH,
    MEDIA_SHORTCUT_DEFS,
    MIN_FLOAT_VIDEO_HEIGHT,
    MIN_FLOAT_VIDEO_WIDTH,
    clampFloatVideoHeight,
    clampFloatVideoWidth,
    defaultMediaShortcuts,
    loadMediaPrefs,
    normalizeMediaLanguage,
    normalizeMediaSpeedStep,
    normalizeMediaVolume,
    saveMediaPrefs,
    type MediaLeaveBehavior,
    type MediaLoadStrategy,
    type MediaPrefs,
    type MediaScreenshotFormat,
    type MediaShortcutAction,
} from "../utils/media-prefs";
import {normalizeHotkeyText} from "../utils/hotkey";
import {
    DEFAULT_SCREENSHOT_EMBED_TEMPLATE,
    DEFAULT_SCREENSHOT_TEMPLATE,
    DEFAULT_TIMESTAMP_TEMPLATE,
    TIMESTAMP_OFFSET_MAX,
    TIMESTAMP_OFFSET_MIN,
} from "../utils/media-note-templates";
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
            <div class="syfe-media-shortcuts__section">播放与字幕</div>
            <div class="syfe-media-shortcuts__row">
                <span class="syfe-media-shortcuts__label">默认音量（%）</span>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-default-volume" type="number"
                    min="0" max="100" step="1" value="${prefs.defaultVolume}">
                <span class="syfe-media-shortcuts__label">倍速微调步长（x）</span>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-speed-step" type="number"
                    min="0.05" max="2" step="0.05" value="${prefs.speedStep}">
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--select">
                <span class="syfe-media-shortcuts__label">加载策略</span>
                <select class="b3-select" id="syfe-media-load-strategy">
                    <option value="eager"${prefs.loadStrategy === "eager" ? " selected" : ""}>立即预加载（eager）</option>
                    <option value="play"${prefs.loadStrategy === "play" ? " selected" : ""}>点击播放后再加载（play）</option>
                </select>
            </div>
            <div class="syfe-media-shortcuts__row">
                <label class="syfe-media-shortcuts__check">
                    <input type="checkbox" id="syfe-media-enable-subtitle"${prefs.enableSubtitle ? " checked" : ""}>
                    有字幕 / 歌词时默认显示（关闭时仍可点击字幕按钮开启）
                </label>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">默认字幕语言</span>
                <input class="b3-text-field syfe-media-shortcuts__template-input" id="syfe-media-default-language" type="text"
                    value="${esc(prefs.defaultLanguage)}" placeholder="留空跟随系统；如 zh-CN、en" spellcheck="false">
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">字幕目录</span>
                <input class="b3-text-field syfe-media-shortcuts__template-input" id="syfe-media-subtitle-folder" type="text"
                    value="${esc(prefs.subtitleFolderPath)}" placeholder="留空 = 只找媒体同目录；如 assets/subtitles" spellcheck="false">
            </div>
            <div class="syfe-media-shortcuts__hint">先按默认语言查找「媒体名.语言.srt」（如 lesson.zh.srt、lesson.en.vtt），未命中再回退同名文件；字幕目录会作为媒体同目录之外的第二查找位置。默认音量作用于新打开/嵌入的媒体，悬浮恢复时优先保留上次音量。</div>
            <div class="syfe-media-shortcuts__section">记笔记模板</div>
            <div class="syfe-media-shortcuts__row">
                <label class="syfe-media-shortcuts__check">
                    <input type="checkbox" id="syfe-media-insert-before"${prefs.insertBefore ? " checked" : ""}>
                    在光标 / 选区前插入（关闭时在光标 / 选区后插入）
                </label>
            </div>
            <div class="syfe-media-shortcuts__row">
                <span class="syfe-media-shortcuts__label">时间戳偏移（秒）</span>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-ts-offset" type="number"
                    min="${TIMESTAMP_OFFSET_MIN}" max="${TIMESTAMP_OFFSET_MAX}" step="0.01" value="${prefs.timestampOffset}">
                <span>支持 ${TIMESTAMP_OFFSET_MIN} 到 +${TIMESTAMP_OFFSET_MAX}，负数提前、正数延后</span>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">时间戳模板</span>
                <textarea class="b3-text-field syfe-media-shortcuts__textarea" id="syfe-media-ts-template" rows="2" spellcheck="false"></textarea>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">截图模板</span>
                <textarea class="b3-text-field syfe-media-shortcuts__textarea" id="syfe-media-shot-template" rows="2" spellcheck="false"></textarea>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">截图嵌入描述</span>
                <input class="b3-text-field syfe-media-shortcuts__template-input" id="syfe-media-shot-embed" type="text"
                    value="${esc(prefs.screenshotEmbedTemplate)}" spellcheck="false">
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">截图格式</span>
                <select class="b3-select syfe-media-shortcuts__template-input" id="syfe-media-shot-format">
                    <option value="png"${prefs.screenshotFormat === "png" ? " selected" : ""}>PNG（无损）</option>
                    <option value="jpeg"${prefs.screenshotFormat === "jpeg" ? " selected" : ""}>JPEG</option>
                    <option value="webp"${prefs.screenshotFormat === "webp" ? " selected" : ""}>WebP</option>
                </select>
                <input class="b3-text-field syfe-media-shortcuts__size-input" id="syfe-media-shot-quality" type="number"
                    min="10" max="100" step="1" value="${Math.round(prefs.screenshotQuality * 100)}" title="有损格式（JPEG/WebP）质量 10–100，PNG 忽略">
                <span>质量 %</span>
            </div>
            <div class="syfe-media-shortcuts__row syfe-media-shortcuts__row--template">
                <span class="syfe-media-shortcuts__label">截图目录</span>
                <input class="b3-text-field syfe-media-shortcuts__template-input" id="syfe-media-shot-folder" type="text"
                    value="${esc(prefs.screenshotFolderPath)}" placeholder="留空 = 沿用附件位置设置；如 assets/screenshots" spellcheck="false">
            </div>
            <div class="syfe-media-shortcuts__hint">时间戳模板可用 {{TIMESTAMP}}；截图模板可用 {{SCREENSHOT}} 与 {{TIMESTAMP}}；截图嵌入描述可用 {{TITLE}} 与 {{DURATION}}（最终写成 ![描述](图片)）。录制中插入的时间戳占位符会在保存录音后按同样模板回填为当前录音的时间链接。</div>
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
    const defaultVolumeInput = root.querySelector("#syfe-media-default-volume") as HTMLInputElement;
    const speedStepInput = root.querySelector("#syfe-media-speed-step") as HTMLInputElement;
    const loadStrategySelect = root.querySelector("#syfe-media-load-strategy") as HTMLSelectElement;
    const enableSubtitleInput = root.querySelector("#syfe-media-enable-subtitle") as HTMLInputElement;
    const defaultLanguageInput = root.querySelector("#syfe-media-default-language") as HTMLInputElement;
    const subtitleFolderInput = root.querySelector("#syfe-media-subtitle-folder") as HTMLInputElement;
    const insertBeforeInput = root.querySelector("#syfe-media-insert-before") as HTMLInputElement;
    const tsOffsetInput = root.querySelector("#syfe-media-ts-offset") as HTMLInputElement;
    const tsTemplateInput = root.querySelector("#syfe-media-ts-template") as HTMLTextAreaElement;
    const shotTemplateInput = root.querySelector("#syfe-media-shot-template") as HTMLTextAreaElement;
    const shotEmbedInput = root.querySelector("#syfe-media-shot-embed") as HTMLInputElement;
    const shotFormatInput = root.querySelector("#syfe-media-shot-format") as HTMLSelectElement;
    const shotQualityInput = root.querySelector("#syfe-media-shot-quality") as HTMLInputElement;
    const shotFolderInput = root.querySelector("#syfe-media-shot-folder") as HTMLInputElement;
    const statusEl = root.querySelector("#syfe-media-shortcuts-status") as HTMLElement;
    // textarea 由 JS 赋值：HTML 解析会吞掉紧跟在 <textarea> 后的首个换行，导致默认 \n 前缀丢失
    tsTemplateInput.value = prefs.timestampTemplate;
    shotTemplateInput.value = prefs.screenshotTemplate;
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
        defaultVolumeInput.value = String(DEFAULT_MEDIA_VOLUME);
        speedStepInput.value = String(DEFAULT_MEDIA_SPEED_STEP);
        loadStrategySelect.value = "eager";
        enableSubtitleInput.checked = false;
        defaultLanguageInput.value = "";
        subtitleFolderInput.value = "";
        insertBeforeInput.checked = false;
        tsOffsetInput.value = "0";
        tsTemplateInput.value = DEFAULT_TIMESTAMP_TEMPLATE;
        shotTemplateInput.value = DEFAULT_SCREENSHOT_TEMPLATE;
        shotEmbedInput.value = DEFAULT_SCREENSHOT_EMBED_TEMPLATE;
        shotFormatInput.value = "png";
        shotQualityInput.value = "92";
        shotFolderInput.value = "";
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
            defaultVolume: normalizeMediaVolume(defaultVolumeInput.value),
            speedStep: normalizeMediaSpeedStep(speedStepInput.value),
            loadStrategy: (loadStrategySelect.value === "play" ? "play" : "eager") as MediaLoadStrategy,
            enableSubtitle: enableSubtitleInput.checked,
            defaultLanguage: normalizeMediaLanguage(defaultLanguageInput.value),
            subtitleFolderPath: subtitleFolderInput.value.trim(),
            insertBefore: insertBeforeInput.checked,
            timestampOffset: Number(tsOffsetInput.value || 0),
            timestampTemplate: tsTemplateInput.value,
            screenshotTemplate: shotTemplateInput.value,
            screenshotEmbedTemplate: shotEmbedInput.value,
            screenshotFormat: (shotFormatInput.value as MediaScreenshotFormat) || "png",
            screenshotQuality: Math.max(0.1, Math.min(1, Math.round(Number(shotQualityInput.value || 92)) / 100)),
            screenshotFolderPath: shotFolderInput.value.trim(),
        };
        const saved = saveMediaPrefs(next);
        try {
            window.dispatchEvent(new CustomEvent("syfe-media-prefs-changed"));
        } catch {
            // 忽略
        }
        applyFloatingMediaPrefs();
        showMessage(`媒体快捷键、切换策略与记笔记模板已保存（偏移 ${saved.timestampOffset}s）`, 2200, "info");
        dialog.destroy();
    });
    return dialog;
}