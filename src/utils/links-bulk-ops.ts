// 批量链接转换的操作历史与撤销（参考 better-markdown-links 的批量提交/撤销能力）。
// 不依赖宿主是否为 Git 仓库：每次批量转换前已把原文件备份到 /data/trash/links-convert/<id>/，
// 这里只记录操作清单与转换后内容指纹；撤销时只恢复“转换后未被再次修改”的文件，避免覆盖用户新编辑。
import {readTextFile, removeFile, writeFile} from "../api/file";
import {findRepoRoot, gitLocalCommitPaths, gitLocalRead, gitLocalRevertAbort, gitLocalRevertCommit, isGitLocalAvailable} from "../api/git-local";
import {getNativeRequire} from "./native-require";
import {toSystemPath} from "./system-path";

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
    /** 批量转换后自动生成的 Git 提交短哈希（未开启自动提交或不在 Git 仓库时为空） */
    commitSha?: string;
    /** 撤销批量转换后自动生成的 Git 提交短哈希 */
    undoCommitSha?: string;
    /** 已通过 git revert 回退本次自动提交 */
    reverted?: boolean;
    revertedAt?: number;
    /** 最近一次 git revert 停在冲突中（仓库保留 mid-revert 待解决） */
    revertConflict?: boolean;
    revertError?: string;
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
        commitSha: typeof raw.commitSha === "string" && raw.commitSha ? raw.commitSha : undefined,
        undoCommitSha: typeof raw.undoCommitSha === "string" && raw.undoCommitSha ? raw.undoCommitSha : undefined,
        reverted: raw.reverted === true,
        revertedAt: Number.isFinite(Number(raw.revertedAt)) ? Number(raw.revertedAt) : undefined,
        revertConflict: raw.revertConflict === true,
        revertError: typeof raw.revertError === "string" && raw.revertError ? raw.revertError : undefined,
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
    commitSha?: string;
}): LinkBulkOperation {
    const op: LinkBulkOperation = {
        id: input.id,
        createdAt: Date.now(),
        mode: input.mode,
        scope: input.scope,
        backupDir: input.backupDir,
        files: input.files.map(f => ({...f})),
        createdNotes: [...input.createdNotes],
        ...(input.commitSha ? {commitSha: input.commitSha} : {}),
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

export interface LinkBulkCommitResult {
    committed: boolean;
    reason: "ok" | "not-git" | "no-files" | "no-changes" | "error";
    files: number;
    commitSha?: string;
    error?: string;
}

/**
 * 把本次批量转换涉及的路径在所属 Git 仓库里提交（只加/只提交这些路径，不动其他暂存改动）。
 * 不在仓库里或没有 Git 时返回 committed=false，不抛错；真正执行失败返回 reason="error"。
 */
export async function commitLinkBulkChanges(paths: string[], message: string): Promise<LinkBulkCommitResult> {
    const clean = Array.from(new Set((paths || []).map(p => String(p || "").trim()).filter(Boolean)));
    if (clean.length === 0) return {committed: false, reason: "no-files", files: 0};
    try {
        if (!(await isGitLocalAvailable())) return {committed: false, reason: "not-git", files: 0};
        const absList = clean.map(p => toSystemPath(p).replace(/\\/g, "/"));
        let root: string | null = null;
        for (const abs of absList) {
            root = await findRepoRoot(abs);
            if (root) break;
        }
        if (!root) return {committed: false, reason: "not-git", files: 0};
        const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
        const lowerRoot = normRoot.toLowerCase();
        const fs = getNativeRequire()?.("fs");
        const rels: string[] = [];
        for (const abs of absList) {
            const lowerAbs = abs.toLowerCase();
            if (!lowerAbs.startsWith(lowerRoot + "/")) continue;
            const rel = abs.slice(normRoot.length + 1).replace(/^\/+|\/+$/g, "");
            if (!rel) continue;
            const exists = (() => {
                try {
                    return !!fs?.existsSync?.(abs);
                } catch {
                    return false;
                }
            })();
            if (!exists) {
                // 撤销时新建笔记可能已被删且从未提交过：不在索引里的缺失路径直接跳过
                let tracked = false;
                try {
                    await gitLocalRead(root, ["ls-files", "--error-unmatch", "--", rel], 5000);
                    tracked = true;
                } catch {
                    tracked = false;
                }
                if (!tracked) continue;
            }
            rels.push(rel);
        }
        if (rels.length === 0) return {committed: false, reason: "no-files", files: 0};
        const sha = await gitLocalCommitPaths(root, message, Array.from(new Set(rels)));
        return {committed: true, reason: "ok", files: rels.length, commitSha: sha || undefined};
    } catch (e: any) {
        const text = String(e?.message || e || "");
        if (/nothing (?:added )?to commit|no changes added to commit|nothing to commit/i.test(text)) {
            return {committed: false, reason: "no-changes", files: clean.length};
        }
        return {committed: false, reason: "error", files: clean.length, error: text};
    }
}

export function markLinkBulkOperationUndoCommit(opId: string, commitSha: string): LinkBulkOperation | null {
    if (!commitSha) return null;
    return updateOperation(opId, {undoCommitSha: commitSha});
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

export interface LinkBulkRevertResult {
    ok: boolean;
    reason: "ok" | "not-git" | "no-commit" | "conflict" | "error";
    output?: string;
    error?: string;
    op?: LinkBulkOperation | null;
}

async function resolveBulkGitRoot(op: LinkBulkOperation): Promise<string | null> {
    if (!(await isGitLocalAvailable())) return null;
    for (const file of op.files || []) {
        const abs = toSystemPath(file.path).replace(/\\/g, "/");
        const root = await findRepoRoot(abs);
        if (root) return root;
    }
    for (const note of op.createdNotes || []) {
        const abs = toSystemPath(note).replace(/\\/g, "/");
        const root = await findRepoRoot(abs);
        if (root) return root;
    }
    return null;
}

/** 列出仍有自动提交可回退的批量操作（最新在前）。 */
export function getRevertibleLinkBulkOperations(): LinkBulkOperation[] {
    return loadLinkBulkOperations().filter(op => !!op.commitSha && !op.reverted && !op.undone);
}

/**
 * 用 git revert --no-edit 回退批量操作的自动提交（参考 better-markdown-links 的 revertBulkOperationCommit）。
 * 冲突时不中止：仓库留在 mid-revert 状态供用户解决，操作记录标记 revertConflict。
 */
export async function revertLinkBulkOperationCommit(op: LinkBulkOperation): Promise<LinkBulkRevertResult> {
    if (!op.commitSha) return {ok: false, reason: "no-commit", op};
    try {
        const root = await resolveBulkGitRoot(op);
        if (!root) return {ok: false, reason: "not-git", op};
        const res = await gitLocalRevertCommit(root, op.commitSha);
        if (res.isConflict) {
            const updated = updateOperation(op.id, {revertConflict: true, revertError: res.output || "git revert 产生冲突"});
            return {ok: false, reason: "conflict", output: res.output, error: "git revert 产生冲突，已保留 mid-revert 状态", op: updated};
        }
        const updated = updateOperation(op.id, {reverted: true, revertedAt: Date.now(), revertConflict: false, revertError: undefined});
        return {ok: true, reason: "ok", output: res.output, op: updated};
    } catch (e: any) {
        const text = String(e?.message || e || "");
        const updated = updateOperation(op.id, {revertConflict: /conflict|冲突/i.test(text), revertError: text});
        return {ok: false, reason: "error", error: text, op: updated};
    }
}

/** 中止因回退冲突而停留在 mid-revert 的仓库状态。 */
export async function abortLinkBulkRevert(op: LinkBulkOperation): Promise<{ok: boolean; error?: string; op?: LinkBulkOperation | null}> {
    try {
        const root = await resolveBulkGitRoot(op);
        if (!root) return {ok: false, error: "未检测到 Git 仓库", op};
        await gitLocalRevertAbort(root);
        const updated = updateOperation(op.id, {revertConflict: false, revertError: undefined});
        return {ok: true, op: updated};
    } catch (e: any) {
        return {ok: false, error: String(e?.message || e || ""), op};
    }
}
