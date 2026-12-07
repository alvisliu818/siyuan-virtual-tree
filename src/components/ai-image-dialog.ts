// 图片 AI 识图/取字对话框(ai-image-analyzer / text-extractor 的最小版)
import {Dialog, showMessage} from "siyuan";
import {normalizeAiConfig, type AiConfig} from "../api/ai";
import {analyzeImage, analyzeImageStructured} from "../api/ai-vision";
import {saveImageAiIndex, upsertImageIndexManifest} from "../api/image-index";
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
    /** 默认生成结构化索引 JSON；OCR 等纯文本场景传 false */
    structured?: boolean;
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
            <div class="syfe-orphan__hint">图片会以 data URL 发送到所选接口；只在本次点击时发送。识别成功后会生成图片 AI 索引，写在与图片同目录的 <code>图片名_扩展名_index.json</code>，供快速切换 / Omnisearch 搜索。${visionList.length ? `当前：<b>${escapeHTML(current ? `${current.provider.name} / ${current.model}` : cfg.model)}</b>` : "当前为旧版单模型配置，建议在「模型管理」里建立识图模型。"}</div>
            <label class="syfe-ai-vision__prompt">
                <span id="syfe-ai-vision-prompt-label">补充要求（可选）</span>
                <textarea class="b3-text-field fn__block" id="syfe-ai-vision-prompt" rows="3" placeholder="例如：重点识别人物、品牌和场景；OCR 保留原文">${escapeHTML(options.initialPrompt || "")}</textarea>
            </label>
            <div class="syfe-ai-vision__actions">
                <label class="syfe-ai-vision__toggle" title="勾选后要求模型输出结构化 JSON，并写入图片同目录索引">
                    <input type="checkbox" id="syfe-ai-vision-structured"${options.structured !== false ? " checked" : ""}> 生成搜索索引 JSON
                </label>
                <button class="b3-button" id="syfe-ai-vision-run">开始识别</button>
                <button class="b3-button b3-button--outline" id="syfe-ai-vision-copy" disabled>复制结果</button>
                <button class="b3-button b3-button--outline" id="syfe-ai-vision-insert" disabled>插入当前笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-ai-vision-open-index" disabled>打开索引</button>
                <span class="syfe-orphan__status" id="syfe-ai-vision-status"></span>
            </div>
            <div class="syfe-ai-vision__result" id="syfe-ai-vision-result"></div>
        </div>`,
        width: "760px",
        height: "620px",
    });
    const promptEl = dialog.element.querySelector("#syfe-ai-vision-prompt") as HTMLTextAreaElement;
    const promptLabelEl = dialog.element.querySelector("#syfe-ai-vision-prompt-label") as HTMLElement;
    const structuredEl = dialog.element.querySelector("#syfe-ai-vision-structured") as HTMLInputElement;
    const runEl = dialog.element.querySelector("#syfe-ai-vision-run") as HTMLButtonElement;
    const copyEl = dialog.element.querySelector("#syfe-ai-vision-copy") as HTMLButtonElement;
    const insertEl = dialog.element.querySelector("#syfe-ai-vision-insert") as HTMLButtonElement;
    const openIndexEl = dialog.element.querySelector("#syfe-ai-vision-open-index") as HTMLButtonElement;
    const statusEl = dialog.element.querySelector("#syfe-ai-vision-status") as HTMLElement;
    const resultEl = dialog.element.querySelector("#syfe-ai-vision-result") as HTMLElement;
    let lastCopyText = "";
    let lastJsonText = "";
    let lastIndexPath = "";

    const syncStructuredUI = () => {
        const structured = structuredEl.checked;
        promptLabelEl.textContent = structured ? "补充要求（可选）" : "问题";
        promptEl.placeholder = structured
            ? "例如：重点识别人物、品牌和场景；OCR 保留原文"
            : "描述这张图片的内容，并指出关键信息。";
    };
    structuredEl.addEventListener("change", syncStructuredUI);
    syncStructuredUI();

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
        openIndexEl.disabled = true;
        statusEl.textContent = "读取图片并请求中…";
        resultEl.textContent = "";
        lastCopyText = "";
        lastJsonText = "";
        lastIndexPath = "";
        const structured = structuredEl.checked;
        try {
            if (structured) {
                const {raw, content} = await analyzeImageStructured(cfg, path, promptEl.value);
                if (!content) {
                    lastCopyText = raw;
                    resultEl.textContent = raw || "模型没有返回内容";
                    copyEl.disabled = !raw;
                    statusEl.textContent = "模型没有返回可解析的 JSON，已显示原始输出；可重试，或取消勾选「生成搜索索引 JSON」改用纯文本";
                    return;
                }
                const saved = await saveImageAiIndex(path, content, {
                    libVersion: plugin?.manifest?.version ? `siyuan-virtual-tree@${plugin.manifest.version}` : "siyuan-virtual-tree",
                    provider: current?.provider?.name || "",
                    model: cfg.model,
                });
                try {
                    await upsertImageIndexManifest(plugin, path, saved.index);
                } catch (e) {
                    console.warn("[syfe-image-dialog] manifest save failed", e);
                }
                lastJsonText = JSON.stringify(saved.index, null, 2);
                lastCopyText = lastJsonText;
                lastIndexPath = saved.path;
                resultEl.textContent = lastJsonText;
                copyEl.disabled = false;
                insertEl.disabled = false;
                openIndexEl.disabled = false;
                statusEl.textContent = `已生成 JSON 索引并写入 ${basename(saved.path)}`;
            } else {
                const reply = await analyzeImage(cfg, path, promptEl.value);
                lastCopyText = reply;
                resultEl.textContent = reply;
                copyEl.disabled = !reply;
                insertEl.disabled = !reply;
                statusEl.textContent = "完成";
            }
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            statusEl.textContent = `失败：${msg}`;
            resultEl.textContent = msg;
        } finally {
            runEl.disabled = false;
        }
    });

    copyEl.addEventListener("click", async () => {
        if (!lastCopyText) return;
        try {
            await navigator.clipboard.writeText(lastCopyText);
            showMessage(lastJsonText ? "JSON 索引已复制" : "结果已复制", 2000, "info");
        } catch (e) {
            showMessage(`复制失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });

    insertEl.addEventListener("click", () => {
        if (!lastCopyText) return;
        const payload = lastJsonText ? `\`\`\`json\n${lastJsonText}\n\`\`\`` : lastCopyText;
        if (insertIntoVisibleMarkdown(plugin, payload)) {
            showMessage("已插入当前可见的 Markdown 页签", 2500, "info");
        } else {
            showMessage("没有可见的 Markdown 页签，或页签处于阅读模式", 3500, "error");
        }
    });

    openIndexEl.addEventListener("click", () => {
        if (!lastIndexPath) return;
        try {
            plugin.openFile?.(lastIndexPath);
            dialog.destroy();
        } catch (e) {
            showMessage(`打开索引失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    });

    promptEl.focus();
}
