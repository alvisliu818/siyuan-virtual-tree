// AI 对话的本地笔记检索(llm-hub RAG 按功能并入)。
//
// 不依赖外部向量库：在本地把 Markdown 读进内存，按查询词做词频/IDF 关键词打分，
// 叠加 vector-search 的本地特征哈希向量余弦相似度，再按分数排序返回片段。
// 用户勾选「引用相关笔记」、Vault 工具调用或 RAG 搜索面板时才会扫描。
// 支持 Markdown / HTML / TXT 与（可选）PDF / Office 提取文本、图片 OCR 缓存。
// 限制：Markdown 等单文件 512KB、默认最多 600 个文本文件；不解析思源原生 .sy 文档。
import {readBinaryFile, readDir, readTextFile} from "../api/file";
import {httpRequest} from "../api/http";
import {PDFDocument} from "pdf-lib";
import {
    isNativeFsAvailable,
    nativeReadBinaryFile,
    nativeReadDir,
    nativeReadTextFile,
    nativeStat,
    nativeWriteBinaryFile,
    nativeWriteFile,
} from "../api/native-fs";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {vectorizeText, vectorQueryTerms, VECTOR_DIM} from "./vector-search";
import {loadLocalStateJson, removeLocalState, saveLocalStateJson} from "./local-state";
import {loadModelHub, type ModelProvider} from "../api/model-hub";
import {getMediaMime} from "../constants";
import {extractTextFromFile, readTextCacheEntry, textExtractKindOf} from "./text-extractor";
import {
    clearJevRerankCache,
    rerankRagResultsWithDecision,
    resolveRagDecisionConfig,
    selectRagResultsUntilFound,
    type RagDecisionConfig,
    type RagDecisionImage,
} from "./rag-decision";

export interface RagHit {
    path: string;
    score: number;
    snippet: string;
}

export interface RagSearchOptions {
    maxFiles?: number;
    limit?: number;
    /** 最低分；0 表示只要命中关键词或向量分就返回 */
    minScore?: number;
    /** 结果后过滤：路径或正文包含该关键词 */
    keywordFilter?: string;
    /** 只保留路径包含该前缀的结果 */
    pathPrefix?: string;
}

const MAX_FILES = 600;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HITS = 3;
const MAX_SNIPPET = 900;

const SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "assets", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes", "media",
]);
// 思源原生笔记本目录形如 20261006184719-k75sezg,里面是 .sy 二进制/JSON,
// 扫 Markdown 时整棵跳过,否则每篇文档一个子目录会把 readDir 拖到几秒。
const NATIVE_NOTEBOOK_RE = /^\d{14}-[a-z0-9]{7}$/;

// 同一会话的追问通常只换几个词:把读过的正文缓存 60 秒,避免每次重新拉 600 个文件。
const textCache = new Map<string, string>();
const vectorCache = new Map<string, Float32Array>();
let cacheAt = 0;
let cachedPaths: string[] = [];
const CACHE_TTL = 60_000;

function isMarkdown(path: string): boolean {
    return /\.(md|markdown)$/i.test(path);
}

export function termsOf(query: string): string[] {
    const lower = query.toLowerCase();
    const out = new Set<string>();
    for (const t of lower.replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/)) {
        if (t.length >= 2) out.add(t);
    }
    // 中文没有空格:补 2 字/3 字滑窗,让「今天开会讨论」也能命中「开会」
    for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) || []) {
        if (run.length <= 3) out.add(run);
        else {
            for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
            for (let i = 0; i + 3 <= run.length; i++) out.add(run.slice(i, i + 3));
        }
    }
    return [...out].filter(t => t.length >= 2).slice(0, 20);
}

function countOf(haystack: string, needle: string): number {
    if (!needle) return 0;
    let n = 0;
    let at = 0;
    while ((at = haystack.indexOf(needle, at)) >= 0) {
        n++;
        at += needle.length;
    }
    return n;
}

function snippetAround(text: string, needles: string[]): string {
    const lower = text.toLowerCase();
    let at = -1;
    for (const n of needles) {
        if (!n) continue;
        const i = lower.indexOf(n);
        if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    if (at < 0) at = 0;
    const start = Math.max(0, at - 180);
    const end = Math.min(text.length, at + MAX_SNIPPET - 180);
    let s = text.slice(start, end).replace(/\r/g, "");
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    return (start > 0 ? "…" : "") + s + (end < text.length ? "…" : "");
}

async function rootsToScan(): Promise<string[]> {
    // 只扫工作空间 /data：外挂/同步根可能包含大量非 Markdown 目录，
    // 递归遍历会把单次检索拖到几十秒；笔记检索与 @ 引用都基于 /data 即可。
    return ["/data"];
}

function resetCacheIfStale(): void {
    if (cacheAt && Date.now() - cacheAt > CACHE_TTL) {
        textCache.clear();
        vectorCache.clear();
        cachedPaths = [];
        cacheAt = 0;
    }
}

function dropFileCache(path: string): void {
    textCache.delete(path);
    vectorCache.delete(path);
}

/** Vault 工具新建文件后同步扫描缓存；缓存已初始化时直接追加，避免下次按文件名查找重新扫描全库。 */
export function noteScanCacheAfterCreate(path: string): void {
    dropFileCache(path);
    if (cacheAt > 0 && !cachedPaths.includes(path)) {
        cachedPaths = [...cachedPaths, path].sort((a, b) => a.localeCompare(b));
        cacheAt = Date.now();
    }
}

/** Vault 工具修改正文后只丢弃该文件的正文/向量缓存。 */
export function noteScanCacheAfterEdit(path: string): void {
    dropFileCache(path);
}

/** Vault 工具删除文件后同步扫描缓存。 */
export function noteScanCacheAfterDelete(path: string): void {
    dropFileCache(path);
    if (cacheAt > 0) {
        cachedPaths = cachedPaths.filter(p => p !== path);
        cacheAt = Date.now();
    }
}

/** Vault 工具重命名/移动文件后同步扫描缓存。 */
export function noteScanCacheAfterRename(oldPath: string, newPath: string): void {
    dropFileCache(oldPath);
    dropFileCache(newPath);
    if (cacheAt > 0) {
        const next = cachedPaths.filter(p => p !== oldPath && p !== newPath);
        next.push(newPath);
        cachedPaths = next.sort((a, b) => a.localeCompare(b));
        cacheAt = Date.now();
    }
}

/** 扫描并列出库内可检索的 Markdown 文件（60 秒内复用路径缓存）。 */
export async function listMarkdownFiles(maxFiles = MAX_FILES, force = false): Promise<string[]> {
    resetCacheIfStale();
    if (!force && cachedPaths.length) return cachedPaths.slice(0, maxFiles);
    if (!force && cacheAt > 0 && cachedPaths.length === 0) return [];
    const paths: string[] = [];
    const seen = {done: 0};
    const ws = getWorkspacePath();

    // 桌面端直接走原生 fs 递归：思源内核 /api/file/readDir 每个目录一次 HTTP，
    // 测试库/大库几千个目录时会拖到几十秒；原生 fs 遍历整个 /data 通常在 1s 内。
    if (ws && isNativeFsAvailable()) {
        const walkNative = async (kernelDir: string, sysDir: string, depth: number): Promise<void> => {
            if (seen.done >= maxFiles || depth > 8) return;
            let entries: Awaited<ReturnType<typeof nativeReadDir>>;
            try {
                entries = await nativeReadDir(sysDir);
            } catch {
                return;
            }
            for (const ent of entries) {
                if (seen.done >= maxFiles) break;
                const full = `${kernelDir.replace(/\/$/, "")}/${ent.name}`;
                if (ent.isDir) {
                    const name = ent.name.toLowerCase();
                    if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                    await walkNative(full, `${sysDir}/${ent.name}`, depth + 1);
                } else if (isMarkdown(full)) {
                    seen.done++;
                    paths.push(full);
                }
            }
        };
        await walkNative("/data", toSystemPath("/data", ws), 0);
        cachedPaths = paths.sort((a, b) => a.localeCompare(b));
        cacheAt = Date.now();
        return cachedPaths.slice(0, maxFiles);
    }

    const walk = async (dir: string, depth: number): Promise<void> => {
        if (seen.done >= maxFiles || depth > 8) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        for (const ent of entries) {
            if (seen.done >= maxFiles) break;
            const full = `${dir.replace(/\/$/, "")}/${ent.name}`;
            if (ent.isDir) {
                const name = ent.name.toLowerCase();
                if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                await walk(full, depth + 1);
            } else if (isMarkdown(full)) {
                seen.done++;
                paths.push(full);
            }
        }
    };

    await walk("/data", 0);
    cachedPaths = paths.sort((a, b) => a.localeCompare(b));
    cacheAt = Date.now();
    return cachedPaths.slice(0, maxFiles);
}

/** 读取带缓存的 Markdown 正文；读取失败、空文件或超限返回 null。 */
export async function readCachedNote(path: string): Promise<string | null> {
    resetCacheIfStale();
    try {
        let text = textCache.get(path);
        if (text === undefined) {
            text = await readTextFile(path);
            if (!text || text.length > MAX_FILE_BYTES) return null;
            textCache.set(path, text);
        }
        return text || null;
    } catch {
        return null;
    }
}

function vectorOf(path: string, text: string): Float32Array {
    let vec = vectorCache.get(path);
    if (!vec) {
        vec = vectorizeText(text);
        vectorCache.set(path, vec);
    }
    return vec;
}

function dot(vec: Float32Array, q: Float32Array): number {
    const len = Math.min(vec.length, q.length);
    let sum = 0;
    for (let i = 0; i < len; i++) sum += vec[i] * q[i];
    return sum;
}

/** 混合检索：关键词词频/IDF + 本地特征哈希向量余弦；返回命中的片段。 */
export async function searchNotes(query: string, options: RagSearchOptions = {}): Promise<RagHit[]> {
    const terms = termsOf(query);
    const queryTerms = [...new Set([...terms, ...vectorQueryTerms(query)])].filter(t => t.length >= 2);
    if (!terms.length && !queryTerms.length) return [];
    const maxFiles = Math.max(1, options.maxFiles || MAX_FILES);
    const limit = Math.max(1, options.limit || MAX_HITS);
    const minScore = options.minScore ?? 4;
    const queryLower = query.trim().toLowerCase();
    const paths = await listMarkdownFiles(maxFiles);
    const qVec = vectorizeText(query);
    const docs: Array<{path: string; text: string; tf: Map<string, number>}> = [];
    let seen = 0;

    const readOne = async (path: string): Promise<void> => {
        const text = await readCachedNote(path);
        if (!text) return;
        const lower = text.toLowerCase();
        const tf = new Map<string, number>();
        let matched = 0;
        for (const t of queryTerms) {
            const n = Math.min(8, countOf(lower, t));
            if (n > 0) {
                tf.set(t, n);
                matched++;
            }
        }
        const phrase = queryLower.length >= 2 ? Math.min(6, countOf(lower, queryLower)) : 0;
        const vecScore = Math.max(0, dot(vectorOf(path, text), qVec));
        if (matched === 0 && phrase === 0 && vecScore < 0.08) return;
        docs.push({path, text, tf});
        seen++;
    };

    for (let i = 0; i < paths.length; i += 8) {
        await Promise.all(paths.slice(i, i + 8).map(readOne));
    }

    const n = Math.max(1, seen);
    const df = new Map<string, number>();
    for (const t of queryTerms) {
        let count = 0;
        for (const d of docs) if (d.tf.has(t)) count++;
        df.set(t, count);
    }
    const filter = (options.keywordFilter || "").trim().toLowerCase();
    const prefix = (options.pathPrefix || "").trim();
    const hits: RagHit[] = [];
    for (const d of docs) {
        const lower = d.text.toLowerCase();
        let score = 0;
        if (queryLower.length >= 2) score += countOf(lower, queryLower) * 8;
        for (const [t, tf] of d.tf) {
            const idf = Math.log(1 + n / Math.max(1, df.get(t) || 1));
            score += tf * Math.max(1, Math.min(3, t.length)) * (1 + idf * 0.35);
        }
        const vecScore = Math.max(0, dot(vectorOf(d.path, d.text), qVec));
        score += vecScore * 12;
        if (score < minScore) continue;
        if (prefix && !d.path.startsWith(prefix)) continue;
        if (filter && !d.path.toLowerCase().includes(filter) && !lower.includes(filter)) continue;
        hits.push({path: d.path, score: Number(score.toFixed(3)), snippet: snippetAround(d.text, [...terms, queryLower])});
    }
    return hits
        .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
        .slice(0, limit);
}

// ── 持久化本地 RAG 索引（参考 llm-hub localRagStore / ragSearchTool 按功能并入） ──
// 支持 Markdown / HTML / TXT 分块索引；向量使用本地特征哈希向量，混合检索为 BM25 + 向量 RRF。
// 索引与配置分别保存在库外运行态 ai-rag-index.json / ai-rag-config.json。

export const AI_RAG_CONFIG_FILE = "ai-rag-config.json";
export const AI_RAG_INDEX_FILE = "ai-rag-index.json";
export const RAG_SEARCH_TOOL_NAME = "rag_search";
export const MAX_RAG_SEARCHES_PER_TURN = 3;
const MAX_RAG_FILES = 1200;
const MAX_CHUNK_SIZE = 4000;
const MIN_CHUNK_SIZE = 100;
const MAX_CHUNK_OVERLAP = 1000;
const HYBRID_CANDIDATE_K = 30;
const RRF_K = 60;

export interface AiRagConfig {
    version: 1;
    chunkSize: number;
    chunkOverlap: number;
    topK: number;
    scoreThreshold: number;
    /** 混合检索：BM25 词法候选 + 本地向量候选做 RRF 融合；默认关闭（对齐参考默认配置）。 */
    hybrid: boolean;
    /** 只索引这些目录（库内相对路径或 /data/...；空数组表示整个 /data）。 */
    targetFolders: string[];
    /** 排除路径的正则表达式字符串列表。 */
    excludePatterns: string[];
    /** RAG 判定模型：off / jev-openrouter / jev-typesafe / gemini（给候选块 0-3 分重排）。 */
    decisionMode: string;
    /** Jev 判定 Key（OpenRouter/TypeSafe）；Gemini 可留空并使用模型管理里的 Gemini Provider Key。 */
    decisionApiKey: string;
    /** 优先使用的 Gemini Provider ID（留空取模型管理里第一个启用且有 Key 的 Gemini Provider）。 */
    decisionGeminiProviderId: string;
    /** 判定模型单次评估的候选块数量（searchUntilFound 时也是批次大小，至少 topK）。 */
    decisionCandidateK: number;
    /** 搜索直到找到答案：开启后继续评估下一批，直到出现 >=2 分的候选或候选耗尽。 */
    searchUntilFound: boolean;
    /** 索引 PDF / Office 提取文本与已有 OCR 缓存的图片（默认开启）。 */
    indexAttachments: boolean;
    /** 向量模式：local 本地特征哈希（默认）/ openai OpenAI 兼容 /embeddings / gemini Gemini 原生 embedding。 */
    embeddingMode: "local" | "openai" | "gemini";
    /** 外部 embedding 服务地址（OpenAI 兼容 base URL，或 Gemini API base URL 覆盖）。 */
    embeddingBaseUrl: string;
    embeddingApiKey: string;
    embeddingModel: string;
    /** 外部 embedding 输出维度（0 = 使用模型默认维度）。 */
    embeddingDimensions: number;
    /** Gemini Embedding 2 多模态索引：PDF / 图片 / 音视频直接按二进制嵌入。 */
    multimodalIndex: boolean;
    /** 是否在当前检索中合并检索全部内部索引。 */
    searchAllIndexes: boolean;
    /** 外部只读索引目录（每项包含参考格式 index.json + vectors.bin）；非空时禁用本地同步。 */
    externalIndexPaths: string[];
}

export interface AiRagConfigStore {
    version: 2;
    active: string;
    profiles: Record<string, AiRagConfig>;
}

export type RagContentType = "text" | "pdf" | "office" | "image" | "audio" | "video";

export interface RagChunk {
    index: number;
    text: string;
    start: number;
    end: number;
    /** 来源内容类型：图片可触发多模态判定，PDF/Office 使用提取文本 */
    contentType?: RagContentType;
    /** 外部索引携带的页码/范围标签 */
    pageLabel?: string;
}

export interface AiRagFileEntry {
    path: string;
    hash: string;
    chunks: RagChunk[];
    /** 与 chunks 对齐的外部 embedding 向量（本地模式或旧索引可缺省）。 */
    vectors?: number[][];
}

export interface AiRagIndex {
    version: 1;
    updatedAt: number;
    chunkSize: number;
    chunkOverlap: number;
    embeddingMode?: string;
    embeddingModel?: string;
    multimodal?: boolean;
    /** 外部只读索引标记与向量维度 */
    external?: boolean;
    dimension?: number;
    externalPaths?: string[];
    externalErrors?: string[];
    files: AiRagFileEntry[];
}

export interface AiRagSyncResult {
    ok: boolean;
    files: number;
    chunks: number;
    added: number;
    updated: number;
    removed: number;
    unchanged: number;
    /** 图片尚未建立 OCR 缓存等原因主动跳过的数量 */
    skipped: number;
    failedFiles: string[];
    errors: string[];
    updatedAt: number;
}

export interface LocalRagSearchResult {
    path: string;
    chunkIndex: number;
    chunkCount: number;
    score: number;
    text: string;
    snippet: string;
    vectorScore?: number;
    lexicalScore?: number;
    contentType?: RagContentType;
    /** 命中的索引（档案）名称；合并检索时用于区分来源与回查分块上下文 */
    profile?: string;
    /** 判定模型给出的相关度评分（0-3）；回退或未启用时不存在 */
    jevScore?: number;
}

export interface RagChunkContext {
    path: string;
    chunkIndex: number;
    chunkCount: number;
    text: string;
    hasPrev: boolean;
    hasNext: boolean;
}

export interface RagSearchRunner {
    readonly systemPrompt: string;
    run(args: Record<string, unknown>): Promise<unknown>;
}

export function defaultAiRagConfig(): AiRagConfig {
    return {
        version: 1,
        chunkSize: 500,
        chunkOverlap: 100,
        topK: 5,
        scoreThreshold: 0.05,
        hybrid: false,
        targetFolders: [],
        excludePatterns: [],
        decisionMode: "off",
        decisionApiKey: "",
        decisionGeminiProviderId: "",
        decisionCandidateK: 12,
        searchUntilFound: false,
        indexAttachments: true,
        embeddingMode: "local",
        embeddingBaseUrl: "",
        embeddingApiKey: "",
        embeddingModel: "",
        embeddingDimensions: 0,
        multimodalIndex: false,
        searchAllIndexes: false,
        externalIndexPaths: [],
    };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function sanitizeStringList(raw: unknown, max = 40): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        const s = String(item ?? "").trim();
        if (!s || out.includes(s)) continue;
        out.push(s.slice(0, 240));
        if (out.length >= max) break;
    }
    return out;
}

