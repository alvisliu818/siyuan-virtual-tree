// AI 图片索引动作（ai-image-analyzer 命令/右键菜单按功能并入）
// 解析识图模型、复用缓存索引、复制关键词到剪贴板、清除缓存、重新分析。
import {showMessage} from "siyuan";
import {normalizeAiConfig, type AiConfig} from "../api/ai";
import {analyzeImageStructured} from "../api/ai-vision";
import {
    buildImageAiIndex,
    loadImageAiIndex,
    loadImageIndexManifest,
    removeImageAiIndex,
    saveImageAiIndex,
    upsertImageIndexManifest,
    type ImageAiIndex,
} from "../api/image-index";
import {loadModelHub, toAiConfig, visionModel} from "../api/model-hub";
import {basename} from "./path";

export interface VisionConfigResult {
    cfg: AiConfig;
    providerName: string;
}

/** 解析可用的识图模型：优先「AI 模型管理」里勾选识图的模型，回退旧 ai-hub.json。 */
export async function resolveVisionAiConfig(plugin: any): Promise<VisionConfigResult> {
    const hub = await loadModelHub(plugin);
    const current = visionModel(hub);
    if (current) {
        return {cfg: toAiConfig(current), providerName: current.provider.name || ""};
    }
    try {
        const raw = await plugin.loadData("ai-hub.json");
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        const cfg = normalizeAiConfig(src?.config || src || {});
        if (cfg.baseUrl || cfg.model) return {cfg, providerName: ""};
    } catch {
        // 继续抛出统一提示
    }
    throw new Error("还没有可用的识图模型，请先打开「AI 模型管理」新增一份");
}

async function loadCachedIndex(plugin: any, path: string): Promise<ImageAiIndex | null> {
    try {
        const manifest = await loadImageIndexManifest(plugin);
        const hit = manifest.get(path);
        if (hit) return hit;
    } catch {
        // 清单读取失败时继续读侧车
    }
    try {
        return await loadImageAiIndex(path);
    } catch {
        return null;
    }
}

export interface EnsureImageIndexResult {
    index: ImageAiIndex;
    cached: boolean;
}

/** 读取或生成图片 AI 索引；force=true 时跳过缓存重新调用视觉模型。 */
export async function ensureImageAiIndex(plugin: any, path: string, opts: {force?: boolean; extraPrompt?: string} = {}): Promise<EnsureImageIndexResult> {
    if (!opts.force) {
        const cached = await loadCachedIndex(plugin, path);
        if (cached) return {index: cached, cached: true};
    }
    const {cfg, providerName} = await resolveVisionAiConfig(plugin);
    const {raw, content} = await analyzeImageStructured(cfg, path, opts.extraPrompt || "");
    let finalContent = content;
    if (!finalContent) {
        // 模型返回非 JSON：退化为纯文本描述，仍生成可搜索索引，避免整次分析白费
        const text = String(raw || "").trim();
        if (!text) throw new Error("模型没有返回内容");
        finalContent = {
            title: basename(path).replace(/\.[^.]+$/, ""),
            description: text,
            tags: [],
            objects: [],
            scene: "",
            colors: [],
            ocrText: "",
            modelSearchText: text,
        };
    }
    const saved = await saveImageAiIndex(path, finalContent, {
        libVersion: plugin?.manifest?.version ? `siyuan-virtual-tree@${plugin.manifest.version}` : "siyuan-virtual-tree",
        provider: providerName || "",
        model: cfg.model,
    });
    try {
        await upsertImageIndexManifest(plugin, path, saved.index);
    } catch (e) {
        console.warn("[syfe-ai-image-actions] manifest save failed", e);
    }
    return {index: saved.index, cached: false};
}

/** 分析当前图片并把关键词文本复制到剪贴板；已有索引时直接复制缓存。返回复制的文本。 */
export async function analyzeImageToClipboard(plugin: any, path: string): Promise<string> {
    const {index, cached} = await ensureImageAiIndex(plugin, path);
    const keywords = index.tags.length ? index.tags.join(", ") : index.text;
    try {
        await navigator.clipboard.writeText(keywords);
        showMessage(cached ? `已从缓存复制图片关键词（${index.tags.length || index.text.length} 项）` : `图片已分析，关键词已复制到剪贴板`, 2600, "info");
    } catch (e) {
        showMessage(`复制失败：${(e as Error)?.message || e}`, 3500, "error");
    }
    return keywords;
}

/** 清除指定图片的 AI 索引缓存（侧车 + 清单），返回是否清掉了已有缓存。 */
export async function clearImageAiCache(plugin: any, path: string): Promise<boolean> {
    const removed = await removeImageAiIndex(plugin, path);
    showMessage(removed ? "已清除该图片的 AI 缓存" : "该图片当前没有 AI 缓存", 2400, "info");
    return removed;
}

/** 清除旧缓存后重新分析图片（右键菜单「重新分析」/ 命令）。 */
export async function reanalyzeImageAiIndex(plugin: any, path: string, opts: {copyToClipboard?: boolean} = {}): Promise<ImageAiIndex | null> {
    showMessage(`正在重新分析 ${basename(path)}…`, 1800, "info");
    try {
        await removeImageAiIndex(plugin, path);
    } catch {
        // 缓存清理失败不阻止重新分析
    }
    try {
        const {index} = await ensureImageAiIndex(plugin, path, {force: true});
        if (opts.copyToClipboard) {
            const keywords = index.tags.length ? index.tags.join(", ") : index.text;
            try {
                await navigator.clipboard.writeText(keywords);
            } catch {
                // 剪贴板写入失败时仍保留索引
            }
        }
        showMessage(`图片分析完成，已更新 AI 索引`, 2600, "info");
        return index;
    } catch (e) {
        showMessage(`分析失败：${(e as Error)?.message || e}`, 4000, "error");
        return null;
    }
}

/** 生成一份不入库的临时索引（供测试构建索引对象，不写文件）。 */
export function buildImageIndexPreview(path: string, text: string): ImageAiIndex {
    return buildImageAiIndex(path, {
        title: basename(path).replace(/\.[^.]+$/, ""),
        description: text,
        tags: [],
        objects: [],
        scene: "",
        colors: [],
        ocrText: "",
        modelSearchText: text,
    });
}