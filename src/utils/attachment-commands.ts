// custom-attachment-location 命令套件（按功能合入现有 src/，不新增模块目录）：
// 收集附件（当前笔记/当前文件夹/全库）、清理未引用附件（当前附件夹/全库）、
// 转换内部链接为相对路径、定位附件文件夹/所属笔记、把附件移到规则目录、
// 原始附件名记录（标记当前名/清理失效/清空/查看列表）。
import {showMessage} from "siyuan";
import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {basename} from "./path";
import {
    convertMarkdownLinksToRelative,
    findMarkdownNotesReferencingAttachment,
    organizeMarkdownAttachments,
    rewriteAttachmentReferences,
    summarizeOrganizeResult,
    type OrganizeMarkdownResult,
} from "./attachment-organize";
import {getAttachmentLocationSettings, resolveAttachmentFolder, type AttachmentTemplateContext} from "./attachment-location";
import {
    clearAttachmentOriginalNames,
    flushAttachmentOriginalNames,
    getAttachmentOriginalNameRecords,
    pruneAttachmentOriginalNames,
    rememberAttachmentOriginalName,
} from "./attachment-original-names";
import {findActiveEditorPath} from "../version-control/version-actions";
import {reloadModel} from "../editor/model-manager";
import {findUnusedAttachments} from "./backlink";
import {deleteToTrash} from "./trash";
import {openWithExternalApp} from "./external-app";
import {openAttachmentManagerDialog} from "../components/attachment-manager-dialog";
import {getActiveAttachmentFilePath} from "../extensions/attachment-sidecar";

interface FsPath {
    fs: any;
    path: any;
    wsRoot: string;
    dataRoot: string;
}

function loadFsPath(): FsPath | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        const fs = req("fs");
        const path = req("path");
        const wsRoot = getWorkspacePath() || "";
        const dataRoot = wsRoot ? path.join(wsRoot, "data") : "";
        return {fs, path, wsRoot, dataRoot};
    } catch {
        return null;
    }
}

function toPosix(p: string): string {
    return String(p || "").replace(/\\/g, "/");
}

function resolveNoteAbs(fp: FsPath, rawPath: string): string {
    let p = String(rawPath || "");
    if (!p) return "";
    if (p.startsWith("/data/")) p = toSystemPath(p);
    if (!fp.path.isAbsolute(p)) {
        if (!fp.dataRoot) return "";
        p = fp.path.resolve(fp.dataRoot, p);
    }
    return fp.path.resolve(p);
}

/** 把工作空间内的系统路径转换为思源 /data/... 路径 */
function toSiyuanPath(fp: FsPath, absPath: string): string {
    if (!fp.dataRoot) return toPosix(absPath);
    const rel = fp.path.relative(fp.dataRoot, absPath);
    if (!rel || rel.startsWith("..") || fp.path.isAbsolute(rel)) return toPosix(absPath);
    return "/data/" + toPosix(rel);
}

async function reloadModelForAbs(fp: FsPath, noteAbs: string, originalPath?: string): Promise<void> {
    const candidates = [originalPath, toSiyuanPath(fp, noteAbs), noteAbs].filter(Boolean) as string[];
    for (const candidate of candidates) {
        try {
            await reloadModel(candidate);
            return;
        } catch { /* 尝试下一种路径表示 */ }
    }
}

export function activeMarkdownPath(plugin: any): string {
    const p = findActiveEditorPath(plugin);
    return p && /\.(?:md|markdown)$/i.test(p) ? p : "";
}

/** 收集：当前笔记引用的附件按规则移动到附件目录并重写链接（含收集命名模板） */
export async function collectAttachmentsInActiveFile(plugin: any, opts: {dryRun?: boolean} = {}): Promise<{ok: boolean; message: string; results: OrganizeMarkdownResult[]}> {
    const note = activeMarkdownPath(plugin);
    if (!note) return {ok: false, message: "当前没有打开的 Markdown 文档", results: []};
    const fp = loadFsPath();
    const results: OrganizeMarkdownResult[] = [];
    let ok = true;
    if (fp) {
        const noteAbs = resolveNoteAbs(fp, note);
        if (noteAbs) {
            const result = organizeMarkdownAttachments(noteAbs, {collected: true, dryRun: opts.dryRun});
            results.push(result);
            ok = result.ok;
            if (!opts.dryRun && result.changed) {
                await reloadModelForAbs(fp, noteAbs, note);
            }
        }
    } else {
        const {organizeActiveMarkdown} = await import("./attachment-organize-runner");
        const r = await organizeActiveMarkdown(plugin, {collected: true, dryRun: opts.dryRun});
        return {ok: r.ok, message: r.message, results: r.result ? [r.result] : []};
    }
    const message = results.length ? summarizeOrganizeResult(results[0]) : "无法定位当前 Markdown 文档";
    return {ok, message, results};
}