export function parseExternalIndexPaths(value: unknown): string[] {
    const items: string[] = [];
    if (Array.isArray(value)) {
        for (const v of value) items.push(String(v ?? ""));
    } else if (typeof value === "string") {
        items.push(...value.split(/[\r\n;]+/));
    }
    const out: string[] = [];
    for (const item of items) {
        const raw = item.trim().replace(/^["']|["']$/g, "").trim();
        const path = raw.replace(/\\/g, "/").replace(/\/+$/, "").slice(0, 500);
        if (!path || out.includes(path)) continue;
        out.push(path);
        if (out.length >= 20) break;
    }
    return out;
}

export function normalizeAiRagConfig(raw: any): AiRagConfig {
    const def = defaultAiRagConfig();
    const chunkSize = clampInt(raw?.chunkSize, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, def.chunkSize);
    const chunkOverlap = clampInt(raw?.chunkOverlap, 0, Math.min(MAX_CHUNK_OVERLAP, chunkSize - 1), def.chunkOverlap);
    const topK = clampInt(raw?.topK, 1, 30, def.topK);
    const thresholdRaw = Number(raw?.scoreThreshold);
    const scoreThreshold = Number.isFinite(thresholdRaw) ? Math.max(0, Math.min(1, thresholdRaw)) : def.scoreThreshold;
    const allowedDecisionModes = new Set(["off", "jev-openrouter", "jev-typesafe", "gemini"]);
    let rawDecision = raw?.decisionMode ?? raw?.jevMode;
    if (!rawDecision && raw?.jevRagFilterEnabled === true) rawDecision = "jev-typesafe";
    let decisionMode = String(rawDecision || "off").toLowerCase();
    if (decisionMode === "filter" || decisionMode === "rerank" || decisionMode === "jev") decisionMode = "jev-typesafe";
    if (!allowedDecisionModes.has(decisionMode)) {
        decisionMode = raw?.jevRagFilterEnabled === true ? "jev-typesafe" : "off";
    }
    const rawEmbeddingMode = String(raw?.embeddingMode || raw?.embeddingProvider || "local").toLowerCase();
    const embeddingMode: AiRagConfig["embeddingMode"] = rawEmbeddingMode === "openai" || rawEmbeddingMode === "gemini" ? rawEmbeddingMode : "local";
    const embeddingModelRaw = typeof raw?.embeddingModel === "string" ? raw.embeddingModel.trim() : "";
    const embeddingModel = embeddingModelRaw || (embeddingMode === "openai" ? "text-embedding-3-small" : embeddingMode === "gemini" ? "gemini-embedding-001" : "");
    return {
        version: 1,
        chunkSize,
        chunkOverlap,
        topK,
        scoreThreshold,
        hybrid: raw?.hybrid === true,
        targetFolders: sanitizeStringList(raw?.targetFolders),
        excludePatterns: sanitizeStringList(raw?.excludePatterns),
        decisionMode,
        decisionApiKey: typeof raw?.decisionApiKey === "string" ? raw.decisionApiKey.trim() : "",
        decisionGeminiProviderId: typeof raw?.decisionGeminiProviderId === "string" ? raw.decisionGeminiProviderId.trim() : "",
        decisionCandidateK: clampInt(raw?.decisionCandidateK, 1, 60, def.decisionCandidateK),
        searchUntilFound: raw?.searchUntilFound === true,
        indexAttachments: raw?.indexAttachments !== false,
        embeddingMode,
        embeddingBaseUrl: typeof raw?.embeddingBaseUrl === "string" ? raw.embeddingBaseUrl.trim() : "",
        embeddingApiKey: typeof raw?.embeddingApiKey === "string" ? raw.embeddingApiKey.trim() : "",
        embeddingModel,
        embeddingDimensions: clampInt(raw?.embeddingDimensions, 0, 8192, def.embeddingDimensions),
        multimodalIndex: raw?.multimodalIndex === true || raw?.indexMultimodal === true,
        searchAllIndexes: raw?.searchAllIndexes === true,
        externalIndexPaths: parseExternalIndexPaths(
            Array.isArray(raw?.externalIndexPaths) ? raw.externalIndexPaths : (raw?.externalIndexPath ?? raw?.externalIndexPaths),
        ),
    };
}

const DEFAULT_RAG_PROFILE = "default";
let ragStoreCache: AiRagConfigStore | null = null;
const ragIndexCache = new Map<string, AiRagIndex | null>();
const ragLexicalCache = new Map<string, {
    key: string;
    docFreq: Map<string, number>;
    docs: Array<{tokens: Map<string, number>; length: number}>;
    avgdl: number;
}>();
const ragChunkVectorCache = new Map<string, Float32Array>();

export function normalizeAiRagProfileName(raw: unknown): string {
    const name = String(raw ?? "").replace(/[\r\n\t]+/g, " ").replace(/[\\/:*?"<>|]/g, "_").trim().slice(0, 40);
    return name || DEFAULT_RAG_PROFILE;
}

function ragIndexFileFor(profile: string): string {
    if (profile === DEFAULT_RAG_PROFILE) return AI_RAG_INDEX_FILE;
    return `ai-rag-index--${encodeURIComponent(profile)}.json`;
}

function dropProfileRagCaches(profile: string): void {
    ragIndexCache.delete(profile);
    const prefix = `${profile}:`;
    for (const key of [...ragLexicalCache.keys()]) {
        if (ragLexicalCache.get(key)?.key.startsWith(prefix)) ragLexicalCache.delete(key);
    }
    for (const key of [...ragChunkVectorCache.keys()]) {
        if (key.startsWith(prefix)) ragChunkVectorCache.delete(key);
    }
}

async function loadAiRagStore(): Promise<AiRagConfigStore> {
    if (ragStoreCache) return ragStoreCache;
    try {
        const raw = await loadLocalStateJson<any>(AI_RAG_CONFIG_FILE);
        if (raw && raw.version === 2 && raw.profiles && typeof raw.profiles === "object") {
            const profiles: Record<string, AiRagConfig> = {};
            for (const [name, value] of Object.entries<any>(raw.profiles)) {
                const clean = normalizeAiRagProfileName(name);
                profiles[clean] = normalizeAiRagConfig(value);
            }
            if (!Object.keys(profiles).length) profiles[DEFAULT_RAG_PROFILE] = defaultAiRagConfig();
            const active = normalizeAiRagProfileName(raw.active);
            ragStoreCache = {version: 2, active: profiles[active] ? active : Object.keys(profiles)[0], profiles};
            return ragStoreCache;
        }
        if (raw) {
            ragStoreCache = {version: 2, active: DEFAULT_RAG_PROFILE, profiles: {[DEFAULT_RAG_PROFILE]: normalizeAiRagConfig(raw)}};
            return ragStoreCache;
        }
    } catch {
        // 配置缺失/损坏时回退默认
    }
    ragStoreCache = {version: 2, active: DEFAULT_RAG_PROFILE, profiles: {[DEFAULT_RAG_PROFILE]: defaultAiRagConfig()}};
    return ragStoreCache;
}

async function saveAiRagStore(store: AiRagConfigStore): Promise<void> {
    await saveLocalStateJson(AI_RAG_CONFIG_FILE, store);
    ragStoreCache = store;
}

export async function getActiveAiRagProfile(): Promise<string> {
    return (await loadAiRagStore()).active;
}

export async function listAiRagProfiles(): Promise<{active: string; names: string[]}> {
    const store = await loadAiRagStore();
    return {active: store.active, names: Object.keys(store.profiles)};
}

export async function loadAiRagConfig(profile?: string): Promise<AiRagConfig> {
    const store = await loadAiRagStore();
    const name = profile ? normalizeAiRagProfileName(profile) : store.active;
    return store.profiles[name] || store.profiles[store.active] || defaultAiRagConfig();
}

export async function saveAiRagConfig(raw: AiRagConfig, profile?: string): Promise<AiRagConfig> {
    const store = await loadAiRagStore();
    const name = profile ? normalizeAiRagProfileName(profile) : store.active;
    const config = normalizeAiRagConfig(raw);
    const profiles = {...store.profiles};
    const prevConfig = profiles[name];
    if (!prevConfig && Object.keys(profiles).length && name !== DEFAULT_RAG_PROFILE) {
        profiles[name] = config;
    } else {
        profiles[name] = config;
    }
    if (!prevConfig || JSON.stringify(prevConfig.externalIndexPaths || []) !== JSON.stringify(config.externalIndexPaths || [])) {
        dropProfileRagCaches(name);
    }
    const active = store.active || DEFAULT_RAG_PROFILE;
    await saveAiRagStore({version: 2, active: profiles[active] ? active : name, profiles});
    return config;
}

export async function setActiveAiRagProfile(name: string): Promise<boolean> {
    const store = await loadAiRagStore();
    const clean = normalizeAiRagProfileName(name);
    if (!store.profiles[clean]) return false;
    await saveAiRagStore({...store, active: clean});
    return true;
}

export async function createAiRagProfile(name: string, options: {config?: AiRagConfig; copyFrom?: string; activate?: boolean} = {}): Promise<{ok: boolean; name: string; error?: string}> {
    const store = await loadAiRagStore();
    const clean = normalizeAiRagProfileName(name);
    if (store.profiles[clean]) return {ok: false, name: clean, error: "索引名称已存在"};
    const sourceName = options.copyFrom ? normalizeAiRagProfileName(options.copyFrom) : store.active;
    const base = options.config ? normalizeAiRagConfig(options.config) : normalizeAiRagConfig(store.profiles[sourceName] || store.profiles[store.active] || defaultAiRagConfig());
    const profiles = {...store.profiles, [clean]: base};
    const active = options.activate === false ? store.active : clean;
    await saveAiRagStore({version: 2, active, profiles});
    return {ok: true, name: clean};
}

export async function renameAiRagProfile(oldName: string, newName: string): Promise<{ok: boolean; name: string; error?: string}> {
    const store = await loadAiRagStore();
    const from = normalizeAiRagProfileName(oldName);
    const to = normalizeAiRagProfileName(newName);
    if (!store.profiles[from]) return {ok: false, name: from, error: "要重命名的索引不存在"};
    if (from === to) return {ok: true, name: to};
    if (store.profiles[to]) return {ok: false, name: to, error: "索引名称已存在"};
    const profiles: Record<string, AiRagConfig> = {};
    for (const [key, value] of Object.entries(store.profiles)) profiles[key === from ? to : key] = value;
    const fromConfig = store.profiles[from];
    const usesExternal = (fromConfig?.externalIndexPaths?.length || 0) > 0;
    if (!usesExternal) {
        const oldIndex = await loadAiRagIndex(true, from);
        if (oldIndex) await saveAiRagIndex(oldIndex, to);
    }
    await removeLocalState(ragIndexFileFor(from));
    dropProfileRagCaches(from);
    await saveAiRagStore({version: 2, active: store.active === from ? to : store.active, profiles});
    return {ok: true, name: to};
}

export async function deleteAiRagProfile(name: string): Promise<{ok: boolean; error?: string}> {
    const store = await loadAiRagStore();
    const clean = normalizeAiRagProfileName(name);
    const names = Object.keys(store.profiles);
    if (!store.profiles[clean]) return {ok: false, error: "索引不存在"};
    if (names.length <= 1) return {ok: false, error: "至少需要保留一个索引"};
    const profiles = {...store.profiles};
    delete profiles[clean];
    await removeLocalState(ragIndexFileFor(clean));
    dropProfileRagCaches(clean);
    const active = store.active === clean ? Object.keys(profiles)[0] : store.active;
    await saveAiRagStore({version: 2, active, profiles});
    return {ok: true};
}

function normalizeRagContentType(raw: unknown): RagContentType {
    return raw === "pdf" || raw === "office" || raw === "image" || raw === "audio" || raw === "video" ? raw : "text";
}

function sanitizeRagIndex(raw: any): AiRagIndex | null {
    if (!raw || raw.version !== 1 || !Array.isArray(raw.files)) return null;
    const files: AiRagFileEntry[] = [];
    for (const item of raw.files) {
        if (!item || typeof item.path !== "string" || !Array.isArray(item.chunks)) continue;
        const chunks: RagChunk[] = [];
        const vectors: number[][] = [];
        const rawVectors = Array.isArray(item.vectors) ? item.vectors : [];
        for (const c of item.chunks) {
            const text = String(c?.text || "").trim();
            if (!text) continue;
            const contentType = normalizeRagContentType(c?.contentType);
            const chunkPos = chunks.length;
            chunks.push({
                index: chunkPos,
                text,
                start: Math.max(0, Number(c?.start) || 0),
                end: Math.max(0, Number(c?.end) || 0),
                ...(contentType !== "text" ? {contentType} : {}),
            });
            const vecRaw = rawVectors[chunkPos] ?? c?.vector;
            if (Array.isArray(vecRaw) && vecRaw.length) {
                const vec = vecRaw.map(Number).filter((n: number) => Number.isFinite(n));
                if (vec.length) vectors[chunkPos] = vec;
            }
        }
        if (!chunks.length) continue;
        files.push({
            path: item.path,
            hash: String(item.hash || ""),
            chunks,
            ...(vectors.some(Boolean) ? {vectors: chunks.map((_, i) => vectors[i] || [])} : {}),
        });
    }
    return {
        version: 1,
        updatedAt: Number(raw.updatedAt) || 0,
        chunkSize: clampInt(raw.chunkSize, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, 500),
        chunkOverlap: clampInt(raw.chunkOverlap, 0, MAX_CHUNK_OVERLAP, 100),
        ...(typeof raw.embeddingMode === "string" ? {embeddingMode: raw.embeddingMode} : {}),
        ...(typeof raw.embeddingModel === "string" ? {embeddingModel: raw.embeddingModel} : {}),
        ...(raw.multimodal === true ? {multimodal: true} : {}),
        files: files.sort((a, b) => a.path.localeCompare(b.path)),
    };
}

export interface ExternalRagPackSummary {
    dir: string;
    files: number;
    chunks: number;
    dimension: number;
    embeddingModel: string;
    indexMultimodal: boolean;
}

interface ExternalRagPack {
    index: AiRagIndex;
    rawEmbeddingModel: string;
    updatedAt: number;
}

function externalIndexPathsOf(config: AiRagConfig): string[] {
    return parseExternalIndexPaths(config.externalIndexPaths || []);
}

function externalPathsStamp(paths: string[]): number {
    let stamp = 0;
    for (const dir of paths) {
        for (const name of ["index.json", "vectors.bin"]) {
            const st = nativeStat(`${dir}/${name}`);
            if (st && Number.isFinite(st.mtimeMs)) stamp = Math.max(stamp, st.mtimeMs);
        }
    }
    return stamp;
}

function normalizeExternalRagJson(raw: any): {
    meta: Array<{filePath: string; chunkIndex: number; text: string; contentType?: RagContentType; pageLabel?: string}>;
    dimension: number;
    fileChecksums: Record<string, string>;
    embeddingModel: string;
    chunkSize: number;
    chunkOverlap: number;
    indexMultimodal: boolean;
} | null {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.meta)) return null;
    const dimRaw = Math.floor(Number(raw.dimension));
    if (!Number.isFinite(dimRaw) || dimRaw <= 0 || dimRaw > 8192) return null;
    const dimension = dimRaw;
    const meta: Array<{filePath: string; chunkIndex: number; text: string; contentType?: RagContentType; pageLabel?: string}> = [];
    for (const item of raw.meta) {
        const filePath = String(item?.filePath ?? item?.file_path ?? "").trim();
        const text = String(item?.text ?? "").trim();
        if (!filePath || !text) continue;
        const contentType = normalizeRagContentType(item?.contentType ?? item?.content_type);
        const pageLabel = String(item?.pageLabel ?? item?.page_label ?? "").trim();
        meta.push({
            filePath,
            chunkIndex: clampInt(item?.chunkIndex ?? item?.chunk_index, 0, 1_000_000, meta.length),
            text,
            ...(contentType !== "text" ? {contentType} : {}),
            ...(pageLabel ? {pageLabel} : {}),
        });
    }
    if (!meta.length) return null;
    const checksums: Record<string, string> = {};
    const rawChecksums = raw.fileChecksums ?? raw.file_checksums;
    if (rawChecksums && typeof rawChecksums === "object") {
        for (const [k, v] of Object.entries<any>(rawChecksums)) checksums[String(k)] = String(v ?? "");
    }
    return {
        meta,
        dimension,
        fileChecksums: checksums,
        embeddingModel: String(raw.embeddingModel ?? raw.embedding_model ?? "").trim(),
        chunkSize: clampInt(raw.chunkSize ?? raw.chunk_size, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, 500),
        chunkOverlap: clampInt(raw.chunkOverlap ?? raw.chunk_overlap, 0, MAX_CHUNK_OVERLAP, 100),
        indexMultimodal: raw.indexMultimodal === true || raw.index_multimodal === true,
    };
}

function readLittleEndianFloat32(buf: ArrayBuffer): Float32Array {
    const count = Math.floor(buf.byteLength / 4);
    const out = new Float32Array(count);
    const view = new DataView(buf);
    for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
}

function writeLittleEndianFloat32(values: number[]): Uint8Array {
    const buf = new ArrayBuffer(values.length * 4);
    const view = new DataView(buf);
    for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, Number(values[i]) || 0, true);
    return new Uint8Array(buf);
}

/** 读取参考 llm-hub 外部索引目录（index.json + vectors.bin），兼容 snake_case 元数据。 */
export async function loadExternalRagPackFromDir(dirPath: string): Promise<ExternalRagPack> {
    if (!isNativeFsAvailable()) throw new Error("当前环境不支持读取外部索引目录");
    const dir = String(dirPath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!dir) throw new Error("外部索引目录为空");
    const sep = dir.endsWith("/") ? "" : "/";
    const indexJsonPath = `${dir}${sep}index.json`;
    const vectorsPath = `${dir}${sep}vectors.bin`;
    let raw: any;
    try {
        raw = JSON.parse(await nativeReadTextFile(indexJsonPath));
    } catch (e: any) {
        throw new Error(`读取 index.json 失败：${e?.message || e}`);
    }
    const parsed = normalizeExternalRagJson(raw);
    if (!parsed) throw new Error("index.json 缺少有效 meta 或 dimension");
    let vectorsBuf: ArrayBuffer;
    try {
        vectorsBuf = await nativeReadBinaryFile(vectorsPath);
    } catch (e: any) {
        throw new Error(`读取 vectors.bin 失败：${e?.message || e}`);
    }
    const expectedFloats = parsed.meta.length * parsed.dimension;
    if (vectorsBuf.byteLength < expectedFloats * 4) {
        throw new Error(`vectors.bin 长度不足：需要 ${expectedFloats * 4} 字节，实际 ${vectorsBuf.byteLength} 字节`);
    }
    const floats = readLittleEndianFloat32(vectorsBuf);
    const fileMap = new Map<string, {entry: AiRagFileEntry; texts: string[]}>();
    for (let ordinal = 0; ordinal < parsed.meta.length; ordinal++) {
        const meta = parsed.meta[ordinal];
        let record = fileMap.get(meta.filePath);
        if (!record) {
            record = {entry: {path: meta.filePath, hash: "", chunks: [], vectors: []}, texts: []};
            fileMap.set(meta.filePath, record);
        }
        const start = ordinal * parsed.dimension;
        const vec = normalizeEmbeddingVector(Array.from(floats.subarray(start, start + parsed.dimension)));
        const chunkPos = record.entry.chunks.length;
        record.entry.chunks.push({
            index: chunkPos,
            text: meta.text,
            start: 0,
            end: meta.text.length,
            ...(meta.contentType && meta.contentType !== "text" ? {contentType: meta.contentType} : {}),
            ...(meta.pageLabel ? {pageLabel: meta.pageLabel} : {}),
        });
        (record.entry.vectors ||= [])[chunkPos] = vec;
        record.texts.push(meta.text);
    }
    const files: AiRagFileEntry[] = [];
    for (const {entry, texts} of fileMap.values()) {
        entry.hash = parsed.fileChecksums[entry.path] || hashRagText(texts.join("\n"));
        files.push(entry);
    }
    const idxStat = nativeStat(indexJsonPath);
    const vecStat = nativeStat(vectorsPath);
    const updatedAt = Math.max(Number(idxStat?.mtimeMs) || 0, Number(vecStat?.mtimeMs) || 0) || Date.now();
    return {
        index: {
            version: 1,
            updatedAt,
            chunkSize: parsed.chunkSize,
            chunkOverlap: parsed.chunkOverlap,
            external: true,
            dimension: parsed.dimension,
            externalPaths: [dir],
            ...(parsed.indexMultimodal ? {multimodal: true} : {}),
            files: files.sort((a, b) => a.path.localeCompare(b.path)),
        },
        rawEmbeddingModel: parsed.embeddingModel,
        updatedAt,
    };
}

async function loadExternalRagIndexForPaths(paths: string[], config: AiRagConfig): Promise<AiRagIndex | null> {
    const cleanPaths = parseExternalIndexPaths(paths);
    if (!cleanPaths.length) return null;
    const errors: string[] = [];
    let rawModel = "";
    let dimension = 0;
    const fileMap = new Map<string, AiRagFileEntry>();
    let maxUpdated = 0;
    for (const dir of cleanPaths) {
        let pack: ExternalRagPack;
        try {
            pack = await loadExternalRagPackFromDir(dir);
        } catch (e: any) {
            errors.push(`${dir}: ${e?.message || e}`);
            continue;
        }
        const packDim = pack.index.dimension || 0;
        if (!packDim || !pack.index.files.length) {
            errors.push(`${dir}: 索引为空`);
            continue;
        }
        if (dimension && packDim !== dimension) {
            errors.push(`${dir}: 向量维度 ${packDim} 与已有外部索引 ${dimension} 不一致，已跳过`);
            continue;
        }
        if (!dimension) dimension = packDim;
        if (!rawModel && pack.rawEmbeddingModel) rawModel = pack.rawEmbeddingModel;
        maxUpdated = Math.max(maxUpdated, pack.updatedAt);
        for (const file of pack.index.files) {
            let target = fileMap.get(file.path);
            if (!target) {
                target = {path: file.path, hash: file.hash, chunks: [], vectors: []};
                fileMap.set(file.path, target);
            }
            for (let i = 0; i < file.chunks.length; i++) {
                const chunkPos = target.chunks.length;
                target.chunks.push({...file.chunks[i], index: chunkPos});
                (target.vectors ||= [])[chunkPos] = file.vectors?.[i] || [];
            }
        }
    }
    if (!dimension || !fileMap.size) {
        if (!errors.length) return null;
        return {
            version: 1,
            updatedAt: Date.now(),
            chunkSize: config.chunkSize,
            chunkOverlap: config.chunkOverlap,
            external: true,
            dimension: 0,
            externalPaths: cleanPaths,
            files: [],
            externalErrors: errors,
        };
    }
    let mode = config.embeddingMode;
    if (mode === "local" && rawModel) {
        mode = /^(?:models\/)?gemini/i.test(rawModel) ? "gemini" : "openai";
    }
    const model = rawModel || (mode === "openai" ? "text-embedding-3-small" : mode === "gemini" ? "gemini-embedding-001" : "");
    const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    const anyMultimodal = files.some(f => f.chunks.some(c => !!c.contentType && c.contentType !== "text"));
    const merged: AiRagIndex = {
        version: 1,
        updatedAt: maxUpdated || Date.now(),
        chunkSize: config.chunkSize || 500,
        chunkOverlap: config.chunkOverlap ?? 100,
        external: true,
        dimension,
        externalPaths: cleanPaths,
        embeddingMode: mode,
        ...(model ? {embeddingModel: model} : {}),
        ...(anyMultimodal ? {multimodal: true} : {}),
        files,
        ...(errors.length ? {externalErrors: errors} : {}),
    };
    return merged;
}

async function loadAiRagIndex(force = false, profile?: string): Promise<AiRagIndex | null> {
    const name = profile ? normalizeAiRagProfileName(profile) : (await loadAiRagStore()).active;
    const config = await loadAiRagConfig(name);
    const externalPaths = externalIndexPathsOf(config);
    if (!force && ragIndexCache.has(name)) {
        const cached = ragIndexCache.get(name) ?? null;
        if (externalPaths.length) {
            const stamp = externalPathsStamp(externalPaths);
            if (
                cached?.external === true
                && JSON.stringify(cached.externalPaths || []) === JSON.stringify(externalPaths)
                && stamp > 0
                && cached.updatedAt >= stamp
            ) return cached;
        } else if (!cached || !cached.external) {
            return cached;
        }
    }
    if (externalPaths.length) {
        let externalIndex: AiRagIndex | null = null;
        try {
            externalIndex = await loadExternalRagIndexForPaths(externalPaths, config);
        } catch (e: any) {
            externalIndex = {
                version: 1,
                updatedAt: Date.now(),
                chunkSize: config.chunkSize,
                chunkOverlap: config.chunkOverlap,
                external: true,
                dimension: 0,
                externalPaths,
                files: [],
                externalErrors: [String(e?.message || e)],
            };
        }
        if (!externalIndex) {
            externalIndex = {
                version: 1,
                updatedAt: Date.now(),
                chunkSize: config.chunkSize,
                chunkOverlap: config.chunkOverlap,
                external: true,
                dimension: 0,
                externalPaths,
                files: [],
                externalErrors: [`外部索引未加载：${externalPaths.join("、")}`],
            };
        }
        ragIndexCache.set(name, externalIndex);
        ragLexicalCache.delete(name);
        for (const key of [...ragChunkVectorCache.keys()]) if (key.startsWith(`${name}:`)) ragChunkVectorCache.delete(key);
        return externalIndex;
    }
    try {
        const raw = await loadLocalStateJson<any>(ragIndexFileFor(name));
        ragIndexCache.set(name, raw ? sanitizeRagIndex(raw) : null);
    } catch {
        ragIndexCache.set(name, null);
    }
    ragLexicalCache.delete(name);
    for (const key of [...ragChunkVectorCache.keys()]) if (key.startsWith(`${name}:`)) ragChunkVectorCache.delete(key);
    return ragIndexCache.get(name) ?? null;
}

/** 把当前索引导出为参考 llm-hub 外部索引目录格式（index.json + vectors.bin）。 */
export async function exportRagIndexToExternalDir(dirPath: string, profile?: string): Promise<ExternalRagPackSummary> {
    if (!isNativeFsAvailable()) throw new Error("当前环境不支持写入外部索引目录");
    const dir = String(dirPath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!dir) throw new Error("导出目录不能为空");
    const name = profile ? normalizeAiRagProfileName(profile) : await getActiveAiRagProfile();
    const config = await loadAiRagConfig(name);
    const index = await loadAiRagIndex(false, name);
    if (!index || !index.files.length) throw new Error("当前索引为空，请先同步或加载外部索引");
    const meta: Array<Record<string, unknown>> = [];
    const flatVectors: number[][] = [];
    const fileChecksums: Record<string, string> = {};
    let dimension = 0;
    for (const file of index.files) {
        fileChecksums[file.path] = file.hash || "";
        for (let i = 0; i < file.chunks.length; i++) {
            const chunk = file.chunks[i];
            let vec = file.vectors?.[i];
            if (!vec || !vec.length) vec = Array.from(vectorizeText(chunk.text));
            if (!dimension) dimension = vec.length;
            if (!vec.length || vec.length !== dimension) {
                throw new Error(`向量维度不一致：${file.path} 分块 ${chunk.index} 为 ${vec.length}，期望 ${dimension}`);
            }
            flatVectors.push(vec);
            meta.push({
                filePath: file.path,
                chunkIndex: chunk.index,
                text: chunk.text,
                ...(chunk.contentType && chunk.contentType !== "text" ? {contentType: chunk.contentType} : {}),
                ...(chunk.pageLabel ? {pageLabel: chunk.pageLabel} : {}),
            });
        }
    }
    if (!flatVectors.length) throw new Error("当前索引没有可分块导出的内容");
    const embeddingModel = (index.embeddingModel || "").trim()
        || (config.embeddingMode === "local" ? "" : resolveRagEmbeddingModel(config));
    const payload = {
        meta,
        dimension,
        fileChecksums,
        embeddingModel,
        chunkSize: index.chunkSize,
        chunkOverlap: index.chunkOverlap,
        pdfChunkPages: RAG_PDF_PAGES_PER_CHUNK,
        indexMultimodal: index.multimodal === true,
    };
    const sep = dir.endsWith("/") ? "" : "/";
    const indexPath = `${dir}${sep}index.json`;
    const vectorsPath = `${dir}${sep}vectors.bin`;
    await nativeWriteFile(indexPath, JSON.stringify(payload, null, 2));
    const flat = flatVectors.flat();
    await nativeWriteBinaryFile(vectorsPath, writeLittleEndianFloat32(flat));
    return {
        dir,
        files: index.files.length,
        chunks: meta.length,
        dimension,
        embeddingModel,
        indexMultimodal: index.multimodal === true,
    };
}

async function saveAiRagIndex(index: AiRagIndex, profile?: string): Promise<void> {
    const name = profile ? normalizeAiRagProfileName(profile) : (await loadAiRagStore()).active;
    await saveLocalStateJson(ragIndexFileFor(name), index);
    ragIndexCache.set(name, index);
    ragLexicalCache.delete(name);
    for (const key of [...ragChunkVectorCache.keys()]) if (key.startsWith(`${name}:`)) ragChunkVectorCache.delete(key);
    clearJevRerankCache();
}

export async function clearAiRagIndex(profile?: string): Promise<void> {
    const name = profile ? normalizeAiRagProfileName(profile) : (await loadAiRagStore()).active;
    const config = await loadAiRagConfig(name);
    dropProfileRagCaches(name);
    if (config.externalIndexPaths.length) {
        clearJevRerankCache();
        return;
    }
    await removeLocalState(ragIndexFileFor(name));
}

function isRagSource(path: string): boolean {
    return /\.(md|markdown|html|htm|txt)$/i.test(path);
}

/** 可由 text-extractor 提取文本的附件（PDF / Office / 图片 OCR 缓存等）。 */
function isRagAttachment(path: string): boolean {
    return !isRagSource(path) && textExtractKindOf(path) !== null;
}

const MULTIMODAL_EXTENSIONS = new Set(["png", "jpg", "jpeg", "pdf", "mp3", "wav", "mp4", "mpeg"]);
const MULTIMODAL_SIZE_LIMITS: Record<string, number> = {
    png: 20 * 1024 * 1024,
    jpg: 20 * 1024 * 1024,
    jpeg: 20 * 1024 * 1024,
    pdf: 32 * 1024 * 1024,
    mp3: 20 * 1024 * 1024,
    wav: 100 * 1024 * 1024,
    mp4: 200 * 1024 * 1024,
    mpeg: 200 * 1024 * 1024,
};
const MULTIMODAL_CONTENT_TYPES: Record<string, RagContentType> = {
    png: "image", jpg: "image", jpeg: "image",
    pdf: "pdf",
    mp3: "audio", wav: "audio",
    mp4: "video", mpeg: "video",
};
const MULTIMODAL_MIME_TYPES: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
    pdf: "application/pdf",
    mp3: "audio/mpeg", wav: "audio/wav",
    mp4: "video/mp4", mpeg: "video/mpeg",
};
const RAG_PDF_PAGES_PER_CHUNK = 6;
const EMBEDDING_BATCH_SIZE = 32;

