// Markdown 链接格式转换(better-markdown-links 的核心文件级能力)
//
// 只改链接目标/写法,不动正文;代码块、行内代码按原样保留。
// 支持:wikilink → Markdown、Markdown → wikilink、路径改写、加尖括号、
// 嵌入降级、别名解析、缺失笔记预创建、严格解析、GitHub 标题锚点、
// file:// 链接规范化与 frontmatter Wikilink 转换。
import {basename, dirname} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";
import {readTextFile} from "../api/file";

export type LinkConvertMode = "toMarkdown" | "toMarkdownGithub" | "toWiki" | "toRelative" | "toAbsolute" | "toShortest" | "toAngleBrackets" | "demoteEmbeds";

export interface LinkConvertResult {
    content: string;
    changes: number;
    /** 开启 createMissingNotes 时计划新建的缺失笔记路径（由调用方落盘）。 */
    missingNotes?: string[];
}

export interface LinkConvertOptions {
    /** 目标路径命中即跳过转换：/正则/ 或路径片段 */
    excludeTargets?: string[];
    /** 相对路径前加 ./（如 [x](./a.md)） */
    leadingDot?: boolean;
    /** 只处理源笔记路径命中这些模式的笔记（空 = 全部处理），对应 better-markdown-links 的 includePaths */
    includePaths?: string[];
    /** 跳过源笔记路径命中这些模式的笔记，对应 better-markdown-links 的 excludePaths */
    excludePaths?: string[];
    /** 嵌入转 Markdown 时默认显示名是否保留附件扩展名（如 ![a.png](…)） */
    embedAliasWithExtension?: boolean;
    /** 嵌入的显式空别名（![[note|]]）是否保留为空（true → ![](…)） */
    allowEmptyEmbedAlias?: boolean;
    /** 嵌入降级为普通链接时是否在下方追加一行文件名 */
    appendFileNameWhenDemotingEmbeds?: boolean;
    /** Markdown 目标含空格时改用尖括号写法（对应 shouldUseAngleBrackets） */
    useAngleBrackets?: boolean;
    /** 规范化 file:// 链接（反斜杠转 /、补齐 file:///） */
    normalizeFileLinks?: boolean;
    /** 把 Markdown 标题锚点改写成 GitHub slug（对所有转换生效） */
    useGitHubHeadingAnchors?: boolean;
    /** frontmatter 中只把 Wikilink 转成 Markdown（不影响其它属性链接） */
    frontmatterWikilinkToMarkdown?: boolean;
    /** 未解析 Wikilink 按各笔记 aliases 做唯一别名匹配 */
    resolveViaAliases?: boolean;
    /** 仍未解析的 Wikilink 在源笔记目录下预创建缺失笔记 */
    createMissingNotes?: boolean;
    /** 严格解析：只按源目录相对路径或库根精确路径解析，不全局同名兜底 */
    strictResolution?: boolean;
    /** 绝对路径保留前导 /（默认 true；false 时输出 data/…） */
    leadingSlashAbsolute?: boolean;
}

export function parseExcludeTargets(text: string | undefined | null): string[] {
    return String(text || "")
        .split(/\r?\n|,/)
        .map(s => s.trim())
        .filter(Boolean);
}

function globSource(pattern: string): string {
    let src = "";
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === "*") {
            if (pattern[i + 1] === "*") {
                if (pattern[i + 2] === "/") {
                    src += "(?:.*/)?";
                    i += 2;
                } else {
                    src += ".*";
                    i++;
                }
            } else {
                src += "[^/]*";
            }
        } else if (c === "?") {
            src += "[^/]";
        } else {
            src += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        }
    }
    return src;
}

