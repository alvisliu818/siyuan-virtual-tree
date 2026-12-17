// Markdown 链接格式转换(better-markdown-links 的核心文件级能力)
//
// 只改链接目标/写法,不动正文;代码块、行内代码、frontmatter 原样保留。
// 支持五种模式:wikilink → Markdown、Markdown → wikilink、Markdown 改相对路径、
// Markdown 加尖括号(<带空格路径>)、嵌入降级为普通链接。
import {basename, dirname} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";

export type LinkConvertMode = "toMarkdown" | "toMarkdownGithub" | "toWiki" | "toRelative" | "toAbsolute" | "toShortest" | "toAngleBrackets" | "demoteEmbeds";

export interface LinkConvertResult {
    content: string;
    changes: number;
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
        // 「/data/Notes」这类普通路径（没有正则元字符）不按正则处理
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

interface RefIndex {
    byKey: Map<string, string[]>;
}

const EXTERNAL_RE = /^(https?:|mailto:|tel:|data:|#|\/\/)/i;
const WIKI_RE = /!?\[\[([^\]]+)\]\]/g;
// Markdown 链接目标既支持普通写法，也支持尖括号写法 `[文字](<path with space.md>)`
const MD_RE = /!?\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))(\s+"[^"]*")?\)/g;

interface MdLinkParts {
    bang: string;
    text: string;
    href: string;
    title: string;
    angle: boolean;
}