function ragExtension(path: string): string {
    const m = /\.([a-z0-9]+)$/i.exec(String(path || ""));
    return m ? m[1].toLowerCase() : "";
}

export function isGeminiMultimodalEmbeddingModel(model: string): boolean {
    const m = String(model || "").toLowerCase().replace(/^models\//, "");
    return m.includes("gemini-embedding-2");
}

export function useRagMultimodalIndex(config: AiRagConfig): boolean {
    const c = normalizeAiRagConfig(config);
    return c.indexAttachments && c.embeddingMode === "gemini" && c.multimodalIndex && isGeminiMultimodalEmbeddingModel(c.embeddingModel);
}

function isMultimodalRagPath(path: string): boolean {
    return MULTIMODAL_EXTENSIONS.has(ragExtension(path));
}

function ragContentTypeOf(path: string): RagContentType {
    const kind = textExtractKindOf(path);
    if (kind === "pdf") return "pdf";
    if (kind === "office") return "office";
    if (kind === "image") return "image";
    return "text";
}

function hashRagText(text: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 = (Math.imul(h2, 33) ^ code) >>> 0;
    }
    return `${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${text.length}`;
}

export function htmlToPlainTextText(html: string): string {
    return String(html || "")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|pre)>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&mdash;/gi, "—")
        .replace(/&ndash;/gi, "–")
        .replace(/[ \t]+/g, " ")
        .replace(/\n[ \t]+/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** 扫描库内可索引文件（Markdown/HTML/TXT，可选 PDF/Office/图片附件，及多模态音视频），按路径排序。 */
export async function listRagSourceFiles(maxFiles = MAX_RAG_FILES, includeAttachments = true, includeMultimodal = false): Promise<string[]> {
    const listed = (path: string) => isRagSource(path) || (includeAttachments && (isRagAttachment(path) || (includeMultimodal && isMultimodalRagPath(path))));
    const paths: string[] = [];
    const seen = {done: 0};
    const ws = getWorkspacePath();
    if (ws && isNativeFsAvailable()) {
        const walkNative = async (kernelDir: string, sysDir: string, depth: number): Promise<void> => {
            if (seen.done >= maxFiles || depth > 8) return;
            let entries: Awaited<ReturnType<typeof nativeReadDir>>;
            try {
                entries = await nativeReadDir(sysDir);
            } catch {
                return;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const ent of entries) {
                if (seen.done >= maxFiles) break;
                const full = `${kernelDir.replace(/\/$/, "")}/${ent.name}`;
                if (ent.isDir) {
                    const name = ent.name.toLowerCase();
                    if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                    await walkNative(full, `${sysDir}/${ent.name}`, depth + 1);
                } else if (listed(full)) {
                    seen.done++;
                    paths.push(full);
                }
            }
        };
        await walkNative("/data", toSystemPath("/data", ws), 0);
        return paths.sort((a, b) => a.localeCompare(b));
    }
    const walk = async (dir: string, depth: number): Promise<void> => {
        if (seen.done >= maxFiles || depth > 8) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            if (seen.done >= maxFiles) break;
            const full = `${dir.replace(/\/$/, "")}/${ent.name}`;
            if (ent.isDir) {
                const name = ent.name.toLowerCase();
                if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                await walk(full, depth + 1);
            } else if (listed(full)) {
                seen.done++;
                paths.push(full);
            }
        }
    };
    await walk("/data", 0);
    return paths.sort((a, b) => a.localeCompare(b));
}