/** 源/目标路径匹配：支持路径片段、glob（* / ** / ?、结尾 / 表示目录）与 /正则/flags。 */
export function pathMatchesPattern(path: string, rawPattern: string): boolean {
    const raw = String(rawPattern || "").trim();
    if (!raw) return false;
    const rel = String(path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const vaultRel = rel.replace(/^data\//i, "");
    const full = "/" + rel;
    const regexEntry = /^\/(.+)\/([a-z]*)$/i.exec(raw);
    if (regexEntry) {
        const body = regexEntry[1];
        if (/[\\^$.*+?()[\]{}|]/.test(body)) {
            try {
                const re = new RegExp(body, regexEntry[2] || "i");
                return re.test(rel) || re.test(full) || re.test(vaultRel) || re.test("/" + vaultRel);
            } catch {
                // 非法正则按普通路径处理
            }
        }
    }
    const dirOnly = /\/$/.test(raw);
    let pat = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
    if (!pat) return false;
    if (/[*?]/.test(pat)) {
        const src = globSource(pat);
        const variants = Array.from(new Set([rel.toLowerCase(), vaultRel.toLowerCase()]));
        try {
            if (dirOnly) {
                const re = pat.includes("/")
                    ? new RegExp(`^${src}(/|$)`, "i")
                    : new RegExp(`(^|/)${src}(/|$)`, "i");
                return variants.some(v => re.test(v));
            }
            if (pat.includes("/")) {
                const re = new RegExp(`^${src}$`, "i");
                return variants.some(v => re.test(v));
            }
            const re = new RegExp(`^${src}$`, "i");
            return variants.some(v => re.test(basename(v)));
        } catch {
            return false;
        }
    }
    const candidates = Array.from(new Set([rel.toLowerCase(), vaultRel.toLowerCase(), full.toLowerCase(), ("/" + vaultRel).toLowerCase()]));
    return candidates.some(v => {
        if (v === pat) return true;
        if (v.startsWith(pat + "/")) return true;
        if (v.includes("/" + pat + "/")) return true;
        if (v.endsWith("/" + pat)) return true;
        return basename(v) === pat && !pat.includes("/");
    });
}

/** 当前源笔记是否被 includePaths / excludePaths 过滤掉。 */
export function isSourcePathIgnored(path: string, includePaths?: string[], excludePaths?: string[]): boolean {
    const inc = (includePaths || []).map(s => s.trim()).filter(Boolean);
    if (inc.length && !inc.some(pat => pathMatchesPattern(path, pat))) return true;
    const exc = (excludePaths || []).map(s => s.trim()).filter(Boolean);
    return exc.some(pat => pathMatchesPattern(path, pat));
}

function targetExcluded(path: string | null, href: string, opts?: LinkConvertOptions): boolean {
    const patterns = opts?.excludeTargets || [];
    if (!patterns.length) return false;
    const decoded = String(path || href || "").replace(/\\/g, "/").replace(/%20/gi, " ").replace(/^\/+/, "");
    const full = "/" + decoded;
    for (const raw of patterns) {
        const pat = raw.trim();
        if (!pat) continue;
        if (pat.length >= 2 && pat.startsWith("/") && pat.endsWith("/")) {
            try {
                if (new RegExp(pat.slice(1, -1), "i").test(path || full) || new RegExp(pat.slice(1, -1), "i").test(full)) return true;
            } catch {
                // 非法正则当作普通路径片段
            }
        } else {
            const needle = pat.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
            if (decoded.toLowerCase().includes(needle) || full.toLowerCase().includes(needle)) return true;
        }
    }
    return false;
}

function leadingDotUrl(url: string, opts?: LinkConvertOptions): string {
    if (!opts?.leadingDot) return url;
    if (/^\.\.?\//.test(url) || url.startsWith("#") || EXTERNAL_RE.test(url)) return url;
    return `./${url}`;
}

export interface RefIndex {
    byKey: Map<string, string[]>;
    /** 笔记 frontmatter aliases → 路径（显式开启 resolveViaAliases 时按需构建） */
    aliases?: Map<string, string[]>;
}

const EXTERNAL_RE = /^(https?:|mailto:|tel:|data:|#|\/\/)/i;
const WIKI_RE = /!?\[\[([^\]]+)\]\]/g;
// Markdown 链接目标支持普通写法（含未编码空格）、尖括号写法 `[文字](<path with space.md>)` 与可选 title
const MD_RE = /!?\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\n]+?))(\s+"[^"]*")?\)/g;

interface MdLinkParts {
    bang: string;
    text: string;
    href: string;
    title: string;
    angle: boolean;
}

function parseMdLink(raw: string): MdLinkParts | null {
    const m = /^(!?)\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\n]+?))(?:\s+("[^"]*"))?\)$/.exec(raw);
    if (!m) return null;
    const angle = m[3] !== undefined;
    return {
        bang: m[1] || "",
        text: m[2] || "",
        href: angle ? m[3].trim() : (m[4] || "").trim(),
        title: m[5] ? " " + m[5] : "",
        angle,
    };
}

function addKey(map: Map<string, string[]>, key: string, path: string) {
    if (!key) return;
    const k = key.toLowerCase();
    const list = map.get(k);
    if (list) {
        if (!list.includes(path)) list.push(path);
    } else {
        map.set(k, [path]);
    }
}

