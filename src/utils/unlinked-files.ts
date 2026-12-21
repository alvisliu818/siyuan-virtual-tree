// find-unlinked-files 完整扫描与清理：
// - 未链接文件（没有任何其他文件引用）
// - 失效链接（wikilink / Markdown 链接 / HTML 资源指向不存在的文件）
// - 空文件（0 字节或仅 frontmatter/空白）与空目录
// - 忽略文件/目录/标签/扩展名/链接到指定文件的来源
// - 生成报告文件、创建缺失文件、删除到回收站、归档并保留原路径
import {mkdir, readDir, readTextFile, renameFile, writeFile} from "../api/file";
import {deleteToTrash} from "./trash";
import {basename, dirname, extname, joinPath} from "./path";
import {collectScanRoots} from "./wikilink";
import {getBacklinkScanFilter} from "./config";
import {isPathIndexable} from "./index-filter";
import {isNativeFsAvailable, nativeStat} from "../api/native-fs";
import {toSystemPath} from "./system-path";

/** 规范路径但保留原始大小写（wikilink.normPath 会转小写，不能用于真实路径）。 */
function cleanPath(p: string): string {
    const replaced = String(p || "").replace(/\\/g, "/");
    const absolute = replaced.startsWith("/");
    const drive = /^[A-Za-z]:/.exec(replaced);
    const parts: string[] = [];
    for (const seg of replaced.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    const joined = parts.join("/");
    if (drive && !absolute) return joined;
    return absolute ? `/${joined}` : joined;
}

function fileSize(path: string, fallback: number): number {
    if (fallback > 0) return fallback;
    try {
        if (isNativeFsAvailable()) {
            const st = nativeStat(toSystemPath(path));
            if (st && Number.isFinite(st.size)) return Number(st.size);
        }
    } catch {
        // 无法获取时退回 0
    }
    return fallback;
}

export type OrphanScopeMode = "all" | "folder" | "parent" | "grandparent";

export interface OrphanScanScope {
    mode: OrphanScopeMode;
    /** 被点文件夹（候选范围）；留空视为整个挂载根。 */
    folder: string;
}

export interface OrphanSettings {
    version: number;
    /** 未链接扫描引用范围：all=整个库；folder/parent/grandparent=仅统计该范围来源的引用。 */
    scopeMode: OrphanScopeMode;
    scopeFolder: string;
    ignoreFiles: string;
    ignoreDirs: string;
    ignoreTags: string;
    ignoreLinkedTo: string;
    ignoreExts: string;
    outputFile: string;
    sortBy: "name" | "size";
    deleteExts: string;
    archiveExts: string;
    archiveFolder: string;
    /** 无标签文件扫描：忽略文件/目录、输出文件名（不含 .md） */
    withoutTagsIgnoreFiles: string;
    withoutTagsIgnoreDirs: string;
    withoutTagsOutputFile: string;
}

export interface OrphanFileItem {
    path: string;
    name: string;
    size: number;
    ext: string;
}

export interface BrokenLinkItem {
    id: string;
    sourcePath: string;
    sourceName: string;
    line: number;
    target: string;
    kind: "wiki" | "markdown";
    resolvedPath: string;
}

export interface EmptyFolderItem {
    path: string;
    name: string;
}

export interface OrphanScanResult {
    files: OrphanFileItem[];
    broken: BrokenLinkItem[];
    emptyFiles: OrphanFileItem[];
    emptyFolders: EmptyFolderItem[];
    withoutTags: OrphanFileItem[];
    scannedFiles: number;
    scannedDirs: number;
    truncated: boolean;
    roots: string[];
    /** 作用域扫描信息：引用来源范围（all 时为整个挂载根）。 */
    scopeMode: OrphanScopeMode;
    scopeFolder: string;
    scopeRoot: string | null;
    scopeLabel: string;
    scopeSources: number;
    candidateEntries: number;
    /** 落盘增量索引命中/重读的 Markdown 文件数 */
    cacheHits: number;
    cacheMisses: number;
}

const STORAGE_KEY = "syfe-unlinked-files-settings-v1";
const INDEX_CACHE_KEY = "syfe-unlinked-files-index-v1";
const INDEX_CACHE_VERSION = 1;
const INDEX_CACHE_MAX_FILES = 6000;

interface RawLinkRef {
    line: number;
    target: string;
    kind: "wiki" | "markdown";
}

interface OrphanExtractEntry {
    stamp: string;
    tags: string[];
    empty: boolean;
    refs: RawLinkRef[];
}

interface OrphanExtractCache {
    version: number;
    entries: Record<string, OrphanExtractEntry>;
}

function loadOrphanExtractCache(): Record<string, OrphanExtractEntry> {
    try {
        const raw = JSON.parse(localStorage.getItem(INDEX_CACHE_KEY) || "null");
        if (!raw || raw.version !== INDEX_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") return {};
        return raw.entries as Record<string, OrphanExtractEntry>;
    } catch {
        return {};
    }
}

function saveOrphanExtractCache(entries: Record<string, OrphanExtractEntry>): void {
    try {
        const keys = Object.keys(entries);
        let kept = entries;
        if (keys.length > INDEX_CACHE_MAX_FILES) {
            kept = {};
            for (const key of keys.slice(keys.length - INDEX_CACHE_MAX_FILES)) kept[key] = entries[key];
        }
        localStorage.setItem(INDEX_CACHE_KEY, JSON.stringify({version: INDEX_CACHE_VERSION, entries: kept} satisfies OrphanExtractCache));
    } catch {
        // localStorage 不可用或容量不足时退化为每次重读
    }
}

function orphanFileStamp(file: WalkedFile): string {
    try {
        if (isNativeFsAvailable()) {
            const st = nativeStat(toSystemPath(file.path));
            if (st) return `${Number(st.mtimeMs) || 0}|${Number(st.size) || file.size}`;
        }
    } catch {
        // 退回目录项 updated/size
    }
    return `${file.updated || ""}|${file.size}`;
}

export function clearOrphanExtractCache(): void {
    try {
        localStorage.removeItem(INDEX_CACHE_KEY);
    } catch {
        // ignore
    }
}

export const DEFAULT_ORPHAN_SETTINGS: OrphanSettings = {
    version: 1,
    scopeMode: "all",
    scopeFolder: "",
    ignoreFiles: "",
    ignoreDirs: "",
    ignoreTags: "",
    ignoreLinkedTo: "",
    ignoreExts: "",
    outputFile: "unlinked-files-report.md",
    sortBy: "name",
    deleteExts: "",
    archiveExts: "",
    archiveFolder: "archive",
    withoutTagsIgnoreFiles: "",
    withoutTagsIgnoreDirs: "",
    withoutTagsOutputFile: "files-without-tags",
};

function asText(v: any, fallback: string): string {
    return typeof v === "string" ? v : fallback;
}

export function normalizeOrphanSettings(raw: any): OrphanSettings {
    const src = raw && typeof raw === "object" ? raw : {};
    const rawScope = String(src.scopeMode || "all").toLowerCase();
    const scopeMode: OrphanScopeMode = rawScope === "folder" || rawScope === "parent" || rawScope === "grandparent"
        ? rawScope : "all";
    return {
        version: 1,
        scopeMode,
        scopeFolder: cleanPath(asText(src.scopeFolder, "").trim()),
        ignoreFiles: asText(src.ignoreFiles, DEFAULT_ORPHAN_SETTINGS.ignoreFiles),
        ignoreDirs: asText(src.ignoreDirs, DEFAULT_ORPHAN_SETTINGS.ignoreDirs),
        ignoreTags: asText(src.ignoreTags, DEFAULT_ORPHAN_SETTINGS.ignoreTags),
        ignoreLinkedTo: asText(src.ignoreLinkedTo, DEFAULT_ORPHAN_SETTINGS.ignoreLinkedTo),
        ignoreExts: asText(src.ignoreExts, DEFAULT_ORPHAN_SETTINGS.ignoreExts),
        outputFile: asText(src.outputFile, DEFAULT_ORPHAN_SETTINGS.outputFile) || DEFAULT_ORPHAN_SETTINGS.outputFile,
        sortBy: src.sortBy === "size" ? "size" : "name",
        deleteExts: asText(src.deleteExts, DEFAULT_ORPHAN_SETTINGS.deleteExts),
        archiveExts: asText(src.archiveExts, DEFAULT_ORPHAN_SETTINGS.archiveExts),
        archiveFolder: asText(src.archiveFolder, DEFAULT_ORPHAN_SETTINGS.archiveFolder) || DEFAULT_ORPHAN_SETTINGS.archiveFolder,
        withoutTagsIgnoreFiles: asText(src.withoutTagsIgnoreFiles, DEFAULT_ORPHAN_SETTINGS.withoutTagsIgnoreFiles),
        withoutTagsIgnoreDirs: asText(src.withoutTagsIgnoreDirs, DEFAULT_ORPHAN_SETTINGS.withoutTagsIgnoreDirs),
        withoutTagsOutputFile: (asText(src.withoutTagsOutputFile, DEFAULT_ORPHAN_SETTINGS.withoutTagsOutputFile) || DEFAULT_ORPHAN_SETTINGS.withoutTagsOutputFile).replace(/\.md$/i, ""),
    };
}

export function loadOrphanSettings(): OrphanSettings {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return {...DEFAULT_ORPHAN_SETTINGS};
        return normalizeOrphanSettings(JSON.parse(raw));
    } catch {
        return {...DEFAULT_ORPHAN_SETTINGS};
    }
}

export function saveOrphanSettings(next: OrphanSettings): OrphanSettings {
    const normalized = normalizeOrphanSettings(next);
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
        // 隐私模式/容量不足时不阻断使用
    }
    return normalized;
}

