// 轻量本地向量检索（omnisearch 的本地相似度补充）。
//
// 不依赖外部 embedding 服务：把文本拆成英文词 + 中文二元组/单字特征，
// 用 FNV-1a 特征哈希压到固定 512 维并 L2 归一化，查询时做余弦相似度。
// 相比精确子串匹配，它允许部分词命中也能按相似程度排序（如「深度学习」命中「机器学习」）。
// 纯本地、无 IO，索引由快速切换的全文索引结果按需构建。

export const VECTOR_DIM = 512;
export const VECTOR_MIN_SCORE = 0.05;
const MAX_VECTOR_CHARS = 30000;

export interface VectorCorpus {
    vectors: Map<string, Float32Array>;
}

export interface VectorHit {
    path: string;
    score: number;
}

function addFeature(map: Map<string, number>, key: string, weight: number): void {
    map.set(key, (map.get(key) || 0) + weight);
}

/** 文本 → 词频特征（英文/数字词、中文二元组与单字兜底）。 */
export function vectorFeatures(text: string): Map<string, number> {
    const lower = String(text || "").toLowerCase().slice(0, MAX_VECTOR_CHARS);
    const tf = new Map<string, number>();
    for (const m of lower.matchAll(/[a-z0-9_]{2,}/g)) {
        addFeature(tf, `w:${m[0]}`, 1);
    }
    for (const m of lower.matchAll(/[\u3400-\u9fff\uf900-\ufaff]+/g)) {
        const run = m[0];
        if (run.length === 1) addFeature(tf, `c:${run}`, 0.4);
        for (let i = 0; i + 1 < run.length; i++) {
            addFeature(tf, `b:${run.slice(i, i + 2)}`, 1);
        }
    }
    return tf;
}

function hashTerm(term: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < term.length; i++) {
        h ^= term.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

/** 特征哈希到固定维度并 L2 归一化。 */
export function vectorizeText(text: string): Float32Array {
    const tf = vectorFeatures(text);
    return vectorizeFeatures(tf);
}

function vectorizeFeatures(tf: Map<string, number>): Float32Array {
    const vec = new Float32Array(VECTOR_DIM);
    for (const [term, count] of tf) {
        const h = hashTerm(term);
        const idx = h % VECTOR_DIM;
        const sign = (h & 0x80000000) ? -1 : 1;
        vec[idx] += sign * (1 + Math.log(count));
    }
    let norm = 0;
    for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (norm > 0) {
        for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    }
    return vec;
}

export function buildVectorCorpus(inputs: Array<{path: string; text: string}>): VectorCorpus {
    const vectors = new Map<string, Float32Array>();
    for (const input of inputs) {
        if (!input?.path) continue;
        vectors.set(input.path, vectorizeText(input.text || ""));
    }
    return {vectors};
}

/** 查询向量与语料库所有文档的余弦相似度，返回按相似度倒序的前 limit 条。 */
export function vectorQueryHits(corpus: VectorCorpus, query: string, limit = 80): VectorHit[] {
    const q = vectorizeText(query);
    let qNorm = 0;
    for (let i = 0; i < q.length; i++) qNorm += q[i] * q[i];
    if (qNorm <= 1e-8) return [];
    const hits: VectorHit[] = [];
    for (const [path, vec] of corpus.vectors) {
        let dot = 0;
        for (let i = 0; i < VECTOR_DIM; i++) dot += q[i] * vec[i];
        if (dot >= VECTOR_MIN_SCORE) hits.push({path, score: dot});
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return hits.slice(0, limit);
}

/** 查询拆出的可读词项，用于在正文里定位摘要片段。 */
export function vectorQueryTerms(query: string): string[] {
    const out: string[] = [];
    for (const key of vectorFeatures(query).keys()) {
        const text = key.replace(/^[wbc]:/, "");
        if (text && !out.includes(text)) out.push(text);
    }
    return out;
}