/** 扫一遍库内文件,建「名字/路径 → 实际路径」索引,用于把链接解析到目标。 */
export async function buildRefIndex(maxFiles = 20000): Promise<RefIndex> {
    const roots = ["/data", ...collectScanRoots()];
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    const seenRoots = new Set<string>();
    for (const root of roots) {
        const key = normPath(root).replace(/\/+$/, "");
        if (!key || seenRoots.has(key)) continue;
        seenRoots.add(key);
        await walkFiles(root, files, {maxFiles, maxDirs: 12000});
        if (files.length >= maxFiles) break;
    }
    const seen = new Set<string>();
    const byKey = new Map<string, string[]>();
    for (const f of files) {
        // 保留真实大小写：Windows 不敏感但索引展示/相对链接/新建笔记路径都要用原名
        const p = f.path.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!p) continue;
        if (seen.has(p.toLowerCase())) continue;
        seen.add(p.toLowerCase());
        const name = basename(f.name);
        const stem = name.replace(/\.[^.]+$/, "");
        const rel = p.replace(/^\/data\//, "");
        addKey(byKey, name, p);
        addKey(byKey, stem, p);
        addKey(byKey, p, p);
        addKey(byKey, p.replace(/^\/+/, ""), p);
        addKey(byKey, p.replace(/\.[^.]+$/, ""), p);
        addKey(byKey, p.replace(/^\/+/, "").replace(/\.[^.]+$/, ""), p);
        addKey(byKey, rel, p);
        addKey(byKey, rel.replace(/\.[^.]+$/, ""), p);
    }
    return {byKey};
}

