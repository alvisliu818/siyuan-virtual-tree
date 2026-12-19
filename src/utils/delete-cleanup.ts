// 删除清理（Obsidian advanced-rename-and-delete-handler 的核心子集）。
//
// 上游做的事：删一篇笔记时，把它「独占」的附件（只有这篇引用的图片/PDF 等）
// 一起收走，并清掉删除后留下的空文件夹；被两篇笔记共享的附件绝不跟着删。
//
// 这里的取舍：
//  - 不接管思源原生的 .sy 文档删除（走内核，有自己的引用计数）；
//  - 只处理文件树里删掉的 Markdown 笔记，且**先删除、后清理**：删除本身
//    一定按用户确认执行，清理永远是一次额外确认，可反向忽略；
//  - 判定「独占」复用全库未引用附件扫描（与「未引用附件」对话框同一套逻辑），
//    不做 N 次单文件反链扫描（那会按附件数 × 全库扫描放大开销）；
//  - 清理走统一 deleteToTrash，随时能从回收站找回。
import {basename, dirname, extname, isRemotePath, normalizePath} from "./path";
import {TEXT_EXTENSIONS} from "../constants";
import {readDir, readTextFile} from "../api/file";
import {collectScanRoots, normPath} from "./wikilink";
import {findOutlinks, findUnusedAttachments} from "./backlink";
import {deleteToTrash} from "./trash";
import {getDeleteCleanupAttachmentEndings, getDeleteCleanupAttachmentProperties, frontmatterHasAnyProperty, isRenameDeletePathIgnored} from "./config";

export interface CleanupAttachment {
    path: string;
    bytes: number;
}

export interface DeleteCleanupPlan {
    attachments: CleanupAttachment[];
    folders: string[];
    totalBytes: number;
    /** 引用了但还有别的笔记在用、不能删的附件数 */
    shared: number;
    truncated: boolean;
}

export interface CleanupResult {
    deleted: number;
    folders: number;
    bytes: number;
    errors: string[];
}

// 附件判定：命中配置的特殊结尾（默认 .excalidraw.md）或 frontmatter 属性
// （默认 excalidraw-plugin）的 Markdown 按附件对待；其余非文本扩展名即附件。
// .md 自己不当附件（删笔记时它已经没了），普通 Markdown 笔记也不当附件。
export async function isCleanupAttachmentPath(path: string): Promise<boolean> {
    if (isRenameDeletePathIgnored(path)) return false;
    const lower = normPath(path).toLowerCase();
    const endings = getDeleteCleanupAttachmentEndings();
    if (endings.some(sfx => lower.endsWith(sfx))) return true;
    const ext = extname(path).toLowerCase();
    if (!ext) return false;
    if (ext === ".md" || ext === ".markdown") {
        const props = getDeleteCleanupAttachmentProperties();
        if (!props.length) return false;
        try {
            const text = await readTextFile(path);
            return frontmatterHasAnyProperty(text, props);
        } catch {
            return false;
        }
    }
    return !TEXT_EXTENSIONS.has(ext);
}

/**
 * 删除**之前**调用：取这篇笔记引用的附件绝对路径。
 *
 * 必须在文件还在时解析 —— 文件一删，相对链接就失去了基准目录。
 * 返回的是「曾经引用过」的清单，是否还有别人在用留给 planDeleteCleanup 判定。
 */
export async function collectNoteAttachments(notePath: string): Promise<string[]> {
    if (isRemotePath(notePath)) return [];
    if (isRenameDeletePathIgnored(notePath)) return [];
    try {
        const outlinks = await findOutlinks(notePath);
        const self = normalizePath(notePath);
        const seen = new Set<string>();
        const result: string[] = [];
        for (const item of outlinks) {
            const target = String(item?.sourcePath || "");
            if (!target || isRemotePath(target)) continue;
            const norm = normalizePath(target);
            if (norm === self || seen.has(norm)) continue;
            if (!await isCleanupAttachmentPath(norm)) continue;
            seen.add(norm);
            result.push(target);
        }
        return result;
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 解析笔记附件失败:", e);
        return [];
    }
}

