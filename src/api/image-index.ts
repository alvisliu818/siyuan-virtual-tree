// 图片 AI 索引（从 Obsidian ai-image-analyzer 的 cache.ts / types.ts 迁移）
//
// 每张图片对应一个同目录 JSON 索引：
//   photos/beach.png → photos/beach_png_index.json
// 结构同时兼容 Omnisearch / ai-image-analyzer 的 AnalyzedText：
//   {path, text, libVersion, ...}
// text 是给全文搜索用的汇总文本；其余字段是结构化识别结果。
// 旧命名 photos/beach.png.ai-index.json 只读兼容，写回时迁移到新命名。
import {readDir, readTextFile, removeFile, writeFile} from "./file";
import {IMAGE_EXTENSIONS} from "../constants";
import {basename, dirname, joinPath} from "../utils/path";

export const IMAGE_INDEX_VERSION = 1;
export const IMAGE_INDEX_SUFFIX = "_index.json";
export const IMAGE_INDEX_LEGACY_SUFFIX = ".ai-index.json";
/** 插件数据目录里的索引清单：搜索图片时直接读它，避免扫 /data/assets（内核 readDir 极慢） */
export const STORAGE_IMAGE_INDEX = "image-ai-index.json";

/** 让视觉模型直接产出结构化索引的提示词。字段名用稳定英文 key，值用中文。 */
export const IMAGE_INDEX_PROMPT = `你是图片索引器。请只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。
字段如下：
{
  "title": "不超过 30 字的图片标题",
  "description": "1-3 句客观描述，说明画面内容、用途或氛围",
  "tags": ["8-20 个中英文关键词，覆盖物体、人物、场景、风格、颜色、品牌、用途"],
  "objects": ["画面中的主要物体、人物或动物"],
  "scene": "场景/环境，例如：室内、街道、海边、白底商品图",
  "colors": ["主要颜色"],
  "ocr_text": "图片中所有可见文字，按原样保留；没有文字就填空字符串",
  "search_text": "把以上信息合并成一段便于检索的自然语言，可补充同义词"
}
只依据图片中可见内容填写；看不清或不确定的不要编造。必须是合法 JSON。`;

export interface ImageIndexContent {
    title: string;
    description: string;
    tags: string[];
    objects: string[];
    scene: string;
    colors: string[];
    ocrText: string;
    /** 模型额外给的检索文本 */
    modelSearchText: string;
}

export interface ImageAiIndex extends ImageIndexContent {
    version: number;
    /** 图片路径（Omnisearch/ai-image-analyzer 兼容字段） */
    path: string;
    name: string;
    libVersion: string;
    analyzedAt: string;
    provider: string;
    model: string;
    /** 生成索引时使用的自定义提示词签名；用于提示词变更后的缓存失效 */
    promptSignature?: string;
    /** 汇总后的检索文本，兼容 Omnisearch 的 AnalyzedText.text */
    text: string;
}

export interface ImageIndexMeta {
    libVersion?: string;
    provider?: string;
    model?: string;
    analyzedAt?: string;
    promptSignature?: string;
}

/** 自定义识图提示词签名（空值也有稳定签名；不存提示词原文到索引里）。 */
export function imageIndexPromptSignature(prompt = ""): string {
    const clean = String(prompt || "").trim().replace(/\s+/g, " ");
    let hash = 2166136261;
    for (let i = 0; i < clean.length; i++) {
        hash ^= clean.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
    }
    return `v1:${hash.toString(16)}:${clean.length}`;
}

function textOf(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
}

function listOf(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.map(textOf).filter(Boolean);
    }
    const text = textOf(value);
    if (!text) return [];
    return text.split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean);
}

function unique(items: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
        const key = item.toLowerCase();
        if (!item || seen.has(key)) continue;
        seen.add(key);
        out.push(item);
    }
    return out;
}

