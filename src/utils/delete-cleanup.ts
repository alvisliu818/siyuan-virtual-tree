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
import {basename, dirname, extname, isRemotePath, joinPath, normalizePath} from "./path";
import {TEXT_EXTENSIONS} from "../constants";
import {mkdir, readDir, readTextFile, renameFile} from "../api/file";
import {collectScanRoots, normPath} from "./wikilink";
import {findBacklinks, findOutlinks, findUnusedAttachments} from "./backlink";
import {deleteToTrash} from "./trash";
import {
    getDeleteCleanupAttachmentEndings,
    getDeleteCleanupAttachmentProperties,
    frontmatterHasAnyProperty,
    isRenameDeletePathIgnored,
    getEmptyFolderBehavior,
    shouldDeleteEmptyNoteFolders,
    shouldRescueSharedAttachments,
    getRescueSharedAttachmentMode,
    getNotePriorities,
    shouldRenameAttachmentFolder,
    shouldRenameAttachmentFiles,
    shouldDeleteConflictingAttachments,
} from "./config";
import {getAttachmentLocationSettings, renderAttachmentTemplate, resolveAttachmentFolder} from "./attachment-location";
import {getOriginalAttachmentName, moveAttachmentOriginalName} from "./attachment-original-names";
import {collectLinkRewritesBatch, applyLinkRewrites} from "./link-rewrite";

export interface CleanupAttachment {
    path: string;
    bytes: number;
}

export interface SharedAttachmentItem {
    path: string;
    /** 仍在引用它的 Markdown 笔记路径（已排序） */
    candidates: string[];
    /** 依据优先级列表/单候选算出的默认接收笔记；歧义时为 null，由用户在对话框里选择 */
    defaultNote: string | null;
    /** 为什么是这个默认值（single / priority / empty-list / no-match / tie） */
    reason: "single" | "priority" | "empty-list" | "no-match" | "tie";
}

export interface DeleteCleanupPlan {
    attachments: CleanupAttachment[];
    folders: string[];
    totalBytes: number;
    /** 引用了但还有别的笔记在用、不能删的附件数 */
    shared: number;
    /** 共享附件转交候选（仅在开启「共享附件转交」时填充；歧义且模式为 skip 的不会出现） */
    sharedItems?: SharedAttachmentItem[];
    truncated: boolean;
}

