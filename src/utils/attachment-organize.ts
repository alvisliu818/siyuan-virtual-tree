// 按「附件路径规则」整理 Markdown 文档里的本地附件:
// - 解析 Markdown 链接/图片与 Obsidian 风格 ![[...]] 嵌入
// - 按路径模板 + 文件夹规则计算目标目录,必要时按收集命名模板重命名
// - 目标已存在相同内容时按设置合并或用「名称 1.ext」避让
// - 移动文件并同步重写当前文档里的引用(支持相对路径、/data/、data/、/assets/、file://)
// 仅处理本机可访问的 Markdown 文件;思源原生 .sy 文档不在这里改写。
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath, fileUrlToPath} from "./system-path";
import {basename} from "./path";
import {
    getAttachmentLocationSettings,
    renderAttachmentTemplate,
    resolveAttachmentFolder,
    type AttachmentTemplateContext,
} from "./attachment-location";
import {
    getOriginalAttachmentName,
    moveAttachmentOriginalName,
    forgetAttachmentOriginalName,
} from "./attachment-original-names";

export interface OrganizeAttachmentItem {
    /** 原附件系统路径 */
    from: string;
    /** 目标附件系统路径;null 表示未解析/失败 */
    to: string | null;
    /** 引用时的原始目标文本 */
    link: string;
    /** move:移动;same:原地不动;merged:合并到已有相同内容;unresolved:无法解析;error:失败 */
    status: "move" | "same" | "merged" | "unresolved" | "error";
    message?: string;
}

export interface OrganizeMarkdownResult {
    ok: boolean;
    notePath: string;
    changed: boolean;
    moved: number;
    skipped: number;
    unresolved: number;
    items: OrganizeAttachmentItem[];
    error?: string;
    newText?: string;
}

interface RefMatch {
    kind: "md" | "wiki";
    start: number;
    end: number;
    targetStart: number;
    targetEnd: number;
    rawTarget: string;
}