function normalizedFolderPrefix(folder: string): string {
    const clean = String(folder || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean) return "";
    if (clean.startsWith("/data/")) return clean;
    if (clean === "/data") return "/data";
    if (clean.startsWith("/")) return `/data/${clean.replace(/^\/+/, "")}`;
    return `/data/${clean.replace(/^\.?\//, "")}`;
}

export function matchesRagFilters(path: string, config: AiRagConfig): boolean {
    const folders = config.targetFolders.map(normalizedFolderPrefix).filter(Boolean);
    if (folders.length) {
        const inFolder = folders.some(folder => folder === "/data" ? path.startsWith("/data/") : (path === folder || path.startsWith(`${folder}/`)));
        if (!inFolder) return false;
    }
    for (const pattern of config.excludePatterns) {
        if (!pattern.trim()) continue;
        try {
            if (new RegExp(pattern, "i").test(path)) return false;
        } catch {
            // 无效正则忽略
        }
    }
    return true;
}

interface RagSourceRead {
    text: string;
    contentType: RagContentType;
}

type RagSourceReadResult = RagSourceRead | {skipped: true} | null;

async function readRagSourceText(path: string, opts: {plugin?: any; includeAttachments?: boolean} = {}): Promise<RagSourceReadResult> {
    if (isRagSource(path)) {
        try {
            let raw = "";
            const ws = getWorkspacePath();
            if (ws && isNativeFsAvailable()) {
                try {
                    raw = await nativeReadTextFile(toSystemPath(path, ws));
                } catch {
                    raw = await readTextFile(path);
                }
            } else {
                raw = await readTextFile(path);
            }
            if (!raw || raw.length > MAX_FILE_BYTES) return null;
            const text = /\.(html|htm)$/i.test(path) ? htmlToPlainTextText(raw) : raw.replace(/\r\n?/g, "\n");
            return text.trim() ? {text, contentType: "text"} : null;
        } catch {
            return null;
        }
    }
    if (opts.includeAttachments === false) return null;
    const kind = textExtractKindOf(path);
    if (!kind) return null;
    const host = opts.plugin || (globalThis as any)?.window?.syfePlugin;
    if (kind === "image") {
        // 图片不自动触发 OCR（避免同步索引时长时间占用），只索引已有 OCR 缓存。
        try {
            const cached = await readTextCacheEntry(host, path);
            const text = String(cached?.text || "").replace(/\r\n?/g, "\n").trim();
            if (!text) return {skipped: true};
            if (text.length > MAX_FILE_BYTES) return {skipped: true};
            return {text, contentType: "image"};
        } catch {
            return {skipped: true};
        }
    }
    const entry = await extractTextFromFile(host, path, {
        onStatus: () => undefined,
    });
    const text = String(entry?.text || "").replace(/\r\n?/g, "\n").trim();
    if (!text) return null;
    if (text.length > MAX_FILE_BYTES) throw new Error(`提取文本超过 ${MAX_FILE_BYTES} 字符`);
    return {text, contentType: ragContentTypeOf(path)};
}

