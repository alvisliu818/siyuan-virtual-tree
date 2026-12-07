// 图片 AI 识图/取字对话框(ai-image-analyzer / text-extractor 的最小版)
import {Dialog, showMessage} from "siyuan";
import {normalizeAiConfig, type AiConfig} from "../api/ai";
import {analyzeImage} from "../api/ai-vision";
import {
    loadModelHub,
    parseRefKey,
    refKey,
    resolveModel,
    toAiConfig,
    visionModel,
    visionModelList,
    type ResolvedModel,
} from "../api/model-hub";
import {openModelManagerDialog} from "./model-manager-dialog";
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
    // 优先用「AI 模型管理」里勾选了「支持识图」的模型;没有时回退旧 ai-hub.json,
    // 保证升级前只配过一份接口的用户仍能直接识图。
    let hub = await loadModelHub(plugin);
    let visionList: ResolvedModel[] = visionModelList(hub);
    let current: ResolvedModel | null = visionModel(hub);
    let cfg: AiConfig;
    if (current) {
        cfg = toAiConfig(current);
    } else {
        try {
            const raw = await plugin.loadData("ai-hub.json");
            const src = typeof raw === "string" ? JSON.parse(raw) : raw;
            cfg = normalizeAiConfig(src?.config || src || {});
        } catch {
            showMessage("还没有可用的识图模型，请先打开「AI 模型管理」新增一份", 4000, "error");
            return;
        }
    }
    const dialog = new Dialog({
        title: `${options.title || "AI 识图"} · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-ai-vision">
            <div class="syfe-ai-vision__model">
                ${visionList.length
                    ? `<label>识图模型
                        <select class="b3-select" id="syfe-ai-vision-model">
                            ${visionList.map(m => {
                                const key = refKey({providerId: m.provider.id, model: m.model});
                                return `<option value="${escapeHTML(key)}"${current && m.provider.id === current.provider.id && m.model === current.model ? " selected" : ""}>${escapeHTML(m.provider.name)} / ${escapeHTML(m.model)}</option>`;
                            }).join("")}
                        </select>
                    </label>`
                    : `<span>识图模型：<b id="syfe-ai-vision-model-name">${escapeHTML(cfg.model || "未配置模型")}</b></span>`}
                <button class="b3-button b3-button--text" id="syfe-ai-vision-manage">模型管理</button>
            </div>
            <div class="syfe-orphan__hint">图片会以 data URL 发送到所选接口；只在本次点击时发送。${visionList.length ? `当前：<b>${escapeHTML(current ? `${current.provider.name} / ${current.model}` : cfg.model)}</b>` : "当前为旧版单模型配置，建议在「模型管理」里建立识图模型。"}</div>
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

    // 模型选择器:切换只影响本次识别,不改默认设置(默认在模型管理里改)
    const pickerEl = dialog.element.querySelector("#syfe-ai-vision-model") as HTMLSelectElement | null;
    pickerEl?.addEventListener("change", () => {
        const ref = parseRefKey(pickerEl.value);
        const hit = ref ? resolveModel(hub, ref) : null;
        if (hit && hit.vision) {
            current = hit;
            cfg = toAiConfig(hit);
        }
    });
    dialog.element.querySelector("#syfe-ai-vision-manage")!.addEventListener("click", () => {
        void openModelManagerDialog(plugin, async () => {
            hub = await loadModelHub(plugin);
            visionList = visionModelList(hub);
            current = visionModel(hub) || current;
            if (current) cfg = toAiConfig(current);
            const nameEl = dialog.element.querySelector("#syfe-ai-vision-model-name") as HTMLElement | null;
            if (nameEl) nameEl.textContent = cfg.model || "未配置模型";
            const picker = dialog.element.querySelector("#syfe-ai-vision-model") as HTMLSelectElement | null;
            if (picker) {
                picker.innerHTML = visionList
                    .map(m => {
                        const key = refKey({providerId: m.provider.id, model: m.model});
                        const active = current && m.provider.id === current.provider.id && m.model === current.model;
                        return `<option value="${escapeHTML(key)}"${active ? " selected" : ""}>${escapeHTML(m.provider.name)} / ${escapeHTML(m.model)}</option>`;
                    })
                    .join("");
            }
        });
    });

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