function parseSimpleFrontmatter(text: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!text.startsWith("---")) return out;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return out;
    const block = text.slice(text.indexOf("\n") + 1, end);
    for (const line of block.split(/\r?\n/)) {
        const m = /^\s*([A-Za-z0-9_\-.]+)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        let v: unknown = m[2].trim();
        if ((typeof v === "string") && v.startsWith("[") && v.endsWith("]")) {
            v = v.slice(1, -1).split(",").map(s => s.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
        } else if (typeof v === "string") {
            v = v.replace(/^['"]|['"]$/g, "");
        }
        out[m[1]] = v;
    }
    return out;
}

function scanReferences(text: string): RefMatch[] {
    const refs: RefMatch[] = [];
    // Markdown 图片/链接:[label](target "title") / ![alt](<target with space>)
    const mdRe = /(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = mdRe.exec(text)) !== null) {
        const full = m[0];
        const targetGroup = m[3];
        const innerStart = full.indexOf("(") + 1;
        const afterParen = full.slice(innerStart);
        const leading = /^\s*/.exec(afterParen)?.[0].length || 0;
        const targetStart = m.index + innerStart + leading;
        refs.push({
            kind: "md",
            start: m.index,
            end: m.index + full.length,
            targetStart,
            targetEnd: targetStart + targetGroup.length,
            rawTarget: targetGroup,
        });
    }
    // Obsidian wiki 嵌入/链接:![[path|300]] / [[path#heading|alias]]
    const wikiRe = /(!?)\[\[([^\]\n]+)\]\]/g;
    while ((m = wikiRe.exec(text)) !== null) {
        const full = m[0];
        const inner = m[2];
        const innerStart = m.index + full.indexOf("[[") + 2;
        const stop = inner.search(/[|#]/);
        const pathPart = stop >= 0 ? inner.slice(0, stop) : inner;
        if (!pathPart.trim()) continue;
        const lead = /^\s*/.exec(pathPart)?.[0].length || 0;
        const trimmedLen = pathPart.trim().length;
        refs.push({
            kind: "wiki",
            start: m.index,
            end: m.index + full.length,
            targetStart: innerStart + lead,
            targetEnd: innerStart + lead + trimmedLen,
            rawTarget: pathPart.trim(),
        });
    }
    return refs;
}

function decodeLinkTarget(raw: string): string {
    let s = String(raw || "").trim();
    if ((s.startsWith("<") && s.endsWith(">")) || (s.startsWith("&lt;") && s.endsWith("&gt;"))) {
        s = s.replace(/^(&lt;|<)|(&gt;|>)$/g, "");
    }
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}

function isRemoteOrSpecial(raw: string): boolean {
    const s = String(raw || "").trim();
    if (!s) return true;
    if (/^(?:https?:|mailto:|data:|obsidian:|siyuan:|assets:|ftp:|tel:)/i.test(s)) return true;
    if (s.startsWith("#")) return true;
    return false;
}

/** 根据 Markdown 里的目标文本解析出本机附件绝对路径;找不到返回 null */
function resolveTargetPath(rawTarget: string, noteDir: string, dataRoot: string, wsRoot: string, fs: any, path: any): string | null {
    if (isRemoteOrSpecial(rawTarget)) return null;
    let target = decodeLinkTarget(rawTarget);
    if (!target) return null;
    target = target.split("#")[0];
    if (!target) return null;
    const candidates: string[] = [];
    if (/^file:\/\//i.test(target)) {
        const p = fileUrlToPath(target);
        if (p) candidates.push(p);
    } else if (target.startsWith("/data/")) {
        candidates.push(toSystemPath(target));
    } else if (target.startsWith("data/")) {
        if (wsRoot) candidates.push(path.join(wsRoot, target));
    } else if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith("/") || target.startsWith("\\\\")) {
        if (path.isAbsolute(target)) candidates.push(target);
        if (dataRoot && target.startsWith("/")) candidates.push(path.join(dataRoot, target.replace(/^\/+/, "")));
    } else if (target.startsWith("assets/") || target.startsWith("./assets/")) {
        if (dataRoot) candidates.push(path.join(dataRoot, target.replace(/^\.\//, "")));
        candidates.push(path.resolve(noteDir, target));
    } else {
        candidates.push(path.resolve(noteDir, target));
    }
    for (const c of candidates) {
        try {
            const st = fs.statSync(c);
            if (!st.isFile()) continue;
            if (/\.(?:md|markdown|sy)$/i.test(c)) continue;
            return path.resolve(c);
        } catch {
            // try next
        }
    }
    return null;
}

function filesIdentical(fs: any, a: string, b: string): boolean {
    try {
        const sa = fs.statSync(a);
        const sb = fs.statSync(b);
        if (!sa.isFile() || !sb.isFile() || Number(sa.size) !== Number(sb.size)) return false;
        if (Number(sa.size) > 60 * 1024 * 1024) return true;
        const ba = fs.readFileSync(a);
        const bb = fs.readFileSync(b);
        return Buffer.compare(ba, bb) === 0;
    } catch {
        return false;
    }
}

function sanitizeFileToken(value: string): string {
    return String(value || "").replace(/[<>:"|?*\x00-\x1f/\\]/g, "-").replace(/[. ]+$/g, "").trim();
}

function availableName(fs: any, path: any, dir: string, fileName: string): {target: string; suffix: number} {
    const split = (() => {
        const idx = fileName.lastIndexOf(".");
        if (idx <= 0) return {base: fileName, ext: ""};
        return {base: fileName.slice(0, idx), ext: fileName.slice(idx)};
    })();
    let candidate = path.join(dir, fileName);
    if (!fs.existsSync(candidate)) return {target: candidate, suffix: 0};
    for (let n = 1; n < 10000; n++) {
        candidate = path.join(dir, `${split.base} ${n}${split.ext}`);
        if (!fs.existsSync(candidate)) return {target: candidate, suffix: n};
    }
    const fallback = path.join(dir, `${split.base}-${Date.now()}${split.ext}`);
    return {target: fallback, suffix: 9999};
}

function toPosix(p: string): string {
    return p.replace(/\\/g, "/");
}

function computeNewLink(ref: RefMatch, oldTargetSystem: string, newTargetSystem: string, noteDir: string, dataRoot: string, wsRoot: string, path: any): string {
    const posixNew = toPosix(newTargetSystem);
    const insideData = dataRoot && !path.relative(dataRoot, newTargetSystem).startsWith("..") && !path.isAbsolute(path.relative(dataRoot, newTargetSystem));
    const dataRel = insideData ? toPosix(path.relative(dataRoot, newTargetSystem)) : "";
    const original = decodeLinkTarget(ref.rawTarget);
    let result = "";
    if (ref.kind === "wiki") {
        result = toPosix(path.relative(noteDir, newTargetSystem)) || path.basename(newTargetSystem);
        return result;
    }
    const hadAngle = ref.rawTarget.trim().startsWith("<");
    const originalPath = original.split("#")[0];
    if (originalPath.startsWith("/data/") && insideData) {
        result = "/data/" + dataRel;
    } else if (originalPath.startsWith("data/") && insideData) {
        result = "data/" + dataRel;
    } else if (originalPath.startsWith("/assets/") && insideData) {
        result = "/" + dataRel;
    } else {
        let rel = toPosix(path.relative(noteDir, newTargetSystem));
        if (!rel) rel = path.basename(newTargetSystem);
        if (originalPath.startsWith("./") && !rel.startsWith(".")) rel = "./" + rel;
        result = rel;
    }
    if (hadAngle || /[ ()<>]/.test(result)) return `<${result}>`;
    return result;
}

/**
 * 整理指定 Markdown 文件引用的本地附件。
 * dryRun=true 时只计算计划与重写后的文本,不落盘。
 */
export function organizeMarkdownAttachments(
    notePath: string,
    opts: {dryRun?: boolean; collected?: boolean} = {},
): OrganizeMarkdownResult {
    const result: OrganizeMarkdownResult = {
        ok: false,
        notePath: String(notePath || ""),
        changed: false,
        moved: 0,
        skipped: 0,
        unresolved: 0,
        items: [],
    };
    const req = getNativeRequire();
    if (!req) {
        result.error = "需要思源桌面端(本机文件系统)才能整理附件";
        return result;
    }
    let fs: any;
    let path: any;
    try {
        fs = req("fs");
        path = req("path");
    } catch (e) {
        result.error = `无法加载文件系统模块: ${e instanceof Error ? e.message : String(e)}`;
        return result;
    }
    const wsRoot = getWorkspacePath();
    const dataRoot = wsRoot ? path.join(wsRoot, "data") : "";
    let noteAbs = String(notePath || "");
    if (!noteAbs) {
        result.error = "没有指定 Markdown 文件";
        return result;
    }
    if (noteAbs.startsWith("/data/")) noteAbs = toSystemPath(noteAbs);
    if (!path.isAbsolute(noteAbs)) {
        if (!dataRoot) {
            result.error = "路径不是绝对路径且无法获取工作空间 data 目录";
            return result;
        }
        noteAbs = path.resolve(dataRoot, noteAbs);
    }
    noteAbs = path.resolve(noteAbs);
    result.notePath = noteAbs;
    if (!/\.(?:md|markdown)$/i.test(noteAbs)) {
        result.error = "只支持整理 Markdown (.md) 文档的附件;思源原生 .sy 文档、PDF 等不处理";
        return result;
    }
    let noteText = "";
    let noteStat: any = null;
    try {
        noteStat = fs.statSync(noteAbs);
        if (!noteStat.isFile()) throw new Error("不是文件");
        noteText = fs.readFileSync(noteAbs, "utf8");
    } catch (e) {
        result.error = `读取文档失败: ${e instanceof Error ? e.message : String(e)}`;
        return result;
    }
    const noteDir = path.dirname(noteAbs);
    const relToData = dataRoot ? path.relative(dataRoot, noteAbs) : "";
    const insideData = !!dataRoot && !!relToData && !relToData.startsWith("..") && !path.isAbsolute(relToData);
    const rawForCtx = insideData ? toPosix(relToData) : toPosix(noteAbs).replace(/^[A-Za-z]:\//, "");
    const noteFolderPath = (() => {
        const d = toPosix(path.dirname(rawForCtx));
        return d === "." ? "" : d.replace(/^\/+|\/+$/g, "");
    })();
    const baseCtx: AttachmentTemplateContext = {
        notePath: rawForCtx,
        noteFileName: path.basename(noteAbs, path.extname(noteAbs)),
        noteFolderPath,
        noteFolderName: path.basename(noteDir),
        frontmatter: parseSimpleFrontmatter(noteText),
        noteCreated: Math.round(Number(noteStat.birthtimeMs || noteStat.ctimeMs || 0)),
        noteModified: Math.round(Number(noteStat.mtimeMs || 0)),
    };

    const refs = scanReferences(noteText);
    // 先一次性解析所有引用的实际文件,避免移动第一个引用后后续同附件引用解析失败
    const refSources = refs.map(ref => resolveTargetPath(ref.rawTarget, noteDir, dataRoot, wsRoot, fs, path));
    const mapping = new Map<string, {target: string | null; status: OrganizeAttachmentItem["status"]; message?: string}>();
    const settings = getAttachmentLocationSettings();
    const collected = opts.collected !== false;

    for (let ri = 0; ri < refs.length; ri++) {
        const ref = refs[ri];
        const srcAbs = refSources[ri];
        if (!srcAbs) {
            // 只把看起来像本地资源的目标记为 unresolved,避免把普通网页/锚点/无扩展名 wiki 笔记链接算进去
            const raw = decodeLinkTarget(ref.rawTarget).split("#")[0];
            const looksLikeAttachment = /\.[A-Za-z0-9]{1,8}$/.test(raw) || /^(?:assets\/|\/assets\/|\/data\/|data\/|file:)/i.test(raw);
            if (raw && !isRemoteOrSpecial(ref.rawTarget) && looksLikeAttachment && !/\.(?:md|markdown|sy)$/i.test(raw)) {
                result.unresolved++;
                result.items.push({from: "", to: null, link: ref.rawTarget, status: "unresolved", message: "找不到对应的本地附件"});
            }
            continue;
        }
        let entry = mapping.get(srcAbs);
        if (!entry) {
            let st: any;
            try {
                st = fs.statSync(srcAbs);
            } catch (e) {
                entry = {target: null, status: "error", message: `无法读取附件: ${e instanceof Error ? e.message : String(e)}`};
                mapping.set(srcAbs, entry);
                result.items.push({from: srcAbs, to: null, link: ref.rawTarget, status: "error", message: entry.message});
                continue;
            }
            const fileName = path.basename(srcAbs);
            const ctx: AttachmentTemplateContext = {
                ...baseCtx,
                fileName,
                originalFileName: getOriginalAttachmentName(srcAbs, fileName),
                attachmentSize: Number(st.size) || 0,
                attachmentCreated: Math.round(Number(st.birthtimeMs || st.ctimeMs || 0)),
                attachmentModified: Math.round(Number(st.mtimeMs || 0)),
            };
            const resolved = resolveAttachmentFolder(ctx, {collected, settings});
            let destDir: string;
            if (resolved.relativeToNote) {
                destDir = path.join(noteDir, ...resolved.folder.split("/").filter(Boolean));
            } else if (dataRoot) {
                destDir = path.join(dataRoot, ...resolved.folder.split("/").filter(Boolean));
            } else {
                destDir = path.join(noteDir, ...resolved.folder.split("/").filter(Boolean));
            }
            destDir = path.resolve(destDir);
            if ((destDir.toLowerCase() === path.dirname(srcAbs).toLowerCase()) && !(collected && settings.collectedNameTemplate)) {
                entry = {target: srcAbs, status: "same"};
                mapping.set(srcAbs, entry);
                result.skipped++;
                result.items.push({from: srcAbs, to: srcAbs, link: ref.rawTarget, status: "same", message: "已在目标目录"});
                continue;
            }
            // 目标文件名:收集命名模板可选;默认保持原名;模板结果缺扩展名时补回原扩展名
            let targetName = fileName;
            if (collected && settings.collectedNameTemplate) {
                const renderedName = renderAttachmentTemplate(settings.collectedNameTemplate, ctx)
                    .trim().replace(/[\\/]/g, "-");
                if (renderedName && renderedName !== "." && renderedName !== "..") {
                    targetName = sanitizeFileToken(renderedName) || fileName;
                    const ext = path.extname(fileName);
                    if (ext && !targetName.toLowerCase().endsWith(ext.toLowerCase())) targetName += ext;
                }
            }
            let targetPath = path.join(destDir, targetName);
            let merged = false;
            if (fs.existsSync(targetPath) && path.resolve(targetPath).toLowerCase() !== srcAbs.toLowerCase()) {
                if (filesIdentical(fs, srcAbs, targetPath)) {
                    if (settings.deduplicateIdentical) {
                        merged = true;
                    } else {
                        targetPath = availableName(fs, path, destDir, targetName).target;
                    }
                } else {
                    targetPath = availableName(fs, path, destDir, targetName).target;
                }
            }
            entry = {target: targetPath, status: merged ? "merged" : "move"};
            mapping.set(srcAbs, entry);
            result.items.push({
                from: srcAbs,
                to: targetPath,
                link: ref.rawTarget,
                status: entry.status,
                message: merged ? "目标已有相同内容，合并到已有附件" : undefined,
            });
            if (!opts.dryRun && path.resolve(targetPath).toLowerCase() !== srcAbs.toLowerCase()) {
                try {
                    fs.mkdirSync(destDir, {recursive: true});
                    if (!merged) {
                        try {
                            fs.renameSync(srcAbs, targetPath);
                        } catch {
                            fs.copyFileSync(srcAbs, targetPath);
                            fs.unlinkSync(srcAbs);
                        }
                        moveAttachmentOriginalName(srcAbs, targetPath);
                    } else if (fs.existsSync(srcAbs)) {
                        fs.unlinkSync(srcAbs);
                        forgetAttachmentOriginalName(srcAbs);
                    }
                } catch (e) {
                    entry.status = "error";
                    entry.target = null;
                    entry.message = `移动失败: ${e instanceof Error ? e.message : String(e)}`;
                    result.items[result.items.length - 1].status = "error";
                    continue;
                }
            }
            if (entry.status === "move") result.moved++;
            else if (entry.status === "merged") result.moved++;
        }
    }

    // 重写引用:从后往前替换,保持原始匹配偏移有效
    const replacements: Array<{start: number; end: number; text: string}> = [];
    for (let ri = 0; ri < refs.length; ri++) {
        const ref = refs[ri];
        const srcAbs = refSources[ri];
        if (!srcAbs) continue;
        const entry = mapping.get(srcAbs);
        if (!entry || !entry.target) continue;
        if (entry.status === "error" || entry.status === "unresolved") continue;
        const newTarget = entry.target;
        if (newTarget.toLowerCase() === srcAbs.toLowerCase()) continue;
        const text = computeNewLink(ref, srcAbs, newTarget, noteDir, dataRoot, wsRoot, path);
        if (text !== ref.rawTarget) replacements.push({start: ref.targetStart, end: ref.targetEnd, text});
    }
    replacements.sort((a, b) => b.start - a.start || b.end - a.end);
    let newText = noteText;
    for (const r of replacements) {
        newText = newText.slice(0, r.start) + r.text + newText.slice(r.end);
    }
    const changed = newText !== noteText;
    result.changed = changed;
    result.newText = newText;
    if (!opts.dryRun && changed) {
        try {
            fs.writeFileSync(noteAbs, newText, "utf8");
        } catch (e) {
            result.error = `写回文档失败: ${e instanceof Error ? e.message : String(e)}`;
            return result;
        }
    }
    result.ok = true;
    // 有移动失败时仍完成其它附件与重写,但把 ok 标为 false 便于界面提示
    if (result.items.some(i => i.status === "error")) result.ok = false;
    return result;
}

// ===== custom-attachment-location 命令支撑：相对链接转换 / 反向查找所属笔记 =====

function skipCodeRanges(text: string): Array<{start: number; end: number}> {
    const ranges: Array<{start: number; end: number}> = [];
    const fenceRe = /^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)\s*$/gm;
    let m: RegExpExecArray | null;
    while ((m = fenceRe.exec(text)) !== null) ranges.push({start: m.index, end: m.index + m[0].length});
    const inlineRe = /`[^`\n]*`/g;
    while ((m = inlineRe.exec(text)) !== null) ranges.push({start: m.index, end: m.index + m[0].length});
    return ranges;
}

function inRanges(pos: number, ranges: Array<{start: number; end: number}>): boolean {
    return ranges.some(r => pos >= r.start && pos < r.end);
}

function resolveAnyLinkTarget(
    rawTarget: string,
    noteDir: string,
    dataRoot: string,
    wsRoot: string,
    fs: any,
    path: any,
    wikiNameIndex?: Map<string, string>,
): string | null {
    const att = resolveTargetPath(rawTarget, noteDir, dataRoot, wsRoot, fs, path);
    if (att) return att;
    if (isRemoteOrSpecial(rawTarget)) return null;
    let target = decodeLinkTarget(rawTarget).split("#")[0];
    if (!target) return null;
    const candidates: string[] = [];
    if (target.startsWith("/data/")) {
        candidates.push(toSystemPath(target));
    } else if (target.startsWith("data/")) {
        if (wsRoot) candidates.push(path.join(wsRoot, target));
    } else if (/^[A-Za-z]:[\\/]/.test(target) || target.startsWith("/") || target.startsWith("\\\\")) {
        if (path.isAbsolute(target)) candidates.push(target);
    } else {
        candidates.push(path.resolve(noteDir, target));
        if (!/\.(?:md|markdown)$/i.test(target)) candidates.push(path.resolve(noteDir, `${target}.md`));
    }
    for (const c of candidates) {
        try {
            if (fs.statSync(c).isFile()) return path.resolve(c);
        } catch {
            // try next
        }
    }
    // wiki 无扩展名 / 仅文件名：在全库 Markdown 索引里查一次
    if (wikiNameIndex) {
        const rawBase = toPosix(target).replace(/\.(?:md|markdown)$/i, "").toLowerCase();
        const hit = wikiNameIndex.get(rawBase) || wikiNameIndex.get(path.basename(rawBase));
        if (hit) return hit;
    }
    return null;
}

function buildMarkdownIndex(fs: any, path: any, dataRoot: string): Map<string, string> {
    const idx = new Map<string, string>();
    if (!dataRoot) return idx;
    let count = 0;
    const walk = (dir: string, rel: string, depth: number) => {
        if (count > 4000 || depth > 8) return;
        let entries: any[] = [];
        try {
            entries = fs.readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const ent of entries) {
            const name = String(ent.name || "");
            if (!name || name.startsWith(".")) continue;
            const childRel = rel ? `${rel}/${name}` : name;
            if (ent.isDirectory()) {
                if (/^(?:storage|plugins|snippets|emojis|widgets|node_modules)$/i.test(name)) continue;
                walk(path.join(dir, name), childRel, depth + 1);
            } else if (ent.isFile() && /\.(?:md|markdown)$/i.test(name)) {
                count++;
                const abs = path.resolve(path.join(dir, name));
                const noExt = childRel.replace(/\.(?:md|markdown)$/i, "").toLowerCase();
                idx.set(noExt, abs);
                const base = name.replace(/\.(?:md|markdown)$/i, "").toLowerCase();
                if (!idx.has(base)) idx.set(base, abs);
            }
        }
    };
    walk(dataRoot, "", 0);
    return idx;
}

function relativeTargetFor(rawTarget: string, kind: RefMatch["kind"], resolvedAbs: string, noteDir: string, path: any): string {
    const original = decodeLinkTarget(rawTarget);
    const hashIdx = original.indexOf("#");
    const suffix = hashIdx >= 0 ? original.slice(hashIdx) : "";
    let rel = toPosix(path.relative(noteDir, resolvedAbs)) || path.basename(resolvedAbs);
    if (kind === "wiki") {
        // wiki 原链接没写扩展名时去掉 .md，保持 Obsidian 风格
        const rawPath = original.split("#")[0];
        if (/\.(?:md|markdown)$/i.test(rel) && !/\.(?:md|markdown)$/i.test(rawPath)) {
            rel = rel.replace(/\.(?:md|markdown)$/i, "");
        }
        return rel + suffix;
    }
    if (original.startsWith("./") && !rel.startsWith(".")) rel = "./" + rel;
    const hadAngle = rawTarget.trim().startsWith("<");
    if (hadAngle || /[ ()<>]/.test(rel)) rel = `<${rel}>`;
    return rel + suffix;
}

export interface ConvertRelativeResult {
    ok: boolean;
    notePath: string;
    changed: boolean;
    rewritten: number;
    error?: string;
}

/** 把一篇 Markdown 里的内部链接（附件/笔记）统一改写为相对当前笔记的路径；保留原链接形式（wiki/markdown）。 */
export function convertMarkdownLinksToRelative(notePath: string): ConvertRelativeResult {
    const out: ConvertRelativeResult = {ok: false, notePath: String(notePath || ""), changed: false, rewritten: 0};
    const req = getNativeRequire();
    if (!req) {
        out.error = "需要思源桌面端(本机文件系统)才能转换链接";
        return out;
    }
    let fs: any;
    let path: any;
    try {
        fs = req("fs");
        path = req("path");
    } catch (e) {
        out.error = `无法加载文件系统模块: ${e instanceof Error ? e.message : String(e)}`;
        return out;
    }
    const wsRoot = getWorkspacePath();
    const dataRoot = wsRoot ? path.join(wsRoot, "data") : "";
    let abs = String(notePath || "");
    if (!abs) {
        out.error = "没有指定 Markdown 文件";
        return out;
    }
    if (abs.startsWith("/data/")) abs = toSystemPath(abs);
    if (!path.isAbsolute(abs)) {
        if (!dataRoot) {
            out.error = "无法定位工作空间 data 目录";
            return out;
        }
        abs = path.resolve(dataRoot, abs);
    }
    abs = path.resolve(abs);
    out.notePath = abs;
    if (!/\.(?:md|markdown)$/i.test(abs)) {
        out.error = "只支持转换 Markdown (.md) 文档的链接";
        return out;
    }
    let text = "";
    try {
        text = fs.readFileSync(abs, "utf8");
    } catch (e) {
        out.error = `读取文档失败: ${e instanceof Error ? e.message : String(e)}`;
        return out;
    }
    const noteDir = path.dirname(abs);
    const refs = scanReferences(text);
    const skip = skipCodeRanges(text);
    let wikiIndex: Map<string, string> | undefined;
    const replacements: Array<{start: number; end: number; text: string}> = [];
    for (const ref of refs) {
        if (inRanges(ref.start, skip)) continue;
        if (isRemoteOrSpecial(ref.rawTarget)) continue;
        if (ref.kind === "wiki" && !wikiIndex) wikiIndex = buildMarkdownIndex(fs, path, dataRoot);
        const resolved = resolveAnyLinkTarget(ref.rawTarget, noteDir, dataRoot, wsRoot, fs, path, ref.kind === "wiki" ? wikiIndex : undefined);
        if (!resolved) continue;
        const next = relativeTargetFor(ref.rawTarget, ref.kind, resolved, noteDir, path);
        if (next && next !== ref.rawTarget) replacements.push({start: ref.targetStart, end: ref.targetEnd, text: next});
    }
    replacements.sort((a, b) => b.start - a.start || b.end - a.end);
    let newText = text;
    for (const r of replacements) newText = newText.slice(0, r.start) + r.text + newText.slice(r.end);
    out.rewritten = replacements.length;
    out.changed = newText !== text;
    if (out.changed) {
        try {
            fs.writeFileSync(abs, newText, "utf8");
        } catch (e) {
            out.error = `写回文档失败: ${e instanceof Error ? e.message : String(e)}`;
            return out;
        }
    }
    out.ok = true;
    return out;
}

/** 在全库 Markdown 中查找引用了指定附件的笔记（返回系统绝对路径，按路径排序）。 */
export function findMarkdownNotesReferencingAttachment(attachmentPath: string, opts: {maxFiles?: number} = {}): string[] {
    const req = getNativeRequire();
    if (!req) return [];
    let fs: any;
    let path: any;
    try {
        fs = req("fs");
        path = req("path");
    } catch {
        return [];
    }
    const wsRoot = getWorkspacePath();
    const dataRoot = wsRoot ? path.join(wsRoot, "data") : "";
    if (!dataRoot) return [];
    let targetAbs = String(attachmentPath || "");
    if (targetAbs.startsWith("/data/")) targetAbs = toSystemPath(targetAbs);
    if (!path.isAbsolute(targetAbs)) targetAbs = path.resolve(dataRoot, targetAbs);
    targetAbs = path.resolve(targetAbs);
    const fileName = path.basename(targetAbs);
    const maxFiles = opts.maxFiles ?? 4000;
    const notes: string[] = [];
    let scanned = 0;
    const walk = (dir: string, depth: number) => {
        if (scanned >= maxFiles || depth > 8) return;
        let entries: any[] = [];
        try {
            entries = fs.readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const ent of entries) {
            if (scanned >= maxFiles) return;
            const name = String(ent.name || "");
            if (!name || name.startsWith(".")) continue;
            const full = path.join(dir, name);
            if (ent.isDirectory()) {
                if (/^(?:storage|plugins|snippets|emojis|widgets|node_modules)$/i.test(name)) continue;
                walk(full, depth + 1);
            } else if (ent.isFile() && /\.(?:md|markdown)$/i.test(name)) {
                // 跳过附件元数据笔记（*.png.md / _attachmentSidecar），它们不是附件的所属正文笔记
                if (/\.(?:png|jpe?g|jfif|gif|bmp|ico|webp|tiff?|svg|avif|pdf|zip|gz|tar|rar|7z|mp3|mp4|wav|webm|mov|avi|mkv|flv|ogg|oga|m4a|aac|flac|wma|opus|docx?|xlsx?|pptx?|csv|tsv|ipynb|drawio|excalidraw|canvas)\.(?:md|markdown)$/i.test(name)) continue;
                scanned++;
                let text = "";
                try {
                    text = fs.readFileSync(full, "utf8");
                } catch {
                    continue;
                }
                if (/^\uFEFF?---\r?\n[\s\S]*?_attachmentSidecar:\s*true/i.test(text.slice(0, 600))) continue;
                if (!text.includes(fileName)) continue;
                const noteDir = path.dirname(full);
                for (const ref of scanReferences(text)) {
                    if (isRemoteOrSpecial(ref.rawTarget)) continue;
                    const resolved = resolveTargetPath(ref.rawTarget, noteDir, dataRoot, wsRoot, fs, path);
                    if (resolved && path.resolve(resolved).toLowerCase() === targetAbs.toLowerCase()) {
                        notes.push(path.resolve(full));
                        break;
                    }
                }
            }
        }
    };
    walk(dataRoot, 0);
    return notes.sort((a, b) => a.localeCompare(b));
}

/** 附件移动后，把其它引用该附件的 Markdown 里的链接改到新位置（相对路径）。 */
export function rewriteAttachmentReferences(notePath: string, oldAttachmentAbs: string, newAttachmentAbs: string): number {
    const req = getNativeRequire();
    if (!req) return 0;
    let fs: any;
    let path: any;
    try {
        fs = req("fs");
        path = req("path");
    } catch {
        return 0;
    }
    const wsRoot = getWorkspacePath();
    const dataRoot = wsRoot ? path.join(wsRoot, "data") : "";
    let noteAbs = String(notePath || "");
    if (noteAbs.startsWith("/data/")) noteAbs = toSystemPath(noteAbs);
    if (!path.isAbsolute(noteAbs) && dataRoot) noteAbs = path.resolve(dataRoot, noteAbs);
    const oldAbs = path.resolve(oldAttachmentAbs);
    const newAbs = path.resolve(newAttachmentAbs);
    if (!/\.(?:md|markdown)$/i.test(noteAbs)) return 0;
    let text = "";
    try {
        text = fs.readFileSync(noteAbs, "utf8");
    } catch {
        return 0;
    }
    const noteDir = path.dirname(path.resolve(noteAbs));
    const refs = scanReferences(text);
    const replacements: Array<{start: number; end: number; text: string}> = [];
    for (const ref of refs) {
        if (isRemoteOrSpecial(ref.rawTarget)) continue;
        // 先按原始目标文本计算路径（不要求旧附件仍存在），支持移动完成后再改写其它引用它的笔记
        const decoded = decodeLinkTarget(ref.rawTarget).split("#")[0];
        let candidate = "";
        if (/^\/data\//i.test(decoded)) candidate = toSystemPath(decoded);
        else if (/^data\//i.test(decoded)) candidate = wsRoot ? path.join(wsRoot, decoded) : "";
        else if (/^file:\/\//i.test(decoded)) candidate = fileUrlToPath(decoded) || "";
        else if (path.isAbsolute(decoded)) candidate = decoded;
        else if (decoded) candidate = path.resolve(noteDir, decoded);
        const lexicalMatch = !!candidate && path.resolve(candidate).toLowerCase() === oldAbs.toLowerCase();
        const resolved = lexicalMatch ? oldAbs : resolveTargetPath(ref.rawTarget, noteDir, dataRoot, wsRoot, fs, path);
        if (!resolved || path.resolve(resolved).toLowerCase() !== oldAbs.toLowerCase()) continue;
        replacements.push({start: ref.targetStart, end: ref.targetEnd, text: relativeTargetFor(ref.rawTarget, ref.kind, newAbs, noteDir, path)});
    }
    if (!replacements.length) return 0;
    replacements.sort((a, b) => b.start - a.start || b.end - a.end);
    let newText = text;
    for (const r of replacements) newText = newText.slice(0, r.start) + r.text + newText.slice(r.end);
    try {
        fs.writeFileSync(noteAbs, newText, "utf8");
        return replacements.length;
    } catch {
        return 0;
    }
}

/** 行为摘要,用于消息/测试 */
export function summarizeOrganizeResult(r: OrganizeMarkdownResult): string {
    if (!r.ok && r.error) return r.error;
    const parts: string[] = [];
    if (r.moved) parts.push(`移动/合并 ${r.moved} 个附件`);
    if (r.skipped) parts.push(`${r.skipped} 个已在目标目录`);
    if (r.unresolved) parts.push(`${r.unresolved} 个引用未解析`);
    if (!parts.length) parts.push("没有发现可整理的本地附件");
    return parts.join(", ");
}

/** 文件名辅助(测试/界面展示用) */
export function attachmentBaseName(path: string): string {
    return basename(path);
}