function normalizeAliasKey(raw: string): string {
    return String(raw || "")
        .trim()
        .replace(/\.md$/i, "")
        .replace(/^["']|["']$/g, "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
}

function unquoteYamlScalar(raw: string): string {
    let s = String(raw || "").trim();
    if (!s) return "";
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
        const q = s[0];
        s = s.slice(1, -1);
        if (q === '"') s = s.replace(/\\(["\\])/g, "$1");
        else s = s.replace(/''/g, "'");
    }
    return s.trim();
}

function splitYamlFlowList(raw: string): string[] {
    const body = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < body.length; i++) {
        const ch = body[i];
        if (quote) {
            cur += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === ",") {
            if (cur.trim()) out.push(unquoteYamlScalar(cur));
            cur = "";
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(unquoteYamlScalar(cur));
    return out.filter(Boolean);
}

/** 从笔记开头 frontmatter 提取 aliases / alias（支持标量、行内数组、块列表）。 */
export function extractFrontmatterAliases(text: string): string[] {
    const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    if (lines.length < 2 || lines[0].trim() !== "---") return [];
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
            end = i;
            break;
        }
    }
    if (end < 0) return [];
    const out: string[] = [];
    for (let i = 1; i < end; i++) {
        const m = /^\s*aliases?\s*:\s*(.*)$/i.exec(lines[i]);
        if (!m) continue;
        const val = m[1].trim().replace(/\s+#.*$/, "").trim();
        if (val.startsWith("[")) {
            out.push(...splitYamlFlowList(val));
            continue;
        }
        if (val && !/^[|>]/.test(val)) {
            out.push(unquoteYamlScalar(val));
            continue;
        }
        for (let j = i + 1; j < end; j++) {
            const bm = /^\s+-\s*(.*)$/.exec(lines[j]);
            if (bm) {
                const s = unquoteYamlScalar(bm[1].replace(/\s+#.*$/, ""));
                if (s) out.push(s);
                continue;
            }
            if (lines[j].trim() === "") continue;
            break;
        }
    }
    return Array.from(new Set(out.map(s => s.trim()).filter(Boolean)));
}

/** 读取库内 Markdown 的 frontmatter aliases，构建别名索引（每个索引只构建一次）。 */
export async function populateAliasIndex(index: RefIndex): Promise<void> {
    if (index.aliases) return;
    const paths = new Set<string>();
    for (const list of index.byKey.values()) {
        for (const p of list) {
            if (/\.md$/i.test(p)) paths.add(p);
        }
    }
    const aliases = new Map<string, string[]>();
    const list = [...paths];
    let cursor = 0;
    const workers = Array.from({length: Math.min(8, list.length)}, async () => {
        for (;;) {
            const i = cursor++;
            if (i >= list.length) return;
            const notePath = list[i];
            // 对应参考插件：别名查找同时覆盖 basename（忽略大小写/空白差异）
            addKey(aliases, normalizeAliasKey(basename(notePath).replace(/\.md$/i, "")), notePath);
            addKey(aliases, normalizeAliasKey(basename(notePath)), notePath);
            let text = "";
            try {
                text = await readTextFile(notePath);
            } catch {
                continue;
            }
            for (const alias of extractFrontmatterAliases(text)) {
                addKey(aliases, normalizeAliasKey(alias), notePath);
            }
        }
    });
    await Promise.all(workers);
    index.aliases = aliases;
}

function resolveFromSource(sourcePath: string, target: string): string {
    const parts = dirname(sourcePath).replace(/\\/g, "/").split("/").filter(Boolean);
    for (const seg of target.replace(/\\/g, "/").split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return "/" + parts.join("/");
}

function normalizeLinkTarget(raw: string): string {
    return String(raw || "")
        .replace(/\\/g, "/")
        .replace(/%20/gi, " ")
        .trim();
}

function decodeHeadingText(raw: string): string {
    const s = String(raw || "");
    try {
        return decodeURIComponent(s);
    } catch {
        return s.replace(/%20/gi, " ");
    }
}

function probePath(index: RefIndex, candidate: string): string | null {
    const base = normPath(candidate);
    if (!base) return null;
    const tries = new Set<string>([base, base.replace(/\.md$/i, ""), /\.md$/i.test(base) ? base : `${base}.md`]);
    for (const key of tries) {
        const hits = index.byKey.get(key.toLowerCase());
        if (hits?.length) return hits[0];
    }
    return null;
}

interface TargetResolution {
    path: string | null;
    ambiguous: boolean;
    planned?: boolean;
}

function lookupTarget(index: RefIndex, target: string, sourcePath: string, opts?: LinkConvertOptions): TargetResolution {
    const clean = normalizeLinkTarget(target);
    if (!clean) return {path: null, ambiguous: false};
    if (opts?.strictResolution) {
        if (clean.startsWith("/")) {
            const noLead = clean.replace(/^\/+/, "");
            const candidates = clean.startsWith("/data/") ? [clean] : [`/data/${noLead}`, `/${noLead}`];
            for (const cand of candidates) {
                const hit = probePath(index, cand);
                if (hit) return {path: hit, ambiguous: false};
            }
        } else {
            const rel = resolveFromSource(sourcePath, clean);
            let hit = probePath(index, rel);
            if (hit) return {path: hit, ambiguous: false};
            if (!clean.startsWith("..")) {
                const root = `/data/${clean.replace(/^\.\//, "")}`;
                hit = probePath(index, root);
                if (hit) return {path: hit, ambiguous: false};
            }
        }
    } else {
        const lookupClean = clean.replace(/^\.\//, "");
        const candidates = index.byKey.get(lookupClean.toLowerCase());
        if (candidates?.length) {
            if (candidates.length === 1) return {path: candidates[0], ambiguous: false};
            // 同名笔记优先同目录
            const sameDir = candidates.find(p => dirname(p).toLowerCase() === dirname(sourcePath).toLowerCase());
            return {path: sameDir ?? candidates[0], ambiguous: false};
        }
        // 相对来源目录解析（含 ../ 回溯）后重试
        const resolved = resolveFromSource(sourcePath, lookupClean);
        const keys = [resolved, resolved.replace(/^\//, "")];
        for (const key of keys) {
            const list = index.byKey.get(key.toLowerCase());
            if (list?.length) return {path: list[0], ambiguous: false};
        }
    }
    if (opts?.resolveViaAliases && index.aliases) {
        const hits = index.aliases.get(normalizeAliasKey(clean.split("#")[0])) || [];
        if (hits.length === 1) return {path: hits[0], ambiguous: false};
        if (hits.length > 1) return {path: null, ambiguous: true};
    }
    return {path: null, ambiguous: false};
}

function plannedMissingPath(sourcePath: string, target: string): string | null {
    const clean = normalizeLinkTarget(target);
    if (!clean) return null;
    const safeSegs = clean.split("/").map(seg => {
        if (seg === "." || seg === "..") return seg;
        return seg.replace(/[<>:"|?*]/g, "-").replace(/[. ]+$/, "");
    }).filter(Boolean);
    if (!safeSegs.length) return null;
    let resolved = resolveFromSource(sourcePath, safeSegs.join("/"));
    if (!/^\/data\//i.test(resolved)) return null;
    resolved = resolved.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
    const last = basename(resolved);
    if (/\.[^.]+$/.test(last)) {
        if (!/\.md$/i.test(last)) return null;
    } else {
        resolved += ".md";
    }
    return resolved;
}

function resolveWikiTarget(
    index: RefIndex,
    target: string,
    sourcePath: string,
    opts: LinkConvertOptions | undefined,
    missingNotes: Set<string> | undefined,
): TargetResolution {
    const res = lookupTarget(index, target, sourcePath, opts);
    if (res.path || res.ambiguous) return res;
    if (opts?.createMissingNotes) {
        const planned = plannedMissingPath(sourcePath, target);
        if (planned && !targetExcluded(planned, target, opts)) {
            missingNotes?.add(planned);
            return {path: planned, ambiguous: false, planned: true};
        }
    }
    return res;
}

function relativeUrl(fromFile: string, toFile: string): string {
    const from = dirname(fromFile).replace(/\\/g, "/").split("/").filter(Boolean);
    const to = toFile.replace(/\\/g, "/").split("/").filter(Boolean);
    let i = 0;
    while (i < from.length && i < to.length && from[i].toLowerCase() === to[i].toLowerCase()) i++;
    const up = new Array(from.length - i).fill("..");
    const rest = to.slice(i);
    const url = [...up, ...rest].join("/") || basename(toFile);
    return url.replace(/ /g, "%20");
}

function wikiTarget(path: string): string {
    const rel = path.replace(/^\/data\//, "");
    return rel.replace(/\.md$/i, "");
}

function splitWiki(raw: string): {target: string; heading: string; alias: string; hasAlias: boolean} {
    let target = raw;
    let heading = "";
    let alias = "";
    let hasAlias = false;
    const pipe = target.indexOf("|");
    if (pipe >= 0) {
        hasAlias = true;
        alias = target.slice(pipe + 1);
        target = target.slice(0, pipe);
    }
    const hash = target.indexOf("#");
    if (hash >= 0) {
        heading = target.slice(hash + 1);
        target = target.slice(0, hash);
    }
    return {target: target.trim(), heading, alias, hasAlias};
}

/** GitHub 风格标题锚点：小写、去标点、空白转连字符（保留中文等 Unicode 字母数字）。 */
export function githubHeadingSlug(heading: string): string {
    return String(heading || "").trim().toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/\s+/g, "-");
}

function formatMdDestination(url: string, angle: boolean, opts?: LinkConvertOptions): string {
    const decoded = url.replace(/%20/gi, " ");
    if (angle) return `<${decoded}>`;
    if (opts?.useAngleBrackets && /\s/.test(decoded)) return `<${decoded}>`;
    return url.replace(/ /g, "%20");
}

function normalizeFileHref(raw: string): string {
    let href = String(raw || "").replace(/\\/g, "/").replace(/%20/gi, " ");
    if (!/^file:/i.test(href)) return href;
    const drive = /^file:\/*([A-Za-z]:.*)$/i.exec(href);
    if (drive) {
        const rest = drive[1].replace(/\/{2,}/g, "/");
        return `file:///${rest}`;
    }
    if (/^file:\/\/\/+/i.test(href)) {
        const rest = href.replace(/^file:\/*/i, "").replace(/^localhost\//i, "");
        return `file:///${rest.replace(/\/{2,}/g, "/").replace(/^\/+/, "")}`;
    }
    // file://server/share 这类 UNC 保留主机名，不做本地路径重写
    return href;
}

function fromWiki(
    raw: string,
    sourcePath: string,
    index: RefIndex,
    githubAnchors: boolean,
    opts: LinkConvertOptions | undefined,
    missingNotes: Set<string> | undefined,
): string | null {
    const m = /^(!?)\[\[([\s\S]*)\]\]$/.exec(raw);
    if (!m) return null;
    const bang = m[1];
    const {target, heading, alias, hasAlias} = splitWiki(m[2]);
    if (!target) {
        if (!heading) return null;
        const anchor = githubAnchors ? githubHeadingSlug(decodeHeadingText(heading)) || heading : heading;
        const text = alias || (bang === "!" && hasAlias && opts?.allowEmptyEmbedAlias !== false ? "" : heading);
        return `${bang}[${text}](#${anchor})`;
    }
    const res = resolveWikiTarget(index, target, sourcePath, opts, missingNotes);
    const path = res.path;
    if (!path || targetExcluded(path, target, opts)) return null;
    const anchor = heading ? (githubAnchors ? githubHeadingSlug(decodeHeadingText(heading)) || heading : heading) : "";
    const url = leadingDotUrl(relativeUrl(sourcePath, path), opts) + (anchor ? `#${anchor}` : "");
    const isEmbed = bang === "!";
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const defaultText = isEmbed && opts?.embedAliasWithExtension && !/\.md$/i.test(path) ? basename(path) : stem;
    const text = alias || (isEmbed && hasAlias && opts?.allowEmptyEmbedAlias !== false ? "" : defaultText);
    return `${bang}[${text}](${formatMdDestination(url, false, opts)})`;
}

/** 把已有 Markdown 链接里的标题锚点改写成 GitHub slug；不是链接或没有标题锚点时返回 null。 */
function toGithubAnchorMarkdown(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    const selfAnchor = href.startsWith("#");
    if (!selfAnchor && EXTERNAL_RE.test(href)) return null;
    const hash = href.indexOf("#");
    if (hash < 0) return null;
    const base = href.slice(0, hash);
    const heading = decodeHeadingText(href.slice(hash + 1));
    if (!heading || heading.startsWith("^")) return null;
    const slug = githubHeadingSlug(heading);
    if (slug && base && targetExcluded(lookupTarget(index, base, sourcePath, opts).path, base, opts)) return null;
    if (!slug || slug === heading) return null;
    const url = `${base}#${slug}`;
    return `${bang}[${text}](${formatMdDestination(url, angle, opts)}${title || ""})`;
}

function toWiki(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [rawTarget, hash] = href.replace(/%20/gi, " ").split("#");
    const target = rawTarget.replace(/\\/g, "/");
    if (!target) return null;
    let path = lookupTarget(index, target, sourcePath, opts).path;
    if (!path) {
        const abs = normPath(`${dirname(sourcePath)}/${target}`);
        path = index.byKey.get(abs.toLowerCase())?.[0] ?? null;
    }
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    let wikilink = wikiTarget(path) + (hash ? `#${hash}` : "");
    if (opts?.leadingSlashAbsolute === false) wikilink = wikilink.replace(/^\/+/, "");
    const defaultText = basename(path).replace(/\.[^.]+$/, "");
    const alias = text && text !== defaultText ? `|${text}` : "";
    return `${bang}[[${wikilink}${alias}]]`;
}

function styleWikiHref(
    path: string,
    sourcePath: string,
    index: RefIndex,
    style: "relative" | "absolute" | "shortest",
    opts?: LinkConvertOptions,
): string {
    if (style === "relative") {
        let url = leadingDotUrl(relativeUrl(sourcePath, path), opts).replace(/%20/gi, " ");
        url = url.replace(/\.md$/i, "");
        return url;
    }
    if (style === "absolute") {
        let url = path.replace(/\.md$/i, "");
        if (opts?.leadingSlashAbsolute === false) url = url.replace(/^\/+/, "");
        return url;
    }
    const name = basename(path);
    const sameName = (index.byKey.get(name.toLowerCase()) || [])
        .filter(p => basename(p).toLowerCase() === name.toLowerCase());
    if (sameName.length === 1) return name.replace(/\.md$/i, "");
    let url = leadingDotUrl(relativeUrl(sourcePath, path), opts).replace(/%20/gi, " ");
    return url.replace(/\.md$/i, "");
}

/** 只改写 Wikilink 的路径风格（相对 / 绝对 / 最短），保留 [[...]] 语法与 #标题 |别名。 */
function restyleWiki(
    raw: string,
    sourcePath: string,
    index: RefIndex,
    style: "relative" | "absolute" | "shortest",
    opts: LinkConvertOptions | undefined,
    missingNotes: Set<string> | undefined,
): string | null {
    const m = /^(!?)\[\[([\s\S]*)\]\]$/.exec(raw);
    if (!m) return null;
    const bang = m[1];
    const {target, heading, alias, hasAlias} = splitWiki(m[2]);
    if (!target) return null;
    const res = resolveWikiTarget(index, target, sourcePath, opts, missingNotes);
    const path = res.path;
    if (!path || targetExcluded(path, target, opts)) return null;
    const nextTarget = styleWikiHref(path, sourcePath, index, style, opts);
    if (!nextTarget) return null;
    const suffix = (heading ? `#${heading}` : "") + (hasAlias ? `|${alias}` : "");
    const next = `${bang}[[${nextTarget}${suffix}]]`;
    return next === raw ? null : next;
}

function toRelative(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookupTarget(index, target, sourcePath, opts).path;
    if (!path || targetExcluded(path, target, opts)) return null;
    const url = leadingDotUrl(relativeUrl(sourcePath, path), opts) + (hash ? `#${hash}` : "");
    return `${bang}[${text}](${formatMdDestination(url, angle, opts)}${title || ""})`;
}

/** Markdown 链接改为内核绝对路径 `/data/...`（对应 better-markdown-links 的 AbsolutePathInVault 风格）。 */
function toAbsolute(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookupTarget(index, target, sourcePath, opts).path;
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    let base = path;
    if (opts?.leadingSlashAbsolute === false) base = base.replace(/^\/+/, "");
    const url = base + (hash ? `#${hash}` : "");
    return `${bang}[${text}](${formatMdDestination(url, angle, opts)}${title || ""})`;
}

/** Markdown 链接改为最短写法：全库同名唯一时只写文件名，否则退回相对路径。 */
function toShortest(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookupTarget(index, target, sourcePath, opts).path;
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    const name = basename(path);
    const sameName = (index.byKey.get(name.toLowerCase()) || [])
        .filter(p => basename(p).toLowerCase() === name.toLowerCase());
    const targetUrl = sameName.length === 1 ? name : leadingDotUrl(relativeUrl(sourcePath, path), opts);
    const url = targetUrl + (hash ? `#${hash}` : "");
    return `${bang}[${text}](${formatMdDestination(url, angle, opts)}${title || ""})`;
}

/** Markdown 链接目标含空格/`%20` 时改写为尖括号写法 `[文字](<路径 含空格.md>)`。 */
function toAngleBrackets(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts || parts.angle) return null;
    const {bang, text, href, title} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const decoded = href.replace(/%20/gi, " ");
    const [target, hash] = decoded.split("#");
    const path = lookupTarget(index, target, sourcePath, opts).path;
    if (path && targetExcluded(path, target, opts)) return null;
    let base: string;
    if (path) {
        const rel = leadingDotUrl(relativeUrl(sourcePath, path), opts).replace(/%20/gi, " ");
        base = rel.split("#")[0];
    } else {
        if (!/\s/.test(target)) return null;
        base = target;
    }
    if (!/\s/.test(base)) return null;
    const suffix = hash ? `#${hash}` : "";
    return `${bang}[${text}](<${base}${suffix}>${title || ""})`;
}

/** 嵌入降级为普通链接：`![[note]]` → `[[note]]`，`![alt](url)` → `[alt](url)`。 */
function demoteEmbed(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const wiki = /^!\[\[([\s\S]*)\]\]$/.exec(raw);
    const md = parseMdLink(raw);
    let target = "";
    let path: string | null = null;
    if (wiki) {
        target = splitWiki(wiki[1]).target;
        if (target) path = lookupTarget(index, target, sourcePath, opts).path;
    } else if (md) {
        target = md.href;
        if (target && !EXTERNAL_RE.test(target)) path = lookupTarget(index, target, sourcePath, opts).path;
    }
    if (!raw.startsWith("!")) return null;
    if (opts?.excludeTargets?.length && targetExcluded(path, target, opts)) return null;
    if (path && targetExcluded(path, path, opts)) return null;
    const link = raw.slice(1);
    if (!opts?.appendFileNameWhenDemotingEmbeds) return link;
    const name = path ? basename(path) : basename(target.split("#")[0].replace(/\\/g, "/"));
    if (!name) return link;
    return `${link}\n  - ${name}`;
}

function replaceInline(
    line: string,
    mode: LinkConvertMode,
    sourcePath: string,
    index: RefIndex,
    onCount: () => void,
    opts: LinkConvertOptions | undefined,
    missingNotes: Set<string>,
): string {
    const headingLine = mode === "demoteEmbeds" && /^\s{0,3}#{1,6}(\s|$)/.test(line);
    const replacer = (...args: unknown[]): string => {
        const match = String(args[0]);
        // replace 回调最后两个参数固定是 offset 与整串
        const offset = Number(args[args.length - 2]);
        // 跳过行内代码中的链接(反引号奇偶)
        const before = line.slice(0, offset).replace(/\\`/g, "");
        const ticks = (before.match(/`/g) || []).length;
        if (ticks % 2 === 1) return match;
        // 标题行里的嵌入是标题文字的一部分，降级会改变标题并让指向该标题的链接失效
        if (headingLine && match.startsWith("!")) return match;
        let next: string | null = null;
        const md = parseMdLink(match);
        if (md && opts?.normalizeFileLinks && /^file:\/\//i.test(md.href)) {
            const norm = normalizeFileHref(md.href);
            next = `${md.bang}[${md.text}](${formatMdDestination(norm, md.angle, opts)}${md.title})`;
        }
        if (next === null) {
            if (mode === "toMarkdown") next = fromWiki(match, sourcePath, index, opts?.useGitHubHeadingAnchors === true, opts, missingNotes);
            else if (mode === "toMarkdownGithub") {
                next = fromWiki(match, sourcePath, index, true, opts, missingNotes) || toGithubAnchorMarkdown(match, sourcePath, index, opts);
            } else if (mode === "toWiki") next = toWiki(match, sourcePath, index, opts);
            else if (mode === "toRelative") {
                next = match.startsWith("![[") || match.startsWith("[[")
                    ? restyleWiki(match, sourcePath, index, "relative", opts, missingNotes)
                    : toRelative(match, sourcePath, index, opts);
            } else if (mode === "toAbsolute") {
                next = match.startsWith("![[") || match.startsWith("[[")
                    ? restyleWiki(match, sourcePath, index, "absolute", opts, missingNotes)
                    : toAbsolute(match, sourcePath, index, opts);
            } else if (mode === "toShortest") {
                next = match.startsWith("![[") || match.startsWith("[[")
                    ? restyleWiki(match, sourcePath, index, "shortest", opts, missingNotes)
                    : toShortest(match, sourcePath, index, opts);
            } else if (mode === "toAngleBrackets") next = toAngleBrackets(match, sourcePath, index, opts);
            else next = demoteEmbed(match, sourcePath, index, opts);
        }
        if (next && opts?.useGitHubHeadingAnchors && !next.includes("[[")) {
            const anchored = toGithubAnchorMarkdown(next, sourcePath, index, opts);
            if (anchored && anchored !== next) next = anchored;
        }
        if (next && next !== match) {
            onCount();
            return next;
        }
        return match;
    };
    let out = line;
    const wikiModes = mode === "toMarkdown" || mode === "toMarkdownGithub" || mode === "demoteEmbeds"
        || mode === "toRelative" || mode === "toAbsolute" || mode === "toShortest";
    const mdModes = mode === "toMarkdownGithub" || mode === "toWiki" || mode === "toRelative"
        || mode === "toAbsolute" || mode === "toShortest" || mode === "toAngleBrackets" || mode === "demoteEmbeds";
    if (wikiModes) out = out.replace(WIKI_RE, replacer as any);
    if (mdModes || opts?.useGitHubHeadingAnchors || opts?.normalizeFileLinks) {
        out = out.replace(MD_RE, replacer as any);
    }
    return out;
}

function replaceFrontmatterLine(
    line: string,
    mode: LinkConvertMode,
    sourcePath: string,
    index: RefIndex,
    onCount: () => void,
    opts: LinkConvertOptions | undefined,
    missingNotes: Set<string>,
): string {
    const allowWikiConvert = (mode === "toMarkdown" || mode === "toMarkdownGithub") && opts?.frontmatterWikilinkToMarkdown === true;
    const pathStyle = mode === "toRelative" || mode === "toAbsolute" || mode === "toShortest";
    if (!allowWikiConvert && !pathStyle) return line;
    const replacer = (...args: unknown[]): string => {
        const match = String(args[0]);
        let next: string | null = null;
        if (pathStyle) {
            next = restyleWiki(match, sourcePath, index, mode === "toRelative" ? "relative" : mode === "toAbsolute" ? "absolute" : "shortest", opts, missingNotes);
        } else if (allowWikiConvert) {
            next = fromWiki(match, sourcePath, index, mode === "toMarkdownGithub" || opts?.useGitHubHeadingAnchors === true, opts, missingNotes);
        }
        if (next && opts?.useGitHubHeadingAnchors && !next.includes("[[")) {
            const anchored = toGithubAnchorMarkdown(next, sourcePath, index, opts);
            if (anchored && anchored !== next) next = anchored;
        }
        if (next && next !== match) {
            onCount();
            return next;
        }
        return match;
    };
    return line.replace(WIKI_RE, replacer as any);
}

export function convertLinks(content: string, sourcePath: string, mode: LinkConvertMode, index: RefIndex, includeFrontmatter = false, options: LinkConvertOptions = {}): LinkConvertResult {
    if (isSourcePathIgnored(sourcePath, options.includePaths, options.excludePaths)) {
        return {content, changes: 0};
    }
    const lines = content.replace(/^\uFEFF/, "").split("\n");
    let inFence = false;
    let inFrontmatter = false;
    let changes = 0;
    const missingNotes = new Set<string>();
    const out: string[] = [];
    lines.forEach((line, i) => {
        if (i === 0 && line.trim() === "---") {
            inFrontmatter = true;
            out.push(line);
            return;
        }
        if (inFrontmatter) {
            if (line.trim() === "---") {
                inFrontmatter = false;
                out.push(line);
                return;
            }
            if (includeFrontmatter) {
                out.push(replaceInline(line, mode, sourcePath, index, () => changes++, options, missingNotes));
            } else {
                out.push(replaceFrontmatterLine(line, mode, sourcePath, index, () => changes++, options, missingNotes));
            }
            return;
        }
        if (/^\s*(```|~~~)/.test(line)) {
            inFence = !inFence;
            out.push(line);
            return;
        }
        if (inFence) {
            out.push(line);
            return;
        }
        out.push(replaceInline(line, mode, sourcePath, index, () => changes++, options, missingNotes));
    });
    const result: LinkConvertResult = {content: out.join("\n"), changes};
    if (missingNotes.size) result.missingNotes = [...missingNotes].sort();
    return result;
}