/** 从模型输出里找出第一个完整 JSON 对象；容忍 ```json 围栏和前后解释文字。 */
export function extractJsonObject(raw: string): any | null {
    let text = String(raw || "").replace(/^\uFEFF/, "").trim();
    if (!text) return null;
    text = text.replace(/^```(?:json|JSON)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
        return JSON.parse(text);
    } catch {
        // 继续按括号扫描
    }
    const start = text.indexOf("{");
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === "\"") inString = false;
            continue;
        }
        if (ch === "\"") {
            inString = true;
        } else if (ch === "{") {
            depth++;
        } else if (ch === "}") {
            depth--;
            if (depth === 0) {
                try {
                    return JSON.parse(text.slice(start, i + 1));
                } catch {
                    return null;
                }
            }
        }
    }
    return null;
}

/** 把模型返回的 JSON 归一化；识别不到任何有效字段时返回 null。 */
export function parseImageIndexContent(raw: string): ImageIndexContent | null {
    let parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (Array.isArray(parsed)) parsed = parsed[0];
    if (!parsed || typeof parsed !== "object") return null;
    // 有些模型会包一层 {image:{...}} / {result:{...}}
    if (!parsed.description && !parsed.tags && parsed.image && typeof parsed.image === "object") parsed = parsed.image;
    if (!parsed.description && !parsed.tags && parsed.result && typeof parsed.result === "object") parsed = parsed.result;

    const tags = unique(listOf(parsed.tags ?? parsed.keywords ?? parsed.labels ?? parsed["标签"]));
    const objects = unique(listOf(parsed.objects ?? parsed.items ?? parsed.subject ?? parsed["主体"]));
    const colors = unique(listOf(parsed.colors ?? parsed.palette ?? parsed.color ?? parsed["颜色"]));
    const title = textOf(parsed.title ?? parsed.name ?? parsed["标题"]);
    const scene = textOf(parsed.scene ?? parsed.setting ?? parsed.environment ?? parsed["场景"]);
    const ocrText = textOf(parsed.ocr_text ?? parsed.ocrText ?? parsed.text_content ?? parsed.textContent ?? parsed.ocr ?? parsed["文字"]);
    const description = textOf(parsed.description ?? parsed.caption ?? parsed.summary ?? parsed.alt ?? parsed.analysis ?? parsed["描述"]);
    const modelSearchText = textOf(parsed.search_text ?? parsed.searchText ?? parsed.keywords_text);
    // 兼容旧索引 {path,text,libVersion}：没有结构化字段时把 text 当描述
    const legacyText = textOf(parsed.text);
    const finalDescription = description || (!tags.length && !objects.length && !ocrText ? legacyText : "");

    if (!title && !finalDescription && !tags.length && !objects.length && !scene && !colors.length && !ocrText) {
        return null;
    }
    return {
        title,
        description: finalDescription,
        tags,
        objects,
        scene,
        colors,
        ocrText,
        modelSearchText: modelSearchText || (legacyText && legacyText !== finalDescription ? legacyText : ""),
    };
}

/** 汇总所有可检索文本；Omnisearch 只读 text 字段，所以必须全量合并。 */
export function buildImageIndexSearchText(content: ImageIndexContent): string {
    return unique([
        content.title,
        content.description,
        ...content.tags,
        ...content.objects,
        content.scene,
        ...content.colors,
        content.ocrText,
        content.modelSearchText,
    ]).join("\n");
}

export function buildImageAiIndex(imagePath: string, content: ImageIndexContent, meta: ImageIndexMeta = {}): ImageAiIndex {
    const name = basename(imagePath);
    const title = content.title || name.replace(/\.[^.]+$/, "");
    const normalized: ImageIndexContent = {...content, title};
    return {
        version: IMAGE_INDEX_VERSION,
        path: imagePath,
        name,
        libVersion: meta.libVersion || "siyuan-virtual-tree",
        analyzedAt: meta.analyzedAt || new Date().toISOString(),
        provider: meta.provider || "",
        model: meta.model || "",
        promptSignature: meta.promptSignature || "",
        ...normalized,
        text: buildImageIndexSearchText(normalized),
    };
}

function imageExtSet(): Set<string> {
    return new Set(Array.from(IMAGE_EXTENSIONS).map(ext => ext.replace(/^\./, "").toLowerCase()));
}

/** 图片路径 → 同目录索引路径：photos/beach.png → photos/beach_png_index.json */
export function getImageIndexPath(imagePath: string): string {
    const name = basename(imagePath);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot + 1) : "";
    return joinPath(dirname(imagePath), `${stem}_${ext}${IMAGE_INDEX_SUFFIX}`);
}

/** 索引路径 → 图片路径；不是图片 AI 索引则返回 null。 */
export function getImagePathFromIndexPath(indexPath: string): string | null {
    const name = basename(indexPath);
    if (name.endsWith(IMAGE_INDEX_LEGACY_SUFFIX)) {
        const imageName = name.slice(0, -IMAGE_INDEX_LEGACY_SUFFIX.length);
        return imageName ? joinPath(dirname(indexPath), imageName) : null;
    }
    if (!name.endsWith(IMAGE_INDEX_SUFFIX)) return null;
    const stem = name.slice(0, -IMAGE_INDEX_SUFFIX.length);
    const separator = stem.lastIndexOf("_");
    if (separator <= 0 || separator === stem.length - 1) return null;
    const imageStem = stem.slice(0, separator);
    const ext = stem.slice(separator + 1).toLowerCase();
    if (!imageExtSet().has(ext)) return null;
    return joinPath(dirname(indexPath), `${imageStem}.${ext}`);
}

export function isImageAiIndexPath(path: string): boolean {
    return getImagePathFromIndexPath(path) !== null;
}

function legacyIndexPathOf(imagePath: string): string {
    return `${imagePath}${IMAGE_INDEX_LEGACY_SUFFIX}`;
}

async function readIndexAt(indexPath: string, imagePath: string): Promise<ImageAiIndex | null> {
    try {
        const raw = await readTextFile(indexPath);
        const parsed = JSON.parse(raw);
        const content = parseImageIndexContent(raw);
        if (!content) return null;
        return buildImageAiIndex(imagePath, content, {
            libVersion: textOf(parsed?.libVersion) || "siyuan-virtual-tree",
            provider: textOf(parsed?.provider),
            model: textOf(parsed?.model),
            analyzedAt: textOf(parsed?.analyzedAt) || undefined,
            promptSignature: textOf(parsed?.promptSignature) || undefined,
        });
    } catch {
        return null;
    }
}

/** 读取一张图片的 AI 索引；优先新命名，其次旧命名。 */
export async function loadImageAiIndex(imagePath: string): Promise<ImageAiIndex | null> {
    const hit = await readIndexAt(getImageIndexPath(imagePath), imagePath);
    if (hit) return hit;
    return readIndexAt(legacyIndexPathOf(imagePath), imagePath);
}

/** 保存图片 AI 索引；返回索引文件路径。 */
export async function saveImageAiIndex(imagePath: string, content: ImageIndexContent, meta: ImageIndexMeta = {}): Promise<{path: string; index: ImageAiIndex}> {
    const index = buildImageAiIndex(imagePath, content, meta);
    const indexPath = getImageIndexPath(imagePath);
    await writeFile(indexPath, JSON.stringify(index, null, 2) + "\n");
    // 迁移旧命名：写回新文件后清掉 *.ai-index.json，避免同一图片两份索引
    try {
        await removeFile(legacyIndexPathOf(imagePath));
    } catch {
        // 旧文件不存在或清理失败都不影响新索引
    }
    return {path: indexPath, index};
}

/** 读取插件数据里的图片索引清单（进程内缓存；保存识图结果时增量写回）。 */
interface ImageManifestState {
    loaded: boolean;
    map: Map<string, ImageAiIndex>;
    promise: Promise<Map<string, ImageAiIndex>> | null;
    /** 串行化清单写入：手动识图与后台自动识图可能同时保存，读改写不能交叉 */
    write: Promise<void> | null;
}

function manifestState(): ImageManifestState {
    const w = window as any;
    if (!w.__syfeImageIndexManifest) {
        w.__syfeImageIndexManifest = {loaded: false, map: new Map(), promise: null, write: null};
    }
    return w.__syfeImageIndexManifest as ImageManifestState;
}

export async function loadImageIndexManifest(plugin: any): Promise<Map<string, ImageAiIndex>> {
    const st = manifestState();
    if (st.loaded) return st.map;
    if (!st.promise) {
        st.promise = (async () => {
            try {
                const raw = await plugin?.loadData?.(STORAGE_IMAGE_INDEX);
                const entries = raw?.entries && typeof raw.entries === "object" ? raw.entries : {};
                for (const [path, value] of Object.entries(entries)) {
                    if (!value || typeof value !== "object") continue;
                    const content = parseImageIndexContent(JSON.stringify(value));
                    if (!content) continue;
                    const index = buildImageAiIndex(path, content, {
                        libVersion: textOf((value as any).libVersion) || "siyuan-virtual-tree",
                        provider: textOf((value as any).provider),
                        model: textOf((value as any).model),
                        analyzedAt: textOf((value as any).analyzedAt) || undefined,
                        promptSignature: textOf((value as any).promptSignature) || undefined,
                    });
                    st.map.set(path, index);
                }
            } catch {
                // 清单不存在 / 损坏：按空清单继续，侧车索引仍可作为兜底
            }
            st.loaded = true;
            return st.map;
        })().finally(() => {
            st.promise = null;
        });
    }
    return st.promise;
}

/** 识图成功后写回清单；失败不抛，侧车 JSON 已落盘。 */
export async function upsertImageIndexManifest(plugin: any, imagePath: string, index: ImageAiIndex): Promise<void> {
    const st = manifestState();
    const run = async (): Promise<void> => {
        const map = await loadImageIndexManifest(plugin);
        map.set(imagePath, index);
        const entries: Record<string, ImageAiIndex> = {};
        for (const [path, value] of map) entries[path] = value;
        await plugin?.saveData?.(STORAGE_IMAGE_INDEX, {version: 1, entries});
    };
    // 同一窗口内多个保存来源排队，避免 A 读旧清单、B 写新清单、A 再覆盖掉 B。
    const queued = (st.write || Promise.resolve()).catch(() => undefined).then(run);
    let tail: Promise<void>;
    tail = queued.finally(() => {
        if (st.write === tail) st.write = null;
    });
    st.write = tail;
    await queued;
}

/** 测试/重置用。 */
export function clearImageIndexManifestCache(): void {
    const w = window as any;
    w.__syfeImageIndexManifest = {loaded: false, map: new Map(), promise: null, write: null};
}

/**
 * 批量加载图片索引。优先读插件清单（刚识图也能立即搜到），
 * 再扫一遍非 /data/assets 目录补旧侧车（兼容 Obsidian 同步过来的索引）。
 * /data/assets 不走 readDir：思源内核列 5k 资源目录要 70s。
 */
export async function loadImageIndexEntries(plugin: any, imagePaths: string[]): Promise<Map<string, ImageAiIndex>> {
    const wanted = new Set(imagePaths.slice(0, 20000));
    const out = new Map<string, ImageAiIndex>();
    const manifest = await loadImageIndexManifest(plugin);
    for (const [path, index] of manifest) {
        if (wanted.has(path)) out.set(path, index);
    }

    // 侧车兜底：只扫非 assets 目录，避免再次触发 70s 的 /data/assets readDir
    const byDir = new Map<string, string[]>();
    for (const imagePath of imagePaths) {
        if (out.has(imagePath)) continue;
        if (dirname(imagePath).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === "/data/assets") continue;
        const dir = dirname(imagePath);
        const list = byDir.get(dir);
        if (list) list.push(imagePath);
        else byDir.set(dir, [imagePath]);
    }
    let dirCount = 0;
    for (const [dir, images] of byDir) {
        if (dirCount++ >= 500) break;
        let names: Set<string>;
        try {
            names = new Set((await readDir(dir)).filter(entry => !entry.isDir).map(entry => entry.name));
        } catch {
            continue;
        }
        for (const imagePath of images) {
            const candidates = [getImageIndexPath(imagePath), legacyIndexPathOf(imagePath)];
            for (const indexPath of candidates) {
                if (!names.has(basename(indexPath))) continue;
                const hit = await readIndexAt(indexPath, imagePath);
                if (hit) {
                    out.set(imagePath, hit);
                    break;
                }
            }
        }
    }
    return out;
}

/** 索引里的可读摘要，搜索无命中时用于展示。 */
export function imageIndexSummary(index: ImageAiIndex): string {
    const parts = [index.description, index.tags.slice(0, 8).join("、"), index.ocrText ? `文字：${index.ocrText}` : ""];
    return parts.filter(Boolean).join(" · ");
}

// ===== 缓存/索引清理与关键词搜索（ai-image-analyzer cache.ts 按功能并入） =====

async function saveManifestMap(plugin: any, map: Map<string, ImageAiIndex>): Promise<void> {
    const entries: Record<string, ImageAiIndex> = {};
    for (const [path, value] of map) entries[path] = value;
    await plugin?.saveData?.(STORAGE_IMAGE_INDEX, {version: 1, entries});
}

/** 从清单移除一张图片的索引；返回原本是否存在。 */
export async function removeImageIndexFromManifest(plugin: any, imagePath: string): Promise<boolean> {
    const st = manifestState();
    let existed = false;
    const run = async (): Promise<void> => {
        const map = await loadImageIndexManifest(plugin);
        existed = map.delete(imagePath);
        if (existed) await saveManifestMap(plugin, map);
    };
    const queued = (st.write || Promise.resolve()).catch(() => undefined).then(run);
    let tail: Promise<void>;
    tail = queued.finally(() => {
        if (st.write === tail) st.write = null;
    });
    st.write = tail;
    await queued;
    return existed;
}

/** 清除一张图片的 AI 索引缓存：同目录侧车（新旧命名）+ 插件清单条目。 */
export async function removeImageAiIndex(plugin: any, imagePath: string): Promise<boolean> {
    let removed = false;
    // 先查清单（进程缓存也可）判断是否命中
    try {
        const manifest = await loadImageIndexManifest(plugin);
        if (manifest.has(imagePath)) removed = true;
    } catch {
        // 忽略
    }
    const sidecars = [getImageIndexPath(imagePath), legacyIndexPathOf(imagePath)];
    for (const indexPath of sidecars) {
        try {
            const hadFile = await loadImageAiIndex(imagePath);
            if (hadFile) removed = true;
            await removeFile(indexPath);
        } catch {
            // 文件不存在或删除失败：继续清理其它位置
        }
    }
    try {
        const hadManifest = await removeImageIndexFromManifest(plugin, imagePath);
        if (hadManifest) removed = true;
    } catch {
        // 清单清理失败不阻塞侧车删除结果
    }
    return removed;
}

/** 清空全部图片 AI 索引：删除清单里每张图片的侧车文件并清空清单，返回清理数量。 */
export async function clearAllImageAiIndexes(plugin: any): Promise<number> {
    const manifest = await loadImageIndexManifest(plugin);
    const paths = Array.from(manifest.keys());
    let count = 0;
    for (const imagePath of paths) {
        try {
            await removeFile(getImageIndexPath(imagePath));
        } catch {
            // 忽略不存在的侧车
        }
        try {
            await removeFile(legacyIndexPathOf(imagePath));
        } catch {
            // 忽略不存在的旧侧车
        }
        count++;
    }
    const st = manifestState();
    const run = async (): Promise<void> => {
        const map = await loadImageIndexManifest(plugin);
        map.clear();
        await saveManifestMap(plugin, map);
    };
    const queued = (st.write || Promise.resolve()).catch(() => undefined).then(run);
    let tail: Promise<void>;
    tail = queued.finally(() => {
        if (st.write === tail) st.write = null;
    });
    st.write = tail;
    await queued;
    return count;
}

export interface ImageIndexSearchResult {
    index: ImageAiIndex;
    score: number;
    matched: string[];
}

/**
 * 按关键词搜索已索引图片：空格分隔多个关键词，任一关键词匹配关键词文本或图片路径即命中（与上游一致）；
 * 结果按命中次数降序，其次按标题/路径排序。
 */
export function searchImageAiIndexes(entries: Iterable<ImageAiIndex>, query: string): ImageIndexSearchResult[] {
    const keywords = String(query || "").toLowerCase().split(/\s+/).map(k => k.trim()).filter(Boolean);
    if (!keywords.length) return [];
    const out: ImageIndexSearchResult[] = [];
    for (const index of entries) {
        const haystack = `${index.text || ""}\n${index.tags.join(" ")}\n${index.path}`.toLowerCase();
        const matched = keywords.filter(k => haystack.includes(k));
        if (!matched.length) continue;
        // 命中的关键词越多分越高；标题/文件名命中额外加分
        const titleHay = `${index.title || ""} ${index.name || ""}`.toLowerCase();
        let score = matched.length * 10;
        for (const k of matched) {
            if (titleHay.includes(k)) score += 3;
            if (index.tags.some(tag => tag.toLowerCase() === k)) score += 2;
        }
        out.push({index, score, matched});
    }
    out.sort((a, b) => b.score - a.score || (a.index.title || a.index.name).localeCompare(b.index.title || b.index.name));
    return out;
}

/** 读取全部已索引图片（清单优先；没有清单时返回空数组）。 */
export async function listAllImageAiIndexes(plugin: any): Promise<ImageAiIndex[]> {
    const manifest = await loadImageIndexManifest(plugin);
    return Array.from(manifest.values());
}
