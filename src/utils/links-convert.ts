// Markdown 链接格式转换(better-markdown-links 的核心文件级能力)
//
// 只改链接目标/写法,不动正文;代码块、行内代码、frontmatter 原样保留。
// 支持三种模式:wikilink → Markdown、Markdown → wikilink、Markdown 改相对路径。
import {basename, dirname} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";

export type LinkConvertMode = "toMarkdown" | "toWiki" | "toRelative";

export interface LinkConvertResult {
    content: string;
    changes: number;
}

interface RefIndex {
    byKey: Map<string, string[]>;
}

const EXTERNAL_RE = /^(https?:|mailto:|tel:|data:|#|\/\/)/i;
const WIKI_RE = /!?\[\[([^\]]+)\]\]/g;
const MD_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g;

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

function lookup(index: RefIndex, target: string, sourcePath: string): string | null {
    const clean = target.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!clean) return null;
    const candidates = index.byKey.get(clean.toLowerCase());
    if (!candidates?.length) {
        // 相对来源目录再试一次
        const base = dirname(sourcePath).replace(/\\/g, "/");
        const abs = normPath(`${base}/${clean}`);
        const list = index.byKey.get(abs.toLowerCase()) ?? index.byKey.get(abs.replace(/^\//, "").toLowerCase());
        return list?.[0] ?? null;
    }
    if (candidates.length === 1) return candidates[0];
    // 同名笔记优先同目录
    const sameDir = candidates.find(p => dirname(p).toLowerCase() === dirname(sourcePath).toLowerCase());
    return sameDir ?? candidates[0];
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

function splitWiki(raw: string): {target: string; heading: string; alias: string} {
    let target = raw;
    let heading = "";
    let alias = "";
    const pipe = target.indexOf("|");
    if (pipe >= 0) {
        alias = target.slice(pipe + 1);
        target = target.slice(0, pipe);
    }
    const hash = target.indexOf("#");
    if (hash >= 0) {
        heading = target.slice(hash + 1);
        target = target.slice(0, hash);
    }
    return {target: target.trim(), heading, alias};
}

function fromWiki(raw: string, sourcePath: string, index: RefIndex): string | null {
    const m = /^(!?)\[\[([\s\S]*)\]\]$/.exec(raw);
    if (!m) return null;
    const bang = m[1];
    const {target, heading, alias} = splitWiki(m[2]);
    if (!target) return null;
    const path = lookup(index, target, sourcePath);
    if (!path) return null;
    const url = relativeUrl(sourcePath, path) + (heading ? `#${heading}` : "");
    const text = alias || basename(path).replace(/\.[^.]+$/, "");
    return `${bang}[${text}](${url})`;
}

function toWiki(raw: string, sourcePath: string, index: RefIndex): string | null {
    const m = /^(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(raw);
    if (!m) return null;
    const [, bang, text, href] = m;
    if (EXTERNAL_RE.test(href)) return null;
    const [rawTarget, hash] = href.split("#");
    let target = rawTarget.replace(/\\/g, "/");
    if (!target) return null;
    let path = lookup(index, target, sourcePath);
    if (!path) {
        const abs = normPath(`${dirname(sourcePath)}/${target}`);
        path = index.byKey.get(abs.toLowerCase())?.[0] ?? null;
    }
    if (!path) return null;
    const wikilink = wikiTarget(path) + (hash ? `#${hash}` : "");
    const defaultText = basename(path).replace(/\.[^.]+$/, "");
    const alias = text && text !== defaultText ? `|${text}` : "";
    return `${bang}[[${wikilink}${alias}]]`;
}

function toRelative(raw: string, sourcePath: string, index: RefIndex): string | null {
    const m = /^(!?)\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)$/.exec(raw);
    if (!m) return null;
    const [, bang, text, href, title] = m;
    if (EXTERNAL_RE.test(href)) return null;
    const [target, hash] = href.split("#");
    const path = lookup(index, target, sourcePath);
    if (!path) return null;
    const url = relativeUrl(sourcePath, path) + (hash ? `#${hash}` : "");
    return `${bang}[${text}](${url}${title || ""})`;
}

function replaceInline(line: string, mode: LinkConvertMode, sourcePath: string, index: RefIndex, onCount: () => void): string {
    const replacer = (...args: unknown[]): string => {
        const match = String(args[0]);
        // replace 回调最后两个参数固定是 offset 与整串
        const offset = Number(args[args.length - 2]);
        // 跳过行内代码中的链接(反引号奇偶)
        const before = line.slice(0, offset).replace(/\\`/g, "");
        const ticks = (before.match(/`/g) || []).length;
        if (ticks % 2 === 1) return match;
        let next: string | null = null;
        if (mode === "toMarkdown") next = fromWiki(match, sourcePath, index);
        else if (mode === "toWiki") next = toWiki(match, sourcePath, index);
        else next = toRelative(match, sourcePath, index);
        if (next && next !== match) {
            onCount();
            return next;
        }
        return match;
    };
    let out = line;
    if (mode === "toMarkdown") out = out.replace(WIKI_RE, replacer as any);
    else out = out.replace(MD_RE, replacer as any);
    return out;
}

export function convertLinks(content: string, sourcePath: string, mode: LinkConvertMode, index: RefIndex): LinkConvertResult {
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
            out.push(line);
            if (line.trim() === "---") inFrontmatter = false;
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
        out.push(replaceInline(line, mode, sourcePath, index, () => changes++));
    });
    return {content: out.join("\n"), changes};
}
