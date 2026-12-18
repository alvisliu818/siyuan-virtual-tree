// 局域网同步历史的内容快照:每次实际同步生成一个独立的 per-run JSON 文件。
//
// 为什么不复用同步版本库:
//   版本库是单份 JSON、每次 flush 整份重写;批量同步时给每个文件补一条会把
//   主线程卡死(实测已到 80MB+)。这里只在每轮同步结束时写一个小文件:
//     /external/siyuan-virtual-tree/lan-sync-history-<runId>.json
//   每轮最多记录 24 个文件、单侧最多 128KB 文本,默认只留 100 轮,
//   清空/淘汰同步记录时顺手删除对应快照文件。
import {loadLocalStateJson, removeLocalState, saveLocalStateJson} from "./local-state";

export const LAN_HISTORY_MAX_FILES = 24;
export const LAN_HISTORY_MAX_SIDE_BYTES = 128 * 1024;
const LAN_HISTORY_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

export type LanHistoryOp = "added" | "modified" | "deleted";

export interface LanHistoryFileEntry {
    rel: string;
    op: LanHistoryOp;
    /** UTF-8 文本;undefined 表示该侧不存在或不是可解码文本 */
    before?: string;
    after?: string;
    sizeBefore?: number;
    sizeAfter?: number;
}

export interface LanHistoryDoc {
    version: 1;
    runId: string;
    taskId: string;
    createdAt: number;
    files: LanHistoryFileEntry[];
    /** 超过每轮上限/非文本而未保存内容的改动数 */
    omitted?: number;
}

export function newLanHistoryRunId(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function lanHistoryFileName(runId: string): string {
    const safe = String(runId || "")
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 80) || "run";
    return `lan-sync-history-${safe}.json`;
}

function textBytes(text: string | undefined): number {
    if (text === undefined) return 0;
    try {
        return new TextEncoder().encode(text).length;
    } catch {
        return text.length;
    }
}

export interface LanHistoryCollector {
    /** 在读取旧内容/安排快照前调用:超出单侧大小或每轮文件数时返回 false */
    canCapture(rel: string, size?: number): boolean;
    record(entry: LanHistoryFileEntry): void;
    count(): number;
    doc(runId: string, taskId: string): LanHistoryDoc | null;
}

export function createLanHistoryCollector(): LanHistoryCollector {
    const files: LanHistoryFileEntry[] = [];
    let omitted = 0;
    let totalBytes = 0;

    const hasRel = (rel: string): boolean => files.some(f => f.rel === rel);

    return {
        canCapture(rel: string, size?: number): boolean {
            if (!rel) return false;
            if (typeof size === "number" && Number.isFinite(size) && size > LAN_HISTORY_MAX_SIDE_BYTES) {
                omitted++;
                return false;
            }
            if (hasRel(rel)) return true;
            if (files.length >= LAN_HISTORY_MAX_FILES || totalBytes >= LAN_HISTORY_MAX_TOTAL_BYTES) {
                omitted++;
                return false;
            }
            return true;
        },

        record(entry: LanHistoryFileEntry): void {
            if (!entry.rel) return;
            if (entry.before === undefined && entry.after === undefined) {
                omitted++;
                return;
            }
            const beforeBytes = textBytes(entry.before);
            const afterBytes = textBytes(entry.after);
            if (beforeBytes > LAN_HISTORY_MAX_SIDE_BYTES || afterBytes > LAN_HISTORY_MAX_SIDE_BYTES) {
                omitted++;
                return;
            }
            const existing = files.find(f => f.rel === entry.rel);
            if (existing) {
                const prevBytes = textBytes(existing.before) + textBytes(existing.after);
                const nextBefore = existing.before ?? entry.before;
                const nextAfter = entry.after ?? existing.after;
                const nextBytes = textBytes(nextBefore) + textBytes(nextAfter);
                if (totalBytes - prevBytes + nextBytes > LAN_HISTORY_MAX_TOTAL_BYTES) {
                    omitted++;
                    return;
                }
                existing.op = existing.op === "added" && entry.op === "modified" ? "added" : entry.op;
                existing.before = nextBefore;
                existing.after = nextAfter;
                existing.sizeBefore = existing.sizeBefore ?? entry.sizeBefore;
                existing.sizeAfter = entry.sizeAfter ?? existing.sizeAfter;
                totalBytes = Math.max(0, totalBytes - prevBytes + nextBytes);
                return;
            }
            if (files.length >= LAN_HISTORY_MAX_FILES) {
                omitted++;
                return;
            }
            const nextBytes = beforeBytes + afterBytes;
            if (totalBytes + nextBytes > LAN_HISTORY_MAX_TOTAL_BYTES) {
                omitted++;
                return;
            }
            files.push({...entry});
            totalBytes += nextBytes;
        },

        count(): number {
            return files.length;
        },

        doc(runId: string, taskId: string): LanHistoryDoc | null {
            if (!files.length) return null;
            return {
                version: 1,
                runId,
                taskId,
                createdAt: Date.now(),
                files: files.map(f => ({...f})),
                ...(omitted > 0 ? {omitted} : {}),
            };
        },
    };
}

export async function saveLanHistoryDocLocal(doc: LanHistoryDoc): Promise<void> {
    await saveLocalStateJson(lanHistoryFileName(doc.runId), doc);
}

export function sanitizeLanHistoryDoc(raw: unknown, expectedRunId?: string): LanHistoryDoc | null {
    if (!raw || typeof raw !== "object") return null;
    const x = raw as any;
    const runId = String(x.runId || expectedRunId || "");
    if (!runId || !Array.isArray(x.files)) return null;
    const files: LanHistoryFileEntry[] = [];
    for (const item of x.files) {
        if (!item || typeof item !== "object") continue;
        const rel = String(item.rel || "");
        const op: LanHistoryOp = item.op === "added" ? "added" : item.op === "deleted" ? "deleted" : "modified";
        if (!rel) continue;
        const before = typeof item.before === "string" && item.before.length <= LAN_HISTORY_MAX_SIDE_BYTES * 2 ? item.before : undefined;
        const after = typeof item.after === "string" && item.after.length <= LAN_HISTORY_MAX_SIDE_BYTES * 2 ? item.after : undefined;
        files.push({
            rel,
            op,
            ...(before !== undefined ? {before} : {}),
            ...(after !== undefined ? {after} : {}),
            ...(Number.isFinite(Number(item.sizeBefore)) ? {sizeBefore: Number(item.sizeBefore)} : {}),
            ...(Number.isFinite(Number(item.sizeAfter)) ? {sizeAfter: Number(item.sizeAfter)} : {}),
        });
        if (files.length >= LAN_HISTORY_MAX_FILES) break;
    }
    const omitted = Number(x.omitted);
    return {
        version: 1,
        runId,
        taskId: String(x.taskId || ""),
        createdAt: Number(x.createdAt) || 0,
        files,
        ...(omitted > 0 ? {omitted} : {}),
    };
}

export async function loadLanHistoryDocLocal(runId: string): Promise<LanHistoryDoc | null> {
    const raw = await loadLocalStateJson<any>(lanHistoryFileName(runId));
    return sanitizeLanHistoryDoc(raw, runId);
}

export async function removeLanHistoryDocLocal(runId: string): Promise<void> {
    await removeLocalState(lanHistoryFileName(runId));
}