function walkMarkdownNotes(fp: FsPath, folderAbs: string, maxFiles = 4000): string[] {
    const out: string[] = [];
    if (!folderAbs) return out;
    const walk = (dir: string, depth: number) => {
        if (out.length >= maxFiles || depth > 10) return;
        let entries: any[] = [];
        try {
            entries = fp.fs.readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const ent of entries) {
            if (out.length >= maxFiles) return;
            const name = String(ent.name || "");
            if (!name || name.startsWith(".")) continue;
            const full = fp.path.join(dir, name);
            if (ent.isDirectory()) {
                if (/^(?:storage|plugins|snippets|emojis|widgets|node_modules)$/i.test(name)) continue;
                walk(full, depth + 1);
            } else if (ent.isFile() && /\.(?:md|markdown)$/i.test(name)) {
                out.push(fp.path.resolve(full));
            }
        }
    };
    walk(folderAbs, 0);
    return out;
}

async function collectNotes(fp: FsPath, notes: string[], opts: {dryRun?: boolean; activeAbs?: string}): Promise<{moved: number; changedNotes: number; unresolved: number; errors: number; results: OrganizeMarkdownResult[]}> {
    let moved = 0;
    let changedNotes = 0;
    let unresolved = 0;
    let errors = 0;
    const results: OrganizeMarkdownResult[] = [];
    for (const note of notes) {
        const r = organizeMarkdownAttachments(note, {collected: true, dryRun: opts.dryRun});
        results.push(r);
        if (!r.ok && r.error) {
            errors++;
            continue;
        }
        if (!r.ok) errors++;
        moved += r.moved;
        unresolved += r.unresolved;
        if (r.changed) {
            changedNotes++;
            if (!opts.dryRun) {
                await reloadModelForAbs(fp, note);
            }
        }
        if (opts.activeAbs && note.toLowerCase() === opts.activeAbs.toLowerCase() && opts.dryRun) break;
    }
    return {moved, changedNotes, unresolved, errors, results};
}

/** 收集：当前笔记所在文件夹（含子目录）里所有 Markdown 的附件 */
export async function collectAttachmentsInCurrentFolder(plugin: any, opts: {dryRun?: boolean; folder?: string} = {}) {
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能收集附件", moved: 0, changedNotes: 0, notes: 0};
    let folderAbs = "";
    if (opts.folder) {
        folderAbs = isAbsFolder(fp, opts.folder) ? resolveNoteAbs(fp, opts.folder) : fp.path.resolve(fp.dataRoot, opts.folder);
    } else {
        const note = activeMarkdownPath(plugin);
        if (!note) return {ok: false, message: "当前没有打开的 Markdown 文档，无法确定所在文件夹", moved: 0, changedNotes: 0, notes: 0};
        const noteAbs = resolveNoteAbs(fp, note);
        if (!noteAbs) return {ok: false, message: "无法定位当前 Markdown 文件", moved: 0, changedNotes: 0, notes: 0};
        folderAbs = fp.path.dirname(noteAbs);
    }
    const notes = walkMarkdownNotes(fp, folderAbs);
    const agg = await collectNotes(fp, notes, {dryRun: opts.dryRun, activeAbs: resolveNoteAbs(fp, activeMarkdownPath(plugin))});
    const message = `已收集 ${notes.length} 篇笔记：移动/合并 ${agg.moved} 个附件，改写 ${agg.changedNotes} 篇${agg.unresolved ? `，${agg.unresolved} 个引用未解析` : ""}${agg.errors ? `，${agg.errors} 篇有错误` : ""}`;
    return {ok: agg.errors === 0, message, notes: notes.length, ...agg};
}

function isAbsFolder(fp: FsPath, p: string): boolean {
    return p.startsWith("/data/") || p.startsWith("data/") || fp.path.isAbsolute(p);
}

