// 本地文件历史(file-history):Markdown 每次真正落盘前保存上一版正文。
//
// 存储按路径哈希分目录,单文件最多 30 版、正文上限 1.5MB;相同内容不重复存。
// 只记录,不自动恢复;恢复动作由历史面板写成「恢复副本」,避免和已打开的编辑器抢写。
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename} from "../utils/path";

export interface HistoryEntry {
    at: number;
    reason: string;
    content: string;
}

const ROOT = "/data/storage/petal/siyuan-virtual-tree/file-history";
const MAX_ENTRIES = 30;
const MAX_BYTES = 1_500_000;

function hashPath(path: string): string {
    let h = 2166136261;
    const text = path.replace(/\\/g, "/").toLowerCase();
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const safe = basename(text).replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_").slice(0, 60) || "note";
    return `${(h >>> 0).toString(16)}-${safe}`;
}

function indexPath(path: string): string {
    return `${ROOT}/${hashPath(path)}/index.json`;
}

async function ensureDir(dir: string): Promise<void> {
    const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 已存在
        }
    }
}

export async function listFileHistory(path: string): Promise<HistoryEntry[]> {
    try {
        const raw = await readTextFile(indexPath(path));
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return [];
        return arr
            .filter((e: any) => e && typeof e.content === "string" && Number.isFinite(Number(e.at)))
            .map((e: any) => ({at: Number(e.at), reason: String(e.reason || "save"), content: e.content}))
            .sort((a, b) => b.at - a.at);
    } catch {
        return [];
    }
}

export async function saveFileHistory(path: string, content: string, reason = "save"): Promise<boolean> {
    if (!content || content.length > MAX_BYTES) return false;
    const list = await listFileHistory(path);
    if (list[0]?.content === content) return false;
    list.unshift({at: Date.now(), reason, content});
    const trimmed = list.slice(0, MAX_ENTRIES);
    try {
        const index = `${ROOT}/${hashPath(path)}`;
        await ensureDir(index);
        await writeFile(`${index}/index.json`, JSON.stringify(trimmed));
        return true;
    } catch (e) {
        console.warn("[file-history] 写入失败", e);
        return false;
    }
}

export async function clearFileHistory(path: string): Promise<void> {
    try {
        const index = `${ROOT}/${hashPath(path)}`;
        await writeFile(`${index}/index.json`, "[]");
    } catch {
        // ignore
    }
}

export function historySize(entries: HistoryEntry[]): number {
    return entries.reduce((n, e) => n + e.content.length, 0);
}
