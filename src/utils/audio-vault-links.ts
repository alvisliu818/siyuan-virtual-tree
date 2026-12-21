// 音频文件全库链接更新（参考 audio-recorder utils/LinkUpdater.ts 与 Conversion/Split 收尾流程）。
//
// 与旧版只改「当前可见笔记」不同：转换、切分、清理产出新音频后，扫描工作空间
// /data 下所有 .md 文件（不读不写 .sy），按 Obsidian 风格的链接/嵌入匹配原音频：
//   - ![[音频]] / [[音频]]（含别名与 #子路径）
//   - ![标签](路径/URL) / [标签](路径/URL)
//   - <audio>/<video> src=...
// 支持三种链接动作：none 不动、replace 替换为产物（多产物逐个列出）、after 保留原链接并追加产物。
// frontmatter 属性里的链接无法可靠放多个链接，只计数不改写；代码围栏里的示例不处理。
// 删除源文件前要求使用 replace 且没有未更新的正文链接，避免留下断链。
import {readDir, readTextFile, removeFile, writeFile} from "../api/file";
import {buildFileRefMd, buildFileRefUrl} from "./file-ref";
import {getVisibleEditableMarkdownContent, saveMarkdownTabInstance} from "../tabs/markdown-tab";

export const AUDIO_LINK_ACTION = {
    None: "none",
    Replace: "replace",
    After: "after",
} as const;

export type AudioLinkAction = (typeof AUDIO_LINK_ACTION)[keyof typeof AUDIO_LINK_ACTION];

export const AUDIO_LINK_ACTIONS: readonly AudioLinkAction[] = [
    AUDIO_LINK_ACTION.Replace,
    AUDIO_LINK_ACTION.After,
    AUDIO_LINK_ACTION.None,
];

export function normalizeAudioLinkAction(raw: unknown): AudioLinkAction {
    return AUDIO_LINK_ACTIONS.find(action => action === raw) ?? AUDIO_LINK_ACTION.Replace;
}

export type AudioLinkMatchKind = "wiki" | "markdown" | "html";

export interface AudioLinkMatch {
    index: number;
    length: number;
    text: string;
    kind: AudioLinkMatchKind;
    /** wiki/markdown 是否带 ! 前缀；html 恒为 true */
    embed: boolean;
    target: string;
    /** wiki 链接 # 后面的子路径（含 # 本身，没有为空串） */
    subpath: string;
}

export interface AudioLinkRewriteOptions {
    notePath: string;
    sourcePath: string;
    newPaths: readonly string[];
    action: AudioLinkAction;
}

export interface AudioLinkRewritePlan {
    content: string;
    changed: boolean;
    matched: number;
    rewritten: number;
    frontmatterReferences: number;
}

export interface VaultAudioLinkUpdateResult {
    scannedNotes: number;
    updatedNotes: number;
    updatedReferences: number;
    frontmatterReferences: number;
    skippedReferences: number;
    failedNotes: number;
    updatedPaths: string[];
    errors: string[];
}

export interface VaultAudioLinkUpdateOptions {
    /** 扫描根目录，默认 /data（测试可指定 /data/notes 等） */
    baseDir?: string;
    excludePaths?: readonly string[];
    maxFiles?: number;
}

export interface VisibleAudioLinkResult {
    path: string;
    matched: number;
    rewritten: number;
    inserted: boolean;
    saved: boolean;
}

export interface FinalizeAudioOutputOptions {
    linkAction?: AudioLinkAction;
    deleteSource?: boolean;
    baseDir?: string;
    excludePaths?: readonly string[];
    maxFiles?: number;
}

export interface FinalizeAudioOutputResult {
    linkAction: AudioLinkAction;
    visibleNote: VisibleAudioLinkResult | null;
    vaultLink: VaultAudioLinkUpdateResult | null;
    updatedPaths: string[];
    sourceKept: boolean;
    sourceKeptReason?: string;
    linkError?: string;
}

const VAULT_SKIP_DIRS = new Set([
    ".siyuan", "storage", "plugins", "temp", "trash", "history", "widgets",
    "emojis", "snippets", "themes", "appearance", "conf", "node_modules",
]);

function toSlash(raw: string): string {
    return String(raw ?? "").replace(/\\/g, "/");
}

function baseNameOf(path: string): string {
    const p = toSlash(path).replace(/\/+$/, "");
    const i = p.lastIndexOf("/");
    return i >= 0 ? p.slice(i + 1) : p;
}

function dirNameOf(path: string): string {
    const p = toSlash(path);
    const i = p.lastIndexOf("/");
    return i >= 0 ? p.slice(0, i) : "";
}