export function resolveRagEmbeddingModel(config: AiRagConfig): string {
    const c = normalizeAiRagConfig(config);
    if (c.embeddingMode === "openai") return c.embeddingModel || "text-embedding-3-small";
    if (c.embeddingMode === "gemini") return c.embeddingModel || "gemini-embedding-001";
    return "";
}

function normalizeEmbeddingVector(values: unknown): number[] {
    if (!Array.isArray(values) || !values.length) return [];
    const nums = values.map(Number).map(n => Number.isFinite(n) ? n : 0);
    let norm = 0;
    for (const n of nums) norm += n * n;
    if (norm <= 1e-12) return nums.map(() => 0);
    const inv = 1 / Math.sqrt(norm);
    return nums.map(n => Number((n * inv).toFixed(6)));
}

function ragEmbeddingSignature(config: AiRagConfig): string {
    return `${config.embeddingMode}|${resolveRagEmbeddingModel(config)}|${config.embeddingBaseUrl}|${config.embeddingDimensions}|${config.multimodalIndex ? 1 : 0}`;
}

function openAiEmbeddingEndpoint(config: AiRagConfig): string {
    const base = (config.embeddingBaseUrl || "https://api.openai.com/v1").trim().replace(/\/+$/, "");
    return /\/embeddings$/i.test(base) ? base : `${base}/embeddings`;
}

function geminiEmbeddingEndpoint(config: AiRagConfig): string {
    const base = (config.embeddingBaseUrl || "https://generativelanguage.googleapis.com/v1beta").trim().replace(/\/+$/, "");
    const model = encodeURIComponent(resolveRagEmbeddingModel(config));
    const key = config.embeddingApiKey ? `?key=${encodeURIComponent(config.embeddingApiKey)}` : "";
    return `${base}/models/${model}:embedContent${key}`;
}

async function postEmbeddingJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs = 45000): Promise<any> {
    const resp = await httpRequest(url, {
        method: "POST",
        headers: {"Content-Type": "application/json", ...headers},
        body: JSON.stringify(body),
        timeoutMs,
    });
    const text = new TextDecoder("utf-8").decode(resp.bytes);
    if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`HTTP ${resp.status}${text ? ` ${text.slice(0, 200)}` : ""}`);
    }
    try {
        return JSON.parse(text);
    } catch {
        throw new Error("响应不是有效 JSON");
    }
}

