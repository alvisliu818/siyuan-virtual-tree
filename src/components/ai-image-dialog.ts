// 图片 AI 识图/取字对话框(ai-image-analyzer / text-extractor 的最小版)
import {Dialog, showMessage} from "siyuan";
import {normalizeAiConfig, type AiConfig} from "../api/ai";
import {analyzeImage} from "../api/ai-vision";
import {basename} from "../utils/path";

interface AiImageDialogOptions {
    title?: string;
    initialPrompt?: string;
}

// 插到当前可见的 Markdown 页签光标处;不直接 import markdown-tab,避免
// image-tab → ai-image-dialog → markdown-tab → editor-tab → image-tab 的循环。
function insertIntoVisibleMarkdown(plugin: any, md: string): boolean {
    const opened = plugin?.getOpenedTab?.()?.["siyuan-file-editor-markdown"] || [];
    for (const inst of opened) {
        const el = inst?.element as HTMLElement | undefined;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        try {
            if (inst._insertMarkdown?.(md)) return true;
        } catch {
            // 单个页签插入失败,继续尝试下一个可见页签
        }
    }
    return false;
}

function escapeHTML(s: string): string {
    return s.replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export async function openAiImageAnalyzeDialog(plugin: any, path: string, options: AiImageDialogOptions = {}): Promise<void> {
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
        title: `${options.title || "AI 识图"} · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-ai-vision">
            <div class="syfe-orphan__hint">使用 AI 对话的接口设置：<b>${escapeHTML(cfg.model || "未配置模型")}</b>。图片会以 data URL 发送到你配置的接口；只在本次点击时发送。</div>
            <label class="syfe-ai-vision__prompt">问题
                <textarea class="b3-text-field fn__block" id="syfe-ai-vision-prompt" rows="3">${escapeHTML(options.initialPrompt || "描述这张图片的内容，并指出关键信息。")}</textarea>
            </label>
            <div class="syfe-ai-vision__actions">
                <button class="b3-button" id="syfe-ai-vision-run">开始识别</button>
                <button class="b3-button b3-button--outline" id="syfe-ai-vision-copy" disabled>复制结果</button>
                <button class="b3-button b3-button--outline" id="syfe-ai-vision-insert" disabled>插入当前笔记</button>
                <span class="syfe-orphan__status" id="syfe-ai-vision-status"></span>
            </div>
            <div class="syfe-ai-vision__result" id="syfe-ai-vision-result"></div>
        </div>`,
        width: "760px",
        height: "620px",
    });
    const promptEl = dialog.element.querySelector("#syfe-ai-vision-prompt") as HTMLTextAreaElement;
    const runEl = dialog.element.querySelector("#syfe-ai-vision-run") as HTMLButtonElement;
    const copyEl = dialog.element.querySelector("#syfe-ai-vision-copy") as HTMLButtonElement;
    const insertEl = dialog.element.querySelector("#syfe-ai-vision-insert") as HTMLButtonElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-vision-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-ai-vision-result") as HTMLElement;
    let lastReply = "";

    runEl.addEventListener("click", async () => {
        runEl.disabled = true;
        copyEl.disabled = true;
        insertEl.disabled = true;
        statusEl.textContent = "读取图片并请求中…";
        resultEl.textContent = "";
        lastReply = "";
        try {
            const reply = await analyzeImage(cfg, path, promptEl.value);
            lastReply = reply;
            resultEl.textContent = reply;
            copyEl.disabled = !reply;
            insertEl.disabled = !reply;
            statusEl.textContent = "完成";
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusEl.textContent = `失败：${msg}`;
            resultEl.textContent = msg;
        } finally {
            runEl.disabled = false;
        }
    });

    copyEl.addEventListener("click", async () => {
        if (!lastReply) return;
        try {
            await navigator.clipboard.writeText(lastReply);
            showMessage("结果已复制", 2000, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });

    insertEl.addEventListener("click", () => {
        if (!lastReply) return;
        if (insertIntoVisibleMarkdown(plugin, lastReply)) {
            showMessage("已插入当前可见的 Markdown 页签", 2500, "info");
        } else {
            showMessage("没有可见的 Markdown 页签，或页签处于阅读模式", 3500, "error");
        }
    });

    promptEl.focus();
}
