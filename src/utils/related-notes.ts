// 相关笔记 / 智能连接（smart-connections 的本地轻量版）。
//
// 不引入向量库和远程模型：把当前笔记拆成词项（英文单词 + 中文 2/3 字滑窗），
// 用全库 Markdown 的 TF-IDF 重合度找相似笔记，返回分数与命中片段。
// 全程本地只读；同一会话缓存 60 秒，避免每次打开都重读几百个文件。
import {readTextFile} from "../api/file";
import {basename} from "./path";
import {listMarkdownFiles, defaultScanRoots, type MarkdownFileInfo} from "./markdown-files";
import {buildVectorCorpus, vectorQueryHits, type VectorCorpus} from "./vector-search";

export interface RelatedNoteHit {
    path: string;
    title: string;
    score: number;
    snippet: string;
    sharedTerms: string[];
    /** 本地语义向量余弦相似度（仅 semantic=true 时计算） */
    semanticScore?: number;
}

export interface RelatedNotesResult {
    hits: RelatedNoteHit[];
    scanned: number;
    truncated: boolean;
}

interface CachedDoc extends MarkdownFileInfo {
    text: string;
    title: string;
}

const CACHE_TTL = 60_000;
let cacheDocs: CachedDoc[] | null = null;
let cacheAt = 0;
let cacheCorpus: VectorCorpus | null = null;

const STOP_WORDS = new Set([
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "have", "has", "had",
    "not", "but", "you", "your", "our", "their", "它的", "一个", "没有", "可以", "我们", "你们", "他们",
    "这个", "那个", "以及", "或者", "如果", "因为", "所以", "但是", "就是", "还是", "就是", "不是",
]);

function stripFrontmatter(text: string): string {
    return String(text || "").replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
}

function plainText(text: string): string {
    return String(text || "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g, "$1")
        .replace(/[#>*_~=`|-]/g, " ");
}

export function extractTerms(text: string, maxTerms = 48): string[] {
    const lower = plainText(text).toLowerCase();
    const freq = new Map<string, number>();
    const add = (term: string, weight = 1): void => {
        if (term.length < 2 || STOP_WORDS.has(term)) return;
        freq.set(term, (freq.get(term) ?? 0) + weight);
    };
    for (const word of lower.match(/[a-z0-9][a-z0-9_-]{1,}/g) || []) add(word);
    for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) || []) {
        if (run.length <= 4) add(run, 2);
        for (let i = 0; i + 2 <= run.length; i++) add(run.slice(i, i + 2));
        for (let i = 0; i + 3 <= run.length; i++) add(run.slice(i, i + 3));
    }
    return [...freq.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, maxTerms)
        .map(([term]) => term);
}

function countOf(haystack: string, needle: string): number {
    if (!needle) return 0;
    let count = 0;
    let at = 0;
    while ((at = haystack.indexOf(needle, at)) >= 0) {
        count++;
        at += needle.length;
    }
    return count;
}

function snippetAround(text: string, terms: string[]): string {
    const lower = text.toLowerCase();
    let at = -1;
    for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx >= 0 && (at < 0 || idx < at)) at = idx;
    }
    if (at < 0) at = 0;
    const start = Math.max(0, at - 90);
    const piece = text.slice(start, start + 220).replace(/\s+/g, " ").trim();
    return (start > 0 ? "…" : "") + piece + (start + 220 < text.length ? "…" : "");
}

async function loadCorpus(maxFiles: number, force: boolean): Promise<CachedDoc[]> {
    if (!force && cacheDocs && Date.now() - cacheAt < CACHE_TTL) {
        if (!cacheCorpus) cacheCorpus = buildVectorCorpus(cacheDocs.map(doc => ({path: doc.path, text: `${doc.title}\n${doc.text}`})));
        return cacheDocs;
    }
    const files = await listMarkdownFiles({roots: defaultScanRoots(), maxFiles});
    const docs: CachedDoc[] = [];
    const concurrency = 8;
    for (let i = 0; i < files.length; i += concurrency) {
        const chunk = files.slice(i, i + concurrency);
        const loaded = await Promise.all(chunk.map(async file => {
            try {
                const text = await readTextFile(file.path);
                if (!text || text.length > 512 * 1024) return null;
                return {...file, text: stripFrontmatter(text), title: basename(file.path).replace(/\.md$/i, "")};
            } catch {
                return null;
            }
        }));
        for (const doc of loaded) if (doc) docs.push(doc);
    }
    cacheDocs = docs;
    cacheAt = Date.now();
    cacheCorpus = buildVectorCorpus(docs.map(doc => ({path: doc.path, text: `${doc.title}\n${doc.text}`})));
    return docs;
}