/** 调用外部 embedding 服务或本地特征向量，返回与输入等长的归一化向量列表。 */
export async function embedRagTexts(config: AiRagConfig, texts: string[]): Promise<number[][]> {
    const c = normalizeAiRagConfig(config);
    const inputs = texts.map(t => String(t || ""));
    if (!inputs.length) return [];
    if (c.embeddingMode === "local") {
        return inputs.map(text => normalizeEmbeddingVector(Array.from(vectorizeText(text))));
    }
    const model = resolveRagEmbeddingModel(c);
    if (c.embeddingMode === "openai") {
        const endpoint = openAiEmbeddingEndpoint(c);
        const headers: Record<string, string> = c.embeddingApiKey ? {Authorization: `Bearer ${c.embeddingApiKey}`} : {};
        const out: number[][] = new Array(inputs.length);
        for (let start = 0; start < inputs.length; start += EMBEDDING_BATCH_SIZE) {
            const batch = inputs.slice(start, start + EMBEDDING_BATCH_SIZE);
            let json: any;
            try {
                json = await postEmbeddingJson(endpoint, headers, {model, input: batch});
            } catch (e: any) {
                throw new Error(`Embedding 请求失败：${e?.message || e}`);
            }
            const data = Array.isArray(json?.data) ? json.data.slice() : [];
            if (!data.length) throw new Error("Embedding 响应缺少 data");
            if (data.every((d: any) => Number.isFinite(Number(d?.index)))) {
                data.sort((a: any, b: any) => Number(a.index) - Number(b.index));
            }
            for (let i = 0; i < batch.length; i++) {
                const vec = normalizeEmbeddingVector(data[i]?.embedding);
                if (!vec.length) throw new Error("Embedding 响应向量为空");
                out[start + i] = vec;
            }
        }
        return out;
    }
    // Gemini 原生 embedContent：逐个输入以兼容多模态/单条限制。
    const endpoint = geminiEmbeddingEndpoint(c);
    const out: number[][] = [];
    for (const text of inputs) {
        const body: any = {
            model: `models/${model.replace(/^models\//, "")}`,
            content: {parts: [{text}]},
        };
        if (c.embeddingDimensions > 0) body.outputDimensionality = c.embeddingDimensions;
        let json: any;
        try {
            json = await postEmbeddingJson(endpoint, {}, body);
        } catch (e: any) {
            throw new Error(`Gemini embedding 请求失败：${e?.message || e}`);
        }
        const vec = normalizeEmbeddingVector(json?.embedding?.values ?? json?.embeddings?.[0]?.values);
        if (!vec.length) throw new Error("Gemini embedding 响应向量为空");
        out.push(vec);
    }
    return out;
}

export async function embedRagQuery(config: AiRagConfig, query: string): Promise<Float32Array> {
    const vecs = await embedRagTexts(config, [query]);
    return new Float32Array(vecs[0] || []);
}

async function embedGeminiInlineData(config: AiRagConfig, mimeType: string, dataBase64: string): Promise<number[]> {
    const c = normalizeAiRagConfig(config);
    const model = resolveRagEmbeddingModel(c).replace(/^models\//, "");
    const body: any = {
        model: `models/${model}`,
        content: {parts: [{inline_data: {mime_type: mimeType, data: dataBase64}}]},
    };
    if (c.embeddingDimensions > 0) body.outputDimensionality = c.embeddingDimensions;
    let json: any;
    try {
        json = await postEmbeddingJson(geminiEmbeddingEndpoint(c), {}, body);
    } catch (e: any) {
        throw new Error(`Gemini 多模态 embedding 请求失败：${e?.message || e}`);
    }
    const vec = normalizeEmbeddingVector(json?.embedding?.values ?? json?.embeddings?.[0]?.values);
    if (!vec.length) throw new Error("Gemini 多模态 embedding 响应向量为空");
    return vec;
}

function hashRagBytes(bytes: Uint8Array): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < bytes.length; i++) {
        h1 ^= bytes[i];
        h1 = Math.imul(h1, 0x01000193);
        h2 = (Math.imul(h2, 33) ^ bytes[i]) >>> 0;
    }
    return `bin-${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${bytes.length}`;
}

function ragBaseName(path: string): string {
    const parts = String(path || "").split("/");
    return parts[parts.length - 1] || path;
}

async function buildMultimodalRagEntry(path: string, config: AiRagConfig): Promise<{hash: string; chunks: RagChunk[]; vectors: number[][]}> {
    const ext = ragExtension(path);
    if (!MULTIMODAL_EXTENSIONS.has(ext)) throw new Error("不支持的多模态文件类型");
    const mime = MULTIMODAL_MIME_TYPES[ext];
    const contentType = MULTIMODAL_CONTENT_TYPES[ext] || "text";
    const limit = MULTIMODAL_SIZE_LIMITS[ext] || 20 * 1024 * 1024;
    const buf = await readBinaryFile(path);
    if (!buf || buf.byteLength === 0) throw new Error("文件为空或读取失败");
    if (buf.byteLength > limit) throw new Error(`文件超过大小限制（${limit} 字节）`);
    const bytes = new Uint8Array(buf);
    const hash = hashRagBytes(bytes);
    const name = ragBaseName(path);
    const chunks: RagChunk[] = [];
    const vectors: number[][] = [];
    if (ext === "pdf") {
        let pageCount = 0;
        let doc: any = null;
        try {
            doc = await PDFDocument.load(bytes, {ignoreEncryption: true});
            pageCount = doc.getPageCount();
        } catch {
            // 无法解析页数时退化为整文件单块嵌入
        }
        if (pageCount > 0) {
            for (let start = 0; start < pageCount; start += RAG_PDF_PAGES_PER_CHUNK) {
                const end = Math.min(pageCount, start + RAG_PDF_PAGES_PER_CHUNK);
                const chunkDoc = await PDFDocument.create();
                const pages = await chunkDoc.copyPages(doc, Array.from({length: end - start}, (_, i) => start + i));
                pages.forEach((page: any) => chunkDoc.addPage(page));
                const chunkBytes = await chunkDoc.save();
                const label = `[Pdf: ${name} (pages ${start + 1}-${end} of ${pageCount})]`;
                const vec = await embedGeminiInlineData(config, "application/pdf", bytesToBase64(chunkBytes));
                chunks.push({index: chunks.length, text: label, start: start, end, contentType: "pdf"});
                vectors.push(vec);
            }
            return {hash, chunks, vectors};
        }
        const label = `[Pdf: ${name}]`;
        const vec = await embedGeminiInlineData(config, "application/pdf", bytesToBase64(bytes));
        return {hash, chunks: [{index: 0, text: label, start: 0, end: bytes.length, contentType: "pdf"}], vectors: [vec]};
    }
    const labelPrefix = contentType.charAt(0).toUpperCase() + contentType.slice(1);
    const label = `[${labelPrefix}: ${name}]`;
    const vec = await embedGeminiInlineData(config, mime, bytesToBase64(bytes));
    chunks.push({index: 0, text: label, start: 0, end: bytes.length, contentType});
    vectors.push(vec);
    return {hash, chunks, vectors};
}

/** 按段落/句末边界切块，保留重叠；返回带字符区间的块列表。 */
export function chunkTextWithOffsets(text: string, chunkSize: number, chunkOverlap: number): RagChunk[] {
    const normalized = String(text || "").replace(/\r\n?/g, "\n");
    if (!normalized.trim()) return [];
    const size = clampInt(chunkSize, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, 500);
    const overlap = clampInt(chunkOverlap, 0, Math.min(MAX_CHUNK_OVERLAP, size - 1), Math.min(100, size - 1));
    const chunks: RagChunk[] = [];
    let start = 0;
    while (start < normalized.length) {
        let end = Math.min(start + size, normalized.length);
        if (end < normalized.length) {
            const minBreak = start + Math.floor(size * 0.5);
            const para = normalized.lastIndexOf("\n\n", end);
            const line = normalized.lastIndexOf("\n", end);
            const sentence = Math.max(
                normalized.lastIndexOf("。", end),
                normalized.lastIndexOf("！", end),
                normalized.lastIndexOf("？", end),
                normalized.lastIndexOf(". ", end),
                normalized.lastIndexOf("! ", end),
                normalized.lastIndexOf("? ", end),
            );
            let cut = -1;
            if (para >= minBreak) cut = para + 2;
            else if (sentence >= minBreak) cut = sentence + 1;
            else if (line >= minBreak) cut = line + 1;
            if (cut > start) end = cut;
        }
        const raw = normalized.slice(start, end);
        const trimmed = raw.trim();
        if (trimmed) {
            const leading = raw.length - raw.trimStart().length;
            chunks.push({
                index: chunks.length,
                text: trimmed,
                start: start + leading,
                end: start + raw.trimEnd().length,
            });
        }
        if (end >= normalized.length) break;
        start = Math.max(start + 1, end - overlap);
    }
    return chunks;
}

