// 安全重命名:重命名 Markdown 文件时,同步改写其他 Markdown 里指向它的链接。
//
// 覆盖三类写法(跳过围栏代码、行内代码和 YAML frontmatter):
//  - wikilink:[[note]]、[[note|别名]]、[[note#标题]]、![[note.md]]
//  - Markdown 链接:[文字](note.md)、![](../assets/note.md)
//  - HTML 属性:<a href="note.md">、<img src="note.md">
// 只处理能解析到「被重命名文件」的链接;外部链接、锚点、绝对 URL 一律不动。
// 改写前由对话框展示命中文件和行预览,用户确认后才写盘。
import {readTextFile, writeFile} from "../api/file";
import {dirname, basename} from "./path";
import {collectScanRoots, walkFiles, isDataRootPath, getLinkIndex, lookupInIndex, normPath} from "./wikilink";
import {getBacklinkScanFilter, isRenameDeletePathIgnored, shouldUpdateFileNameAliases} from "./config";

const MD_EXTS = new Set([".md", ".markdown"]);
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 5000;

export interface RewriteLine {
    line: number;
    before: string;
    after: string;
}

export interface RewriteSource {
    path: string;
    content: string;
    lines: RewriteLine[];
    count: number;
}

function stripMd(p: string): string {
    return p.replace(/\.(md|markdown)$/i, "");
}

function relPath(fromDir: string, toPath: string): string {
    const from = normPath(fromDir).split("/").filter(Boolean);
    const to = normPath(toPath).split("/").filter(Boolean);
    // 跨盘符(Windows)无法相对,直接用正斜杠绝对路径
    if (from[0] && to[0] && /^[A-Za-z]:$/.test(from[0]) && /^[A-Za-z]:$/.test(to[0]) && from[0].toLowerCase() !== to[0].toLowerCase()) {
        return normPath(toPath);
    }
    let common = 0;
    while (common < from.length && common < to.length && from[common].toLowerCase() === to[common].toLowerCase()) common++;
    const up = new Array(from.length - common).fill("..");
    return up.concat(to.slice(common)).join("/") || basename(toPath);
}

