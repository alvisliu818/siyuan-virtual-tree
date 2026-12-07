// 中文分词的最小实现。
//
// Obsidian Omnisearch 依赖「chs patch」做中文分词；思源插件不能再引一个分词库，
// 这里直接用 Chromium/Electron 自带的 Intl.Segmenter（zh，word 粒度）。它不做词性、
// 不做词典扩展，但足以把「机器学习」拆成 机器 / 学习，用于词序不敏感的兜底命中。
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

let segmenter: {segment(input: string): Iterable<{segment: string; isWordLike?: boolean}>} | null | undefined;

function getSegmenter(): {segment(input: string): Iterable<{segment: string; isWordLike?: boolean}>} | null | undefined {
    if (segmenter !== undefined) return segmenter;
    try {
        const Segmenter = (Intl as any)?.Segmenter;
        segmenter = typeof Segmenter === "function"
            ? new Segmenter("zh-CN", {granularity: "word"})
            : null;
    } catch {
        segmenter = null;
    }
    return segmenter;
}

export function isCJK(text: string): boolean {
    return CJK_RE.test(String(text || ""));
}

/** 词粒度切分；没有 Intl.Segmenter 时退化为整段。 */
export function segmentCJK(text: string): string[] {
    const source = String(text || "");
    if (!source) return [];
    const seg = getSegmenter();
    if (!seg) return [source];
    const out: string[] = [];
    for (const part of seg.segment(source)) {
        if (part.isWordLike && part.segment) out.push(part.segment);
    }
    return out;
}

/**
 * 给 BM25 子串匹配用的兜底词：只在查询词是中文、且能拆出两个以上词时返回。
 * 返回的词都要求出现在正文里（AND），用来支持词序不同的中文查询。
 */
export function cjkFallbackTerms(token: string): string[] {
    const source = String(token || "").trim();
    if (source.length < 2 || !isCJK(source)) return [];
    const terms = Array.from(new Set(segmentCJK(source).filter(t => t && t !== source)));
    return terms.length >= 2 ? terms : [];
}
