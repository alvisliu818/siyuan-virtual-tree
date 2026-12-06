// 图片 AI 识图对话框(ai-image-analyzer 的最小版)
import {Dialog, showMessage} from "siyuan";
import {normalizeAiConfig, type AiConfig} from "../api/ai";
import {analyzeImage} from "../api/ai-vision";
import {basename} from "../utils/path";

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openAiImageAnalyzeDialog(plugin: any, path: string): Promise<void> {
    let cfg: AiConfig;
    try {
        const raw = await plugin.loadData("ai-hub.json");
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        cfg = normalizeAiConfig(src?.config || src || {});
    } catch {
        showMessage("读取 AI 接口设置失败，请先在「AI 对话」里配置", 4000, "error");
        return;
    }
    const dialog = new Dialog({
        title: `AI 识图 · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-ai-vision">
            <div class="syfe-orphan__hint">使用 AI 对话的接口设置：<b>${escapeHTML(cfg.model || "未配置模型")}</b>。图片会以 data URL 发送到你配置的接口；只在本次点击时发送。</div>
            <label class="syfe-ai-vision__prompt">问题
                <textarea class="b3-text-field fn__block" id="syfe-ai-vision-prompt" rows="3">描述这张图片的内容，并指出关键信息。</textarea>
            </label>
            <div class="syfe-ai-vision__actions">
                <button class="b3-button" id="syfe-ai-vision-run">开始识别</button>
                <span class="syfe-orphan__status" id="syfe-ai-vision-status"></span>
            </div>
            <div class="syfe-ai-vision__result" id="syfe-ai-vision-result"></div>
        </div>`,
        width: "760px",
        height: "620px",
    });
    const promptEl = dialog.element.querySelector("#syfe-ai-vision-prompt") as HTMLTextAreaElement;
    const runEl = dialog.element.querySelector("#syfe-ai-vision-run") as HTMLButtonElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-vision-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-ai-vision-result") as HTMLElement;

    runEl.addEventListener("click", async () => {
        runEl.disabled = true;
        statusEl.textContent = "读取图片并请求中…";
        resultEl.textContent = "";
        try {
            const reply = await analyzeImage(cfg, path, promptEl.value);
            resultEl.textContent = reply;
            statusEl.textContent = "完成";
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusEl.textContent = `失败：${msg}`;
            resultEl.textContent = msg;
        } finally {
            runEl.disabled = false;
        }
    });
    promptEl.focus();
}
