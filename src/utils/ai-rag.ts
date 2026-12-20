// AI 对话的本地笔记检索(llm-hub RAG 按功能并入)。
//
// 不依赖外部向量库：在本地把 Markdown 读进内存，按查询词做词频/IDF 关键词打分，
// 叠加 vector-search 的本地特征哈希向量余弦相似度，再按分数排序返回片段。
// 用户勾选「引用相关笔记」、Vault 工具调用或 RAG 搜索面板时才会扫描。
// 限制：只扫 Markdown、单文件 512KB、默认最多 600 个文件；不解析思源原生 .sy 文档。
import {readDir, readTextFile} from "../api/file";
import {isNativeFsAvailable, nativeReadDir} from "../api/native-fs";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {vectorizeText, vectorQueryTerms, VECTOR_DIM} from "./vector-search";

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
    let sum = 0;
    for (let i = 0; i < VECTOR_DIM; i++) sum += vec[i] * q[i];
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

export async function retrieveRelevantNotes(query: string, maxFiles = MAX_FILES): Promise<RagHit[]> {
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
}