function parseMdLink(raw: string): MdLinkParts | null {
    const m = /^(!?)\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+("[^"]*"))?\)$/.exec(raw);
    if (!m) return null;
    const angle = m[3] !== undefined;
    return {
        bang: m[1] || "",
        text: m[2] || "",
        href: angle ? m[3] : (m[4] || ""),
        title: m[5] || "",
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
        const p = normPath(f.path);
        if (seen.has(p)) continue;
        seen.add(p);
        const name = basename(f.name);
        const stem = name.replace(/\.[^.]+$/, "");
        const rel = p.replace(/^\/data\//, "");
        addKey(byKey, name, p);
        addKey(byKey, stem, p);
        addKey(byKey, p, p);
        addKey(byKey, p.replace(/\.[^.]+$/, ""), p);
        addKey(byKey, rel, p);
        addKey(byKey, rel.replace(/\.[^.]+$/, ""), p);
    }
    return {byKey};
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

function lookup(index: RefIndex, target: string, sourcePath: string): string | null {
    const clean = target.replace(/\\/g, "/").replace(/%20/gi, " ").replace(/^\.\//, "").trim();
    if (!clean) return null;
    const candidates = index.byKey.get(clean.toLowerCase());
    if (candidates?.length) {
        if (candidates.length === 1) return candidates[0];
        // 同名笔记优先同目录
        const sameDir = candidates.find(p => dirname(p).toLowerCase() === dirname(sourcePath).toLowerCase());
        return sameDir ?? candidates[0];
    }
    // 相对来源目录解析（含 ../ 回溯）后重试
    const resolved = resolveFromSource(sourcePath, clean);
    const keys = [resolved, resolved.replace(/^\//, "")];
    for (const key of keys) {
        const list = index.byKey.get(key.toLowerCase());
        if (list?.length) return list[0];
    }
    return null;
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

function fromWiki(raw: string, sourcePath: string, index: RefIndex, githubAnchors = false, opts?: LinkConvertOptions): string | null {
    const m = /^(!?)\[\[([\s\S]*)\]\]$/.exec(raw);
    if (!m) return null;
    const bang = m[1];
    const {target, heading, alias, hasAlias} = splitWiki(m[2]);
    if (!target) return null;
    const path = lookup(index, target, sourcePath);
    if (!path || targetExcluded(path, target, opts)) return null;
    const anchor = heading ? (githubAnchors ? githubHeadingSlug(heading) || heading : heading) : "";
    const url = leadingDotUrl(relativeUrl(sourcePath, path), opts) + (anchor ? `#${anchor}` : "");
    const isEmbed = bang === "!";
    const stem = basename(path).replace(/\.[^.]+$/, "");
    const defaultText = isEmbed && opts?.embedAliasWithExtension && !/\.md$/i.test(path) ? basename(path) : stem;
    const text = alias || (isEmbed && hasAlias && opts?.allowEmptyEmbedAlias !== false ? "" : defaultText);
    return `${bang}[${text}](${url})`;
}

/** 把已有 Markdown 链接里的标题锚点改写成 GitHub slug；不是链接或没有标题锚点时返回 null。 */
function toGithubAnchorMarkdown(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const hash = href.indexOf("#");
    if (hash < 0) return null;
    const base = href.slice(0, hash);
    const heading = href.slice(hash + 1);
    if (!heading || heading.startsWith("^")) return null;
    const slug = githubHeadingSlug(heading);
    if (slug && targetExcluded(lookup(index, base, sourcePath), base, opts)) return null;
    if (!slug || slug === heading) return null;
    const url = `${base}#${slug}`;
    const hrefOut = angle ? `<${url.replace(/%20/gi, " ")}>` : url;
    return `${bang}[${text}](${hrefOut}${title || ""})`;
}

function toWiki(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [rawTarget, hash] = href.replace(/%20/gi, " ").split("#");
    let target = rawTarget.replace(/\\/g, "/");
    if (!target) return null;
    let path = lookup(index, target, sourcePath);
    if (!path) {
        const abs = normPath(`${dirname(sourcePath)}/${target}`);
        path = index.byKey.get(abs.toLowerCase())?.[0] ?? null;
    }
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    const wikilink = wikiTarget(path) + (hash ? `#${hash}` : "");
    const defaultText = basename(path).replace(/\.[^.]+$/, "");
    const alias = text && text !== defaultText ? `|${text}` : "";
    return `${bang}[[${wikilink}${alias}]]`;
}

function toRelative(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookup(index, target, sourcePath);
    if (!path || targetExcluded(path, target, opts)) return null;
    const url = leadingDotUrl(relativeUrl(sourcePath, path), opts) + (hash ? `#${hash}` : "");
    const hrefOut = angle ? `<${url.replace(/%20/gi, " ")}>` : url;
    return `${bang}[${text}](${hrefOut}${title || ""})`;
}

/** Markdown 链接改为内核绝对路径 `/data/...`（对应 better-markdown-links 的 AbsolutePathInVault 风格）。 */
function toAbsolute(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookup(index, target, sourcePath);
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    const url = path.replace(/ /g, "%20") + (hash ? `#${hash}` : "");
    const hrefOut = angle ? `<${url.replace(/%20/gi, " ")}>` : url;
    return `${bang}[${text}](${hrefOut}${title || ""})`;
}

/** Markdown 链接改为最短写法：全库同名唯一时只写文件名，否则退回相对路径。 */
function toShortest(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts) return null;
    const {bang, text, href, title, angle} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.replace(/%20/gi, " ").split("#");
    const path = lookup(index, target, sourcePath);
    if (!path) return null;
    if (targetExcluded(path, target, opts)) return null;
    const name = basename(path);
    const sameName = (index.byKey.get(name.toLowerCase()) || [])
        .filter(p => basename(p).toLowerCase() === name.toLowerCase());
    const targetUrl = sameName.length === 1 ? name : leadingDotUrl(relativeUrl(sourcePath, path), opts);
    const url = targetUrl + (hash ? `#${hash}` : "");
    const hrefOut = angle ? `<${url.replace(/%20/gi, " ")}>` : url;
    return `${bang}[${text}](${hrefOut}${title || ""})`;
}

/** Markdown 链接目标含空格/`%20` 时改写为尖括号写法 `[文字](<路径 含空格.md>)`。 */
function toAngleBrackets(raw: string, sourcePath: string, index: RefIndex, opts?: LinkConvertOptions): string | null {
    const parts = parseMdLink(raw);
    if (!parts || parts.angle) return null;
    const {bang, text, href, title} = parts;
    if (EXTERNAL_RE.test(href)) return null;
    const decoded = href.replace(/%20/gi, " ");
    const [target, hash] = decoded.split("#");
    const path = lookup(index, target, sourcePath);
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
        if (target) path = lookup(index, target, sourcePath);
    } else if (md) {
        target = md.href;
        if (target && !EXTERNAL_RE.test(target)) path = lookup(index, target, sourcePath);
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

function replaceInline(line: string, mode: LinkConvertMode, sourcePath: string, index: RefIndex, onCount: () => void, opts?: LinkConvertOptions): string {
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
        if (mode === "toMarkdown") next = fromWiki(match, sourcePath, index, false, opts);
        else if (mode === "toMarkdownGithub") next = fromWiki(match, sourcePath, index, true, opts) || toGithubAnchorMarkdown(match, sourcePath, index, opts);
        else if (mode === "toWiki") next = toWiki(match, sourcePath, index, opts);
        else if (mode === "toRelative") next = toRelative(match, sourcePath, index, opts);
        else if (mode === "toAbsolute") next = toAbsolute(match, sourcePath, index, opts);
        else if (mode === "toShortest") next = toShortest(match, sourcePath, index, opts);
        else if (mode === "toAngleBrackets") next = toAngleBrackets(match, sourcePath, index, opts);
        else next = demoteEmbed(match, sourcePath, index, opts);
        if (next && next !== match) {
            onCount();
            return next;
        }
        return match;
    };
    let out = line;
    if (mode === "toMarkdown") out = out.replace(WIKI_RE, replacer as any);
    else if (mode === "toMarkdownGithub") {
        out = out.replace(WIKI_RE, replacer as any);
        out = out.replace(MD_RE, replacer as any);
    }
    else if (mode === "demoteEmbeds") {
        out = out.replace(WIKI_RE, replacer as any);
        out = out.replace(MD_RE, replacer as any);
    }
    else out = out.replace(MD_RE, replacer as any);
    return out;
}

export function convertLinks(content: string, sourcePath: string, mode: LinkConvertMode, index: RefIndex, includeFrontmatter = false, options: LinkConvertOptions = {}): LinkConvertResult {
    if (isSourcePathIgnored(sourcePath, options.includePaths, options.excludePaths)) {
        return {content, changes: 0};
    }
    const lines = content.replace(/^\uFEFF/, "").split("\n");
    let inFence = false;
    let inFrontmatter = false;
    let changes = 0;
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
            out.push(includeFrontmatter ? replaceInline(line, mode, sourcePath, index, () => changes++, options) : line);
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
        out.push(replaceInline(line, mode, sourcePath, index, () => changes++, options));
    });
    return {content: out.join("\n"), changes};
}