/** 增量同步 RAG 索引：按内容哈希复用未变化文件，删除已移除/被排除的文件。 */
export async function syncAiRagIndex(options: {
    config?: AiRagConfig;
    maxFiles?: number;
    /** 文本提取与 OCR 缓存读取所需的插件实例；缺省取 window.syfePlugin。 */
    plugin?: any;
    /** 指定索引档案；缺省为当前活动索引。 */
    profile?: string;
    onProgress?: (done: number, total: number) => void;
} = {}): Promise<AiRagSyncResult> {
    const profile = options.profile ? normalizeAiRagProfileName(options.profile) : await getActiveAiRagProfile();
    const config = normalizeAiRagConfig(options.config ?? await loadAiRagConfig(profile));
    if (config.externalIndexPaths.length) {
        throw new Error("当前索引已配置外部索引目录（只读），请先清空外部索引路径再同步本地索引");
    }
    const old = await loadAiRagIndex(true, profile);
    const multimodalActive = useRagMultimodalIndex(config);
    const externalEmbedding = config.embeddingMode !== "local";
    const embeddingModel = resolveRagEmbeddingModel(config);
    const paramsMatch = !!old
        && old.chunkSize === config.chunkSize
        && old.chunkOverlap === config.chunkOverlap
        && (externalEmbedding
            ? old.embeddingMode === config.embeddingMode && old.embeddingModel === embeddingModel && !!old.multimodal === multimodalActive
            : (!old.embeddingMode || old.embeddingMode === "local") && !old.multimodal);
    const oldMap = new Map<string, AiRagFileEntry>();
    if (old && paramsMatch) {
        for (const f of old.files) oldMap.set(f.path, f);
    }
    const scanned = await listRagSourceFiles(Math.max(1, options.maxFiles || MAX_RAG_FILES), config.indexAttachments, multimodalActive);
    const paths = scanned.filter(path => matchesRagFilters(path, config));
    const entries: AiRagFileEntry[] = [];
    const errors: string[] = [];
    const failedFiles: string[] = [];
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let skipped = 0;
    const total = paths.length;
    const markCount = (path: string) => {
        if (old && old.files.some(f => f.path === path)) updated++;
        else added++;
    };
    for (let i = 0; i < paths.length; i++) {
        const path = paths[i];
        options.onProgress?.(i + 1, total);
        const prev = oldMap.get(path);
        if (multimodalActive && isMultimodalRagPath(path)) {
            try {
                const built = await buildMultimodalRagEntry(path, config);
                if (prev && prev.hash === built.hash && (prev.vectors?.length || 0) === built.chunks.length) {
                    entries.push(prev);
                    unchanged++;
                } else {
                    entries.push({path, hash: built.hash, chunks: built.chunks, vectors: built.vectors});
                    markCount(path);
                }
            } catch (e: any) {
                failedFiles.push(path);
                errors.push(`${path}: ${e?.message || e}`);
                if (prev) entries.push(prev);
            }
            if (i > 0 && i % 20 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
            continue;
        }
        let read: RagSourceReadResult;
        try {
            read = await readRagSourceText(path, {
                plugin: options.plugin,
                includeAttachments: config.indexAttachments,
            });
        } catch (e: any) {
            failedFiles.push(path);
            errors.push(`${path}: ${e?.message || e}`);
            if (prev) entries.push(prev);
            continue;
        }
        if (read && "skipped" in read) {
            skipped++;
            if (prev) entries.push(prev);
            continue;
        }
        if (read === null) {
            failedFiles.push(path);
            errors.push(`${path}: 读取失败/空文件/超过 ${MAX_FILE_BYTES} 字符`);
            if (prev) entries.push(prev);
            continue;
        }
        const hash = hashRagText(read.text);
        if (prev && prev.hash === hash && (!externalEmbedding || (prev.vectors?.length || 0) === prev.chunks.length)) {
            entries.push(prev);
            unchanged++;
            continue;
        }
        const chunks = chunkTextWithOffsets(read.text, config.chunkSize, config.chunkOverlap).map(chunk => ({
            ...chunk,
            ...(read.contentType !== "text" ? {contentType: read.contentType} : {}),
        }));
        if (!chunks.length) {
            failedFiles.push(path);
            errors.push(`${path}: 没有可索引的正文`);
            continue;
        }
        let vectors: number[][] | undefined;
        if (externalEmbedding) {
            try {
                vectors = await embedRagTexts(config, chunks.map(c => c.text));
            } catch (e: any) {
                failedFiles.push(path);
                errors.push(`${path}: ${e?.message || e}`);
                if (prev) entries.push(prev);
                continue;
            }
        }
        entries.push({path, hash, chunks, ...(vectors ? {vectors} : {})});
        markCount(path);
        if (i > 0 && i % 20 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    const currentPaths = new Set(entries.map(f => f.path));
    const removed = old ? old.files.filter(f => !currentPaths.has(f.path)).length : 0;
    const index: AiRagIndex = {
        version: 1,
        updatedAt: Date.now(),
        chunkSize: config.chunkSize,
        chunkOverlap: config.chunkOverlap,
        ...(externalEmbedding ? {embeddingMode: config.embeddingMode, embeddingModel} : {}),
        ...(multimodalActive ? {multimodal: true} : {}),
        files: entries.sort((a, b) => a.path.localeCompare(b.path)),
    };
    await saveAiRagIndex(index, profile);
    return {
        ok: failedFiles.length === 0,
        files: index.files.length,
        chunks: index.files.reduce((n, f) => n + f.chunks.length, 0),
        added,
        updated,
        removed,
        unchanged,
        skipped,
        failedFiles,
        errors,
        updatedAt: index.updatedAt,
    };
}

let zhSegmenterRef: any = undefined;

/** 检索分词：英文/数字词 + 中文按 Intl.Segmenter 分词（不可用时回退二元组）。 */
export function ragTokens(text: string): string[] {
    const lower = String(text || "").toLowerCase();
    const out: string[] = [];
    for (const m of lower.matchAll(/[a-z0-9][a-z0-9_]*/g)) {
        const word = m[0];
        if (word.length >= 2) out.push(word);
        if (word.includes("_")) {
            for (const part of word.split("_")) if (part.length >= 2) out.push(part);
        }
    }
    for (const run of lower.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []) {
        let segmented = false;
        try {
            if (typeof Intl !== "undefined" && typeof (Intl as any).Segmenter === "function") {
                if (zhSegmenterRef === undefined) zhSegmenterRef = new (Intl as any).Segmenter("zh-CN", {granularity: "word"});
                for (const seg of zhSegmenterRef.segment(run)) {
                    const word = String(seg.segment || "").trim();
                    if (seg.isWordLike && word && !/^[的了和与及或在是为]$/.test(word)) {
                        out.push(word);
                        segmented = true;
                    }
                }
            }
        } catch {
            segmented = false;
        }
        if (!segmented) {
            if (run.length === 1) out.push(run);
            else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
        }
    }
    return out;
}

interface FlatRagChunk {
    path: string;
    fileHash: string;
    chunk: RagChunk;
    chunkCount: number;
    vector?: number[];
}

function flattenRagIndex(index: AiRagIndex): FlatRagChunk[] {
    const flat: FlatRagChunk[] = [];
    for (const file of index.files) {
        for (let i = 0; i < file.chunks.length; i++) {
            const chunk = file.chunks[i];
            const vector = file.vectors?.[i];
            flat.push({path: file.path, fileHash: file.hash, chunk, chunkCount: file.chunks.length, ...(vector?.length ? {vector} : {})});
        }
    }
    return flat;
}

function lexicalIndexOf(profile: string, index: AiRagIndex, flat: FlatRagChunk[]) {
    const cacheKey = profile || DEFAULT_RAG_PROFILE;
    const key = `${cacheKey}:${index.updatedAt}:${index.files.length}:${flat.length}:${index.chunkSize}:${index.chunkOverlap}`;
    const cached = ragLexicalCache.get(cacheKey);
    if (cached?.key === key) return cached;
    const docFreq = new Map<string, number>();
    const docs: Array<{tokens: Map<string, number>; length: number}> = [];
    let totalLen = 0;
    for (const entry of flat) {
        const tokens = new Map<string, number>();
        const list = ragTokens(entry.chunk.text);
        for (const t of list) tokens.set(t, (tokens.get(t) || 0) + 1);
        let length = 0;
        for (const count of tokens.values()) length += count;
        totalLen += length;
        for (const t of tokens.keys()) docFreq.set(t, (docFreq.get(t) || 0) + 1);
        docs.push({tokens, length});
    }
    const built = {key, docFreq, docs, avgdl: docs.length ? totalLen / docs.length : 0};
    ragLexicalCache.set(cacheKey, built);
    return built;
}

function lexicalSearch(profile: string, flat: FlatRagChunk[], index: AiRagIndex, query: string, limit: number): Array<{ordinal: number; score: number}> {
    const queryTokens = [...new Set(ragTokens(query))];
    if (!queryTokens.length || !flat.length) return [];
    const lex = lexicalIndexOf(profile, index, flat);
    const n = flat.length;
    const avgdl = Math.max(1, lex.avgdl);
    const k1 = 1.2;
    const b = 0.75;
    const scored: Array<{ordinal: number; score: number}> = [];
    for (let i = 0; i < lex.docs.length; i++) {
        const doc = lex.docs[i];
        let score = 0;
        for (const token of queryTokens) {
            const tf = doc.tokens.get(token) || 0;
            if (!tf) continue;
            const df = lex.docFreq.get(token) || 0;
            const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
            score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.length / avgdl)));
        }
        if (score > 0) scored.push({ordinal: i, score});
    }
    scored.sort((a, b) => b.score - a.score || a.ordinal - b.ordinal);
    return scored.slice(0, limit);
}

function chunkVector(profile: string, entry: FlatRagChunk): Float32Array {
    const key = `${profile || DEFAULT_RAG_PROFILE}:${entry.path}#${entry.fileHash}#${entry.chunk.index}`;
    let vec = ragChunkVectorCache.get(key);
    if (!vec) {
        vec = vectorizeText(entry.chunk.text);
        ragChunkVectorCache.set(key, vec);
    }
    return vec;
}

/** 从配置与模型管理 Provider 解析判定凭据；未配置或关闭时返回 null。 */
export async function loadAiRagDecisionConfig(
    config: AiRagConfig,
    plugin?: any,
): Promise<RagDecisionConfig | null> {
    const normalized = normalizeAiRagConfig(config);
    if (normalized.decisionMode === "off") return null;
    let providers: ModelProvider[] = [];
    try {
        const host = plugin || (globalThis as any)?.window?.syfePlugin;
        if (host && typeof loadModelHub === "function") {
            const hub = await loadModelHub(host);
            providers = Array.isArray(hub?.providers) ? hub.providers : [];
        }
    } catch {
        // 模型管理读取失败时仍允许使用表单里直接填写的 Key
    }
    return resolveRagDecisionConfig(normalized, providers);
}

function bytesToBase64(bytes: Uint8Array): string {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
}

/** 读取图片附件为判定模型可用的 data_base64；过大或读取失败返回 null。 */
export async function resolveRagDecisionImages(result: {path: string; contentType?: string}): Promise<RagDecisionImage[] | null> {
    if (result.contentType !== "image") return null;
    try {
        const buf = await readBinaryFile(result.path);
        if (!buf || buf.byteLength > 12 * 1024 * 1024) return null;
        return [{
            data_base64: bytesToBase64(new Uint8Array(buf)),
            mime_type: getMediaMime(result.path),
        }];
    } catch {
        return null;
    }
}

export interface RagSearchOptions {
    config?: AiRagConfig;
    limit?: number;
    scoreThreshold?: number;
    hybrid?: boolean;
    keywordFilter?: string;
    /** 直接指定判定配置（测试/调用方自行解析）；不传时按配置与模型管理 Provider 自动解析。 */
    decisionConfig?: RagDecisionConfig | null;
    searchUntilFound?: boolean;
    /** 判定模型请求函数（测试注入 mock fetch） */
    fetchImpl?: typeof fetch;
    decisionTimeoutMs?: number;
    plugin?: any;
    /** 指定检索的索引档案；缺省时使用当前活动索引（searchAllIndexes 时合并全部索引）。 */
    profile?: string;
}