function linesOf(text: string): string[] {
    return String(text || "")
        .split(/[\r\n,，;；]+/)
        .map(s => s.trim())
        .filter(Boolean);
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledPatterns {
    exact: string[];
    regexes: RegExp[];
}

function compilePatterns(text: string): CompiledPatterns {
    const exact: string[] = [];
    const regexes: RegExp[] = [];
    for (const line of linesOf(text)) {
        const slash = /^\/(.+)\/([a-z]*)$/i.exec(line);
        if (slash) {
            try {
                regexes.push(new RegExp(slash[1], slash[2] || "i"));
                continue;
            } catch {
                // 非法正则退化为普通子串
            }
        }
        if (/[*?]/.test(line)) {
            const src = escapeRegExp(line.replace(/\\/g, "/"))
                .replace(/\\\*/g, ".*")
                .replace(/\\\?/g, ".");
            try {
                regexes.push(new RegExp(`(^|/)${src}($|/)`, "i"));
                continue;
            } catch {
                // 退化
            }
        }
        exact.push(line.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "").toLowerCase());
    }
    return {exact, regexes};
}

function patternMatches(path: string, compiled: CompiledPatterns, isDir: boolean): boolean {
    const p = cleanPath(path);
    const lower = p.toLowerCase();
    const base = basename(p).toLowerCase();
    for (const pat of compiled.exact) {
        if (!pat) continue;
        if (lower === pat || base === pat || lower.endsWith(`/${pat}`)) return true;
        if (isDir && lower.includes(`/${pat}/`)) return true;
    }
    return compiled.regexes.some(re => re.test(p));
}

