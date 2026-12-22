// Omnisearch 查询语法（从参考 modules/omnisearch src/search/query.ts 按功能并入）。
// 支持引号短语、排除项（-word / -"phrase" / -ext: / -path:）、ext:/path: 关键字与裸 .扩展名。
import {fuzzyScore} from "./command-registry";

export interface OmnisearchParsedQuery {
    text: string[];
    phrases: string[];
    excludeText: string[];
    excludePhrases: string[];
    exts: string[];
    excludeExts: string[];
    paths: string[];
    excludePaths: string[];
}

export interface OmnisearchQueryTarget {
    name: string;
    path: string;
    aliases?: string[];
}

export interface OmnisearchMatchResult {
    matched: boolean;
    score: number;
    alias: string;
    exact: boolean;
}

function pushUnique(list: string[], value: string): void {
    const v = String(value || "").trim();
    if (v && !list.includes(v)) list.push(v);
}

function unquote(token: string): {value: string; quoted: boolean} {
    const t = token.trim();
    if (t.length >= 2 && ((t.startsWith("\"") && t.endsWith("\"")) || (t.startsWith("'") && t.endsWith("'")))) {
        return {value: t.slice(1, -1), quoted: true};
    }
    return {value: t, quoted: false};
}

function tokenize(raw: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!;
        if (quote) {
            cur += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (/\s/.test(ch)) {
            if (cur.trim()) out.push(cur.trim());
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function splitExtValue(value: string): string[] {
    return value.split(/[,\s]+/).map(v => v.trim().replace(/^\./, "").toLowerCase()).filter(Boolean);
}

export function parseOmnisearchQuery(raw: string): OmnisearchParsedQuery {
    const parsed: OmnisearchParsedQuery = {
        text: [],
        phrases: [],
        excludeText: [],
        excludePhrases: [],
        exts: [],
        excludeExts: [],
        paths: [],
        excludePaths: [],
    };
    for (const rawToken of tokenize(String(raw ?? ""))) {
        let token = rawToken;
        let exclude = false;
        if (token.startsWith("-")) {
            exclude = true;
            token = token.slice(1).trim();
            if (!token) continue;
        }
        const field = /^(ext|path):([\s\S]*)$/i.exec(token);
        if (field) {
            const key = field[1]!.toLowerCase();
            const value = unquote(field[2] || "").value.trim();
            if (!value) continue;
            if (key === "ext") {
                for (const ext of splitExtValue(value)) pushUnique(exclude ? parsed.excludeExts : parsed.exts, ext);
            } else {
                pushUnique(exclude ? parsed.excludePaths : parsed.paths, value.toLowerCase());
            }
            continue;
        }
        const bareExt = /^\.([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(token);
        if (bareExt) {
            pushUnique(exclude ? parsed.excludeExts : parsed.exts, bareExt[1]!.toLowerCase());
            continue;
        }
        const un = unquote(token);
        const value = un.value.trim().toLowerCase();
        if (!value) continue;
        if (un.quoted && /\s/.test(value)) {
            pushUnique(exclude ? parsed.excludePhrases : parsed.phrases, value);
        } else if (un.quoted) {
            // 单字引号也按精确短语处理，避免被当作模糊子序列。
            pushUnique(exclude ? parsed.excludePhrases : parsed.phrases, value);
        } else {
            pushUnique(exclude ? parsed.excludeText : parsed.text, value);
        }
    }
    return parsed;
}

export function isOmnisearchQueryEmpty(parsed: OmnisearchParsedQuery): boolean {
    return !parsed.text.length && !parsed.phrases.length
        && !parsed.exts.length && !parsed.paths.length;
}

function foldValue(value: string): string {
    try {
        return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    } catch {
        return value.toLowerCase();
    }
}

function normalizeTargetPath(path: string): string {
    return String(path || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/^data\//, "");
}

function extensionOf(path: string): string {
    const m = /\.([A-Za-z0-9]+)$/.exec(path || "");
    return m ? m[1]!.toLowerCase() : "";
}

function hasExt(exts: string[], ext: string): boolean {
    return exts.some(e => e === ext);
}

function containsAny(haystacks: string[], needle: string): boolean {
    return haystacks.some(h => h.includes(needle));
}

/**
 * 判断一个文件是否匹配 Omnisearch 查询并计算排序分（越小越靠前）。
 * `scorer` 默认使用插件既有文件名子序列模糊匹配算法，便于单测注入。
 */
export function matchOmnisearchQuery(
    parsed: OmnisearchParsedQuery,
    target: OmnisearchQueryTarget,
    scorer: (text: string, query: string) => number = fuzzyScore,
): OmnisearchMatchResult {
    const fail: OmnisearchMatchResult = {matched: false, score: Number.POSITIVE_INFINITY, alias: "", exact: false};
    const path = normalizeTargetPath(target.path);
    const name = String(target.name || "");
    const aliases = (target.aliases || []).map(a => String(a || "")).filter(Boolean);
    const ext = extensionOf(name) || extensionOf(path);
    const foldedName = foldValue(name);
    const foldedPath = foldValue(path);
    const foldedAliases = aliases.map(foldValue);
    const haystacks = [foldedName, foldedPath, ...foldedAliases];

    if (parsed.exts.length && !hasExt(parsed.exts, ext)) return fail;
    if (parsed.excludeExts.length && hasExt(parsed.excludeExts, ext)) return fail;
    if (parsed.paths.length && !parsed.paths.every(p => foldedPath.includes(foldValue(p)))) return fail;
    if (parsed.excludePaths.some(p => foldedPath.includes(foldValue(p)))) return fail;
    if (parsed.excludePhrases.some(p => containsAny(haystacks, foldValue(p)))) return fail;
    if (parsed.excludeText.some(t => containsAny(haystacks, foldValue(t)))) return fail;
    if (parsed.phrases.some(p => !containsAny(haystacks, foldValue(p)))) return fail;

    let total = 0;
    let aliasUsed = "";
    let exact = parsed.phrases.length > 0;
    for (const phrase of parsed.phrases) {
        const p = foldValue(phrase);
        if (foldedName.includes(p)) total -= 8;
        else if (foldedAliases.some(a => a.includes(p))) total -= 6;
        else total -= 3;
    }
    for (const rawTerm of parsed.text) {
        const term = foldValue(rawTerm);
        const byName = scorer(name, term);
        const byPath = scorer(path, term);
        let byAlias = -1;
        let aliasHit = "";
        for (let i = 0; i < aliases.length; i++) {
            const s = scorer(aliases[i]!, term);
            if (s >= 0 && (byAlias < 0 || s < byAlias)) {
                byAlias = s;
                aliasHit = aliases[i]!;
            }
        }
        const best = Math.min(
            byName >= 0 ? byName : Number.POSITIVE_INFINITY,
            // 仅文件夹/路径命中降权，名字命中优先；别名可胜过名字（沿用 Quick switcher 既有排序）。
            byPath >= 0 ? byPath + 1 : Number.POSITIVE_INFINITY,
            byAlias >= 0 ? byAlias : Number.POSITIVE_INFINITY,
        );
        if (!Number.isFinite(best)) return fail;
        total += best;
        if (aliasHit && byAlias === best) aliasUsed = aliasUsed || aliasHit;
        if (byName >= 0 && byName === best) exact = true;
    }
    if (parsed.text.length || parsed.phrases.length) {
        total += Math.min(4, name.length * 0.05);
    }
    return {matched: true, score: total, alias: aliasUsed, exact};
}

export function describeOmnisearchQuery(parsed: OmnisearchParsedQuery): string {
    const parts: string[] = [];
    if (parsed.phrases.length) parts.push(`短语 ${parsed.phrases.length}`);
    if (parsed.text.length) parts.push(`词 ${parsed.text.length}`);
    if (parsed.excludeText.length + parsed.excludePhrases.length) parts.push(`排除 ${parsed.excludeText.length + parsed.excludePhrases.length}`);
    if (parsed.exts.length) parts.push(`ext:${parsed.exts.join(",")}`);
    if (parsed.excludeExts.length) parts.push(`-ext:${parsed.excludeExts.join(",")}`);
    if (parsed.paths.length) parts.push(`path:${parsed.paths.join(",")}`);
    if (parsed.excludePaths.length) parts.push(`-path:${parsed.excludePaths.join(",")}`);
    return parts.join(" · ");
}