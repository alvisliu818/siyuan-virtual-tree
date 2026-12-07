// 属性画廊(vault-explorer 的思源轻量版)。
//
// 只读扫描 Markdown 的 YAML frontmatter,把顶层属性整理成可筛选的卡片数据:
//   - 扫描 /data 与当前挂载根,跳过插件/存储等系统目录;
//   - 解析标量、行内数组、块数组和常见引号;
//   - 识别 cover/image/banner 等封面字段与 tags;
//   - 不改文件,不做语义推断,字段值保持原始文本。
import {basename, dirname, extname, joinPath, normalizePath} from "./path";
import {readDir, readTextFile} from "../api/file";
import {collectScanRoots} from "./wikilink";
import {getIndexFilter} from "./config";
import {isPathIndexable} from "./index-filter";
import {resolveFrontmatterFile} from "./frontmatter-links";
import {currentScanVersion} from "./scan-cache";
import type {DirEntry} from "../types";

export interface PropertyNote {
    path: string;
    title: string;
    fields: Record<string, string>;
    tags: string[];
    cover: string;
    excerpt: string;
    updated: string;
    updatedMs: number;
}

export interface PropertyScanResult {
    notes: PropertyNote[];
    properties: {key: string; count: number}[];
    scanned: number;
    skipped: number;
    truncated: boolean;
}

const MAX_FILES = 3000;
const MAX_BYTES = 1024 * 1024;
const READ_CONCURRENCY = 8;
const COVER_KEYS = ["cover", "image", "banner", "poster", "thumbnail", "封面", "头图"];
const SKIP_FIELD_KEYS = new Set(["title", "tags", "tag", "cover", "image", "banner", "poster", "thumbnail", "封面", "头图"]);