function normalizeExtList(text: string): Set<string> {
    const out = new Set<string>();
    for (const line of linesOf(text)) {
        if (line === "*") {
            out.add("*");
            continue;
        }
        const ext = line.startsWith(".") ? line.toLowerCase() : `.${line.toLowerCase()}`;
        if (ext.length > 1) out.add(ext);
    }
    return out;
}

async function pathExists(path: string): Promise<boolean> {
    try {
        const entries = await readDir(dirname(path));
        if (!Array.isArray(entries)) return false;
        const name = basename(path).toLowerCase();
        return entries.some(e => !e.isDir && e.name.toLowerCase() === name);
    } catch {
        return false;
    }
}

function frontmatterTags(content: string): string[] {
    const tags: string[] = [];
    if (!content.startsWith("---")) return tags;
    const end = content.indexOf("\n---", 3);
    if (end < 0) return tags;
    const block = content.slice(3, end).replace(/\r/g, "");
    const lines = block.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const m = /^tags\s*:\s*(.*)$/i.exec(lines[i]);
        if (!m) continue;
        const inline = m[1].trim();
        if (inline) {
            const values = inline.replace(/^\[/, "").replace(/\]$/, "").split(/[,\s]+/);
            for (const v of values) {
                const tag = v.trim().replace(/^['"]|['"]$/g, "").replace(/^#/, "");
                if (tag) tags.push(tag);
            }
        } else {
            for (let j = i + 1; j < lines.length; j++) {
                const item = /^\s*-\s+(.+)$/.exec(lines[j]);
                if (!item) {
                    if (lines[j].trim() && !lines[j].trim().startsWith("#")) break;
                    continue;
                }
                const tag = item[1].trim().replace(/^['"]|['"]$/g, "").replace(/^#/, "");
                if (tag) tags.push(tag);
            }
        }
    }
    return tags;
}

function bodyTags(content: string): string[] {
    const out: string[] = [];
    const body = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
    const lines = body.replace(/\r\n?/g, "\n").split("\n");
    let fence = "";
    const re = /(^|[\s(（])#([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5/_-]*)/g;
    for (const rawLine of lines) {
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine);
        if (fenceMatch) {
            const mark = fenceMatch[1][0];
            if (!fence) fence = mark;
            else if (fence === mark) fence = "";
            continue;
        }
        if (fence) continue;
        // 去除行内代码，避免把 `#注释` 当成标签
        const line = rawLine.replace(/`[^`\n]*`/g, " ");
        const reLine = new RegExp(re.source, "g");
        let m: RegExpExecArray | null;
        while ((m = reLine.exec(line)) !== null) out.push(m[2]);
    }
    return out;
}

/** 提取 Markdown 的 frontmatter tags 与正文 #标签（去重，不带 #；跳过代码围栏/行内代码）。 */
export function extractMarkdownTags(content: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of [...frontmatterTags(content), ...bodyTags(content)]) {
        const tag = String(raw || "").trim().replace(/^#/, "");
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}

function hasIgnoredTags(tags: string[], ignoreTags: string[]): boolean {
    if (!ignoreTags.length || !tags.length) return false;
    const lowerTags = tags.map(t => t.toLowerCase());
    return ignoreTags.some(raw => {
        const target = raw.replace(/^#/, "").toLowerCase();
        return lowerTags.some(tag => tag === target || tag.startsWith(target + "/"));
    });
}

function hasIgnoredTag(content: string, ignoreTags: string[]): boolean {
    if (!ignoreTags.length) return false;
    return hasIgnoredTags(extractMarkdownTags(content), ignoreTags);
}

function isEmptyMarkdown(content: string): boolean {
    const withoutFrontmatter = content.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
    return withoutFrontmatter.trim() === "";
}

interface WalkedFile {
    path: string;
    name: string;
    size: number;
    updated: string;
}

interface WalkedDir {
    path: string;
    name: string;
    parent: string;
}

function isHiddenName(name: string): boolean {
    return name.startsWith(".") || name === "$RECYCLE.BIN" || name === "System Volume Information" || name === "node_modules";
}

async function walkRoot(
    root: string,
    settings: OrphanSettings,
    filter: ReturnType<typeof getBacklinkScanFilter>,
    out: {files: WalkedFile[]; dirs: WalkedDir[]},
    budget: {files: number; dirs: number; maxFiles: number; maxDirs: number},
): Promise<boolean> {
    let truncated = false;
    const ignoreDirs = compilePatterns(settings.ignoreDirs);
    const ignoreFiles = compilePatterns(settings.ignoreFiles);
    const ignoreExts = normalizeExtList(settings.ignoreExts);
    const outputPath = resolveOutputPath(settings, [root]);
    const outputNorm = cleanPath(outputPath).toLowerCase();
    const noTagsOutputNorm = cleanPath(resolveWithoutTagsOutputPath(settings, [root])).toLowerCase();

    const walk = async (dir: string, depth: number): Promise<void> => {
        if (truncated || depth > 20) {
            truncated = true;
            return;
        }
        if (budget.dirs >= budget.maxDirs || budget.files >= budget.maxFiles) {
            truncated = true;
            return;
        }
        budget.dirs++;
        let entries: {name: string; size: number; isDir: boolean; updated: string}[] = [];
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        for (const entry of entries) {
            if (isHiddenName(entry.name)) continue;
            const path = joinPath(dir, entry.name);
            const isDir = entry.isDir;
            if (isDir) {
                if (patternMatches(path, ignoreDirs, true)) continue;
                if (!isPathIndexable(path, true, filter)) continue;
                out.dirs.push({path, name: entry.name, parent: dir});
                await walk(path, depth + 1);
                continue;
            }
            if (budget.files >= budget.maxFiles) {
                truncated = true;
                return;
            }
            if (patternMatches(path, ignoreFiles, false)) continue;
            if (patternMatches(path, ignoreDirs, false)) continue;
            if (ignoreExts.has(extname(entry.name).toLowerCase())) continue;
            if (!isPathIndexable(path, false, filter)) continue;
            if (cleanPath(path).toLowerCase() === outputNorm) continue;
            if (cleanPath(path).toLowerCase() === noTagsOutputNorm) continue;
            if (/\.sy$/i.test(entry.name)) continue;
            budget.files++;
            const size = fileSize(path, Number(entry.size) || 0);
            out.files.push({path, name: entry.name, size, updated: entry.updated || ""});
        }
    };
    await walk(root, 0);
    return truncated;
}

function resolveNamedOutputPath(fileName: string, roots: string[], defaultName: string): string {
    let raw = String(fileName || defaultName).trim().replace(/\\/g, "/");
    if (!raw) raw = defaultName;
    if (!/\.md$/i.test(raw)) raw += ".md";
    if (raw.startsWith("/")) return raw;
    const base = roots[0] || "/data";
    return joinPath(base, raw);
}

function resolveOutputPath(settings: OrphanSettings, roots: string[]): string {
    return resolveNamedOutputPath(settings.outputFile, roots, DEFAULT_ORPHAN_SETTINGS.outputFile);
}

function resolveWithoutTagsOutputPath(settings: OrphanSettings, roots: string[]): string {
    return resolveNamedOutputPath(settings.withoutTagsOutputFile, roots, `${DEFAULT_ORPHAN_SETTINGS.withoutTagsOutputFile}.md`);
}

interface FileIndex {
    allPaths: Map<string, string>;            // lower path -> actual path
    byBase: Map<string, string[]>;            // lower basename -> actual path[]
    byStem: Map<string, string[]>;            // lower basename without ext -> actual path[]
}

function buildFileIndex(files: WalkedFile[]): FileIndex {
    const allPaths = new Map<string, string>();
    const byBase = new Map<string, string[]>();
    const byStem = new Map<string, string[]>();
    for (const file of files) {
        const p = cleanPath(file.path);
        const key = p.toLowerCase();
        allPaths.set(key, p);
        const base = basename(p).toLowerCase();
        const stem = base.replace(/\.[^.]+$/, "");
        const list = byBase.get(base) || [];
        list.push(p);
        byBase.set(base, list);
        const stems = byStem.get(stem) || [];
        stems.push(p);
        byStem.set(stem, stems);
    }
    return {allPaths, byBase, byStem};
}

interface RefHit {
    line: number;
    target: string;
    kind: "wiki" | "markdown";
    resolvedPath: string;
    exists: boolean;
}

function resolveWikiTarget(raw: string, sourcePath: string, index: FileIndex): {path: string; exists: boolean} {
    let target = raw.trim().replace(/\\/g, "/").replace(/^\.?\//, "");
    if (!target) return {path: "", exists: false};
    const lowerIndex = index;
    const tryPath = (candidate: string): string | null => {
        const norm = cleanPath(candidate);
        const hit = lowerIndex.allPaths.get(norm.toLowerCase());
        return hit || null;
    };
    const candidates: string[] = [];
    if (target.startsWith("/")) {
        candidates.push(target);
        if (!/\.[a-z0-9]+$/i.test(target)) candidates.push(`${target}.md`);
    } else if (target.includes("/")) {
        const rel = joinPath(dirname(sourcePath), target);
        candidates.push(rel);
        if (!/\.[a-z0-9]+$/i.test(target)) candidates.push(`${rel}.md`);
        candidates.push(target.startsWith("/data/") ? target : `/data/${target}`);
    } else {
        const base = basename(target).toLowerCase();
        for (const hit of index.byBase.get(base) || []) candidates.push(hit);
        if (!/\.[a-z0-9]+$/i.test(target)) {
            for (const hit of index.byBase.get(`${base}.md`) || []) candidates.push(hit);
            for (const hit of index.byStem.get(base) || []) candidates.push(hit);
        }
        const rel = joinPath(dirname(sourcePath), target);
        candidates.push(rel, `${rel}.md`);
    }
    for (const candidate of candidates) {
        const hit = tryPath(candidate);
        if (hit) return {path: hit, exists: true};
    }
    // 未命中：给出用于创建的目标路径
    let fallback = candidates[0] || joinPath(dirname(sourcePath), target);
    if (!/\.[a-z0-9]+$/i.test(fallback)) fallback += ".md";
    return {path: cleanPath(fallback), exists: false};
}

function resolveMarkdownTarget(raw: string, sourcePath: string, index: FileIndex): {path: string; exists: boolean} {
    let target = raw.trim();
    if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1).trim();
    // 去掉 title 后缀（解析阶段已尽量剥离）与片段/查询
    target = target.replace(/\s+(?:"[^"]*"|'[^']*')$/, "").trim();
    const hash = target.search(/[?#]/);
    if (hash >= 0) target = target.slice(0, hash);
    if (!target) return {path: "", exists: false};
    try {
        target = decodeURIComponent(target);
    } catch {
        // keep raw
    }
    target = target.replace(/\\/g, "/");
    if (/^(?:https?:|mailto:|data:|blob:|siyuan:|javascript:|tel:|\/\/)/i.test(target)) {
        return {path: "", exists: false};
    }
    const candidates: string[] = [];
    if (target.startsWith("/")) {
        candidates.push(target);
        if (!/\.[a-z0-9]+$/i.test(target)) candidates.push(`${target}.md`);
    } else {
        const rel = joinPath(dirname(sourcePath), target);
        candidates.push(rel);
        if (!/\.[a-z0-9]+$/i.test(target)) candidates.push(`${rel}.md`);
        candidates.push(target);
        if (!/\.[a-z0-9]+$/i.test(target)) candidates.push(`${target}.md`);
    }
    for (const candidate of candidates) {
        const hit = index.allPaths.get(cleanPath(candidate).toLowerCase());
        if (hit) return {path: hit, exists: true};
    }
    let fallback = candidates[0] || target;
    if (!/\.[a-z0-9]+$/i.test(fallback)) fallback += ".md";
    return {path: cleanPath(fallback), exists: false};
}

function extractRawRefs(content: string): RawLinkRef[] {
    const refs: RawLinkRef[] = [];
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    let fence = "";
    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine);
        if (fenceMatch) {
            const marker = fenceMatch[1][0];
            if (!fence) fence = marker;
            else if (marker === fence) fence = "";
            continue;
        }
        if (fence) continue;
        const line = rawLine.replace(/`[^`\n]*`/g, "");
        // wikilink
        const wikiRe = /!?\[\[([^\]\n]+)\]\]/g;
        let m: RegExpExecArray | null;
        while ((m = wikiRe.exec(line)) !== null) {
            const inner = m[1];
            const target = inner.split("|")[0].split("#")[0].trim();
            if (!target) continue;
            // 跳过明显的命名空间/外部协议
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) continue;
            refs.push({line: i + 1, target, kind: "wiki"});
        }
        // markdown link/image
        const mdRe = /!?\[[^\]\n]*\]\(\s*(?:<([^<>\n]*)>|([^)\s]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
        while ((m = mdRe.exec(line)) !== null) {
            const target = (m[1] ?? m[2] ?? "").trim();
            if (!target || /^(?:https?:|mailto:|data:|blob:|siyuan:|javascript:|tel:|\/\/)/i.test(target)) continue;
            refs.push({line: i + 1, target, kind: "markdown"});
        }
        // HTML src/href
        const attrRe = /\b(?:src|href)\s*=\s*["']([^"'#?]+)(?:[#?][^"']*)?["']/gi;
        while ((m = attrRe.exec(line)) !== null) {
            const target = m[1].trim();
            if (!target || /^(?:https?:|mailto:|data:|blob:|siyuan:|javascript:|tel:|\/\/|#)/i.test(target)) continue;
            refs.push({line: i + 1, target, kind: "markdown"});
        }
    }
    return refs;
}

function resolveRawRefs(rawRefs: RawLinkRef[], sourcePath: string, index: FileIndex): RefHit[] {
    const hits: RefHit[] = [];
    for (const ref of rawRefs) {
        const resolved = ref.kind === "wiki"
            ? resolveWikiTarget(ref.target, sourcePath, index)
            : resolveMarkdownTarget(ref.target, sourcePath, index);
        if (!resolved.path) continue;
        hits.push({
            line: ref.line,
            target: ref.target,
            kind: ref.kind,
            resolvedPath: resolved.path,
            exists: resolved.exists,
        });
    }
    return hits;
}

function parseRefs(
    content: string,
    sourcePath: string,
    index: FileIndex,
): RefHit[] {
    return resolveRawRefs(extractRawRefs(content), sourcePath, index);
}

function sortFiles(files: OrphanFileItem[], sortBy: "name" | "size"): OrphanFileItem[] {
    return [...files].sort((a, b) => {
        if (sortBy === "size") return b.size - a.size || a.path.localeCompare(b.path, "zh-CN");
        return a.path.localeCompare(b.path, "zh-CN");
    });
}

/** 路径大小写不敏感的前缀归属（root 本身也算）。 */
export function isOrphanPathInside(path: string, root: string): boolean {
    const p = cleanPath(path).toLowerCase();
    const r = cleanPath(root).toLowerCase().replace(/\/+$/, "");
    if (!r) return true;
    return p === r || p.startsWith(`${r}/`);
}

/** 作用域根：all 或空文件夹返回 null；parent/grandparent 逐级向上取父目录。 */
export function resolveOrphanScopeRoot(folder: string, mode: OrphanScopeMode): string | null {
    const f = cleanPath(folder || "");
    if (!f || mode === "all") return null;
    if (mode === "folder") return f;
    const parent = cleanPath(dirname(f));
    if (mode === "parent") return parent && parent !== f ? parent : f;
    const grand = cleanPath(dirname(parent));
    if (parent === f) return f;
    return grand && grand !== parent ? grand : parent || f;
}

export function orphanScopeLabel(folder: string, mode: OrphanScopeMode): string {
    if (mode === "all" || !cleanPath(folder || "")) return "整个库（所有挂载根）";
    const label: Record<Exclude<OrphanScopeMode, "all">, string> = {
        folder: "当前文件夹",
        parent: "父文件夹",
        grandparent: "祖父文件夹",
    };
    return `${label[mode]}：${cleanPath(folder)}`;
}

export async function scanOrphanFiles(opts: {
    roots?: string[];
    maxFiles?: number;
    maxDirs?: number;
    settings?: OrphanSettings;
    /** 作用域扫描：只在该文件夹内产生未链接候选，并且只统计指定范围的引用来源。 */
    scope?: Partial<OrphanScanScope>;
} = {}): Promise<OrphanScanResult> {
    const settings = normalizeOrphanSettings(opts.settings || loadOrphanSettings());
    const roots = (opts.roots && opts.roots.length ? opts.roots : collectScanRoots()).map(cleanPath).filter(Boolean);
    const scopeMode: OrphanScopeMode = opts.scope?.mode ?? settings.scopeMode ?? "all";
    const scopeFolder = cleanPath(String(opts.scope?.folder ?? settings.scopeFolder ?? "").trim());
    const scoped = scopeMode !== "all" && !!scopeFolder;
    const scopeRoot = scoped ? resolveOrphanScopeRoot(scopeFolder, scopeMode) : null;
    let scopeSources = 0;
    const budget = {
        files: 0,
        dirs: 0,
        maxFiles: opts.maxFiles ?? 5000,
        maxDirs: opts.maxDirs ?? 8000,
    };
    const filter = getBacklinkScanFilter();
    const walked: {files: WalkedFile[]; dirs: WalkedDir[]} = {files: [], dirs: []};
    let truncated = false;
    for (const root of roots) {
        if (budget.files >= budget.maxFiles || budget.dirs >= budget.maxDirs) {
            truncated = true;
            break;
        }
        if (await walkRoot(root, settings, filter, walked, budget)) truncated = true;
    }
    const index = buildFileIndex(walked.files);
    const ignoreLinkedTo = compilePatterns(settings.ignoreLinkedTo);
    const ignoreTags = linesOf(settings.ignoreTags).map(t => t.replace(/^#/, ""));
    const noTagsIgnoreFiles = compilePatterns(settings.withoutTagsIgnoreFiles);
    const noTagsIgnoreDirs = compilePatterns(settings.withoutTagsIgnoreDirs);
    const linkedByOther = new Set<string>();
    const hubLinkedSources = new Set<string>();
    const broken: BrokenLinkItem[] = [];
    const brokenSeen = new Set<string>();
    const markedNonEmpty = new Set<string>();
    const emptyFiles: OrphanFileItem[] = [];
    const withoutTags: OrphanFileItem[] = [];

    const mdFiles = walked.files.filter(f => /\.(md|markdown)$/i.test(f.name));
    const extractCache = loadOrphanExtractCache();
    const nextExtractCache: Record<string, OrphanExtractEntry> = {};
    let cacheHits = 0;
    let cacheMisses = 0;
    for (const file of mdFiles) {
        const normSource = cleanPath(file.path);
        const inRefScope = !scopeRoot || isOrphanPathInside(normSource, scopeRoot);
        if (inRefScope) scopeSources++;
        const cacheKey = normSource.toLowerCase();
        const stamp = orphanFileStamp(file);
        const cached = extractCache[cacheKey];
        let extract: OrphanExtractEntry;
        if (cached && cached.stamp === stamp && Array.isArray(cached.tags) && Array.isArray(cached.refs)) {
            extract = cached;
            cacheHits++;
        } else {
            let content = "";
            try {
                content = await readTextFile(file.path);
            } catch {
                continue;
            }
            if (content.length > 2_000_000) continue;
            extract = {
                stamp,
                tags: extractMarkdownTags(content),
                empty: isEmptyMarkdown(content),
                refs: extractRawRefs(content),
            };
            cacheMisses++;
        }
        nextExtractCache[cacheKey] = extract;
        if (!extract.tags.length
            && !patternMatches(normSource, noTagsIgnoreFiles, false)
            && !patternMatches(normSource, noTagsIgnoreDirs, false)) {
            withoutTags.push({
                path: normSource,
                name: file.name,
                size: file.size,
                ext: extname(file.name).toLowerCase(),
            });
        }
        if (hasIgnoredTags(extract.tags, ignoreTags)) {
            hubLinkedSources.add(normSource); // 使用了忽略标签：不进入未链接列表
        } else if (extract.empty) {
            emptyFiles.push({
                path: normSource,
                name: file.name,
                size: file.size,
                ext: extname(file.name).toLowerCase(),
            });
        } else {
            markedNonEmpty.add(normSource);
        }
        const hits = inRefScope ? resolveRawRefs(extract.refs, file.path, index) : [];
        for (const hit of hits) {
            if (hit.exists) {
                const targetNorm = cleanPath(hit.resolvedPath);
                if (targetNorm.toLowerCase() !== normSource.toLowerCase()) {
                    linkedByOther.add(targetNorm.toLowerCase());
                }
                if (ignoreLinkedTo.exact.length || ignoreLinkedTo.regexes.length) {
                    const targetLower = targetNorm.toLowerCase();
                    const targetBase = basename(targetNorm).toLowerCase();
                    const matchedHub = ignoreLinkedTo.exact.some(pat => !pat || targetLower === pat || targetLower.endsWith(`/${pat}`) || targetBase === pat)
                        || ignoreLinkedTo.regexes.some(re => re.test(targetNorm));
                    if (matchedHub) hubLinkedSources.add(normSource);
                }
            } else if (!/\.(png|jpe?g|gif|webp|svg|mp4|webm|mp3|wav|pdf|zip)$/i.test(hit.resolvedPath)) {
                // 非资源型断链（附件缺失也列出，但去重）
                const key = `${normSource.toLowerCase()}|${hit.line}|${hit.target}|${hit.kind}`;
                if (!brokenSeen.has(key)) {
                    brokenSeen.add(key);
                    broken.push({
                        id: key,
                        sourcePath: normSource,
                        sourceName: file.name,
                        line: hit.line,
                        target: hit.target,
                        kind: hit.kind,
                        resolvedPath: hit.resolvedPath,
                    });
                }
            }
        }
    }

    // 其他 0 字节文件也列入空文件（Markdown 已在上面按内容判断）
    for (const file of walked.files) {
        if (/\.(md|markdown)$/i.test(file.name)) continue;
        if (file.size === 0) {
            const ext = extname(file.name).toLowerCase();
            emptyFiles.push({path: cleanPath(file.path), name: file.name, size: 0, ext});
        }
    }

    const orphanFiles: OrphanFileItem[] = [];
    const emptyPathSet = new Set(emptyFiles.map(f => f.path.toLowerCase()));
    let candidateEntries = 0;
    for (const file of walked.files) {
        const path = cleanPath(file.path);
        const key = path.toLowerCase();
        if (scoped && !isOrphanPathInside(path, scopeFolder)) continue;
        candidateEntries++;
        if (linkedByOther.has(key)) continue;
        if (hubLinkedSources.has(key)) continue;
        if (emptyPathSet.has(key)) continue;
        orphanFiles.push({
            path,
            name: file.name,
            size: file.size,
            ext: extname(file.name).toLowerCase(),
        });
    }

    // 空目录：子树内没有任何文件
    const childrenByDir = new Map<string, string[]>();
    for (const dir of walked.dirs) {
        const parent = cleanPath(dir.parent);
        const list = childrenByDir.get(parent) || [];
        list.push(cleanPath(dir.path));
        childrenByDir.set(parent, list);
    }
    const filesByDir = new Map<string, number>();
    for (const file of walked.files) {
        const d = cleanPath(dirname(file.path));
        filesByDir.set(d, (filesByDir.get(d) || 0) + 1);
    }
    const dirHasFilesCache = new Map<string, boolean>();
    const dirHasFiles = (dir: string, visiting = new Set<string>()): boolean => {
        const key = dir.toLowerCase();
        if (dirHasFilesCache.has(key)) return dirHasFilesCache.get(key)!;
        if (visiting.has(key)) return false;
        visiting.add(key);
        if ((filesByDir.get(dir) || 0) > 0) {
            dirHasFilesCache.set(key, true);
            return true;
        }
        for (const child of childrenByDir.get(dir) || []) {
            if (dirHasFiles(child, visiting)) {
                dirHasFilesCache.set(key, true);
                return true;
            }
        }
        dirHasFilesCache.set(key, false);
        return false;
    };
    const emptyFolders: EmptyFolderItem[] = [];
    for (const dir of walked.dirs) {
        const path = cleanPath(dir.path);
        if (!dirHasFiles(path)) emptyFolders.push({path, name: dir.name});
    }
    emptyFolders.sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path, "zh-CN"));
    broken.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath, "zh-CN") || a.line - b.line);
    if (!scopeRoot && walked.files.length) {
        saveOrphanExtractCache(nextExtractCache);
    } else if (Object.keys(nextExtractCache).length) {
        for (const [key, value] of Object.entries(nextExtractCache)) extractCache[key] = value;
        saveOrphanExtractCache(extractCache);
    }

    return {
        files: sortFiles(orphanFiles, settings.sortBy),
        broken,
        emptyFiles: sortFiles(emptyFiles, settings.sortBy),
        emptyFolders,
        withoutTags: sortFiles(withoutTags, "name"),
        scannedFiles: walked.files.length,
        scannedDirs: walked.dirs.length,
        truncated,
        roots,
        scopeMode: scoped ? scopeMode : "all",
        scopeFolder: scoped ? scopeFolder : "",
        scopeRoot,
        scopeLabel: orphanScopeLabel(scopeFolder, scoped ? scopeMode : "all"),
        scopeSources,
        candidateEntries,
        cacheHits,
        cacheMisses,
    };
}

export function buildOrphanReport(result: OrphanScanResult, settings: OrphanSettings): string {
    const lines: string[] = [];
    lines.push("# Unlinked files report", "");
    lines.push(`- 生成时间：${new Date().toISOString()}`);
    lines.push(`- 扫描文件：${result.scannedFiles}，扫描目录：${result.scannedDirs}${result.truncated ? "（达到上限，已截断）" : ""}`);
    lines.push("");
    lines.push(`## Orphaned files (${result.files.length})`, "");
    for (const f of result.files) {
        lines.push(`- [${f.name}](${f.path}) (${formatSize(f.size)})`);
    }
    if (!result.files.length) lines.push("（无）");
    lines.push("");
    lines.push(`## Broken links (${result.broken.length})`, "");
    for (const b of result.broken) {
        lines.push(`- ${b.sourcePath}:${b.line} → \`${b.target}\`（缺失：${b.resolvedPath}）`);
    }
    if (!result.broken.length) lines.push("（无）");
    lines.push("");
    lines.push(`## Empty files (${result.emptyFiles.length})`, "");
    for (const f of result.emptyFiles) lines.push(`- [${f.name}](${f.path})`);
    if (!result.emptyFiles.length) lines.push("（无）");
    lines.push("");
    lines.push(`## Empty folders (${result.emptyFolders.length})`, "");
    for (const d of result.emptyFolders) lines.push(`- \`${d.path}\``);
    if (!result.emptyFolders.length) lines.push("（无）");
    lines.push("");
    return lines.join("\n");
}

export function buildWithoutTagsReport(result: OrphanScanResult): string {
    const lines: string[] = [];
    lines.push("# Files without tags", "");
    lines.push(`- 生成时间：${new Date().toISOString()}`);
    lines.push(`- 扫描文件：${result.scannedFiles} 个；无标签 Markdown：${result.withoutTags.length} 个`);
    lines.push("");
    for (const f of result.withoutTags) lines.push(`- [[${f.path}]]`);
    if (!result.withoutTags.length) lines.push("（无）");
    lines.push("");
    return lines.join("\n");
}

export function formatSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export async function writeOrphanReport(
    result: OrphanScanResult,
    settings: OrphanSettings,
    outputPath?: string,
): Promise<string> {
    const target = outputPath || resolveOutputPath(settings, result.roots);
    const dir = dirname(target);
    if (dir) {
        try {
            await mkdir(dir);
        } catch {
            // 目录已存在或无需创建
        }
    }
    await writeFile(target, buildOrphanReport(result, settings));
    return target;
}

export async function writeWithoutTagsReport(
    result: OrphanScanResult,
    settings: OrphanSettings,
    outputPath?: string,
): Promise<string> {
    const target = outputPath || resolveWithoutTagsOutputPath(settings, result.roots);
    const dir = dirname(target);
    if (dir) {
        try {
            await mkdir(dir);
        } catch {
            // 目录已存在或无需创建
        }
    }
    await writeFile(target, buildWithoutTagsReport(result));
    return target;
}

export async function createMissingFileFromLink(link: BrokenLinkItem): Promise<string> {
    let target = cleanPath(link.resolvedPath || "");
    if (!target) throw new Error("链接目标为空");
    if (!/\.[a-z0-9]+$/i.test(target)) target += ".md";
    const dir = dirname(target);
    if (dir) {
        try {
            await mkdir(dir);
        } catch {
            // ignore
        }
    }
    await writeFile(target, "");
    return target;
}

export async function deleteOrphanPaths(
    items: {path: string; isDir?: boolean}[],
    settings?: OrphanSettings,
): Promise<{deleted: string[]; failed: {path: string; error: string}[]}> {
    const allowed = settings ? normalizeExtList(settings.deleteExts) : new Set<string>();
    const deleted: string[] = [];
    const failed: {path: string; error: string}[] = [];
    for (const item of items) {
        const ext = extname(item.path).toLowerCase();
        if (!item.isDir && allowed.size && !allowed.has("*") && !allowed.has(ext)) {
            failed.push({path: item.path, error: `扩展名 ${ext || "(无)"} 不在删除白名单`});
            continue;
        }
        try {
            await deleteToTrash(item.path, item.isDir === true);
            deleted.push(item.path);
        } catch (e) {
            failed.push({path: item.path, error: (e as Error)?.message || String(e)});
        }
    }
    return {deleted, failed};
}

export async function archiveOrphanPaths(
    items: {path: string; isDir?: boolean}[],
    settings: OrphanSettings,
    roots: string[] = [],
): Promise<{archived: {from: string; to: string}[]; failed: {path: string; error: string}[]}> {
    const allowed = normalizeExtList(settings.archiveExts);
    const folder = String(settings.archiveFolder || "").trim().replace(/\\/g, "/");
    if (!folder) return {archived: [], failed: items.map(i => ({path: i.path, error: "未设置归档目录"}))};
    const archiveRoot = folder.startsWith("/") ? folder : joinPath(roots[0] || "/data", folder);
    const archived: {from: string; to: string}[] = [];
    const failed: {path: string; error: string}[] = [];
    const rootList = roots.map(r => cleanPath(r).replace(/\/+$/, ""));
    for (const item of items) {
        const ext = extname(item.path).toLowerCase();
        if (!item.isDir && allowed.size && !allowed.has("*") && !allowed.has(ext)) {
            failed.push({path: item.path, error: `扩展名 ${ext || "(无)"} 不在归档白名单`});
            continue;
        }
        let rel = basename(item.path);
        for (const root of rootList) {
            if (item.path.startsWith(root + "/")) {
                rel = item.path.slice(root.length + 1);
                break;
            }
        }
        let dest = joinPath(archiveRoot, rel);
        try {
            const dir = dirname(dest);
            if (dir) {
                try {
                    await mkdir(dir);
                } catch {
                    // ignore
                }
            }
            // 目标已存在时追加序号，避免覆盖
            let candidate = dest;
            let n = 1;
            for (;;) {
                if (!(await pathExists(candidate))) break;
                const base = candidate.replace(/(\.[^./]+)?$/, "");
                const ext = extname(candidate);
                candidate = `${base}-${n++}${ext}`;
                if (n > 100) break;
            }
            await renameFile(item.path, candidate);
            archived.push({from: item.path, to: candidate});
        } catch (e) {
            failed.push({path: item.path, error: (e as Error)?.message || String(e)});
        }
    }
    return {archived, failed};
}