async function searchSingleRagProfile(
    query: string,
    options: RagSearchOptions,
    profileName: string,
    configInput: AiRagConfig,
): Promise<LocalRagSearchResult[]> {
    const index = await loadAiRagIndex(false, profileName);
    const q = String(query || "").trim();
    if (!index || !index.files.length || !q) return [];
    const baseConfig = normalizeAiRagConfig(configInput);
    let config = baseConfig;
    if (index.external === true) {
        const mode = index.embeddingMode === "openai" || index.embeddingMode === "gemini"
            ? index.embeddingMode
            : baseConfig.embeddingMode;
        const model = (index.embeddingModel || "").trim()
            || (mode === "openai" ? "text-embedding-3-small" : mode === "gemini" ? "gemini-embedding-001" : "");
        config = normalizeAiRagConfig({
            ...baseConfig,
            embeddingMode: mode,
            embeddingModel: model || baseConfig.embeddingModel,
            embeddingDimensions: index.dimension || baseConfig.embeddingDimensions,
        });
    }
    const limit = clampInt(options.limit ?? config.topK, 1, 30, config.topK);
    const threshold = options.scoreThreshold ?? config.scoreThreshold;
    const hybrid = options.hybrid ?? config.hybrid;
    const filter = String(options.keywordFilter || "").trim().toLowerCase();
    const decisionConfig = options.decisionConfig !== undefined
        ? options.decisionConfig
        : await loadAiRagDecisionConfig(config, options.plugin);
    const repeat = Boolean(decisionConfig && (options.searchUntilFound ?? config.searchUntilFound));
    const candidateK = clampInt(config.decisionCandidateK, 1, 60, 12);
    // 判定模型需要比 topK 更多的候选（searchUntilFound 时还要保留多批候选供逐批评分）
    const searchLimit = decisionConfig
        ? Math.min(60, Math.max(limit, candidateK, repeat ? 60 : 0))
        : limit;
    const flat = flattenRagIndex(index);
    const externalReady = config.embeddingMode !== "local"
        && index.embeddingMode === config.embeddingMode
        && index.embeddingModel === resolveRagEmbeddingModel(config)
        && flat.some(entry => !!entry.vector?.length);
    let qVecLocal: Float32Array | null = null;
    let qVecExternal: Float32Array | null = null;
    if (externalReady) {
        qVecExternal = await embedRagQuery(config, q);
    }
    const localStoredVectors = !qVecExternal && index.external === true
        && flat.some(entry => entry.vector?.length === VECTOR_DIM);
    const vectorScored: Array<{ordinal: number; score: number}> = [];
    for (let i = 0; i < flat.length; i++) {
        let rawScore = 0;
        if (qVecExternal) {
            const vec = flat[i].vector;
            if (vec && vec.length === qVecExternal.length) rawScore = dot(new Float32Array(vec), qVecExternal);
        } else if (localStoredVectors) {
            if (!qVecLocal) qVecLocal = vectorizeText(q);
            const vec = flat[i].vector;
            rawScore = vec && vec.length === qVecLocal.length
                ? dot(new Float32Array(vec), qVecLocal)
                : dot(chunkVector(profileName, flat[i]), qVecLocal);
        } else {
            if (!qVecLocal) qVecLocal = vectorizeText(q);
            rawScore = dot(chunkVector(profileName, flat[i]), qVecLocal);
        }
        const score = Math.max(0, rawScore);
        if (score > threshold) vectorScored.push({ordinal: i, score});
    }
    vectorScored.sort((a, b) => b.score - a.score || a.ordinal - b.ordinal);
    let picked: Array<{ordinal: number; score: number; vectorScore?: number; lexicalScore?: number}> = [];
    if (!hybrid) {
        picked = vectorScored.slice(0, searchLimit).map(item => ({...item, vectorScore: item.score}));
    } else {
        const hybridPool = Math.max(HYBRID_CANDIDATE_K, searchLimit);
        const lexical = lexicalSearch(profileName, flat, index, q, hybridPool);
        const fused = new Map<number, {rrf: number; vectorScore?: number; lexicalScore?: number}>();
        vectorScored.slice(0, hybridPool).forEach((item, rank) => {
            const cur = fused.get(item.ordinal) || {rrf: 0};
            cur.rrf += 1 / (RRF_K + rank + 1);
            cur.vectorScore = item.score;
            fused.set(item.ordinal, cur);
        });
        lexical.forEach((item, rank) => {
            const cur = fused.get(item.ordinal) || {rrf: 0};
            cur.rrf += 1 / (RRF_K + rank + 1);
            cur.lexicalScore = item.score;
            fused.set(item.ordinal, cur);
        });
        picked = [...fused.entries()]
            .map(([ordinal, v]) => ({ordinal, score: v.rrf, vectorScore: v.vectorScore, lexicalScore: v.lexicalScore}))
            .sort((a, b) => b.score - a.score || a.ordinal - b.ordinal)
            .slice(0, searchLimit);
    }
    const terms = termsOf(q);
    const out: LocalRagSearchResult[] = [];
    for (const item of picked) {
        const entry = flat[item.ordinal];
        if (filter && !entry.path.toLowerCase().includes(filter) && !entry.chunk.text.toLowerCase().includes(filter)) continue;
        out.push({
            path: entry.path,
            chunkIndex: entry.chunk.index,
            chunkCount: entry.chunkCount,
            score: Number(item.score.toFixed(6)),
            text: entry.chunk.text,
            snippet: snippetAround(entry.chunk.text, terms.length ? terms : [q.toLowerCase()]),
            ...(item.vectorScore !== undefined ? {vectorScore: Number(item.vectorScore.toFixed(6))} : {}),
            ...(item.lexicalScore !== undefined ? {lexicalScore: Number(item.lexicalScore.toFixed(6))} : {}),
            ...(entry.chunk.contentType && entry.chunk.contentType !== "text" ? {contentType: entry.chunk.contentType} : {}),
            profile: profileName,
        });
    }
    if (!decisionConfig) return out;
    const rerankOptions = {
        config: decisionConfig,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.decisionTimeoutMs,
        resolvePdfText: async (result: any) => {
            const text = String(result?.text || "");
            return result?.contentType === "pdf" && !/^\[Pdf:/i.test(text.trim()) ? text : null;
        },
        resolveImages: async (result: any) => resolveRagDecisionImages(result),
    };
    if (repeat) return selectRagResultsUntilFound(q, out, limit, candidateK, rerankOptions);
    return rerankRagResultsWithDecision(q, out, limit, rerankOptions);
}

/** 混合/向量检索本地 RAG 索引。hybrid=true 时候选为 BM25 与向量 RRF 融合。 */
export async function searchLocalRag(query: string, options: RagSearchOptions = {}): Promise<LocalRagSearchResult[]> {
    const active = options.profile ? normalizeAiRagProfileName(options.profile) : await getActiveAiRagProfile();
    const baseConfig = normalizeAiRagConfig(options.config ?? await loadAiRagConfig(active));
    const q = String(query || "").trim();
    if (!q) return [];
    if (baseConfig.searchAllIndexes && !options.profile) {
        const {names} = await listAiRagProfiles();
        if (names.length > 1) {
            const limit = clampInt(options.limit ?? baseConfig.topK, 1, 30, baseConfig.topK);
            const fused = new Map<string, {hit: LocalRagSearchResult; rankScore: number}>();
            for (const name of names) {
                const cfg = name === active ? baseConfig : await loadAiRagConfig(name);
                const hits = await searchSingleRagProfile(q, {...options, limit, profile: undefined}, name, cfg);
                hits.forEach((hit, rank) => {
                    const key = `${hit.path}#${hit.chunkIndex}`;
                    const add = 1 / (RRF_K + rank + 1);
                    const cur = fused.get(key);
                    if (cur) cur.rankScore += add;
                    else fused.set(key, {hit, rankScore: add});
                });
            }
            return [...fused.values()]
                .sort((a, b) => b.rankScore - a.rankScore)
                .slice(0, limit)
                .map(item => ({...item.hit, score: Number(item.rankScore.toFixed(6))}));
        }
    }
    return searchSingleRagProfile(q, {...options, profile: undefined}, active, baseConfig);
}

/** 仅按 BM25 关键词检索索引块（不计算查询向量）。 */
export async function searchLocalRagKeyword(query: string, limit = 10, options: {profile?: string} = {}): Promise<LocalRagSearchResult[]> {
    const profile = options.profile ? normalizeAiRagProfileName(options.profile) : await getActiveAiRagProfile();
    const index = await loadAiRagIndex(false, profile);
    const q = String(query || "").trim();
    if (!index || !index.files.length || !q) return [];
    const flat = flattenRagIndex(index);
    const hits = lexicalSearch(profile, flat, index, q, clampInt(limit, 1, 50, 10));
    const terms = termsOf(q);
    return hits.map(item => {
        const entry = flat[item.ordinal];
        return {
            path: entry.path,
            chunkIndex: entry.chunk.index,
            chunkCount: entry.chunkCount,
            score: Number(item.score.toFixed(6)),
            text: entry.chunk.text,
            snippet: snippetAround(entry.chunk.text, terms.length ? terms : [q.toLowerCase()]),
            lexicalScore: Number(item.score.toFixed(6)),
            ...(entry.chunk.contentType && entry.chunk.contentType !== "text" ? {contentType: entry.chunk.contentType} : {}),
            profile,
        };
    });
}

export async function getRagChunkContext(path: string, chunkIndex: number, profile?: string): Promise<RagChunkContext | null> {
    const index = await loadAiRagIndex(false, profile);
    const file = index?.files.find(f => f.path === path);
    if (!file) return null;
    const pos = file.chunks.findIndex(c => c.index === chunkIndex);
    if (pos < 0) return null;
    return {
        path: file.path,
        chunkIndex: file.chunks[pos].index,
        chunkCount: file.chunks.length,
        text: file.chunks[pos].text,
        hasPrev: pos > 0,
        hasNext: pos < file.chunks.length - 1,
    };
}

export async function getAiRagStatus(profile?: string): Promise<{
    hasIndex: boolean;
    files: number;
    chunks: number;
    updatedAt: number;
    config: AiRagConfig;
    profile: string;
    profiles: string[];
    external: boolean;
    externalDimension: number;
    externalErrors: string[];
}> {
    const active = profile ? normalizeAiRagProfileName(profile) : await getActiveAiRagProfile();
    const index = await loadAiRagIndex(false, active);
    const config = await loadAiRagConfig(active);
    const profiles = await listAiRagProfiles();
    return {
        hasIndex: !!index && index.files.length > 0,
        files: index?.files.length || 0,
        chunks: index?.files.reduce((n, f) => n + f.chunks.length, 0) || 0,
        updatedAt: index?.updatedAt || 0,
        config,
        profile: active,
        profiles: profiles.names,
        external: index?.external === true,
        externalDimension: index?.dimension || 0,
        externalErrors: index?.externalErrors || [],
    };
}

export async function listAiRagIndexedFiles(profile?: string): Promise<Array<{path: string; chunks: number}>> {
    const index = await loadAiRagIndex(false, profile);
    return (index?.files || []).map(f => ({path: f.path, chunks: f.chunks.length}));
}

/** 对话内 rag_search 工具：每轮最多 3 次检索，统计本次会话实际检索到的来源。 */
export function createRagSearchRunner(
    search: (query: string, topK: number) => Promise<LocalRagSearchResult[]>,
    onSources?: (paths: string[]) => void,
    topK = 5,
    options: {decisionEnabled?: boolean; searchUntilFound?: boolean} = {},
): RagSearchRunner {
    const candidateLimit = clampInt(topK, 1, 30, 5);
    const decisionNote = options.decisionEnabled
        ? options.searchUntilFound
            ? "已开启判定模型重排与「搜索直到找到答案」：会继续检查后续候选批次，直到发现至少 2 分的候选或候选耗尽，返回最多 topK 条（可能更少）。"
            : "已开启判定模型重排：候选会按相关度 0-3 分重新排序，可能返回少于 topK 条。"
        : "";
    let count = 0;
    return {
        systemPrompt: `\n\n已选择本地 RAG 索引，可通过 ${RAG_SEARCH_TOOL_NAME} 工具使用自包含、聚焦的语义查询检索库内相关笔记。每轮最多允许 ${MAX_RAG_SEARCHES_PER_TURN} 次 RAG 搜索，每次最多返回 ${candidateLimit} 个候选块；在检索前不要声称索引中没有相关信息，若结果不足可换更聚焦的查询。${decisionNote}`,
        async run(args: Record<string, unknown>) {
            if (count >= MAX_RAG_SEARCHES_PER_TURN) {
                return {error: `已达到每轮 RAG 搜索上限（${MAX_RAG_SEARCHES_PER_TURN} 次）`};
            }
            const query = typeof args?.query === "string" ? args.query.trim() : "";
            if (!query) return {error: "query 不能为空"};
            let results: LocalRagSearchResult[];
            try {
                results = await search(query, candidateLimit);
            } catch (e) {
                return {error: `RAG 搜索失败：${(e as Error)?.message || e}`};
            }
            count++;
            if (results.length) onSources?.([...new Set(results.map(r => r.path))]);
            return {
                query,
                results: results.map(r => ({
                    path: r.path,
                    chunkIndex: r.chunkIndex,
                    chunkCount: r.chunkCount,
                    score: r.score,
                    ...(r.jevScore !== undefined ? {jevScore: r.jevScore} : {}),
                    text: r.text,
                })),
                remainingSearches: MAX_RAG_SEARCHES_PER_TURN - count,
            };
        },
    };
}

export async function retrieveRelevantNotes(query: string, maxFiles = MAX_FILES): Promise<RagHit[]> {
    try {
        const index = await loadAiRagIndex();
        if (index && index.files.length) {
            const hits = await searchLocalRag(query, {limit: MAX_HITS});
            if (hits.length) {
                return hits.map(h => ({
                    path: h.path,
                    score: Number(h.score.toFixed(3)),
                    snippet: h.text.length > MAX_SNIPPET ? snippetAround(h.text, termsOf(query)) : h.text,
                }));
            }
        }
    } catch {
        // 索引读取/检索失败回退到实时扫描
    }
    return searchNotes(query, {maxFiles, limit: MAX_HITS, minScore: 4});
}

export function buildRagContext(hits: RagHit[]): string {
    if (!hits.length) return "";
    const parts = hits.map((h, i) =>
        `### 笔记 ${i + 1}: ${h.path}\n${h.snippet}`,
    );
    return `以下是用户笔记库中与问题相关的片段，仅作参考；如果片段与问题无关就不要引用，也不要编造片段里没有的内容。\n\n${parts.join("\n\n")}`;
}

/** 清理检索缓存（RAG 索引重建 / 测试用）。 */
export function clearRagCache(): void {
    textCache.clear();
    vectorCache.clear();
    cachedPaths = [];
    cacheAt = 0;
    ragStoreCache = null;
    ragIndexCache.clear();
    ragLexicalCache.clear();
    ragChunkVectorCache.clear();
}