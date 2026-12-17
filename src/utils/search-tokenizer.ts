// 统一搜索分词：把文本切成「连续字母/数字/文字段」的相邻 2-gram，写入 FTS5
// （unicode61 分词器按空格切 token）。查询时同一段生成相邻 2-gram 短语做短语匹配，
// 单字符段退回 SQL LIKE。这样中英文、数字的任意 ≥2 字符子串都能命中，且索引体积可控。

export interface FtsQueryBuild {
    /** FTS5 MATCH 表达式；空串表示没有可用的全文短语（只有单字符或空查询）。 */
    match: string;
    /** 需要 SQL LIKE 兜底的单字符段。 */
    singles: Array<{col?: "content_tokens"; text: string}>;
}

const RUN_RE = /[\p{L}\p{N}]+/gu;

export function textRuns(text: string): string[] {
    const lower = String(text || "").toLowerCase();
    return lower.match(RUN_RE) || [];
}

export function bigramsOfRun(run: string): string[] {
    const chars = Array.from(run);
    const out: string[] = [];
    for (let i = 0; i + 1 < chars.length; i++) {
        out.push(chars[i] + chars[i + 1]);
    }
    return out;
}

/** 为 FTS 索引字段生成空格分隔的 2-gram token 串。 */
export function tokenizeIndexText(text: string): string {
    const tokens: string[] = [];
    for (const run of textRuns(text)) {
        for (const bg of bigramsOfRun(run)) tokens.push(bg);
    }
    return tokens.join(" ");
}

export function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, (m) => `\\${m}`);
}

/**
 * 把若干查询词转换为 FTS5 MATCH 表达式 + 单字符 LIKE 条件。
 * col 指定时限制到对应字段（例如 content: 只搜正文）。
 */
export function buildFtsQuery(terms: Array<{text: string; col?: "content_tokens"}>): FtsQueryBuild {
    const parts: string[] = [];
    const singles: Array<{col?: "content_tokens"; text: string}> = [];
    const seen = new Set<string>();
    for (const term of terms) {
        const raw = String(term.text || "");
        if (!raw.trim()) continue;
        for (const run of textRuns(raw)) {
            const chars = Array.from(run);
            if (chars.length < 2) {
                const key = `${term.col || ""}:${run}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    singles.push({col: term.col, text: run});
                }
                continue;
            }
            const phrase = `"${bigramsOfRun(run).join(" ")}"`;
            const expr = term.col ? `${term.col} : (${phrase})` : phrase;
            if (!seen.has(expr)) {
                seen.add(expr);
                parts.push(expr);
            }
        }
    }
    return {match: parts.join(" AND "), singles};
}