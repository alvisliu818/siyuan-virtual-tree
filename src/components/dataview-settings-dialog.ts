// Dataview 运行设置面板：接入参考 modules/dataview src/settings.ts 的安全开关与显示/刷新项。
import {Dialog, showMessage} from "siyuan";
import {saveConfig} from "../utils/config";
import {
    DEFAULT_DATAVIEW_RUNTIME_SETTINGS,
    normalizeDataviewRefreshInterval,
    normalizeDataviewRuntimeSettings,
    resolveDataviewRuntimeSettings,
    type DataviewRuntimeSettings,
} from "../utils/dataview-settings";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openDataviewSettingsDialog(plugin: any): void {
    const dialog = new Dialog({
        title: "Dataview 运行设置",
        width: "660px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-dataview-settings">
            <div class="syfe-dataview-settings__hint">
                控制 <code>\`\`\`dataview</code> / <code>\`\`\`dataviewjs</code> 围栏与内联 <code>\`= 表达式\`</code> / <code>\`$= 表达式\`</code>。
                关闭执行后对应内容保留为普通代码；围栏被禁用时显示提示。保存后已打开编辑器立即刷新。
            </div>
            <div class="syfe-dataview-settings__grid">
                <label class="syfe-dataview-settings__row">
                    <span><input type="checkbox" data-role="enable-js" /> 执行 <code>\`\`\`dataviewjs</code> 代码块</span>
                    <small>关闭后 DataviewJS 围栏渲染为「已禁用」提示，不再执行任意 JS。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span><input type="checkbox" data-role="enable-inline" /> 启用内联 DQL 查询</span>
                    <small>对应参考 enableInlineDataview；关闭后 <code>\`= ...\`</code> 保持为普通行内代码。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span><input type="checkbox" data-role="enable-inline-js" /> 启用内联 DataviewJS 查询</span>
                    <small>对应参考 enableInlineDataviewJs；关闭后 <code>\`$= ...\`</code> 保持为普通行内代码。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span>内联 DQL 前缀</span>
                    <input class="b3-text-field" data-role="inline-prefix" placeholder="=" maxlength="16" />
                    <small>默认 <code>=</code>，例如改成 <code>dv=</code> 后识别 <code>\`dv= this.file.name\`</code>（参考 inlineQueryPrefix）。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span>内联 DataviewJS 前缀</span>
                    <input class="b3-text-field" data-role="inline-js-prefix" placeholder="$=" maxlength="16" />
                    <small>默认 <code>$=</code>；JS 前缀优先于 DQL 前缀匹配（参考 inlineJsQueryPrefix）。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span>DataviewJS 围栏关键字</span>
                    <input class="b3-text-field" data-role="js-keyword" placeholder="dataviewjs" maxlength="32" />
                    <small>默认 <code>dataviewjs</code>；仅允许字母、数字、下划线和连字符，不能占用 <code>dataview</code>（参考 dataviewJsKeyword）。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span>空值 / null 显示为</span>
                    <input class="b3-text-field" data-role="null-as" placeholder="-" maxlength="40" />
                    <small>用于表格空单元格、列表缺省主值、内联空结果；<code>\\-</code> 会按 <code>-</code> 显示（参考 renderNullAs）。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span><input type="checkbox" data-role="show-count" /> 显示结果数量与扫描统计脚注</span>
                    <small>对应参考 showResultCount；关闭后仅保留表格/列表/日历本体。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span><input type="checkbox" data-role="refresh-enabled" /> 定时自动刷新已渲染查询</span>
                    <small>对应参考 refreshEnabled；思源版默认关闭以避免空闲时反复扫描笔记与执行 JS。</small>
                </label>
                <label class="syfe-dataview-settings__row">
                    <span>刷新间隔（毫秒）</span>
                    <input class="b3-text-field" data-role="refresh-interval" type="number" min="500" max="60000" step="500" />
                    <small>对应参考 refreshInterval（默认 2500，范围 500–60000）；开启自动刷新后生效。</small>
                </label>
            </div>
            <div class="syfe-dataview-settings__actions">
                <button class="b3-button b3-button--outline" data-act="defaults">填入默认值</button>
                <button class="b3-button" data-act="save">保存并刷新</button>
                <span class="syfe-dataview-settings__status" data-role="status"></span>
            </div>
            <div class="syfe-dataview-settings__note">
                思源版为兼容既有笔记默认开启 JS 与内联 JS、自动刷新默认关闭；可在上方关闭以贴合参考默认策略。
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const enableJsEl = q<HTMLInputElement>('[data-role="enable-js"]');
    const enableInlineEl = q<HTMLInputElement>('[data-role="enable-inline"]');
    const enableInlineJsEl = q<HTMLInputElement>('[data-role="enable-inline-js"]');
    const inlinePrefixEl = q<HTMLInputElement>('[data-role="inline-prefix"]');
    const inlineJsPrefixEl = q<HTMLInputElement>('[data-role="inline-js-prefix"]');
    const keywordEl = q<HTMLInputElement>('[data-role="js-keyword"]');
    const nullAsEl = q<HTMLInputElement>('[data-role="null-as"]');
    const showCountEl = q<HTMLInputElement>('[data-role="show-count"]');
    const refreshEnabledEl = q<HTMLInputElement>('[data-role="refresh-enabled"]');
    const intervalEl = q<HTMLInputElement>('[data-role="refresh-interval"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');

    const fill = (s: DataviewRuntimeSettings) => {
        enableJsEl.checked = s.enableDataviewJs;
        enableInlineEl.checked = s.enableInlineDataview;
        enableInlineJsEl.checked = s.enableInlineDataviewJs;
        inlinePrefixEl.value = s.inlineQueryPrefix;
        inlineJsPrefixEl.value = s.inlineJsQueryPrefix;
        keywordEl.value = s.dataviewJsKeyword;
        nullAsEl.value = s.renderNullAs;
        showCountEl.checked = s.showResultCount;
        refreshEnabledEl.checked = s.refreshEnabled;
        intervalEl.value = String(s.refreshInterval);
    };
    fill(resolveDataviewRuntimeSettings(plugin?.config));

    q<HTMLButtonElement>('[data-act="defaults"]').addEventListener("click", () => {
        fill(DEFAULT_DATAVIEW_RUNTIME_SETTINGS);
        statusEl.textContent = "已填入默认值，点击「保存并刷新」生效";
    });
    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", async () => {
        try {
            if (!plugin.config) plugin.config = {};
            const candidate = {
                ...plugin.config,
                dataviewEnableJs: enableJsEl.checked,
                dataviewEnableInline: enableInlineEl.checked,
                dataviewEnableInlineJs: enableInlineJsEl.checked,
                dataviewInlinePrefix: inlinePrefixEl.value,
                dataviewInlineJsPrefix: inlineJsPrefixEl.value,
                dataviewJsKeyword: keywordEl.value,
                dataviewRenderNullAs: nullAsEl.value,
                dataviewShowResultCount: showCountEl.checked,
                dataviewRefreshEnabled: refreshEnabledEl.checked,
                dataviewRefreshInterval: intervalEl.value,
            };
            const normalized = normalizeDataviewRuntimeSettings(candidate);
            plugin.config.dataviewEnableJs = normalized.enableDataviewJs;
            plugin.config.dataviewEnableInline = normalized.enableInlineDataview;
            plugin.config.dataviewEnableInlineJs = normalized.enableInlineDataviewJs;
            plugin.config.dataviewInlinePrefix = normalized.inlineQueryPrefix;
            plugin.config.dataviewInlineJsPrefix = normalized.inlineJsQueryPrefix;
            plugin.config.dataviewJsKeyword = normalized.dataviewJsKeyword;
            plugin.config.dataviewRenderNullAs = normalized.renderNullAs;
            plugin.config.dataviewShowResultCount = normalized.showResultCount;
            plugin.config.dataviewRefreshEnabled = normalized.refreshEnabled;
            plugin.config.dataviewRefreshInterval = normalizeDataviewRefreshInterval(normalized.refreshInterval);
            await saveConfig(plugin, plugin.config);
            fill(normalized);
            window.dispatchEvent(new CustomEvent("syfe:dataview-refresh"));
            statusEl.textContent = `已保存并刷新：JS ${normalized.enableDataviewJs ? "开" : "关"}，内联 ${normalized.enableInlineDataview ? "开" : "关"}，内联 JS ${normalized.enableInlineDataviewJs ? "开" : "关"}，关键字 ${esc(normalized.dataviewJsKeyword)}，自动刷新 ${normalized.refreshEnabled ? `每 ${normalized.refreshInterval}ms` : "关"}`;
            showMessage("Dataview 运行设置已保存", 2000);
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });
}