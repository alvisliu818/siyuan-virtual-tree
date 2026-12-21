// 联网搜索设置（llm-hub 联网搜索模式按功能并入）：提供商原生 native / 内置免 Key 回退 / Tavily / Brave。
import {Dialog, showMessage} from "siyuan";
import {
    loadAiWebSearchConfig,
    normalizeAiWebSearchConfig,
    saveAiWebSearchConfig,
    searchWebConfigured,
    type AiWebSearchConfig,
} from "../planner/web-search";

function esc(s: string): string {
    return String(s || "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openAiWebSearchDialog(onSaved?: (config: AiWebSearchConfig) => void): Dialog {
    const dialog = new Dialog({
        title: "联网搜索设置",
        width: "620px",
        content: `<div class="b3-dialog__content syfe-websearch">
            <div class="syfe-websearch__hint">选择 AI 对话与工作流联网搜索使用的模式与服务。native 模式在 OpenAI / xAI / Anthropic 官方端点使用模型提供商原生联网搜索（web_search 工具与引用来源）；其他提供商自动回退内置免 Key 搜索（DuckDuckGo → Wikipedia）。Tavily / Brave 使用各自 API Key，失败时不会自动回退。桌面端会优先复用「AI 模型管理 → 网络代理」中的显式代理与排除列表；未配置时沿用系统 / 环境 / 思源代理。</div>
            <label class="syfe-websearch__field">搜索模式
                <select class="b3-select fn__block" id="syfe-websearch-mode">
                    <option value="auto">自动（按下方搜索服务；旧配置兼容）</option>
                    <option value="native">native：提供商原生联网搜索（不可用回退内置免 Key）</option>
                    <option value="external">仅外部提供商（external：Tavily / Brave）</option>
                </select>
            </label>
            <label class="syfe-websearch__field">外部搜索服务
                <select class="b3-select fn__block" id="syfe-websearch-provider">
                    <option value="auto">自动：native 模式忽略；外部模式取已填 Key 的提供商</option>
                    <option value="tavily">Tavily Search</option>
                    <option value="brave">Brave Search</option>
                </select>
            </label>
            <label class="syfe-websearch__field">Tavily API Key
                <input class="b3-text-field fn__block" id="syfe-websearch-tavily-key" type="password" placeholder="tvly-...（仅选择 Tavily 时使用）" autocomplete="off" />
            </label>
            <label class="syfe-websearch__field">Brave Search API Key
                <input class="b3-text-field fn__block" id="syfe-websearch-brave-key" type="password" placeholder="BSA...（仅选择 Brave 时使用）" autocomplete="off" />
            </label>
            <div class="syfe-websearch__testrow">
                <input class="b3-text-field fn__flex-1" id="syfe-websearch-test-query" value="OpenAI" placeholder="测试查询" />
                <button class="b3-button b3-button--outline" id="syfe-websearch-test" type="button">测试搜索</button>
            </div>
            <div class="syfe-websearch__status" id="syfe-websearch-status"></div>
            <div class="syfe-websearch__actions">
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-websearch-close" type="button">关闭</button>
                <button class="b3-button" id="syfe-websearch-save" type="button">保存</button>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const $ = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const modeEl = $<HTMLSelectElement>("#syfe-websearch-mode");
    const providerEl = $<HTMLSelectElement>("#syfe-websearch-provider");
    const tavilyEl = $<HTMLInputElement>("#syfe-websearch-tavily-key");
    const braveEl = $<HTMLInputElement>("#syfe-websearch-brave-key");
    const statusEl = $<HTMLElement>("#syfe-websearch-status");
    const testQueryEl = $<HTMLInputElement>("#syfe-websearch-test-query");
    const testBtn = $<HTMLButtonElement>("#syfe-websearch-test");

    const configFromForm = (): AiWebSearchConfig => normalizeAiWebSearchConfig({
        version: 1,
        mode: modeEl.value,
        provider: providerEl.value,
        tavilyApiKey: tavilyEl.value,
        braveApiKey: braveEl.value,
    });

    const fill = (config: AiWebSearchConfig) => {
        modeEl.value = config.mode || "auto";
        providerEl.value = config.provider;
        tavilyEl.value = config.tavilyApiKey;
        braveEl.value = config.braveApiKey;
    };

    const validate = (config: AiWebSearchConfig): string | null => {
        if (config.mode === "native") return null;
        if (config.mode === "external") {
            if (config.provider === "tavily" && !config.tavilyApiKey) return "外部模式选择 Tavily 时请填写 Tavily API Key";
            if (config.provider === "brave" && !config.braveApiKey) return "外部模式选择 Brave 时请填写 Brave Search API Key";
            if (config.provider === "auto" && !config.tavilyApiKey && !config.braveApiKey) return "外部模式至少填写 Tavily 或 Brave 的 API Key";
            return null;
        }
        if (config.provider === "tavily" && !config.tavilyApiKey) return "请填写 Tavily API Key，或将搜索模式切回 native";
        if (config.provider === "brave" && !config.braveApiKey) return "请填写 Brave Search API Key，或将搜索模式切回 native";
        return null;
    };

    void loadAiWebSearchConfig().then(fill).catch(e => {
        statusEl.textContent = `加载失败：${(e as Error)?.message || e}`;
    });

    $<HTMLButtonElement>("#syfe-websearch-save").addEventListener("click", async () => {
        const config = configFromForm();
        const invalid = validate(config);
        if (invalid) {
            showMessage(invalid, 2600, "error");
            return;
        }
        try {
            const saved = await saveAiWebSearchConfig(config);
            fill(saved);
            onSaved?.(saved);
            showMessage("联网搜索设置已保存", 1600, "info");
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 2600, "error");
        }
    });

    testBtn.addEventListener("click", async () => {
        const query = testQueryEl.value.trim();
        if (!query) {
            showMessage("请输入测试查询", 1600, "info");
            return;
        }
        const config = configFromForm();
        const invalid = validate(config);
        if (invalid) {
            statusEl.textContent = invalid;
            return;
        }
        testBtn.disabled = true;
        testBtn.textContent = "测试中…";
        statusEl.textContent = "正在请求搜索服务…";
        try {
            const resp = await searchWebConfigured(query, 3, config);
            if (resp.ok) {
                statusEl.textContent = `成功：${resp.results.length} 条结果（${resp.source || config.provider}）\n${resp.results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}`).join("\n")}`;
            } else {
                statusEl.textContent = `失败：${resp.error || "无结果"}`;
            }
        } catch (e) {
            statusEl.textContent = `失败：${(e as Error)?.message || e}`;
        } finally {
            testBtn.disabled = false;
            testBtn.textContent = "测试搜索";
        }
    });

    $<HTMLButtonElement>("#syfe-websearch-close").addEventListener("click", () => dialog.destroy());
    return dialog;
}