/**
 * 删除**之后**调用：算出可以一起清理的附件与空文件夹。
 *
 * @param notePath   被删笔记的原路径（用于限定空文件夹范围）
 * @param referenced collectNoteAttachments 的结果
 */
export async function planDeleteCleanup(notePath: string, referenced: string[]): Promise<DeleteCleanupPlan> {
    const plan: DeleteCleanupPlan = {attachments: [], folders: [], totalBytes: 0, shared: 0, truncated: false};
    if (isRenameDeletePathIgnored(notePath)) return plan;
    if (!referenced.length) {
        plan.folders = await planEmptyFolders(notePath);
        return plan;
    }

    let unused: Awaited<ReturnType<typeof findUnusedAttachments>> = [];
    try {
        unused = await findUnusedAttachments({maxFiles: 8000});
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 未引用附件扫描失败，跳过附件清理:", e);
        plan.folders = await planEmptyFolders(notePath);
        return plan;
    }
    const unusedMap = new Map<string, number>();
    for (const item of unused) {
        if (isRenameDeletePathIgnored(item.path)) continue;
        unusedMap.set(normalizePath(item.path), Number(item.size) || 0);
    }
    for (const path of referenced) {
        if (isRenameDeletePathIgnored(path)) continue;
        const norm = normalizePath(path);
        const size = unusedMap.get(norm);
        if (size === undefined) {
            plan.shared++;
            continue;
        }
        plan.attachments.push({path, bytes: size});
        plan.totalBytes += size;
    }
    plan.folders = await planEmptyFolders(notePath);
    return plan;
}

// 删除后变空的文件夹：只看被删笔记自己所在的那条目录链（自下而上，遇到还有
// 别的条目就停）。不做全库空目录扫描 —— 那是「空文件夹」对话框的职责，这里
// 每次删除都跑一遍全库代价太大。
async function planEmptyFolders(notePath: string): Promise<string[]> {
    const result: string[] = [];
    let dir = dirname(notePath);
    const stopAt = new Set(collectScanRoots().map(r => normalizePath(r)));
    for (let depth = 0; depth < 12 && dir; depth++) {
        const norm = normalizePath(dir);
        if (stopAt.has(norm) || isRenameDeletePathIgnored(dir)) break;
        try {
            const entries = await readDir(dir);
            // 只剩 .sy 块目录之类不算空；一律按「有任意条目」处理，宁可不删
            if (entries.length > 0) break;
            result.push(dir);
        } catch {
            break;
        }
        const parent = dirname(dir);
        if (!parent || parent === dir) break;
        dir = parent;
    }
    return result;
}

/** 执行清理（全部走回收站，可恢复）。单个失败不影响其余项。 */
export async function applyDeleteCleanup(
    plan: DeleteCleanupPlan,
    picked?: {attachments?: Set<string>; folders?: Set<string>},
): Promise<CleanupResult> {
    const result: CleanupResult = {deleted: 0, folders: 0, bytes: 0, errors: []};
    for (const item of plan.attachments) {
        if (picked?.attachments && !picked.attachments.has(item.path)) continue;
        try {
            await deleteToTrash(item.path, false);
            result.deleted++;
            result.bytes += item.bytes;
        } catch (e) {
            result.errors.push(`${basename(item.path)}: ${(e as Error)?.message || e}`);
        }
    }
    for (const path of plan.folders) {
        if (picked?.folders && !picked.folders.has(path)) continue;
        try {
            await deleteToTrash(path, true);
            result.folders++;
        } catch (e) {
            result.errors.push(`${basename(path)}: ${(e as Error)?.message || e}`);
        }
    }
    return result;
}

/** 人类可读体积（和「重复附件」对话框同一口径）。 */
export function formatBytes(bytes: number): string {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