function unquote(value: string): string {
    let v = String(value || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

// 行内数组: [a, "b", c]；普通标量去掉引号。返回数组形态方便 tags 复用。
function parseInlineList(value: string): string[] {
    const v = String(value || "").trim();
    if (!v.startsWith("[") || !v.endsWith("]")) return [];
    const body = v.slice(1, -1);
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (const ch of body) {
        if (quote) {
            if (ch === quote) quote = "";
            else cur += ch;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === ",") {
            const item = unquote(cur);
            if (item) out.push(item);
            cur = "";
            continue;
        }
        cur += ch;
    }
    const last = unquote(cur);
    if (last) out.push(last);
    return out;
}

function stripYamlComment(value: string): string {
    const v = String(value || "");
    let quote = "";
    for (let i = 0; i < v.length; i++) {
        const ch = v[i];
        if (quote) {
            if (ch === quote && v[i - 1] !== "\\") quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "#" && (i === 0 || /\s/.test(v[i - 1]))) return v.slice(0, i).trim();
    }
    return v.trim();
}

export function splitFrontmatter(text: string): {raw: string; body: string} | null {
    const src = String(text || "").replace(/^\uFEFF/, "");
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
    if (!m) return null;
    return {raw: m[1], body: src.slice(m[0].length)};
}

/** 解析顶层 YAML 标量/数组。嵌套映射只保留顶层的键,不尝试还原对象。 */
export function parsePropertyFields(raw: string): {fields: Record<string, string>; lists: Record<string, string[]>} {
    const fields: Record<string, string> = {};
    const lists: Record<string, string[]> = {};
    let currentKey = "";
    for (const line of String(raw || "").split(/\r?\n/)) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const item = /^\s*-\s+(.*)$/.exec(line);
        if (item && currentKey) {
            const value = unquote(stripYamlComment(item[1]));
            if (value) {
                lists[currentKey] = [...(lists[currentKey] || []), value];
                fields[currentKey] = (lists[currentKey] || []).join("、");
            }
            continue;
        }
        const kv = /^([^:\s][^:]*):(.*)$/.exec(line);
        if (!kv) continue;
        currentKey = kv[1].trim();
        if (!currentKey) continue;
        const value = stripYamlComment(kv[2]);
        const inline = parseInlineList(value);
        if (inline.length) {
            lists[currentKey] = inline;
            fields[currentKey] = inline.join("、");
        } else {
            fields[currentKey] = unquote(value);
        }
    }
    return {fields, lists};
}

function readTags(fields: Record<string, string>, lists: Record<string, string[]>): string[] {
    const raw = lists.tags || lists.tag || [];
    if (raw.length) return raw.map(t => t.replace(/^#+/, "").trim()).filter(Boolean);
    return String(fields.tags || fields.tag || "")
        .split(/[,，;；\s]+/)
        .map(t => t.replace(/^#+/, "").trim())
        .filter(Boolean);
}

export function updatedTimeMs(updated: string): number {
    const raw = String(updated || "").trim();
    if (!raw) return 0;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
        // readDir 的 updated 可能是秒也可能是毫秒:小于 1e12 按秒处理。
        return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

function pickCover(path: string, fields: Record<string, string>): string {
    let raw = "";
    for (const key of COVER_KEYS) {
        if (fields[key]) {
            raw = fields[key];
            break;
        }
    }
    if (!raw) return "";
    raw = raw.trim().replace(/^!?\[\[([^\]]+)\]\]$/, "$1").trim();
    if (!raw) return "";
    if (/^https?:\/\//i.test(raw) || /^data:image\//i.test(raw)) return raw;
    const resolved = resolveFrontmatterFile(path, raw);
    if (!resolved) return "";
    const p = resolved.replace(/\\/g, "/");
    if (/^\/assets\//i.test(p)) return p.split("/").map((seg, i) => i ? encodeURIComponent(seg) : seg).join("/");
    const asset = /(?:^|\/)data\/assets\/(.+)$/i.exec(p);
    if (asset) return `/assets/${asset[1].split("/").map(encodeURIComponent).join("/")}`;
    return "";
}

function excerptOf(body: string): string {
    const text = String(body || "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]]+)\]\]/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/[*_>~]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

export function parsePropertyNote(path: string, text: string, updated = ""): PropertyNote | null {
    const fm = splitFrontmatter(text);
    if (!fm) return null;
    const {fields, lists} = parsePropertyFields(fm.raw);
    if (!Object.keys(fields).length) return null;
    const title = String(fields.title || basename(path).replace(/\.md$/i, "")).trim() || basename(path);
    return {
        path,
        title,
        fields,
        tags: readTags(fields, lists),
        cover: pickCover(path, fields),
        excerpt: excerptOf(fm.body),
        updated,
        updatedMs: updatedTimeMs(updated),
    };
}

async function readInChunks<T, R>(
    items: T[],
    size: number,
    fn: (item: T) => Promise<R>,
    onChunk?: (done: number, total: number) => void,
): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) {
        const chunk = items.slice(i, i + size);
        out.push(...await Promise.all(chunk.map(fn)));
        onChunk?.(Math.min(i + size, items.length), items.length);
    }
    return out;
}

// 并发目录遍历(只服务属性扫描)。walkFiles 是串行递归,在思源内核 API 上
// 每个 readDir 约 200ms,几百个目录串起来要一两分钟;这里用固定并发池把
// 目录列举并行化,过滤规则仍复用默认黑白名单,结果与 walkFiles 一致。
const WALK_CONCURRENCY = 8;
const WALK_MAX_DEPTH = 20;

interface WalkFile { path: string; name: string; size: number; updated: string }

async function collectMarkdownFiles(
    roots: string[],
    maxFiles: number,
    maxDirs: number,
    onDir?: (dirs: number) => void,
): Promise<WalkFile[]> {
    const filter = getIndexFilter();
    const files: WalkFile[] = [];
    const queue: {dir: string; depth: number}[] = roots.map(dir => ({dir, depth: 0}));
    let dirs = 0;
    let active = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            if (files.length >= maxFiles || dirs >= maxDirs) return;
            const job = queue.shift();
            if (!job) {
                if (active === 0) return; // 没有在跑的任务也没有待办,收工
                await new Promise(r => setTimeout(r, 15));
                continue;
            }
            active++;
            dirs++;
            onDir?.(dirs);
            let entries: DirEntry[] = [];
            try {
                entries = await readDir(job.dir);
            } catch {
                entries = [];
            }
            for (const entry of entries) {
                if (files.length >= maxFiles) break;
                if (!entry.name) continue;
                const full = joinPath(job.dir, entry.name);
                if (entry.isDir) {
                    if (entry.name.startsWith(".") || job.depth >= WALK_MAX_DEPTH) continue;
                    if (!isPathIndexable(full, true, filter)) continue;
                    queue.push({dir: full, depth: job.depth + 1});
                } else {
                    if (extname(entry.name) !== ".md") continue;
                    if (entry.size > MAX_BYTES) continue;
                    if (!isPathIndexable(full, false, filter)) continue;
                    files.push({path: full, name: entry.name, size: entry.size, updated: entry.updated || ""});
                }
            }
            active--;
        }
    };

    await Promise.all(Array.from({length: WALK_CONCURRENCY}, () => worker()));
    return files;
}

export async function scanPropertyNotes(onProgress?: (done: number, total: number) => void): Promise<PropertyScanResult> {
    const roots = ["/data", ...collectScanRoots()];
    const seenRoot = new Set<string>();
    const picked: string[] = [];
    for (const root of roots) {
        const key = normalizePath(root);
        if (!key || seenRoot.has(key)) continue;
        // /data 已经覆盖它下面的挂载根,不重复扫描;外部挂载仍要补扫。
        if (key !== "/data" && key.startsWith("/data/")) continue;
        seenRoot.add(key);
        picked.push(root);
    }
    const files = await collectMarkdownFiles(picked, MAX_FILES, 6000, (dirs) => onProgress?.(dirs, 0));
    const unique = new Map<string, {path: string; name: string; size: number; updated: string}>();
    for (const file of files) unique.set(normalizePath(file.path), file);
    const list = [...unique.values()].sort((a, b) => a.path.localeCompare(b.path, "zh-CN"));
    let skipped = 0;
    onProgress?.(0, list.length);
    const notes = await readInChunks(list, READ_CONCURRENCY, async (file) => {
        try {
            const text = await readTextFile(file.path);
            const note = parsePropertyNote(file.path, text, file.updated);
            if (!note) skipped++;
            return note;
        } catch {
            skipped++;
            return null;
        }
    }, onProgress);
    const valid = notes.filter((n): n is PropertyNote => !!n);
    const counts = new Map<string, number>();
    for (const note of valid) {
        for (const key of Object.keys(note.fields)) {
            if (SKIP_FIELD_KEYS.has(key)) continue;
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }
    const properties = [...counts.entries()]
        .map(([key, count]) => ({key, count}))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, "zh-CN"));
    return {
        notes: valid,
        properties,
        scanned: list.length,
        skipped,
        truncated: list.length >= MAX_FILES,
    };
}

// ===== 扫描缓存 =====
// 属性画廊 / 属性查询 / 命令入口共用同一份扫描结果:3000 篇要读 1 分钟左右,
// 每次开对话框都重扫会让「输入一行查询」变成等待一分钟。同一时刻只允许一个
// 扫描在跑(并发请求共享同一个 Promise),完成后缓存 5 分钟。
const SCAN_CACHE_TTL = 5 * 60 * 1000;
let scanCache: {at: number; ver: number; data: PropertyScanResult} | null = null;
let scanInFlight: Promise<PropertyScanResult> | null = null;
const scanProgressListeners = new Set<(done: number, total: number) => void>();

/** 内容有变动(保存/删除笔记)时调用,让下一次查询重扫。 */
export function invalidatePropertyScan(): void {
    scanCache = null;
}

export function scanPropertyNotesCached(
    onProgress?: (done: number, total: number) => void,
    maxAge = SCAN_CACHE_TTL,
): Promise<PropertyScanResult> {
    const ver = currentScanVersion();
    if (scanCache && scanCache.ver === ver && Date.now() - scanCache.at < maxAge) {
        onProgress?.(scanCache.data.scanned, scanCache.data.scanned);
        return Promise.resolve(scanCache.data);
    }
    if (scanInFlight) {
        if (onProgress) scanProgressListeners.add(onProgress);
        return scanInFlight;
    }
    if (onProgress) scanProgressListeners.add(onProgress);
    const notify = (done: number, total: number) => {
        for (const fn of scanProgressListeners) {
            try {
                fn(done, total);
            } catch {
                /* 单个监听器异常不影响扫描 */
            }
        }
    };
    scanInFlight = scanPropertyNotes(notify)
        .then((data) => {
            scanCache = {at: Date.now(), ver, data};
            return data;
        })
        .finally(() => {
            scanInFlight = null;
            scanProgressListeners.clear();
        });
    return scanInFlight;
}

export function formatPropertyValue(note: PropertyNote, key: string): string {    return String(note.fields[key] || "").trim();
}

export function propertyFieldEntries(note: PropertyNote, limit = 3): {key: string; value: string}[] {
    return Object.entries(note.fields)
        .filter(([key, value]) => !SKIP_FIELD_KEYS.has(key) && String(value || "").trim())
        .slice(0, limit)
        .map(([key, value]) => ({key, value: String(value)}));
}

export function propertyCoverUrl(note: PropertyNote): string {
    return note.cover;
}

/** 卡片/筛选共用的纯文本摘要,避免把路径中的目录名当成标题。 */
export function propertySubtitle(note: PropertyNote): string {
    const dir = dirname(note.path);
    return dir ? dir.replace(/^\/data\/?/, "/") : "/";
}

export function propertyFileName(note: PropertyNote): string {
    return basename(note.path);
}
