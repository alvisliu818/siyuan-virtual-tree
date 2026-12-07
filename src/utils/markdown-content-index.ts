// 快速切换的正文索引：按需读取 Markdown，缓存 60 秒；控制文件数/单文件/总字符上限。
import {readTextFile} from "../api/file";
import {extname} from "./path";

export interface MarkdownContentFile {
    path: string;
    name: string;
    /** 原文（已截断），用于生成摘要 */
    text: string;
    /** 小写正文，用于匹配 */
    lower: string;
}

export interface MarkdownContentIndex {
    files: MarkdownContentFile[];
    /** 因文件数/总字符上限被截断 */
    truncated: boolean;
    /** 实际尝试读取的文件数 */
    scanned: number;
}

const CACHE_MS = 60_000;
const MAX_FILES = 300;
const MAX_CHARS_PER_FILE = 80_000;
const MAX_TOTAL_CHARS = 12_000_000;

let cache: {key: string; at: number; value: MarkdownContentIndex} | null = null;

function stripFrontmatter(text: string): string {
    if (!/^---\r?\n/.test(text)) return text;
    const end = text.indexOf("\n---", 3);
    if (end < 0) return text;
    const after = text.indexOf("\n", end + 4);
    return after >= 0 ? text.slice(after + 1) : "";
}

function usableMarkdown(path: string, text: string): boolean {
    if (!text || text.length < 2) return false;
    const trimmed = text.trim();
    return !(trimmed.startsWith("{") && /"code"\s*:/.test(trimmed));
}

export function clearMarkdownContentCache(): void {
    cache = null;
}

/**
 * 读取 Markdown 正文索引。取消时返回 null；进度回调只用于 UI 提示。
 */
export async function loadMarkdownContentIndex(
    paths: string[],
    onProgress?: (done: number, total: number) => void,
    isCancelled?: () => boolean,
): Promise<MarkdownContentIndex | null> {
    const candidates = paths
        .filter((p) => {
            const ext = extname(p);
            return ext === ".md" || ext === ".markdown";
        })
        .slice(0, MAX_FILES);
    const key = candidates.join("\n");
    if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.value;

    const files: MarkdownContentFile[] = [];
    let totalChars = 0;
    let truncated = candidates.length < paths.filter((p) => {
        const ext = extname(p);
        return ext === ".md" || ext === ".markdown";
    }).length;
    let scanned = 0;
    for (let i = 0; i < candidates.length; i++) {
        if (isCancelled?.()) return null;
        const path = candidates[i]!;
        scanned++;
        onProgress?.(i + 1, candidates.length);
        if (totalChars >= MAX_TOTAL_CHARS) {
            truncated = true;
            break;
        }
        let raw: string;
        try {
            raw = await readTextFile(path);
        } catch {
            continue;
        }
        if (!usableMarkdown(path, raw)) continue;
        const text = stripFrontmatter(raw).slice(0, MAX_CHARS_PER_FILE);
        if (!text) continue;
        const remaining = MAX_TOTAL_CHARS - totalChars;
        const clipped = text.length > remaining ? text.slice(0, remaining) : text;
        totalChars += clipped.length;
        files.push({
            path,
            name: path.split(/[\\/]/).pop() || path,
            text: clipped,
            lower: clipped.toLowerCase(),
        });
    }
    if (isCancelled?.()) return null;
    const value: MarkdownContentIndex = {files, truncated, scanned};
    cache = {key, at: Date.now(), value};
    return value;
}