export function normalizeAudioRefPath(raw: string): string {
    let s = String(raw ?? "").trim();
    if (!s) return "";
    if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
    s = toSlash(s);
    try {
        s = decodeURIComponent(s);
    } catch {
        // 保留原样
    }
    s = s.replace(/^file:\/{2,3}/i, "");
    if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
    const cut = s.search(/[?#]/);
    if (cut >= 0) s = s.slice(0, cut);
    return s.replace(/\/+/g, "/");
}

function collapseSegments(path: string): string {
    const s = toSlash(path);
    const absolute = s.startsWith("/");
    const driveMatch = /^[a-zA-Z]:/.exec(s);
    const stack: string[] = [];
    const rest = driveMatch ? s.slice(2) : s;
    for (const seg of rest.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
            else if (!absolute && !driveMatch) stack.push("..");
            continue;
        }
        stack.push(seg);
    }
    return `${driveMatch ? driveMatch[0] : (absolute ? "" : "")}${absolute ? "/" : ""}${stack.join("/")}`.replace(/^([a-zA-Z]:)\/+/g, "$1/");
}

/** 判断目标链接是否指向 sourcePath；支持绝对本地/工作空间路径、相对笔记路径与同名文件。 */
export function audioReferenceTargetMatchesSource(targetRaw: string, notePath: string, sourcePath: string): boolean {
    const raw = String(targetRaw ?? "").trim();
    if (!raw) return false;
    const target = normalizeAudioRefPath(raw);
    const source = normalizeAudioRefPath(sourcePath);
    if (!target || !source) return false;
    const tl = target.toLowerCase();
    const sl = source.toLowerCase();
    if (tl === sl) return true;
    if (!target.includes("/")) return baseNameOf(source).toLowerCase() === tl;
    if (/^[a-zA-Z]:\//.test(target) || target.startsWith("/")) {
        const noLead = tl.replace(/^\/+/, "");
        return sl === tl || sl.endsWith(`/${noLead}`) || sl.endsWith(tl) || tl.endsWith(sl);
    }
    const noteNorm = normalizeAudioRefPath(notePath);
    const dir = dirNameOf(noteNorm);
    const combined = collapseSegments(`${dir}/${target}`);
    if (combined.toLowerCase() === sl) return true;
    const noLead = tl.replace(/^\/+/, "");
    return sl.endsWith(`/${combined.replace(/^\/+/, "").toLowerCase()}`) || sl.endsWith(`/${noLead}`);
}

interface FrontmatterBounds {
    start: number;
    end: number;
}

function frontmatterBounds(content: string): FrontmatterBounds | null {
    const startMatch = /^(?:\uFEFF)?---[ \t]*\r?\n/.exec(content);
    if (!startMatch) return null;
    const start = startMatch[0].length;
    const rest = content.slice(start);
    const closeMatch = /(?:^|\r?\n)---[ \t]*(?:\r?\n|$)/.exec(rest);
    if (!closeMatch) return null;
    return {start, end: start + closeMatch.index + closeMatch[0].length};
}

interface TextRange {
    start: number;
    end: number;
}

function fencedCodeRanges(content: string): TextRange[] {
    const ranges: TextRange[] = [];
    const lineRe = /[^\r\n]*(?:\r?\n|$)/g;
    let fenceChar = "";
    let fenceLen = 0;
    let fenceStart = 0;
    let offset = 0;
    let m: RegExpExecArray | null;
    while ((m = lineRe.exec(content))) {
        const line = m[0];
        if (!line) break;
        const lineStart = offset;
        const lineEnd = offset + line.length;
        offset = lineEnd;
        const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (!fenceChar) {
            if (open) {
                fenceChar = open[1][0];
                fenceLen = open[1].length;
                fenceStart = lineStart;
            }
            continue;
        }
        const closeRe = fenceChar === "`" ? /^\s{0,3}(`{3,})\s*\r?\n?$/ : /^\s{0,3}(~{3,})\s*\r?\n?$/;
        const close = closeRe.exec(line);
        if (close && close[1].length >= fenceLen) {
            ranges.push({start: fenceStart, end: lineEnd});
            fenceChar = "";
            fenceLen = 0;
        }
    }
    if (fenceChar) ranges.push({start: fenceStart, end: content.length});
    return ranges;
}

function inRanges(index: number, ranges: readonly TextRange[]): boolean {
    return ranges.some(r => index >= r.start && index < r.end);
}

/** 找出笔记正文中指向 sourcePath 的全部音频链接/嵌入（含普通链接与 HTML 媒体标签）。 */
export function findAudioReferences(text: string, notePath: string, sourcePath: string): AudioLinkMatch[] {
    const content = String(text ?? "");
    const fenced = fencedCodeRanges(content);
    const matches: AudioLinkMatch[] = [];
    let m: RegExpExecArray | null;

    const wikiRe = /(!?)\[\[([^\[\]\n]+)\]\]/g;
    while ((m = wikiRe.exec(content))) {
        if (inRanges(m.index, fenced)) continue;
        const raw = m[2];
        const noAlias = raw.split("|")[0];
        const hashAt = noAlias.indexOf("#");
        const target = (hashAt >= 0 ? noAlias.slice(0, hashAt) : noAlias).trim();
        if (!audioReferenceTargetMatchesSource(target, notePath, sourcePath)) continue;
        matches.push({
            index: m.index,
            length: m[0].length,
            text: m[0],
            kind: "wiki",
            embed: m[1] === "!",
            target,
            subpath: hashAt >= 0 ? noAlias.slice(hashAt) : "",
        });
    }

    const mdRe = /(!?)\[([^\]\n]*)\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
    while ((m = mdRe.exec(content))) {
        if (inRanges(m.index, fenced)) continue;
        const targetRaw = m[3];
        if (!audioReferenceTargetMatchesSource(targetRaw, notePath, sourcePath)) continue;
        const hashAt = m[0].indexOf("#");
        matches.push({
            index: m.index,
            length: m[0].length,
            text: m[0],
            kind: "markdown",
            embed: m[1] === "!",
            target: targetRaw,
            subpath: hashAt >= 0 ? "#" : "",
        });
    }

    const htmlRe = /<(audio|video)\b[^>]*\bsrc\s*=\s*(["'])([^"']+)\2[^>]*>/gi;
    while ((m = htmlRe.exec(content))) {
        if (inRanges(m.index, fenced)) continue;
        const targetRaw = m[3];
        if (!audioReferenceTargetMatchesSource(targetRaw, notePath, sourcePath)) continue;
        matches.push({
            index: m.index,
            length: m[0].length,
            text: m[0],
            kind: "html",
            embed: true,
            target: targetRaw,
            subpath: "",
        });
    }

    matches.sort((a, b) => a.index - b.index);
    return matches;
}

function isReferenceAloneOnLine(content: string, index: number, length: number): boolean {
    const lineStart = content.lastIndexOf("\n", index - 1) + 1;
    const newlineAfter = content.indexOf("\n", index + length);
    const lineEnd = newlineAfter === -1 ? content.length : newlineAfter;
    return content.slice(lineStart, index).trim() === "" && content.slice(index + length, lineEnd).trim() === "";
}

function htmlTagFor(match: AudioLinkMatch, newPath: string): string {
    const tag = /^<video\b/i.test(match.text) ? "video" : "audio";
    const url = buildFileRefUrl({path: newPath});
    return `<${tag} controls src="${url}"></${tag}>`;
}

function buildNewLinks(match: AudioLinkMatch, newPaths: readonly string[]): string[] {
    const paths = newPaths.map(p => String(p ?? "").trim()).filter(Boolean);
    if (match.kind === "wiki") {
        const prefix = match.embed ? "!" : "";
        return paths.map(p => `${prefix}[[${baseNameOf(p)}]]`);
    }
    if (match.kind === "html") {
        return paths.map(p => htmlTagFor(match, p));
    }
    const prefix = match.embed ? "!" : "";
    return paths.map(p => {
        const label = baseNameOf(p);
        return `${prefix}${buildFileRefMd({path: p, label})}`;
    });
}

/** 纯函数：计算一篇笔记按链接动作改写后的内容与计数。 */
export function planAudioLinkRewrite(contentInput: string, options: AudioLinkRewriteOptions): AudioLinkRewritePlan {
    const content = String(contentInput ?? "");
    const action = normalizeAudioLinkAction(options.action);
    const newPaths = (options.newPaths || []).map(p => String(p ?? "").trim()).filter(Boolean);
    if (action === AUDIO_LINK_ACTION.None || !newPaths.length) {
        return {content, changed: false, matched: 0, rewritten: 0, frontmatterReferences: 0};
    }
    const fm = frontmatterBounds(content);
    const all = findAudioReferences(content, options.notePath, options.sourcePath);
    let frontmatterReferences = 0;
    const body: AudioLinkMatch[] = [];
    for (const match of all) {
        if (fm && match.index >= fm.start && match.index < fm.end) {
            frontmatterReferences++;
        } else {
            body.push(match);
        }
    }
    if (!body.length) {
        return {content, changed: body.length > 0, matched: 0, rewritten: 0, frontmatterReferences};
    }
    let rewritten = content;
    let count = 0;
    let skipped = 0;
    for (let i = body.length - 1; i >= 0; i--) {
        const match = body[i];
        if (rewritten.slice(match.index, match.index + match.length) !== match.text) {
            skipped++;
            continue;
        }
        const sep = isReferenceAloneOnLine(rewritten, match.index, match.length) ? "\n" : " ";
        let replacement = "";
        if (action === AUDIO_LINK_ACTION.After) {
            replacement = match.text + sep + buildNewLinks(match, newPaths).join(sep);
        } else if (match.kind === "html" && newPaths.length === 1) {
            const url = buildFileRefUrl({path: newPaths[0]});
            replacement = match.text.replace(/(\bsrc\s*=\s*)(["'])([^"']*)\2/i, (_all, prefix, quote) => `${prefix}${quote}${url}${quote}`);
        } else {
            replacement = buildNewLinks(match, newPaths).join(sep);
        }
        rewritten = rewritten.slice(0, match.index) + replacement + rewritten.slice(match.index + match.length);
        count++;
    }
    return {
        content: rewritten,
        changed: count > 0 && rewritten !== content,
        matched: body.length,
        rewritten: count,
        frontmatterReferences,
    };
}

/** 列出工作空间 baseDir 下所有 .md/.markdown 文件（跳过内部目录与符号链接；不触碰 .sy）。 */
export async function listVaultMarkdownFiles(options: {baseDir?: string; maxFiles?: number} = {}): Promise<string[]> {
    const baseDir = String(options.baseDir || "/data").replace(/\/+$/, "") || "/data";
    const maxFiles = Math.max(1, Math.floor(Number(options.maxFiles) || 20000));
    const out: string[] = [];
    const stack: string[] = [baseDir];
    while (stack.length && out.length < maxFiles) {
        const dir = stack.pop() as string;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            continue;
        }
        const dirs: string[] = [];
        for (const ent of entries || []) {
            if (out.length >= maxFiles) break;
            const name = String((ent as any)?.name || "");
            if (!name || name.startsWith(".")) continue;
            const full = `${dir.replace(/\/+$/, "")}/${name}`;
            if ((ent as any)?.isDir) {
                if (dir === baseDir && VAULT_SKIP_DIRS.has(name.toLowerCase())) continue;
                if ((ent as any)?.isSymlink) continue;
                dirs.push(full);
                continue;
            }
            if (/\.(md|markdown)$/i.test(name)) out.push(full);
        }
        for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]);
    }
    return out.sort();
}

function pathKey(path: string): string {
    return toSlash(path).replace(/\/+$/, "").toLowerCase();
}

/**
 * 扫描工作空间所有 .md 文件并按动作改写对 sourcePath 的链接。
 * 单篇读取/写入失败会记入 failedNotes/errors 并继续其它笔记，调用方据此决定是否保留源文件。
 */
export async function updateAudioLinksInVault(
    _plugin: any,
    sourcePath: string,
    newPaths: readonly string[],
    action: AudioLinkAction | string,
    options: VaultAudioLinkUpdateOptions = {},
): Promise<VaultAudioLinkUpdateResult> {
    const normalizedAction = normalizeAudioLinkAction(action);
    const result: VaultAudioLinkUpdateResult = {
        scannedNotes: 0,
        updatedNotes: 0,
        updatedReferences: 0,
        frontmatterReferences: 0,
        skippedReferences: 0,
        failedNotes: 0,
        updatedPaths: [],
        errors: [],
    };
    const targets = (newPaths || []).map(p => String(p ?? "").trim()).filter(Boolean);
    if (normalizedAction === AUDIO_LINK_ACTION.None || !targets.length || !String(sourcePath || "").trim()) {
        return result;
    }
    const excludes = new Set((options.excludePaths || []).map(pathKey));
    const files = await listVaultMarkdownFiles({baseDir: options.baseDir, maxFiles: options.maxFiles});
    for (const file of files) {
        if (excludes.has(pathKey(file))) continue;
        result.scannedNotes++;
        let text = "";
        try {
            text = await readTextFile(file);
        } catch (e: any) {
            result.failedNotes++;
            result.errors.push(`${file}: ${String(e?.message || e)}`);
            continue;
        }
        const plan = planAudioLinkRewrite(text, {
            notePath: file,
            sourcePath,
            newPaths: targets,
            action: normalizedAction,
        });
        result.frontmatterReferences += plan.frontmatterReferences;
        result.skippedReferences += Math.max(0, plan.matched - plan.rewritten);
        if (!plan.changed) continue;
        try {
            await writeFile(file, plan.content);
            result.updatedNotes++;
            result.updatedReferences += plan.rewritten;
            result.updatedPaths.push(file);
        } catch (e: any) {
            result.failedNotes++;
            result.errors.push(`${file}: ${String(e?.message || e)}`);
        }
    }
    return result;
}

/** 优先更新当前可见可编辑 Markdown 页签（保留编辑器中未落盘内容与撤销栈）。 */
export async function applyAudioLinksToVisibleNote(
    plugin: any,
    sourcePath: string,
    newPaths: readonly string[],
    action: AudioLinkAction | string,
): Promise<VisibleAudioLinkResult | null> {
    const normalizedAction = normalizeAudioLinkAction(action);
    if (normalizedAction === AUDIO_LINK_ACTION.None) return null;
    let info: ReturnType<typeof getVisibleEditableMarkdownContent> = null;
    try {
        info = getVisibleEditableMarkdownContent(plugin);
    } catch {
        info = null;
    }
    if (!info) return null;
    const plan = planAudioLinkRewrite(info.text, {
        notePath: info.path,
        sourcePath,
        newPaths,
        action: normalizedAction,
    });
    if (!plan.changed) return null;
    let applied = false;
    try {
        applied = !!(info.tab as any)?._replaceMarkdown?.(plan.content);
    } catch {
        applied = false;
    }
    if (!applied) return null;
    const saved = await saveMarkdownTabInstance(info.tab);
    return {
        path: info.path,
        matched: plan.matched,
        rewritten: plan.rewritten,
        inserted: normalizedAction === AUDIO_LINK_ACTION.After,
        saved,
    };
}

/**
 * 转换/切分/清理的共用收尾：先更新可见笔记，再全库扫描其余 .md；
 * 只有 replace 且链接全部更新成功时才删除源文件，否则保留并返回中文原因。
 */
export async function finalizeAudioOutputLinks(
    plugin: any,
    sourcePath: string,
    newPaths: readonly string[],
    options: FinalizeAudioOutputOptions = {},
): Promise<FinalizeAudioOutputResult> {
    const linkAction = normalizeAudioLinkAction(options.linkAction);
    const targets = (newPaths || []).map(p => String(p ?? "").trim()).filter(Boolean);
    let visibleNote: VisibleAudioLinkResult | null = null;
    let vaultLink: VaultAudioLinkUpdateResult | null = null;
    let linkError: string | undefined;
    const updatedPaths: string[] = [];
    if (linkAction !== AUDIO_LINK_ACTION.None && targets.length) {
        try {
            visibleNote = await applyAudioLinksToVisibleNote(plugin, sourcePath, targets, linkAction);
            if (visibleNote?.path) updatedPaths.push(visibleNote.path);
        } catch (e: any) {
            visibleNote = null;
        }
        try {
            const exclude = [...(options.excludePaths || [])];
            if (visibleNote?.path) exclude.push(visibleNote.path);
            vaultLink = await updateAudioLinksInVault(plugin, sourcePath, targets, linkAction, {
                baseDir: options.baseDir,
                excludePaths: exclude,
                maxFiles: options.maxFiles,
            });
            for (const p of vaultLink.updatedPaths) {
                if (!updatedPaths.some(x => pathKey(x) === pathKey(p))) updatedPaths.push(p);
            }
        } catch (e: any) {
            linkError = String(e?.message || e);
        }
    }
    let sourceKept = false;
    let sourceKeptReason: string | undefined;
    if (options.deleteSource) {
        if (linkAction !== AUDIO_LINK_ACTION.Replace) {
            sourceKept = true;
            sourceKeptReason = "仅在替换源链接时才会删除源文件，已保留源文件";
        } else if (linkError || (vaultLink && (vaultLink.skippedReferences > 0 || vaultLink.failedNotes > 0))) {
            sourceKept = true;
            sourceKeptReason = linkError
                ? `更新笔记链接失败（${linkError}），已保留源文件`
                : "部分笔记链接未能更新，已保留源文件";
        } else {
            try {
                await removeFile(sourcePath);
            } catch (e: any) {
                sourceKept = true;
                sourceKeptReason = `源文件删除失败（${String(e?.message || e)}），已保留源文件`;
            }
        }
    }
    return {linkAction, visibleNote, vaultLink, updatedPaths, sourceKept, sourceKeptReason, linkError};
}