export async function findRelatedNotes(
    sourcePath: string,
    sourceText: string,
    opts: {maxFiles?: number; limit?: number; force?: boolean; excludePaths?: string[]; semantic?: boolean} = {},
): Promise<RelatedNotesResult> {
    const maxFiles = opts.maxFiles ?? 400;
    const limit = opts.limit ?? 12;
    const text = stripFrontmatter(sourceText);
    const title = basename(sourcePath || "").replace(/\.md$/i, "");
    const queryText = `${title}\n${text}`;
    const terms = extractTerms(queryText);
    if (!terms.length) return {hits: [], scanned: 0, truncated: false};

    const docs = await loadCorpus(maxFiles, opts.force === true);
    const semantic = opts.semantic === true;
    let semanticScores = new Map<string, number>();
    if (semantic) {
        if (!cacheCorpus) cacheCorpus = buildVectorCorpus(docs.map(doc => ({path: doc.path, text: `${doc.title}\n${doc.text}`})));
        // 本地语义向量：512 维特征哈希余弦相似度，作为词面 TF-IDF 的互补召回与加权
        for (const hit of vectorQueryHits(cacheCorpus, queryText, Math.max(limit * 12, 120))) {
            semanticScores.set(hit.path, hit.score);
        }
    }
    const exclude = new Set<string>([sourcePath, ...(opts.excludePaths ?? [])].filter(Boolean));
    const df = new Map<string, number>();
    for (const term of terms) {
        let count = 0;
        for (const doc of docs) if (doc.text.toLowerCase().includes(term)) count++;
        df.set(term, count);
    }

    const hits: RelatedNoteHit[] = [];
    for (const doc of docs) {
        if (exclude.has(doc.path)) continue;
        const lower = doc.text.toLowerCase();
        const titleLower = doc.title.toLowerCase();
        let score = 0;
        const shared: string[] = [];
        for (const term of terms) {
            const tf = countOf(lower, term);
            const inTitle = titleLower.includes(term);
            if (!tf && !inTitle) continue;
            const idf = Math.log(1 + (docs.length + 1) / ((df.get(term) ?? 0) + 1));
            score += (tf > 0 ? (1 + Math.log(tf)) : 0) * idf + (inTitle ? 1.5 : 0);
            shared.push(term);
        }
        const semanticScore = semantic ? (semanticScores.get(doc.path) ?? 0) : 0;
        if (score <= 0 && semanticScore <= 0) continue;
        if (semantic) {
            // 语义相似度按余弦尺度放大后叠加到词面得分；仅语义命中的笔记也会进入结果
            score += semanticScore * 12;
        }
        shared.sort((a, b) => b.length - a.length);
        const snippetTerms = shared.length ? shared.slice(0, 8) : terms.slice(0, 8);
        hits.push({
            path: doc.path,
            title: doc.title,
            score: Math.round(score * 100) / 100,
            snippet: snippetAround(doc.text, snippetTerms),
            sharedTerms: shared.slice(0, 6),
            ...(semantic ? {semanticScore: Math.round(semanticScore * 1000) / 1000} : {}),
        });
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return {
        hits: hits.slice(0, limit),
        scanned: docs.length,
        truncated: docs.length >= maxFiles,
    };
}

/** 手动查询词的相关笔记（给「按关键词找相关笔记」用）。 */
export async function searchRelatedNotesByQuery(query: string, opts: {maxFiles?: number; limit?: number; force?: boolean; semantic?: boolean} = {}): Promise<RelatedNotesResult> {
    return findRelatedNotes("", query, opts);
}

export function invalidateRelatedNotesCache(): void {
    cacheDocs = null;
    cacheAt = 0;
    cacheCorpus = null;
}