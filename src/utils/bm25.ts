// BM25（Okapi）打分的极简实现。
//
// 用在哪:快速切换的「全文」模式 —— 正文命中按 IDF 与文档长度归一打分,
// 让「短文档里多提了一次」压过「长文档里顺带一提」,而不是简单数出现次数。
//
// 为什么不用分词器:中文分词要单独依赖(体积、启动开销),而这里每次查询只有
// 一两个词、语料至多几百篇,直接把「查询词」当 term、用子串次数当 tf 已经够用。
// 真正的全文检索该交给思源内核的 SQL / 外部索引服务。

export interface Bm25Doc {
    /** 已小写化的正文,匹配与统计都基于它 */
    lower: string;
}

export interface Bm25Corpus<T extends Bm25Doc> {
    docs: T[];
    n: number;
    avgdl: number;
    /** term → idf 的惰性缓存(同一批语料下,用户逐字输入的前缀只扫一遍) */
    cache: Map<string, number>;
}

// 业内默认参数:k1 控制词频饱和速度,b 控制长度归一强度
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

export function buildBm25Corpus<T extends Bm25Doc>(docs: T[]): Bm25Corpus<T> {
    let total = 0;
    for (const doc of docs) total += doc.lower.length;
    return {
        docs: docs.slice(),
        n: Math.max(1, docs.length),
        avgdl: docs.length ? Math.max(1, total / docs.length) : 1,
        cache: new Map(),
    };
}

/** 平滑 IDF(Lucene 口径):df 再大也不会变成负数。 */
export function idfOf<T extends Bm25Doc>(corpus: Bm25Corpus<T>, term: string): number {
    if (!term) return 0;
    const hit = corpus.cache.get(term);
    if (hit !== undefined) return hit;
    let df = 0;
    for (const doc of corpus.docs) {
        if (doc.lower.includes(term)) df++;
    }
    const idf = Math.log(1 + (corpus.n - df + 0.5) / (df + 0.5));
    corpus.cache.set(term, idf);
    return idf;
}

/** 单个 term 在一个文档上的 BM25 得分(tf 为出现次数,dl 为该文档长度)。 */
export function bm25TermScore<T extends Bm25Doc>(
    corpus: Bm25Corpus<T>,
    doc: Bm25Doc,
    term: string,
    tf: number,
): number {
    if (tf <= 0 || !term) return 0;
    const idf = idfOf(corpus, term);
    const norm = 1 - BM25_B + BM25_B * (doc.lower.length / corpus.avgdl);
    return idf * (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm);
}
