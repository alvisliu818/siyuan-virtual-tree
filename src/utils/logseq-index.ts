// Logseq 块 id 的跨文件索引（md-editor 最小版的补充）
//
// ((block-id)) 先在同一文件里找；找不到时按需扫描 /data 下的 Markdown，
// 最多 800 篇、单篇 512KB，结果缓存 60 秒。只读，不写回任何文件。
import {readTextFile} from "../api/file";
import {findLogseqBlock, type LogseqBlockInfo} from "./logseq";
import {walkFiles} from "./wikilink";

export interface LogseqBlockHit extends LogseqBlockInfo {
    path: string;
}

const CACHE_MS = 60_000;
const MAX_FILES = 800;
const MAX_SIZE = 512 * 1024;
const CONCURRENCY = 6;

let cache: {at: number; map: Map<string, LogseqBlockHit>} | null = null;
let building: Promise<Map<string, LogseqBlockHit>> | null = null;

async function buildIndex(): Promise<Map<string, LogseqBlockHit>> {
    const files: {path: string; name: string; size: number}[] = [];
    await walkFiles("/data", files as any, {
        maxFiles: MAX_FILES * 2,
        maxDirs: 4000,
        exts: new Set([".md"]),
        maxBytes: MAX_SIZE,
    }, true);
    const candidates = files
        .filter((file) => /\.md$/i.test(file.name || "") && (!file.size || file.size <= MAX_SIZE))
        .slice(0, MAX_FILES);
    const map = new Map<string, LogseqBlockHit>();
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < candidates.length) {
            const file = candidates[cursor++]!;
            try {
                const text = await readTextFile(file.path);
                if (!/id::/i.test(text)) continue;
                const lines = text.split(/\r?\n/);
                for (const line of lines) {
                    const m = /^\s*id::\s*([A-Za-z0-9_-]+)\s*$/i.exec(line);
                    if (!m) continue;
                    const id = m[1]!.toLowerCase();
                    if (map.has(id)) continue;
                    const info = findLogseqBlock(lines, id);
                    if (info) map.set(id, {path: file.path, ...info});
                }
            } catch {
                // 单个文件读取失败不影响其它文件
            }
        }
    };
    await Promise.all(Array.from({length: CONCURRENCY}, worker));
    return map;
}

/** 跨文件查找 `id::` 所属列表块；找不到返回 null。 */
export async function findLogseqBlockAnywhere(id: string): Promise<LogseqBlockHit | null> {
    const wanted = String(id || "").trim().toLowerCase();
    if (!wanted) return null;
    if (!cache || Date.now() - cache.at > CACHE_MS) {
        if (!building) {
            building = buildIndex()
                .then((map) => {
                    cache = {at: Date.now(), map};
                    return map;
                })
                .finally(() => {
                    building = null;
                });
        }
        await building;
    }
    return cache?.map.get(wanted) || null;
}

/** 手动清空索引（测试/重载用）。 */
export function clearLogseqBlockIndex(): void {
    cache = null;
    building = null;
}