function splitPos(raw: string): {target: string; suffix: string} {
    const m = /^([^?#]*)([?#].*)?$/.exec(raw);
    return {target: (m?.[1] || "").trim(), suffix: m?.[2] || ""};
}

// 解析 ./ 与 ../;normPath 只统一分隔符,不折叠父级段,必须在这里先做。
function resolveRelativePath(baseDir: string, ref: string): string {
    const sep = baseDir.includes("\\") && !baseDir.startsWith("/") ? "\\" : "/";
    const parts = baseDir.split(/[\\/]+/).filter(Boolean);
    for (const seg of ref.split(/[\\/]+/)) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    const out = parts.join(sep);
    return baseDir.startsWith("/") ? "/" + out : out;
}

function resolveMarkdownTarget(sourcePath: string, raw: string): string | null {
    let target = raw.trim();
    if (!target) return null;
    target = target.replace(/^<|>$/g, "");
    // 去掉 Markdown 标题:path "title"
    target = target.replace(/\s+["'][^"']*["']\s*$/, "").trim();
    const {target: pathPart} = splitPos(target);
    if (!pathPart || /^(https?:|data:|blob:|mailto:|tel:|siyuan:|javascript:|\/\/|#)/i.test(pathPart)) return null;
    let decoded = pathPart;
    try {
        decoded = decodeURIComponent(pathPart);
    } catch {
        // 保持原样
    }
    if (decoded.startsWith("/data/")) return normPath(decoded);
    if (/^[A-Za-z]:[\\/]/.test(decoded) || decoded.startsWith("\\\\")) return normPath(decoded);
    return normPath(resolveRelativePath(dirname(sourcePath), decoded));
}

function resolveWikiTarget(
    sourcePath: string,
    raw: string,
    oldPath: string,
    oldStem: string,
    bareIsOld: boolean,
    index: Awaited<ReturnType<typeof getLinkIndex>>,
): string | null {
    const target = raw.trim();
    if (!target) return null;
    if (target.startsWith("/data/")) return normPath(target);
    if (target.includes("/") || target.startsWith(".")) {
        let p = resolveRelativePath(dirname(sourcePath), target);
        if (!/\.[a-z0-9]+$/i.test(p)) p += ".md";
        return normPath(p);
    }
    // 裸名:只有索引确认它唯一指向旧文件时才改写
    const hit = lookupInIndex(index, target);
    if (hit && !hit.ambiguous && normPath(hit.path) === normPath(oldPath)) return normPath(oldPath);
    return bareIsOld && stripMd(target).toLowerCase() === oldStem.toLowerCase() ? normPath(oldPath) : null;
}

/** 链接显示文本正好是旧文件名/旧短名时，跟随改成新文件名/新短名；自定义文字保持原样 */
function rewriteSelfDisplayText(text: string, oldPath: string, newPath: string, oldStem: string): string | null {
    const trimmed = text.trim();
    if (!trimmed) return null;
    const oldBase = basename(oldPath);
    const newBase = basename(newPath);
    const newStem = stripMd(newBase);
    const lower = trimmed.toLowerCase();
    if (lower === oldBase.toLowerCase()) return newBase;
    if (lower === oldStem.toLowerCase()) return newStem;
    return null;
}

function rewriteWiki(raw: string, sourcePath: string, oldPath: string, newPath: string, oldStem: string, bareIsOld: boolean, index: any, destSourcePath = sourcePath): string | null {
    const bang = raw.startsWith("!") ? "!" : "";
    const body = raw.slice(bang.length + 2, -2);
    const pipe = body.indexOf("|");
    const targetPart = pipe >= 0 ? body.slice(0, pipe) : body;
    let alias = pipe >= 0 ? body.slice(pipe) : "";
    const hash = targetPart.indexOf("#");
    const target = hash >= 0 ? targetPart.slice(0, hash) : targetPart;
    const anchor = hash >= 0 ? targetPart.slice(hash) : "";
    if (!target.trim()) return null;
    const resolved = resolveWikiTarget(sourcePath, target, oldPath, oldStem, bareIsOld, index);
    if (!resolved || resolved !== normPath(oldPath)) return null;
    // 嵌入的别名常是尺寸（![[img|300]]），不当作显示文字改写
    if (!bang && pipe >= 0 && shouldUpdateFileNameAliases()) {
        const aliasText = body.slice(pipe + 1);
        const nextAlias = rewriteSelfDisplayText(aliasText, oldPath, newPath, oldStem);
        if (nextAlias !== null) alias = `|${nextAlias}`;
    }
    const hadPath = /[\\/]/.test(target) || target.startsWith(".");
    const hadExt = /\.(md|markdown)$/i.test(target);
    let next: string;
    if (hadPath) {
        next = relPath(dirname(destSourcePath), newPath);
        if (!hadExt) next = stripMd(next);
    } else {
        next = hadExt ? basename(newPath) : stripMd(basename(newPath));
        if (!next) return null;
    }
    return `${bang}[[${next}${anchor}${alias}]]`;
}

function rewriteMarkdownLink(raw: string, sourcePath: string, oldPath: string, newPath: string, oldStem: string, destSourcePath = sourcePath): string | null {
    const m = /^(!?\[)([^\]]*)(\]\()([^)]+)(\))$/.exec(raw);
    if (!m) return null;
    const inner = m[4];
    const {target, suffix} = splitPos(inner);
    if (!target) return null;
    const resolved = resolveMarkdownTarget(sourcePath, target);
    if (!resolved || resolved !== normPath(oldPath)) return null;
    let rel = relPath(dirname(destSourcePath), newPath);
    rel = rel.replace(/ /g, "%20");
    const prefix = target.startsWith("./") ? "./" : "";
    let label = m[2];
    if (!m[1].startsWith("!") && shouldUpdateFileNameAliases()) {
        const nextLabel = rewriteSelfDisplayText(label, oldPath, newPath, oldStem);
        if (nextLabel !== null) label = nextLabel;
    }
    return `${m[1]}${label}${m[3]}${prefix}${rel}${suffix}${m[5]}`;
}

function rewriteHtmlAttr(raw: string, sourcePath: string, oldPath: string, newPath: string, destSourcePath = sourcePath): string | null {
    const m = /^(\b(?:src|href)=["'])([^"']+)(["'])$/i.exec(raw);
    if (!m) return null;
    const resolved = resolveMarkdownTarget(sourcePath, m[2]);
    if (!resolved || resolved !== normPath(oldPath)) return null;
    return `${m[1]}${relPath(dirname(destSourcePath), newPath).replace(/ /g, "%20")}${m[3]}`;
}

/** 改写单行中所有指向旧文件的链接;返回 null 表示无变化。 */
function rewriteLine(
    line: string,
    sourcePath: string,
    oldPath: string,
    newPath: string,
    oldStem: string,
    bareIsOld: boolean,
    index: any,
    destSourcePath = sourcePath,
): string | null {
    let changed = false;
    // 行内代码不碰;其余片段依次改写
    const parts = line.split(/(`+[^`]*`+)/g);
    const out = parts.map((part, i) => {
        if (i % 2 === 1) return part;
        let s = part;
        s = s.replace(/!?\[\[[^\]\n]+\]\]/g, (raw) => {
            const next = rewriteWiki(raw, sourcePath, oldPath, newPath, oldStem, bareIsOld, index, destSourcePath);
            if (next !== null) changed = true;
            return next ?? raw;
        });
        s = s.replace(/!?\[[^\]\n]*\]\([^)]+\)/g, (raw) => {
            const next = rewriteMarkdownLink(raw, sourcePath, oldPath, newPath, oldStem, destSourcePath);
            if (next !== null) changed = true;
            return next ?? raw;
        });
        s = s.replace(/\b(?:src|href)=["'][^"']+["']/gi, (raw) => {
            const next = rewriteHtmlAttr(raw, sourcePath, oldPath, newPath, destSourcePath);
            if (next !== null) changed = true;
            return next ?? raw;
        });
        return s;
    }).join("");
    return changed ? out : null;
}

/** 改写一段 Markdown;返回新内容与逐行命中。 */
export function rewriteLinksInContent(
    content: string,
    sourcePath: string,
    oldPath: string,
    newPath: string,
    oldStem: string,
    bareIsOld: boolean,
    index: any,
    destSourcePath = sourcePath,
): RewriteSource | null {
    const lines = content.split(/\r?\n/);
    const hits: RewriteLine[] = [];
    let inFence = false;
    let fenceChar = "";
    let inFrontmatter = false;
    let frontmatterDone = false;
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (!frontmatterDone && i === 0 && /^---\s*$/.test(raw)) {
            inFrontmatter = true;
            continue;
        }
        if (inFrontmatter) {
            if (/^---\s*$/.test(raw)) {
                inFrontmatter = false;
                frontmatterDone = true;
                continue;
            }
            // frontmatter 里的双链/Markdown 链接同样跟随重命名（frontmatter-markdown-links）
            const next = rewriteLine(raw, sourcePath, oldPath, newPath, oldStem, bareIsOld, index, destSourcePath);
            if (next !== null) {
                hits.push({line: i + 1, before: raw, after: next});
                lines[i] = next;
            }
            continue;
        }
        frontmatterDone = true;
        const fence = /^\s*(`{3,}|~{3,})/.exec(raw);
        if (inFence) {
            if (fence && fence[1][0] === fenceChar) inFence = false;
            continue;
        }
        if (fence) {
            inFence = true;
            fenceChar = fence[1][0];
            continue;
        }
        const next = rewriteLine(raw, sourcePath, oldPath, newPath, oldStem, bareIsOld, index, destSourcePath);
        if (next !== null) {
            hits.push({line: i + 1, before: raw, after: next});
            lines[i] = next;
        }
    }
    if (hits.length === 0) return null;
    return {path: sourcePath, content: lines.join(content.includes("\r\n") ? "\r\n" : "\n"), lines: hits, count: hits.length};
}

export interface LinkPathMapping {
    oldPath: string;
    newPath: string;
}

export interface CollectLinkRewritesOptions {
    /**
     * 外部重命名场景：旧路径已被移走，缓存索引里可能查不到旧文件。
     * 若当前扫描结果里没有另一篇同 stem 的笔记，允许把裸链接 `[[旧名]]` 视为指向 oldPath。
     */
    assumeBareOld?: boolean;
}

/** 批量扫描所有挂载根下的 Markdown，返回需要改写的文件（不写盘；用于移动/重命名单文件或整个文件夹）。 */
export async function collectLinkRewritesBatch(mappings: LinkPathMapping[], options: CollectLinkRewritesOptions = {}): Promise<RewriteSource[]> {
    const roots = collectScanRoots();
    if (roots.length === 0) return [];
    const valid = (mappings || []).filter(m => m && m.oldPath && m.newPath
        && normPath(m.oldPath) !== normPath(m.newPath)
        && !isRenameDeletePathIgnored(m.oldPath) && !isRenameDeletePathIgnored(m.newPath));
    if (!valid.length) return [];
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    for (const root of roots) {
        await walkFiles(root, files, {
            exts: MD_EXTS,
            maxBytes: MAX_SCAN_BYTES,
            maxFiles: MAX_FILES,
            maxDirs: 8000,
            filter: getBacklinkScanFilter(),
        }, isDataRootPath(root));
    }
    const index = await getLinkIndex();
    const plans = valid.map(m => {
        const oldStem = stripMd(basename(m.oldPath));
        const bare = lookupInIndex(index, oldStem);
        let bareIsOld = !!bare && !bare.ambiguous && normPath(bare.path) === normPath(m.oldPath);
        if (!bareIsOld && options.assumeBareOld) {
            const lower = oldStem.toLowerCase();
            const otherSameStem = files.some(f => normPath(f.path) !== normPath(m.oldPath)
                && normPath(f.path) !== normPath(m.newPath)
                && stripMd(basename(f.path)).toLowerCase() === lower);
            if (!otherSameStem) bareIsOld = true;
        }
        return {oldPath: m.oldPath, newPath: m.newPath, oldStem, bareIsOld};
    });
    const newSourceByOld = new Map(plans.map(p => [normPath(p.oldPath), p.newPath]));
    const seen = new Set<string>();
    const out: RewriteSource[] = [];
    for (const f of files) {
        const key = normPath(f.path);
        if (seen.has(key)) continue;
        if (isRenameDeletePathIgnored(f.path)) continue;
        seen.add(key);
        let content: string;
        try {
            content = await readTextFile(f.path);
        } catch {
            continue;
        }
        // 文件本身也在移动/重命名时：旧内容按旧路径解析链接，新链接按新路径计算相对路径，
        // 写回目标用新路径（apply 在 move 之后执行，新路径已存在）。
        const destSourcePath = newSourceByOld.get(key);
        const hits: {line: number; before: string; after: string}[] = [];
        let changed = false;
        for (const p of plans) {
            const rewritten = rewriteLinksInContent(content, f.path, p.oldPath, p.newPath, p.oldStem, p.bareIsOld, index, destSourcePath || f.path);
            if (rewritten) {
                content = rewritten.content;
                hits.push(...rewritten.lines);
                changed = true;
            }
        }
        if (changed) out.push({path: destSourcePath || f.path, content, lines: hits, count: hits.length});
    }
    return out;
}

/** 扫描所有挂载根下的 Markdown,返回需要改写的文件(不写盘)。 */
export async function collectLinkRewrites(oldPath: string, newPath: string, options: CollectLinkRewritesOptions = {}): Promise<RewriteSource[]> {
    return collectLinkRewritesBatch([{oldPath, newPath}], options);
}

/** 执行写盘;调用方已完成重命名与用户确认。 */
export async function applyLinkRewrites(sources: RewriteSource[]): Promise<{files: number; links: number; errors: string[]}> {
    let files = 0;
    let links = 0;
    const errors: string[] = [];
    for (const src of sources) {
        try {
            await writeFile(src.path, src.content);
            files++;
            links += src.count;
        } catch (e) {
            errors.push(`${src.path}: ${(e as Error)?.message || e}`);
        }
    }
    return {files, links, errors};
}
