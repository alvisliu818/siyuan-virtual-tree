// AI 对话的本地笔记检索(llm-hub RAG 的最小版)。
//
// 不引入向量库:按查询词在 Markdown 正文里的出现次数打分,取前几篇的
// 片段拼进 system 消息。用户勾选「引用相关笔记」才会扫描与发送。
// 限制:只扫 Markdown、单文件 512KB、最多 600 个文件、最多返回 3 篇;
// 不解析思源原生文档,不建立持久索引。
import {readDir, readTextFile} from "../api/file";
import {collectScanRoots} from "./wikilink";

export interface RagHit {
    path: string;
    score: number;
    snippet: string;
}

const MAX_FILES = 600;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HITS = 3;
const MAX_SNIPPET = 900;

const SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "assets", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes", "media",
]);
// 思源原生笔记本目录形如 20261006184719-k75sezg,里面是 .sy 二进制/JSON,
// 扫 Markdown 时整棵跳过,否则每篇文档一个子目录会把 readDir 拖到几秒。
const NATIVE_NOTEBOOK_RE = /^\d{14}-[a-z0-9]{7}$/;

// 同一会话的追问通常只换几个词:把读过的正文缓存 60 秒,避免每次重新拉 600 个文件。
// 最多缓存 600 个文本;只缓存能读且未超限的 Markdown。
const textCache = new Map<string, string>();
let cacheAt = 0;
const CACHE_TTL = 60_000;

function isMarkdown(path: string): boolean {
    return /\.(md|markdown)$/i.test(path);
}

function termsOf(query: string): string[] {
    const lower = query.toLowerCase();
    const out = new Set<string>();
    for (const t of lower.replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/)) {
        if (t.length >= 2) out.add(t);
    }
    // 中文没有空格:补 2 字/3 字滑窗,让「今天开会讨论」也能命中「开会」
    for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) || []) {
        if (run.length <= 3) out.add(run);
        else {
            for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
            for (let i = 0; i + 3 <= run.length; i++) out.add(run.slice(i, i + 3));
        }
    }
    return [...out].filter(t => t.length >= 2).slice(0, 20);
}

function countOf(haystack: string, needle: string): number {
    if (!needle) return 0;
    let n = 0;
    let at = 0;
    while ((at = haystack.indexOf(needle, at)) >= 0) {
        n++;
        at += needle.length;
    }
    return n;
}

function snippetAround(text: string, needles: string[]): string {
    const lower = text.toLowerCase();
    let at = -1;
    for (const n of needles) {
        const i = lower.indexOf(n);
        if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    if (at < 0) at = 0;
    const start = Math.max(0, at - 180);
    const end = Math.min(text.length, at + MAX_SNIPPET - 180);
    let s = text.slice(start, end).replace(/\r/g, "");
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    return (start > 0 ? "…" : "") + s + (end < text.length ? "…" : "");
}

async function rootsToScan(): Promise<string[]> {
    const roots = ["/data", ...collectScanRoots()];
    return [...new Set(roots)].filter(r => r && !(r.startsWith("/data/") && r !== "/data"));
}

export async function retrieveRelevantNotes(query: string, maxFiles = MAX_FILES): Promise<RagHit[]> {
    const terms = termsOf(query);
    if (!terms.length) return [];
    const queryLower = query.trim().toLowerCase();
    const roots = await rootsToScan();
    if (Date.now() - cacheAt > CACHE_TTL) {
        textCache.clear();
        cacheAt = Date.now();
    }
    let seen = 0;
    const hits: RagHit[] = [];

    const readOne = async (path: string): Promise<void> => {
        try {
            let text = textCache.get(path);
            if (text === undefined) {
                text = await readTextFile(path);
                if (!text || text.length > MAX_FILE_BYTES) return;
                textCache.set(path, text);
            }
            if (!text) return;
            const lower = text.toLowerCase();
            let score = 0;
            if (queryLower.length >= 2) score += countOf(lower, queryLower) * 8;
            for (const t of terms) score += Math.min(4, countOf(lower, t)) * Math.max(1, Math.min(3, t.length));
            if (score <= 0) return;
            hits.push({path, score, snippet: snippetAround(text, terms)});
        } catch {
            // 单个文件读失败不影响整体
        }
    };

    const walk = async (dir: string, depth: number): Promise<void> => {
        if (seen >= maxFiles || depth > 8) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        const files: string[] = [];
        for (const ent of entries) {
            if (seen >= maxFiles) break;
            const full = `${dir.replace(/\/$/, "")}/${ent.name}`;
            if (ent.isDir) {
                const name = ent.name.toLowerCase();
                if (SKIP_DIRS.has(name) || ent.name.startsWith(".") || NATIVE_NOTEBOOK_RE.test(ent.name)) continue;
                await walk(full, depth + 1);
            } else if (isMarkdown(full)) {
                seen++;
                files.push(full);
            }
        }
        // 控制并发:8 个一批
        for (let i = 0; i < files.length; i += 8) {
            await Promise.all(files.slice(i, i + 8).map(readOne));
        }
    };

    for (const root of roots) {
        if (seen >= maxFiles) break;
        await walk(root, 0);
        // /data 是主库,通常最先扫;已经找到 2 篇强相关就不再遍历外挂根,
        // 避免为了凑第 3 篇去读一个上万文件的外部目录(实测 5s+ → 1s 内)。
        if (hits.length >= 2) break;
    }
    return hits
        .sort((a, b) => b.score - a.score)
        .filter(h => h.score >= 4)
        .slice(0, MAX_HITS);
}

export function buildRagContext(hits: RagHit[]): string {
    if (!hits.length) return "";
    const parts = hits.map((h, i) =>
        `### 笔记 ${i + 1}: ${h.path}\n${h.snippet}`,
    );
    return `以下是用户笔记库中与问题相关的片段，仅作参考；如果片段与问题无关就不要引用，也不要编造片段里没有的内容。\n\n${parts.join("\n\n")}`;
}
