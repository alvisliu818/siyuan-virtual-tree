// 同步白/黑名单路径模式过滤（按功能参考 easy-sync sync/path-pattern-filter.ts）。
//
// 规则每行一条：
//   - 普通路径前缀：Notes、Notes/Sub（大小写不敏感，目录前缀匹配 Notes 与 Notes/...）
//   - 正则：/\.tmp$/、/^secret\//i（/主体/标志，标志仅 dgimsuvy）
//   - 兼容旧版裸正则：含正则元字符（\ ^ $ * + ? ( ) [ ] { } |）的行按正则解释
//
// 运行时忽略无效规则；设置对话框保存前用 validateSyncRuleText 校验并提示。
export type SyncPathPattern =
    | {kind: "plain"; raw: string; normalized: string; normalizedLower: string}
    | {kind: "regex"; raw: string; source: string; flags: string; regex: RegExp};

export interface SyncPathPatternError {
    raw: string;
    reason: string;
}

export type SyncPathPatternParse =
    | {ok: true; pattern: SyncPathPattern}
    | {ok: false; reason: string};

const VALID_FLAGS_RE = /^[dgimsuvy]*$/;
const LEGACY_REGEX_META_RE = /[\\^$*+?()[\]{}|]/;

export function normalizeSyncMatchPath(raw: string): string {
    return String(raw || "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/\/+/g, "/")
        .replace(/^\/+|\/+$/g, "");
}

function normalizePlainPath(raw: string): {ok: true; normalized: string} | {ok: false; reason: string} {
    const normalized = normalizeSyncMatchPath(raw);
    if (!normalized) return {ok: false, reason: "路径不能为空"};
    const segments = normalized.split("/");
    if (segments.some(s => s === "." || s === "..")) {
        return {ok: false, reason: "路径不能包含 . 或 .. 段"};
    }
    return {ok: true, normalized};
}

/** 解析单条模式；非法时返回 reason（用于设置校验与运行时跳过） */
export function parseSyncPathPattern(input: string): SyncPathPatternParse {
    const raw = String(input || "").trim();
    if (!raw) return {ok: false, reason: "规则为空"};
    if (raw.startsWith("/")) {
        const last = raw.lastIndexOf("/");
        if (last > 0) {
            const source = raw.slice(1, last);
            const flags = raw.slice(last + 1);
            if (!source) return {ok: false, reason: "正则主体不能为空"};
            if (!VALID_FLAGS_RE.test(flags)) return {ok: false, reason: `无效正则标志：${flags}`};
            try {
                const regex = new RegExp(source, flags);
                return {ok: true, pattern: {kind: "regex", raw, source, flags, regex}};
            } catch (e) {
                return {ok: false, reason: `正则无效：${(e as Error)?.message || e}`};
            }
        }
        // 以 / 开头但没有闭合 /：按普通路径处理
    }
    if (LEGACY_REGEX_META_RE.test(raw)) {
        try {
            const regex = new RegExp(raw);
            return {ok: true, pattern: {kind: "regex", raw, source: raw, flags: "", regex}};
        } catch (e) {
            return {ok: false, reason: `正则无效：${(e as Error)?.message || e}`};
        }
    }
    const plain = normalizePlainPath(raw);
    if (!plain.ok) return plain;
    return {
        ok: true,
        pattern: {
            kind: "plain",
            raw,
            normalized: plain.normalized,
            normalizedLower: plain.normalized.toLowerCase(),
        },
    };
}

export function syncRuleLines(text: string): string[] {
    return String(text || "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
}

/** 解析规则文本为模式列表（非法行忽略；运行时用） */
export function compileSyncPathPatterns(text: string): SyncPathPattern[] {
    const out: SyncPathPattern[] = [];
    for (const line of syncRuleLines(text)) {
        const parsed = parseSyncPathPattern(line);
        if (parsed.ok) out.push(parsed.pattern);
    }
    return out;
}

/** 仅规范化规则文本：去空行、trim、大小写不敏感去重（保留首次出现的写法） */
export function normalizeSyncPathPatterns(patterns: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const p of patterns || []) {
        const raw = String(p || "").trim();
        if (!raw) continue;
        const key = raw.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(raw);
    }
    return out;
}

export function validateSyncPathPatterns(patterns: string[]): {normalized: string[]; invalid: SyncPathPatternError[]} {
    const valid: string[] = [];
    const invalid: SyncPathPatternError[] = [];
    for (const p of patterns || []) {
        const raw = String(p || "").trim();
        if (!raw) continue;
        const parsed = parseSyncPathPattern(raw);
        if (parsed.ok) valid.push(raw);
        else invalid.push({raw, reason: parsed.reason});
    }
    return {normalized: normalizeSyncPathPatterns(valid), invalid};
}

/** 设置对话框校验一整段规则文本 */
export function validateSyncRuleText(text: string): {normalized: string[]; invalid: SyncPathPatternError[]} {
    return validateSyncPathPatterns(syncRuleLines(text));
}

function normalizeCandidate(relPath: string): string {
    return normalizeSyncMatchPath(relPath);
}

export function matchesSyncPathPattern(pattern: SyncPathPattern, relPath: string): boolean {
    const norm = normalizeCandidate(relPath);
    if (!norm) return false;
    if (pattern.kind === "plain") {
        const s = norm.toLowerCase();
        return s === pattern.normalizedLower || s.startsWith(`${pattern.normalizedLower}/`);
    }
    pattern.regex.lastIndex = 0;
    return pattern.regex.test(norm);
}

export function isSyncPathExcludedByPatterns(relPath: string, patterns: SyncPathPattern[]): boolean {
    return (patterns || []).some(p => matchesSyncPathPattern(p, relPath));
}

/** 白名单为空 = 全部包含；否则至少命中一条 */
export function isSyncPathIncludedByWhitelist(relPath: string, patterns: SyncPathPattern[]): boolean {
    if (!patterns?.length) return true;
    return patterns.some(p => matchesSyncPathPattern(p, relPath));
}

/**
 * 目录剪枝：白名单下目录是否还可能有匹配文件。
 * 普通路径：目录等于/位于白名单前缀下/是白名单路径的祖先；正则：可能匹配任意深层（保守保留）。
 */
export function isSyncFolderKeptByWhitelist(folderPath: string, patterns: SyncPathPattern[]): boolean {
    if (!patterns?.length) return true;
    const folder = normalizeCandidate(folderPath);
    const folderLower = folder.toLowerCase();
    for (const p of patterns) {
        if (p.kind === "regex") return true;
        const w = p.normalizedLower;
        if (folderLower === w) return true;
        if (w.startsWith(`${folderLower}/`)) return true;
        if (folderLower.startsWith(`${w}/`)) return true;
    }
    return false;
}

/** 目录是否命中排除规则：除普通匹配外，额外保留目录尾部 "/" 供 (^|/)目录/ 这类规则判断。 */
export function isSyncFolderExcludedByPatterns(folderPath: string, patterns: SyncPathPattern[]): boolean {
    const norm = normalizeCandidate(folderPath);
    if (!norm) return false;
    const withSlash = `${norm}/`;
    return (patterns || []).some(p => {
        if (matchesSyncPathPattern(p, norm)) return true;
        if (p.kind !== "regex") return false;
        p.regex.lastIndex = 0;
        return p.regex.test(withSlash);
    });
}