/** 收集：整个工作空间 data 目录下所有 Markdown 的附件 */
export async function collectAttachmentsInVault(plugin: any, opts: {dryRun?: boolean} = {}) {
    const fp = loadFsPath();
    if (!fp || !fp.dataRoot) return {ok: false, message: "无法定位工作空间 data 目录", moved: 0, changedNotes: 0, notes: 0};
    const notes = walkMarkdownNotes(fp, fp.dataRoot);
    const agg = await collectNotes(fp, notes, {dryRun: opts.dryRun});
    const message = `全库已收集 ${notes.length} 篇笔记：移动/合并 ${agg.moved} 个附件，改写 ${agg.changedNotes} 篇${agg.unresolved ? `，${agg.unresolved} 个引用未解析` : ""}${agg.errors ? `，${agg.errors} 篇有错误` : ""}`;
    return {ok: agg.errors === 0, message, notes: notes.length, ...agg};
}

function noteAttachmentFolderRel(fp: FsPath, noteAbs: string): string {
    if (!noteAbs) return "";
    const relNote = toPosix(fp.path.relative(fp.dataRoot, noteAbs));
    const dirRel = toPosix(fp.path.dirname(relNote)).replace(/^\.\/?/, "").replace(/\/+$/, "");
    let frontmatter: Record<string, unknown> = {};
    let noteStat: any = null;
    try {
        const text = fp.fs.readFileSync(noteAbs, "utf8");
        if (text.startsWith("---")) {
            const end = text.indexOf("\n---", 3);
            if (end > 0) {
                for (const line of text.slice(text.indexOf("\n") + 1, end).split(/\r?\n/)) {
                    const m = /^\s*([A-Za-z0-9_\-.]+)\s*:\s*(.*)$/.exec(line);
                    if (m) frontmatter[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
                }
            }
        }
        noteStat = fp.fs.statSync(noteAbs);
    } catch { /* ignore */ }
    const ctx: AttachmentTemplateContext = {
        notePath: relNote,
        noteFileName: fp.path.basename(noteAbs, fp.path.extname(noteAbs)),
        noteFolderPath: dirRel,
        noteFolderName: fp.path.basename(fp.path.dirname(noteAbs)),
        frontmatter,
        noteCreated: Math.round(Number(noteStat?.birthtimeMs || noteStat?.ctimeMs || 0)),
        noteModified: Math.round(Number(noteStat?.mtimeMs || 0)),
        fileName: "DUMMY.png",
        originalFileName: "DUMMY.png",
    };
    try {
        const resolved = resolveAttachmentFolder(ctx, {settings: getAttachmentLocationSettings()});
        const dataFolder = toPosix(resolved.dataFolder || "assets").replace(/^\/+|\/+$/g, "");
        return dataFolder;
    } catch {
        return dirRel || "assets";
    }
}

function itemDataRel(fp: FsPath, raw: string): string {
    let p = toPosix(String(raw || ""));
    if (/^\/data\//i.test(p)) p = p.replace(/^\/data\//i, "");
    else if (/^data\//i.test(p)) p = p.replace(/^data\//i, "");
    else if (fp.path.isAbsolute(p) && fp.dataRoot) {
        const rel = toPosix(fp.path.relative(fp.dataRoot, p));
        if (rel && !rel.startsWith("..")) p = rel;
    }
    return p.replace(/^\/+/, "").toLowerCase();
}

async function deleteUnusedScoped(plugin: any, scope: "file" | "vault", opts: {ask?: boolean; dryRun?: boolean} = {}) {
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能清理附件", scanned: 0, deleted: 0, failed: 0};
    let folderRel = "";
    if (scope === "file") {
        const note = activeMarkdownPath(plugin);
        if (!note) return {ok: false, message: "当前没有打开的 Markdown 文档，无法确定附件目录", scanned: 0, deleted: 0, failed: 0};
        const noteAbs = resolveNoteAbs(fp, note);
        if (!noteAbs) return {ok: false, message: "无法定位当前 Markdown 文件", scanned: 0, deleted: 0, failed: 0};
        folderRel = noteAttachmentFolderRel(fp, noteAbs).toLowerCase();
    }
    const all = await findUnusedAttachments();
    const items = scope === "vault"
        ? all
        : all.filter(it => {
            const rel = itemDataRel(fp, it.path);
            if (!folderRel) return true;
            return rel === folderRel || rel.startsWith(folderRel + "/");
        });
    if (!items.length) {
        const label = scope === "vault" ? "全库" : `附件目录 ${folderRel || "/"}`;
        return {ok: true, message: `${label} 没有未引用附件`, scanned: 0, deleted: 0, failed: 0};
    }
    const totalBytes = items.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
    if (opts.ask !== false && !opts.dryRun) {
        const label = scope === "vault" ? "全库" : `当前笔记附件目录（${folderRel || "/"}）`;
        const ok = window.confirm(`发现 ${items.length} 个未引用附件（约 ${(totalBytes / 1024 / 1024).toFixed(2)} MB），将移入回收站：\n${label}\n\n确定删除？`);
        if (!ok) return {ok: false, cancelled: true, message: "已取消清理未引用附件", scanned: items.length, deleted: 0, failed: 0};
    }
    if (opts.dryRun) {
        return {ok: true, message: `预演：将删除 ${items.length} 个未引用附件（${(totalBytes / 1024 / 1024).toFixed(2)} MB）`, scanned: items.length, deleted: 0, failed: 0, items};
    }
    let deleted = 0;
    let failed = 0;
    for (const it of items) {
        try {
            const res = await deleteToTrash(it.path, false);
            if (res && (res as any).ok !== false) deleted++;
            else failed++;
        } catch {
            failed++;
        }
    }
    return {ok: failed === 0, message: `已移入回收站 ${deleted} 个未引用附件${failed ? `，${failed} 个失败` : ""}`, scanned: items.length, deleted, failed};
}

/** 删除未引用附件：当前笔记的附件目录 */
export async function deleteUnusedAttachmentsInFile(plugin: any, opts: {ask?: boolean; dryRun?: boolean} = {}) {
    return deleteUnusedScoped(plugin, "file", opts);
}

/** 删除未引用附件：全库 */
export async function deleteUnusedAttachmentsInVault(plugin: any, opts: {ask?: boolean; dryRun?: boolean} = {}) {
    return deleteUnusedScoped(plugin, "vault", opts);
}

/** 把当前 Markdown 内所有可解析的内部链接转换为相对当前笔记的路径 */
export async function convertActiveLinksToRelative(plugin: any): Promise<{ok: boolean; message: string; rewritten?: number}> {
    const note = activeMarkdownPath(plugin);
    if (!note) return {ok: false, message: "当前没有打开的 Markdown 文档"};
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能转换链接"};
    const noteAbs = resolveNoteAbs(fp, note);
    if (!noteAbs) return {ok: false, message: "无法定位当前 Markdown 文件"};
    const r = convertMarkdownLinksToRelative(noteAbs);
    if (r.ok && r.changed) {
        await reloadModelForAbs(fp, noteAbs, note);
    }
    return {ok: r.ok, message: r.ok ? (r.changed ? `已将 ${r.rewritten} 个链接转换为相对路径` : "没有需要转换的链接") : (r.error || "转换失败"), rewritten: r.rewritten};
}

/** 在系统资源管理器中打开当前笔记的附件保存目录（不存在时创建） */
export async function goToAttachmentFolder(plugin: any, opts: {notePath?: string} = {}): Promise<{ok: boolean; message: string; folder?: string}> {
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能定位附件文件夹"};
    const note = opts.notePath ? String(opts.notePath) : activeMarkdownPath(plugin);
    if (!note) return {ok: false, message: "当前没有打开的 Markdown 文档"};
    const noteAbs = resolveNoteAbs(fp, note);
    if (!noteAbs) return {ok: false, message: "无法定位当前 Markdown 文件"};
    const rel = noteAttachmentFolderRel(fp, noteAbs);
    const folderAbs = fp.path.resolve(fp.dataRoot, ...rel.split("/").filter(Boolean));
    try {
        fp.fs.mkdirSync(folderAbs, {recursive: true});
    } catch { /* 打开时再报错 */ }
    if (!fp.fs.existsSync(folderAbs)) return {ok: false, message: `附件文件夹不存在且创建失败：${folderAbs}`};
    try {
        await openWithExternalApp(folderAbs);
    } catch (e) {
        return {ok: false, message: `打开文件夹失败：${(e as Error)?.message || e}`, folder: folderAbs};
    }
    return {ok: true, message: `已打开附件文件夹：${rel || "data"}`, folder: folderAbs};
}

function resolveActiveAttachment(plugin: any): string {
    const active = String(getActiveAttachmentFilePath(plugin) || "");
    if (active && !/\.(?:md|markdown)$/i.test(active)) return active;
    const editor = String(findActiveEditorPath(plugin) || "");
    if (editor && !/\.(?:md|markdown)$/i.test(editor)) return editor;
    return "";
}

/** 由附件反向查找引用它的笔记并打开；多个候选时让用户按序号选择 */
export async function goToOwningNote(plugin: any, attachmentPath?: string, opts: {pick?: number} = {}): Promise<{ok: boolean; message: string; opened?: string; candidates?: string[]}> {
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能查找所属笔记"};
    const raw = attachmentPath || resolveActiveAttachment(plugin);
    if (!raw) return {ok: false, message: "当前没有打开附件（图片/PDF/音视频等），无法查找所属笔记"};
    const attachmentAbs = resolveNoteAbs(fp, raw);
    if (!attachmentAbs) return {ok: false, message: "无法定位当前附件"};
    const refs = findMarkdownNotesReferencingAttachment(attachmentAbs);
    const candidates = refs.map(n => toSiyuanPath(fp, n));
    if (!candidates.length) return {ok: false, message: `没有笔记引用该附件：${basename(attachmentAbs)}`, candidates: []};
    let index = 0;
    if (candidates.length > 1 && opts.pick === undefined) {
        const lines = candidates.map((c, i) => `${i + 1}. ${c}`).join("\n");
        const answer = window.prompt(`该附件被 ${candidates.length} 篇笔记引用，输入要打开的序号：\n${lines}`, "1");
        if (answer === null) return {ok: false, message: "已取消打开所属笔记", candidates};
        index = Math.max(0, Math.min(candidates.length - 1, (Number(answer) || 1) - 1));
    } else if (opts.pick !== undefined) {
        index = Math.max(0, Math.min(candidates.length - 1, Number(opts.pick) || 0));
    }
    const target = candidates[index];
    if (typeof plugin?.openMarkdown === "function") await plugin.openMarkdown(target);
    return {ok: true, message: `已打开所属笔记：${target}`, opened: target, candidates};
}

/** 把当前附件移动到引用它的笔记的规则附件目录，并同步其它引用该附件的笔记链接 */
export async function moveAttachmentToProperFolder(plugin: any, attachmentPath?: string, opts: {ask?: boolean} = {}): Promise<{ok: boolean; message: string; moved?: number; target?: string; owners?: string[]}> {
    const fp = loadFsPath();
    if (!fp) return {ok: false, message: "需要思源桌面端(本机文件系统)才能移动附件"};
    const raw = attachmentPath || resolveActiveAttachment(plugin);
    if (!raw) return {ok: false, message: "当前没有打开附件，无法整理"};
    const attachmentAbs = resolveNoteAbs(fp, raw);
    if (!attachmentAbs || !fp.fs.existsSync(attachmentAbs)) return {ok: false, message: "附件不存在"};
    const refs = findMarkdownNotesReferencingAttachment(attachmentAbs);
    const ownerSyiPaths = refs.map(n => toSiyuanPath(fp, n));
    if (!refs.length) return {ok: false, message: "没有 Markdown 笔记引用该附件，无法确定目标文件夹", owners: []};
    const activeNote = activeMarkdownPath(plugin);
    const activeAbs = activeNote ? resolveNoteAbs(fp, activeNote) : "";
    let ownerAbs = refs[0];
    if (activeAbs && refs.some(r => r.toLowerCase() === activeAbs.toLowerCase())) ownerAbs = activeAbs;
    if (refs.length > 1 && opts.ask !== false) {
        const lines = refs.map((r, i) => `${i + 1}. ${toSiyuanPath(fp, r)}`).join("\n");
        const answer = window.prompt(`该附件被 ${refs.length} 篇笔记引用，输入按哪篇笔记的附件规则移动（其它笔记链接会同步改写）：\n${lines}`, "1");
        if (answer === null) return {ok: false, message: "已取消移动附件", owners: ownerSyiPaths};
        ownerAbs = refs[Math.max(0, Math.min(refs.length - 1, (Number(answer) || 1) - 1))];
    }
    const result = organizeMarkdownAttachments(ownerAbs, {collected: true});
    const movedItem = result.items.find(it => it.from && it.from.toLowerCase() === attachmentAbs.toLowerCase());
    if (result.error || (!movedItem && result.items.some(it => it.status === "error"))) {
        return {ok: false, message: result.error || "移动附件失败", owners: ownerSyiPaths};
    }
    if (!movedItem || movedItem.status === "same" || !movedItem.to) {
        return {ok: true, message: "附件已在目标文件夹", moved: 0, target: attachmentAbs, owners: ownerSyiPaths};
    }
    if (movedItem.status === "unresolved") return {ok: false, message: "无法解析附件目标位置", owners: ownerSyiPaths};
    const newAbs = movedItem.to;
    let rewritten = 0;
    for (const note of refs) {
        if (note.toLowerCase() === ownerAbs.toLowerCase()) continue;
        const n = rewriteAttachmentReferences(note, attachmentAbs, newAbs);
        rewritten += n;
        if (n > 0) {
            await reloadModelForAbs(fp, note);
        }
    }
    await reloadModelForAbs(fp, ownerAbs);
    const targetSyi = toSiyuanPath(fp, newAbs);
    return {
        ok: true,
        moved: 1,
        target: targetSyi,
        owners: ownerSyiPaths,
        message: `已移动附件到 ${targetSyi}${rewritten ? `，并改写其它笔记中的 ${rewritten} 处引用` : ""}`,
    };
}

/** 把当前活动附件的现有文件名记作原始名（供 {{originalAttachmentFileName}} 使用） */
export async function rememberCurrentNameAsOriginal(plugin: any, attachmentPath?: string): Promise<{ok: boolean; message: string; path?: string}> {
    const fp = loadFsPath();
    const raw = attachmentPath || resolveActiveAttachment(plugin);
    if (!raw) return {ok: false, message: "当前没有打开可记录的附件"};
    const abs = fp ? resolveNoteAbs(fp, raw) : raw;
    const sysPath = fp && abs ? toSiyuanPath(fp, abs) : raw;
    const name = basename(fp && abs ? abs : raw).replace(/\\/g, "/").split("/").pop() || raw;
    rememberAttachmentOriginalName(sysPath, name);
    try {
        await flushAttachmentOriginalNames();
    } catch { /* ignore */ }
    return {ok: true, message: `已把「${name}」记为原始文件名：${sysPath}`, path: sysPath};
}

/** 清理原始名记录：mode=prune 清理已不存在的失效记录；mode=forget 清空全部 */
export async function pruneOriginalAttachmentNames(opts: {mode?: "prune" | "forget"; ask?: boolean} = {}): Promise<{ok: boolean; message: string; removed?: number; remaining?: number}> {
    const mode = opts.mode === "forget" ? "forget" : "prune";
    if (opts.ask !== false) {
        const msg = mode === "forget"
            ? "清空全部原始附件名记录？之后的 {{originalAttachmentFileName}} 将退回使用当前文件名。"
            : "清理已不存在的附件对应的原始名记录？";
        if (!window.confirm(msg)) return {ok: false, message: "已取消"};
    }
    if (mode === "forget") {
        const records = getAttachmentOriginalNameRecords();
        await clearAttachmentOriginalNames();
        return {ok: true, message: `已清空 ${records.length} 条原始附件名记录`, removed: records.length, remaining: 0};
    }
    // pruneAttachmentOriginalNames 自身负责检查记录对应文件是否存在
    const res = pruneAttachmentOriginalNames();
    return {ok: true, message: res.removed.length ? `已清理 ${res.removed.length} 条失效原始名记录` : "没有失效的原始名记录", removed: res.removed.length, remaining: res.remaining};
}

/** 查看原始附件名记录列表（打开附件管理器并切到原始名区域） */
export function showOriginalAttachmentNames(plugin: any): void {
    const dialog = openAttachmentManagerDialog(plugin);
    try {
        const panel = dialog?.element?.querySelector(".syfe-attm__original-names") as HTMLElement | null;
        if (panel) panel.scrollIntoView({block: "nearest"});
    } catch { /* ignore */ }
}

/** 命令入口统一提示包装 */
export function notifyCommandResult(res: {message?: string; ok?: boolean}, fallback = "操作完成"): void {
    const msg = res?.message || fallback;
    if (!msg) return;
    showMessage(msg, 3500, res?.ok === false ? "error" : "info");
}