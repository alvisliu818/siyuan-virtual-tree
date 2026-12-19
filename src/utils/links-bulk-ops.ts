// 批量链接转换的操作历史与撤销（参考 better-markdown-links 的批量提交/撤销能力）。
// 不依赖宿主是否为 Git 仓库：每次批量转换前已把原文件备份到 /data/trash/links-convert/<id>/，
// 这里只记录操作清单与转换后内容指纹；撤销时只恢复“转换后未被再次修改”的文件，避免覆盖用户新编辑。
import {readTextFile, removeFile, writeFile} from "../api/file";

export interface LinkBulkFileRecord {
    path: string;
    /** 备份目录下的文件名（路径转义后） */
    backupFile: string;
    changes: number;
    /** 转换后内容的 FNV-1a 指纹，用于撤销前校验文件是否被再次修改 */
    resultHash: string;
}

export interface LinkBulkOperation {
    id: string;
    createdAt: number;
    mode: string;
    scope: string;
    backupDir: string;
    files: LinkBulkFileRecord[];
    createdNotes: string[];
    undone?: boolean;
    undoneAt?: number;
    restoredCount?: number;
    skippedCount?: number;
    removedNotes?: number;
    keptNotes?: number;
}

export interface UndoLinkBulkResult {
    restored: number;
    skipped: number;
    removedNotes: number;
    keptNotes: number;
    skippedPaths: string[];
    op: LinkBulkOperation;
}

const STORAGE_KEY = "syfe-links-bulk-ops-v1";
const MAX_OPS = 40;

export function flatBackupName(path: string): string {
    return String(path || "").replace(/^\/+/, "").replace(/[:\\/*?"<>|]/g, "_");
}

export function contentHash(text: string): string {
    let hash = 0x811c9dc5;
    const source = String(text ?? "");
    for (let i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `${hash.toString(16).padStart(8, "0")}:${source.length}`;
}

function normalizeOp(raw: any): LinkBulkOperation | null {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" ? raw.id : "";
    const backupDir = typeof raw.backupDir === "string" ? raw.backupDir : "";
    if (!id || !backupDir || !Array.isArray(raw.files)) return null;
    const files: LinkBulkFileRecord[] = [];
    for (const f of raw.files) {
        if (!f || typeof f.path !== "string" || typeof f.backupFile !== "string") continue;
        files.push({
            path: f.path,
            backupFile: f.backupFile,
            changes: Number.isFinite(Number(f.changes)) ? Number(f.changes) : 0,
            resultHash: typeof f.resultHash === "string" ? f.resultHash : "",
        });
    }
    return {
        id,
        createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
        mode: typeof raw.mode === "string" ? raw.mode : "",
        scope: typeof raw.scope === "string" ? raw.scope : "file",
        backupDir,
        files,
        createdNotes: Array.isArray(raw.createdNotes)
            ? raw.createdNotes.filter((p: any) => typeof p === "string")
            : [],
        undone: raw.undone === true,
        undoneAt: Number.isFinite(Number(raw.undoneAt)) ? Number(raw.undoneAt) : undefined,
        restoredCount: Number.isFinite(Number(raw.restoredCount)) ? Number(raw.restoredCount) : undefined,
        skippedCount: Number.isFinite(Number(raw.skippedCount)) ? Number(raw.skippedCount) : undefined,
        removedNotes: Number.isFinite(Number(raw.removedNotes)) ? Number(raw.removedNotes) : undefined,
        keptNotes: Number.isFinite(Number(raw.keptNotes)) ? Number(raw.keptNotes) : undefined,
    };
}

export function loadLinkBulkOperations(): LinkBulkOperation[] {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
        if (!Array.isArray(raw)) return [];
        const out: LinkBulkOperation[] = [];
        for (const item of raw) {
            const op = normalizeOp(item);
            if (op) out.push(op);
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    } catch {
        return [];
    }
}

function saveLinkBulkOperations(ops: LinkBulkOperation[]): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(ops.slice(0, MAX_OPS)));
    } catch {
        // 本机存储不可用时不阻断转换/撤销流程
    }
}

export function recordLinkBulkOperation(input: {
    id: string;
    mode: string;
    scope: string;
    backupDir: string;
    files: LinkBulkFileRecord[];
    createdNotes: string[];
}): LinkBulkOperation {
    const op: LinkBulkOperation = {
        id: input.id,
        createdAt: Date.now(),
        mode: input.mode,
        scope: input.scope,
        backupDir: input.backupDir,
        files: input.files.map(f => ({...f})),
        createdNotes: [...input.createdNotes],
    };
    const ops = loadLinkBulkOperations();
    ops.unshift(op);
    saveLinkBulkOperations(ops);
    return op;
}

export function getUndoableLinkBulkOperations(): LinkBulkOperation[] {
    return loadLinkBulkOperations().filter(op => !op.undone);
}

export function getLastUndoableLinkBulkOperation(): LinkBulkOperation | null {
    return getUndoableLinkBulkOperations()[0] || null;
}

function updateOperation(opId: string, patch: Partial<LinkBulkOperation>): LinkBulkOperation | null {
    const ops = loadLinkBulkOperations();
    const idx = ops.findIndex(op => op.id === opId);
    if (idx < 0) return null;
    ops[idx] = {...ops[idx], ...patch};
    saveLinkBulkOperations(ops);
    return ops[idx];
}

/**
 * 撤销一次批量转换：先预读备份，再逐个恢复。
 * 若某文件在转换后被用户改动（内容指纹不一致）或备份丢失，则跳过该文件并在结果中报告。
 */
export async function undoLinkBulkOperation(op: LinkBulkOperation): Promise<UndoLinkBulkResult> {
    if (op.undone) {
        return {restored: 0, skipped: op.files.length, removedNotes: 0, keptNotes: 0, skippedPaths: [], op};
    }
    const result: UndoLinkBulkResult = {
        restored: 0,
        skipped: 0,
        removedNotes: 0,
        keptNotes: 0,
        skippedPaths: [],
        op,
    };
    for (const file of op.files) {
        const backupPath = `${op.backupDir}/${file.backupFile}`;
        let original: string;
        try {
            original = await readTextFile(backupPath);
        } catch {
            result.skipped++;
            result.skippedPaths.push(`${file.path}（备份缺失）`);
            continue;
        }
        let current: string;
        try {
            current = await readTextFile(file.path);
        } catch {
            result.skipped++;
            result.skippedPaths.push(`${file.path}（文件已不存在）`);
            continue;
        }
        if (file.resultHash && contentHash(current) !== file.resultHash) {
            result.skipped++;
            result.skippedPaths.push(`${file.path}（转换后已被修改）`);
            continue;
        }
        await writeFile(file.path, original);
        result.restored++;
    }
    for (const notePath of op.createdNotes) {
        try {
            const cur = await readTextFile(notePath);
            if ((cur || "").trim() === "") {
                await removeFile(notePath);
                result.removedNotes++;
            } else {
                result.keptNotes++;
            }
        } catch {
            // 已经不存在的缺失笔记无需处理
        }
    }
    const changed = result.restored > 0 || result.removedNotes > 0;
    if (!changed && result.skipped > 0) {
        return result;
    }
    result.op = updateOperation(op.id, {
        undone: true,
        undoneAt: Date.now(),
        restoredCount: result.restored,
        skippedCount: result.skipped,
        removedNotes: result.removedNotes,
        keptNotes: result.keptNotes,
    }) || {...op, undone: true, undoneAt: Date.now()};
    return result;
}