export interface CleanupResult {
    deleted: number;
    folders: number;
    rescued: number;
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

// ===== 共享附件转交（advanced-rename-and-delete-handler 的 rescue shared attachments） =====
function parsePriorityFrontmatter(content: string): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    const lines = String(content || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    if (lines[0]?.trim() !== "---") return out;
    let end = -1;
    for (let i = 1; i < Math.min(lines.length, 500); i++) {
        if (lines[i]?.trim() === "---") { end = i; break; }
    }
    if (end < 0) return out;
    let currentListKey = "";
    for (let i = 1; i < end; i++) {
        const line = lines[i] || "";
        if (!line.trim() || line.trim().startsWith("#")) continue;
        const item = /^\s*-\s+(.*)$/.exec(line);
        if (item && currentListKey && /^\s/.test(line)) {
            const raw = item[1].trim().replace(/^["']|["']$/g, "");
            const prev = out[currentListKey];
            if (Array.isArray(prev)) prev.push(raw);
            else out[currentListKey] = [raw];
            continue;
        }
        if (/^\s/.test(line)) continue; // 嵌套对象/嵌套数组忽略
        const m = /^([^:#][^:]*?)\s*:\s*(.*)$/.exec(line);
        if (!m) { currentListKey = ""; continue; }
        const key = m[1].trim();
        const rawVal = m[2].trim();
        currentListKey = key;
        if (!rawVal) {
            out[key] = [];
            continue;
        }
        if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
            out[key] = rawVal.slice(1, -1).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
            currentListKey = "";
        } else {
            out[key] = rawVal.replace(/^["']|["']$/g, "");
            currentListKey = "";
        }
    }
    return out;
}

function notePathMatchesPriorityEntry(entry: string, notePath: string, fm: Record<string, string | string[]>): boolean {
    if (!entry) return false;
    const rel = String(notePath || "").replace(/\\/g, "/").replace(/^\/data\//i, "").replace(/^\/+/, "");
    if (entry.startsWith("property:")) {
        const spec = entry.slice("property:".length);
        const eq = spec.indexOf("=");
        if (eq < 0) return Object.prototype.hasOwnProperty.call(fm, spec);
        const name = spec.slice(0, eq);
        const expected = spec.slice(eq + 1);
        if (!Object.prototype.hasOwnProperty.call(fm, name)) return false;
        const actual = fm[name];
        return Array.isArray(actual) ? actual.some(v => String(v) === expected) : String(actual) === expected;
    }
    if (entry.length > 1 && entry.startsWith("/") && entry.endsWith("/")) {
        const src = entry.slice(1, -1);
        try { return new RegExp(src).test(rel); } catch { return false; }
    }
    if (entry.startsWith(".")) return rel.toLowerCase().endsWith(entry.toLowerCase());
    const prefix = entry.endsWith("/") ? entry : `${entry}/`;
    return rel === entry || rel.startsWith(prefix);
}

async function rankNoteForRescue(notePath: string, entries: string[], cache: Map<string, Record<string, string | string[]>>): Promise<number> {
    let fm = cache.get(normPath(notePath));
    if (!fm) {
        fm = {};
        try { fm = parsePriorityFrontmatter(await readTextFile(notePath)); } catch { /* 读不到按空属性 */ }
        cache.set(normPath(notePath), fm);
    }
    let bestRank = Infinity;
    let bestLength = -1;
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || entry.length <= bestLength) continue;
        if (notePathMatchesPriorityEntry(entry, notePath, fm)) {
            bestRank = i;
            bestLength = entry.length;
        }
    }
    return bestRank;
}

async function findSurvivingRescueNotes(attachmentPath: string, deletedNotePath: string): Promise<string[]> {
    const seen = new Set<string>();
    const result: string[] = [];
    const deletedKey = normPath(deletedNotePath);
    try {
        const refs = await findBacklinks(attachmentPath);
        for (const ref of refs || []) {
            if (!ref || ref.kind === "siyuan-doc") continue;
            const source = normalizePath(String(ref.sourcePath || ""));
            if (!source || isRemotePath(source)) continue;
            if (!/\.(md|markdown)$/i.test(source)) continue;
            const key = normPath(source);
            if (key === deletedKey || seen.has(key)) continue;
            seen.add(key);
            result.push(source);
        }
    } catch {
        // 查不清仍引用者时保守按无候选处理，附件保持原位
    }
    return result.sort((a, b) => a.localeCompare(b, "zh-CN"));
}

async function planSharedAttachmentRescue(sharedPaths: string[], deletedNotePath: string): Promise<SharedAttachmentItem[]> {
    const items: SharedAttachmentItem[] = [];
    if (!shouldRescueSharedAttachments()) return items;
    const entries = getNotePriorities();
    const mode = getRescueSharedAttachmentMode();
    const fmCache = new Map<string, Record<string, string | string[]>>();
    for (const att of sharedPaths) {
        const candidates = await findSurvivingRescueNotes(att, deletedNotePath);
        if (!candidates.length) continue;
        let defaultNote: string | null = null;
        let reason: SharedAttachmentItem["reason"];
        if (candidates.length === 1) {
            defaultNote = candidates[0];
            reason = "single";
        } else if (!entries.length) {
            reason = "empty-list";
        } else {
            const ranked: Array<{path: string; rank: number}> = [];
            for (const candidate of candidates) ranked.push({path: candidate, rank: await rankNoteForRescue(candidate, entries, fmCache)});
            let best = Infinity;
            for (const r of ranked) if (r.rank < best) best = r.rank;
            const winners = ranked.filter(r => r.rank === best);
            if (best === Infinity) reason = "no-match";
            else if (winners.length === 1) {
                defaultNote = winners[0].path;
                reason = "priority";
            } else {
                reason = "tie";
            }
        }
        if (!defaultNote && mode === "skip") continue; // 歧义且选择保持原位：不再打扰
        items.push({path: att, candidates, defaultNote, reason: reason!});
    }
    return items;
}

/**
 * 删除**之后**调用：算出可以一起清理的附件与空文件夹。
 *
 * @param notePath   被删笔记的原路径（用于限定空文件夹范围）
 * @param referenced collectNoteAttachments 的结果
 */
export async function planDeleteCleanup(notePath: string, referenced: string[]): Promise<DeleteCleanupPlan> {
    const plan: DeleteCleanupPlan = {attachments: [], folders: [], totalBytes: 0, shared: 0, sharedItems: [], truncated: false};
    if (isRenameDeletePathIgnored(notePath)) return plan;
    if (!referenced.length) {
        plan.folders = await planEmptyFoldersForSeeds(shouldDeleteEmptyNoteFolders() ? [dirname(notePath)] : [], []);
        return plan;
    }

    let unused: Awaited<ReturnType<typeof findUnusedAttachments>> = [];
    try {
        unused = await findUnusedAttachments({maxFiles: 8000});
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 未引用附件扫描失败，跳过附件清理:", e);
        plan.folders = await planEmptyFoldersForSeeds(shouldDeleteEmptyNoteFolders() ? [dirname(notePath)] : [], []);
        return plan;
    }
    const unusedMap = new Map<string, number>();
    for (const item of unused) {
        if (isRenameDeletePathIgnored(item.path)) continue;
        unusedMap.set(normalizePath(item.path), Number(item.size) || 0);
    }
    const sharedPaths: string[] = [];
    for (const path of referenced) {
        if (isRenameDeletePathIgnored(path)) continue;
        const norm = normalizePath(path);
        const size = unusedMap.get(norm);
        if (size === undefined) {
            plan.shared++;
            sharedPaths.push(path);
            continue;
        }
        plan.attachments.push({path, bytes: size});
        plan.totalBytes += size;
    }
    if (sharedPaths.length) {
        try {
            plan.sharedItems = await planSharedAttachmentRescue(sharedPaths, notePath);
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 规划共享附件转交失败:", e);
        }
    }
    const attachmentDirs = plan.attachments.map(a => dirname(a.path));
    const seeds = shouldDeleteEmptyNoteFolders() ? [dirname(notePath), ...attachmentDirs] : attachmentDirs;
    plan.folders = await planEmptyFoldersForSeeds(seeds, plan.attachments.map(a => a.path));
    return plan;
}

async function directoryEmptyAfter(dir: string, deletedKeys: Set<string>, removedDirs: Set<string>): Promise<boolean> {
    try {
        const entries = await readDir(dir);
        for (const en of entries || []) {
            const name = String(en?.name || "");
            if (!name) continue;
            const norm = normPath(joinPath(dir, name));
            if (deletedKeys.has(norm)) continue;
            if (removedDirs.has(norm)) continue; // 已计划删除的子目录视为不存在
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

// 空文件夹规划（advanced-rename-and-delete-handler 的 EmptyFolderBehavior）：
//  - keep：什么都不删；
//  - delete：只删候选目录本身（附件所在目录；开启 deleteEmptyNoteFolders 时含笔记自身目录）；
//  - delete-with-parents：候选目录变空后继续向上删空父目录，直到遇到非空目录/扫描根；
// 同时按「独占附件也会被删」模拟判定，因此附件目录里的附件删完就能被算作变空。
async function planEmptyFoldersForSeeds(seedDirs: string[], deletedAttachments: string[]): Promise<string[]> {
    const behavior = getEmptyFolderBehavior();
    if (behavior === "keep") return [];
    const deletedKeys = new Set((deletedAttachments || []).map(p => normPath(p)));
    const stopAt = new Set(collectScanRoots().map(r => normPath(r)));
    stopAt.add(normPath("/data"));
    const candidates = new Set<string>();
    for (const rawDir of seedDirs || []) {
        if (!rawDir) continue;
        const dir = normalizePath(rawDir);
        if (stopAt.has(normPath(dir)) || isRenameDeletePathIgnored(dir)) continue;
        candidates.add(dir);
    }
    if (!candidates.size) return [];
    const sorted = [...candidates].sort((a, b) => {
        const da = a.split("/").filter(Boolean).length;
        const db = b.split("/").filter(Boolean).length;
        return db - da || a.localeCompare(b);
    });
    const result = new Set<string>();
    const removedDirs = new Set<string>();
    const deletedDirKeys = new Set<string>();
    for (const dir of sorted) {
        const normKey = normPath(dir);
        if (removedDirs.has(normKey) || deletedDirKeys.has(normKey)) continue;
        if (!await directoryEmptyAfter(dir, deletedKeys, removedDirs)) continue;
        result.add(dir);
        removedDirs.add(normKey);
        if (behavior !== "delete-with-parents") continue;
        let parent = dirname(dir);
        for (let depth = 0; depth < 20 && parent; depth++) {
            const pNorm = normalizePath(parent);
            const pKey = normPath(pNorm);
            if (stopAt.has(pKey) || isRenameDeletePathIgnored(pNorm)) break;
            if (!await directoryEmptyAfter(pNorm, deletedKeys, removedDirs)) break;
            result.add(pNorm);
            removedDirs.add(pKey);
            const next = dirname(pNorm);
            if (!next || next === pNorm) break;
            parent = next;
        }
    }
    // 注意 seedDirs 已由调用方按 deleteEmptyNoteFolders 决定是否包含笔记目录。
    return [...result].sort((a, b) => {
        const da = a.split("/").filter(Boolean).length;
        const db = b.split("/").filter(Boolean).length;
        return db - da || a.localeCompare(b);
    });
}

/** 供调用方按「种子目录」清理变空目录（移动后/删除后使用）；返回成功移入回收站的目录数。 */
export async function cleanupEmptyFoldersForSeeds(seedDirs: string[]): Promise<number> {
    if (getEmptyFolderBehavior() === "keep") return 0;
    const dirs = await planEmptyFoldersForSeeds(seedDirs, []);
    let count = 0;
    for (const dir of dirs) {
        try {
            const entries = await readDir(dir);
            if ((entries || []).length > 0) continue;
            await deleteToTrash(dir, true);
            count++;
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 清理空文件夹失败:", dir, e);
        }
    }
    return count;
}

/** 执行清理（全部走回收站，可恢复）。单个失败不影响其余项。 */
export async function applyDeleteCleanup(
    plan: DeleteCleanupPlan,
    picked?: {attachments?: Set<string>; folders?: Set<string>; rescue?: Map<string, string>},
): Promise<CleanupResult> {
    const result: CleanupResult = {deleted: 0, folders: 0, rescued: 0, bytes: 0, errors: []};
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
    const folderList = [...(plan.folders || [])].sort((a, b) => {
        const da = a.split("/").filter(Boolean).length;
        const db = b.split("/").filter(Boolean).length;
        return db - da || a.localeCompare(b);
    });
    for (const path of folderList) {
        if (picked?.folders && !picked.folders.has(path)) continue;
        try {
            // 附件可能没被勾选/删除失败，删目录前再确认一次确实为空，避免误删里面的文件
            const entries = await readDir(path);
            if ((entries || []).length > 0) continue;
            await deleteToTrash(path, true);
            result.folders++;
        } catch (e) {
            result.errors.push(`${basename(path)}: ${(e as Error)?.message || e}`);
        }
    }
    // 共享附件转交：把仍被其他笔记引用的附件移到接收笔记的附件目录，并同步链接。
    if (picked?.rescue && picked.rescue.size && plan.sharedItems?.length) {
        const settings = getAttachmentLocationSettings();
        for (const item of plan.sharedItems) {
            const adoptNote = picked.rescue.get(item.path);
            if (!adoptNote || !item.candidates.includes(adoptNote)) continue;
            try {
                const fileName = basename(item.path);
                const resolved = resolveAttachmentFolder({notePath: adoptNote, fileName}, {settings});
                const targetDir = dataFolderAbs(resolved);
                if (normPath(targetDir) === normPath(dirname(item.path))) continue; // 已经在接收笔记的附件目录
                let entries: any[] = [];
                try { entries = await readDir(targetDir); } catch { /* 目标目录还不存在 */ }
                const taken = new Set((entries || []).map((en: any) => String(en?.name || "").toLowerCase()).filter(Boolean));
                const targetName = uniqueAttachmentName(fileName, taken);
                const targetPath = joinPath(targetDir, targetName);
                if (normPath(targetPath) === normPath(item.path)) continue;
                const sources = await collectLinkRewritesBatch([{oldPath: item.path, newPath: targetPath}]);
                await ensureDataDir(targetDir);
                await renameFile(item.path, targetPath);
                moveAttachmentOriginalName(item.path, targetPath);
                result.rescued++;
                try {
                    const applied = await applyLinkRewrites(sources);
                    if (applied.errors.length) result.errors.push(...applied.errors);
                } catch (e) {
                    result.errors.push(`${basename(item.path)} 链接更新失败: ${(e as Error)?.message || e}`);
                }
            } catch (e) {
                result.errors.push(`${basename(item.path)} 转交失败: ${(e as Error)?.message || e}`);
            }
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

// ===== 附件随笔记移动（advanced-rename-and-delete-handler 的附件跟随） =====
export interface AttachmentTravelMove {
    oldPath: string;
    newPath: string;
    /** 目标位置已有同名文件且开启「冲突时替换」时为 true，搬入前先把冲突文件移入回收站 */
    replace?: boolean;
}

export interface AttachmentTravelPlan {
    /** 需要随笔记一起搬家的独占附件 oldPath -> newPath */
    moves: AttachmentTravelMove[];
    /** 因还被别的笔记/思源文档引用而跳过的共享附件数 */
    skippedShared: number;
}

function dataFolderAbs(resolved: {dataFolder: string}): string {
    const rel = String(resolved.dataFolder || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return normalizePath(joinPath("/data", rel || "assets"));
}

function stripNoteExtension(name: string): string {
    return String(name || "").replace(/\.(md|markdown)$/i, "");
}

/** 按当前附件名模板/笔记名规则算出随笔记改名后的附件文件名；不改名时返回原名。 */
function renamedAttachmentFileName(fileName: string, oldNotePath: string, newNotePath: string, oldAttachmentPath = ""): string {
    if (!shouldRenameAttachmentFiles()) return fileName;
    const oldStem = stripNoteExtension(basename(oldNotePath));
    const newStem = stripNoteExtension(basename(newNotePath));
    const settings = getAttachmentLocationSettings();
    if (settings.collectedNameTemplate) {
        try {
            const rendered = basename(renderAttachmentTemplate(settings.collectedNameTemplate, {notePath: newNotePath, fileName, originalFileName: getOriginalAttachmentName(oldAttachmentPath || fileName, fileName)})).trim();
            if (rendered && rendered !== fileName) {
                return extname(rendered) ? rendered : rendered + extname(fileName);
            }
        } catch { /* 模板渲染失败时退回笔记名前缀替换 */ }
    }
    if (!oldStem || !newStem || oldStem === newStem) return fileName;
    if (fileName.startsWith(oldStem)) return newStem + fileName.slice(oldStem.length);
    return fileName;
}

function uniqueAttachmentName(name: string, taken: Set<string>): string {
    if (!taken.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 1; i < 1000; i++) {
        const next = `${base}-${i}${ext}`;
        if (!taken.has(next.toLowerCase())) return next;
    }
    return `${base}-${Date.now()}${ext}`;
}

/**
 * 规划「附件随笔记移动」：当附件位于当前附件定位模板为旧笔记计算出的目录里，
 * 且新笔记位置按同一模板会算出不同目录时，把只被本次移动笔记引用的附件一起搬过去。
 * 共享附件（还被范围外笔记或思源文档引用）保持不动；文件夹移动时本就在文件夹内的附件
 * 已由文件夹整体移动覆盖，不重复搬。
 */
export async function planAttachmentTravel(mappings: {oldPath: string; newPath: string}[]): Promise<AttachmentTravelPlan> {
    const plan: AttachmentTravelPlan = {moves: [], skippedShared: 0};
    const valid = (mappings || []).filter(m => m?.oldPath && m?.newPath);
    if (!valid.length) return plan;
    const movedOldKeys = new Set(valid.map(m => normPath(m.oldPath)));
    const movedNoteKeys = new Set<string>();
    const noteMappings: {oldPath: string; newPath: string}[] = [];
    for (const m of valid) {
        const norm = normalizePath(m.oldPath).replace(/\\/g, "/");
        if (!/^\/data\//i.test(norm)) continue;
        if (!/\.(md|markdown)$/i.test(norm)) continue;
        if (await isCleanupAttachmentPath(norm)) continue; // Excalidraw 等特殊 Markdown 按附件处理
        if (isRenameDeletePathIgnored(m.oldPath) || isRenameDeletePathIgnored(m.newPath)) continue;
        noteMappings.push(m);
        movedNoteKeys.add(normPath(m.oldPath));
    }
    if (!noteMappings.length) return plan;
    const settings = getAttachmentLocationSettings();
    const dirNames = new Map<string, Set<string>>();
    const plannedTargetKeys = new Set<string>();
    const plannedOldKeys = new Set<string>();
    const namesFor = async (dir: string): Promise<Set<string>> => {
        const norm = normPath(dir);
        const cached = dirNames.get(norm);
        if (cached) return cached;
        const set = new Set<string>();
        try {
            const entries = await readDir(dir);
            for (const en of entries || []) if (en?.name) set.add(String(en.name).toLowerCase());
        } catch { /* 目录还不存在时为空 */ }
        dirNames.set(norm, set);
        return set;
    };
    for (const note of noteMappings) {
        const attachments = await collectNoteAttachments(note.oldPath);
        if (!attachments.length) continue;
        for (const att of attachments) {
            const attNormKey = normPath(att);
            if (plannedOldKeys.has(attNormKey) || movedOldKeys.has(attNormKey)) continue; // 已计划或随文件夹一起移动
            if (isRenameDeletePathIgnored(att)) continue;
            const fileName = basename(att);
            const oldResolved = resolveAttachmentFolder({notePath: note.oldPath, fileName}, {settings});
            const oldDirNorm = normPath(dataFolderAbs(oldResolved));
            if (normPath(dirname(att)) !== oldDirNorm) continue; // 只在「归属旧笔记的附件目录」里搬
            const targetFolderResolved = shouldRenameAttachmentFolder()
                ? resolveAttachmentFolder({notePath: note.newPath, fileName}, {settings})
                : oldResolved;
            const newDir = dataFolderAbs(targetFolderResolved);
            const sameDir = normPath(newDir) === oldDirNorm;
            const desiredName = renamedAttachmentFileName(fileName, note.oldPath, note.newPath, att);
            if (sameDir && desiredName === fileName) continue;
            let shared = false;
            try {
                const refs = await findBacklinks(att);
                shared = refs.some(ref => ref.kind === "siyuan-doc" || !movedNoteKeys.has(normPath(ref.sourcePath || "")));
            } catch {
                shared = true; // 反链查不清时保守不搬，避免把共享附件带走
            }
            if (shared) { plan.skippedShared++; continue; }
            const taken = await namesFor(newDir);
            if (sameDir) taken.delete(fileName.toLowerCase()); // 原地改名时不会和自己冲突
            let targetName = desiredName;
            let replace = false;
            if (taken.has(targetName.toLowerCase())) {
                if (shouldDeleteConflictingAttachments()) replace = true;
                else targetName = uniqueAttachmentName(targetName, taken);
            }
            if (sameDir && targetName === fileName) continue;
            taken.add(targetName.toLowerCase());
            const targetPath = joinPath(newDir, targetName);
            if (physicallySamePath(att, targetPath)) continue;
            if (plannedTargetKeys.has(normPath(targetPath))) continue;
            plannedTargetKeys.add(normPath(targetPath));
            plannedOldKeys.add(attNormKey);
            plan.moves.push({oldPath: att, newPath: targetPath, ...(replace ? {replace: true} : {})});
        }
    }
    return plan;
}

function physicallySamePath(a: string, b: string): boolean {
    const ka = normPath(a), kb = normPath(b);
    if (ka === kb) return true;
    return normalizePath(a) === normalizePath(b);
}

async function ensureDataDir(dir: string): Promise<void> {
    const norm = normalizePath(dir).replace(/\\/g, "/");
    if (!/^\/data(\/|$)/i.test(norm)) return;
    const segs = norm.split("/").filter(Boolean).slice(1); // skip "data"
    let cur = "/data";
    for (const seg of segs) {
        cur = joinPath(cur, seg);
        try {
            await readDir(cur);
        } catch {
            try { await mkdir(cur); } catch { /* 已存在或并发创建 */ }
        }
    }
}

/** 执行附件搬家（目标目录按需创建）；失败的条目跳过并记录错误，不抛异常。 */
export async function applyAttachmentTravelMoves(moves: AttachmentTravelMove[]): Promise<{moved: AttachmentTravelMove[]; errors: string[]}> {
    const moved: AttachmentTravelMove[] = [];
    const errors: string[] = [];
    for (const m of moves || []) {
        try {
            await ensureDataDir(dirname(m.newPath));
            if (m.replace) {
                try { await deleteToTrash(m.newPath, false); } catch { /* 目标本来就不存在 */ }
            }
            await renameFile(m.oldPath, m.newPath);
            moveAttachmentOriginalName(m.oldPath, m.newPath);
            moved.push(m);
        } catch (e) {
            errors.push(`${basename(m.oldPath)}: ${(e as Error)?.message || e}`);
        }
    }
    return {moved, errors};
}

/** 主操作失败时把已搬走的附件尽量搬回原处。 */
export async function rollbackAttachmentTravelMoves(moved: AttachmentTravelMove[]): Promise<void> {
    for (const m of [...(moved || [])].reverse()) {
        try { await renameFile(m.newPath, m.oldPath); moveAttachmentOriginalName(m.newPath, m.oldPath); } catch { /* 尽力回滚 */ }
    }
}
