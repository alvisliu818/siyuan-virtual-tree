// Draw.io 动作层：代码块 ↔ 文件互转、新建并插入、编辑当前双格式图片。
// 命令与测试共用；notes 路径支持内核路径（/data/...）与桌面绝对路径。
import {showMessage} from "siyuan";
import {mkdir, readDir, readTextFile, writeBinaryFile, writeFile} from "../api/file";
import {
    EMPTY_DRAWIO_XML,
    buildDrawioSvgFile,
    buildDrawioPngFile,
    isDualFormatDrawioPath,
    readDrawioXmlFromPath,
} from "./drawio";
import {
    buildDrawioBlockReplacementText,
    drawioEmbedMarkdown,
    drawioExtensionForFormat,
    ensureDrawioFileName,
    findDrawioBlockExtraction,
    findDrawioEmbedConversion,
    replaceDrawioEmbedLine,
    replaceDrawioLines,
    resolveNewDrawioFolder,
    uniqueDrawioDiagramPath,
} from "./drawio-convert";
import {basename, dirname, joinPath} from "./path";
import {resolveWikilink} from "./wikilink";
import {getVisibleMarkdownContent, getVisibleMarkdownCursorLine, insertMarkdownIntoVisibleTab, replaceVisibleMarkdown} from "../tabs/markdown-tab";
import {openDrawioDialog} from "../components/drawio-dialog";
import {findActiveEditorPath} from "../version-control/version-actions";
import {getActiveAttachmentFilePath} from "../extensions/attachment-sidecar";
import {promptDialog} from "../components/file-tree";

export interface DrawioActionOptions {
    notePath?: string;
    /** 0-based 光标行号 */
    cursorLine?: number;
}

export interface DrawioActionResult {
    ok: boolean;
    message: string;
    notePath?: string;
    filePath?: string;
    content?: string;
}

function normalizeSlash(path: string): string {
    return String(path || "").replace(/\\/g, "/");
}

function resolveRelativePath(notePath: string, raw: string): string {
    const clean = normalizeSlash(raw).replace(/^\.\//, "");
    const parts = normalizeSlash(dirname(notePath)).split("/");
    for (const seg of clean.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            if (parts.length > 1 || (parts.length === 1 && parts[0])) parts.pop();
            continue;
        }
        parts.push(seg);
    }
    const joined = parts.join("/");
    return joined.startsWith("/") ? joined : "/" + joined;
}

async function readNoteContext(
    plugin: any,
    opts: DrawioActionOptions,
): Promise<{notePath: string; text: string; cursorLine: number; fromFile: boolean} | null> {
    if (opts.notePath) {
        const notePath = normalizeSlash(opts.notePath);
        try {
            const text = await readTextFile(notePath);
            const cursorLine = typeof opts.cursorLine === "number" ? Math.max(0, Math.floor(opts.cursorLine)) : 0;
            return {notePath, text, cursorLine, fromFile: true};
        } catch (e) {
            showMessage(`读取 Markdown 文档失败：${(e as Error)?.message || e}`, 4000, "error");
            return null;
        }
    }
    const visible = getVisibleMarkdownContent(plugin);
    if (!visible) {
        showMessage("请先打开一个 Markdown 文档并把光标放到 Draw.io 代码块或嵌入行", 3500, "info");
        return null;
    }
    const cursorLine = typeof opts.cursorLine === "number"
        ? Math.max(0, Math.floor(opts.cursorLine))
        : (getVisibleMarkdownCursorLine(plugin) ?? 0);
    return {notePath: normalizeSlash(visible.path), text: visible.text, cursorLine, fromFile: false};
}

async function applyNoteText(
    plugin: any,
    ctx: {notePath: string; fromFile: boolean},
    newText: string,
): Promise<boolean> {
    if (ctx.fromFile) {
        await writeFile(ctx.notePath, newText);
        return true;
    }
    if (replaceVisibleMarkdown(plugin, newText)) return true;
    // 可见页签不支持整篇替换时退回直接写盘
    try {
        await writeFile(ctx.notePath, newText);
        return true;
    } catch {
        return false;
    }
}

async function listDirNames(folder: string): Promise<Set<string>> {
    try {
        const entries = await readDir(folder);
        return new Set((entries || []).map((e: any) => String(e?.name || "")));
    } catch {
        return new Set();
    }
}

async function ensureFolder(folder: string): Promise<void> {
    if (!folder) return;
    try {
        await mkdir(folder);
    } catch {
        // 目录已存在或由后续写入报错
    }
}

async function writeNewDrawioFile(path: string, format: string): Promise<void> {
    if (drawioExtensionForFormat(format) === ".drawio.png") {
        await writeBinaryFile(path, await buildDrawioPngFile(EMPTY_DRAWIO_XML));
        return;
    }
    if (drawioExtensionForFormat(format) === ".drawio.svg") {
        await writeFile(path, await buildDrawioSvgFile(EMPTY_DRAWIO_XML));
        return;
    }
    await writeFile(path, EMPTY_DRAWIO_XML);
}

/** 提取 ```drawio 代码块为同目录 `<笔记名> diagram.drawio` 并把代码块替换为嵌入。 */
export async function extractDrawioBlockToFile(
    plugin: any,
    opts: DrawioActionOptions = {},
): Promise<DrawioActionResult> {
    const ctx = await readNoteContext(plugin, opts);
    if (!ctx) return {ok: false, message: "当前没有可用的 Markdown 文档"};
    const plan = findDrawioBlockExtraction(ctx.text, ctx.cursorLine);
    if (!plan) return {ok: false, message: "光标不在 ```drawio 代码块内", notePath: ctx.notePath};
    const folder = dirname(ctx.notePath);
    const names = await listDirNames(folder);
    const target = uniqueDrawioDiagramPath(folder, basename(ctx.notePath), ".drawio", p => names.has(basename(p)));
    try {
        await ensureFolder(folder);
        await writeFile(target, plan.fileContent);
    } catch (e) {
        const message = `创建 Draw.io 文件失败：${(e as Error)?.message || e}`;
        showMessage(message, 4500, "error");
        return {ok: false, message, notePath: ctx.notePath};
    }
    const embed = drawioEmbedMarkdown(ctx.notePath, target);
    const newText = replaceDrawioLines(ctx.text, plan.startLine, plan.endLine, embed);
    const applied = await applyNoteText(plugin, ctx, newText);
    if (!applied) {
        const message = `已创建 ${target}，但写回笔记失败`;
        showMessage(message, 4500, "error");
        return {ok: false, message, notePath: ctx.notePath, filePath: target};
    }
    try {
        window.dispatchEvent(new CustomEvent("syfe-files-changed"));
    } catch {
        // ignore
    }
    const message = `已提取为 ${basename(target)}，代码块已替换为嵌入`;
    showMessage(message, 3200, "info");
    return {ok: true, message, notePath: ctx.notePath, filePath: target, content: newText};
}

/** 把当前行的 ![[x.drawio(#Page)?(|alias)?]] 嵌入替换为 ```drawio 代码块（读取该文件 XML，原文件保留）。 */
export async function convertDrawioEmbedToCodeBlock(
    plugin: any,
    opts: DrawioActionOptions = {},
): Promise<DrawioActionResult> {
    const ctx = await readNoteContext(plugin, opts);
    if (!ctx) return {ok: false, message: "当前没有可用的 Markdown 文档"};
    const conv = findDrawioEmbedConversion(ctx.text, ctx.cursorLine);
    if (!conv) return {ok: false, message: "当前行没有 ![[….drawio]] 嵌入", notePath: ctx.notePath};
    let resolvedPath = conv.linkPath;
    if (!resolvedPath.startsWith("/") && !/^[A-Za-z]:\//.test(resolvedPath)) {
        if (resolvedPath.startsWith("./") || resolvedPath.startsWith("../")) {
            resolvedPath = resolveRelativePath(ctx.notePath, resolvedPath);
        } else {
            const hit = await resolveWikilink(resolvedPath, dirname(ctx.notePath)).catch(() => null);
            resolvedPath = hit?.path || `${dirname(ctx.notePath).replace(/\/+$/, "")}/${resolvedPath}`;
        }
    }
    let xml = "";
    try {
        xml = await readDrawioXmlFromPath(resolvedPath);
    } catch (e) {
        const message = `读取 Draw.io 文件失败（${resolvedPath}）：${(e as Error)?.message || e}`;
        showMessage(message, 4500, "error");
        return {ok: false, message, notePath: ctx.notePath};
    }
    const blockText = buildDrawioBlockReplacementText(xml, conv);
    const newText = replaceDrawioEmbedLine(ctx.text, conv, blockText);
    const applied = await applyNoteText(plugin, ctx, newText);
    if (!applied) {
        const message = "写回笔记失败";
        showMessage(message, 4500, "error");
        return {ok: false, message, notePath: ctx.notePath};
    }
    const message = `已把 ${basename(resolvedPath)} 嵌入转换为 \`\`\`drawio 代码块（原文件保留）`;
    showMessage(message, 3200, "info");
    return {ok: true, message, notePath: ctx.notePath, filePath: resolvedPath, content: newText};
}

export interface CreateAndInsertOptions extends DrawioActionOptions {
    name?: string;
    location?: "root" | "current" | "fixed";
    format?: "drawio" | "svg" | "png";
    fixedFolder?: string;
    openEditor?: boolean;
}

/** 新建 Draw.io 文件（按设置的目录/格式）并把 ![[...]] 嵌入插入当前笔记光标处。 */
export async function createAndInsertDrawioDiagram(
    plugin: any,
    opts: CreateAndInsertOptions = {},
): Promise<DrawioActionResult> {
    const config = plugin?.config || {};
    let notePath = opts.notePath ? normalizeSlash(opts.notePath) : "";
    let visibleText: string | null = null;
    if (!notePath) {
        const visible = getVisibleMarkdownContent(plugin);
        if (!visible) {
            showMessage("请先在 Markdown 文档里使用「新建并插入 Draw.io 图表」", 3500, "info");
            return {ok: false, message: "没有打开的 Markdown 文档"};
        }
        notePath = normalizeSlash(visible.path);
        visibleText = visible.text;
    }
    let rawName = opts.name;
    if (rawName === undefined) {
        rawName = await promptDialog("新建并插入 Draw.io 图表（文件名）", "diagram") ?? undefined;
    }
    if (rawName === undefined || rawName === null) return {ok: false, message: "已取消"};
    const location = opts.location || config.drawioNewLocation || "root";
    const format = opts.format || config.drawioNewFormat || "drawio";
    const fixedFolder = opts.fixedFolder ?? config.drawioFixedFolder ?? "";
    const folder = resolveNewDrawioFolder(location, fixedFolder, notePath, "/data");
    const fileName = ensureDrawioFileName(rawName, format);
    const ext = drawioExtensionForFormat(format);
    const names = await listDirNames(folder);
    const baseName = fileName.slice(0, fileName.length - ext.length);
    let destName = fileName;
    if (names.has(destName)) {
        for (let n = 2; n < 1000; n++) {
            const candidate = `${baseName} ${n}${ext}`;
            if (!names.has(candidate)) {
                destName = candidate;
                break;
            }
        }
    }
    const target = joinPath(folder, destName);
    try {
        await ensureFolder(folder);
        await writeNewDrawioFile(target, format);
    } catch (e) {
        const message = `创建 Draw.io 文件失败：${(e as Error)?.message || e}`;
        showMessage(message, 4500, "error");
        return {ok: false, message, notePath};
    }
    const embed = drawioEmbedMarkdown(notePath, target);
    let inserted = false;
    if (opts.notePath) {
        try {
            const text = visibleText ?? await readTextFile(notePath);
            let newText: string;
            if (typeof opts.cursorLine === "number") {
                const lines = text.replace(/\r\n?/g, "\n").split("\n");
                const at = Math.max(0, Math.min(lines.length, Math.floor(opts.cursorLine)));
                lines.splice(at, 0, embed);
                newText = lines.join("\n");
            } else {
                newText = text ? (text.endsWith("\n") ? text + embed + "\n" : text + "\n" + embed + "\n") : embed + "\n";
            }
            await writeFile(notePath, newText);
            inserted = true;
        } catch (e) {
            showMessage(`写入笔记失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    } else {
        inserted = insertMarkdownIntoVisibleTab(plugin, embed);
    }
    try {
        window.dispatchEvent(new CustomEvent("syfe-files-changed"));
    } catch {
        // ignore
    }
    if (opts.openEditor !== false) openDrawioDialog(target);
    const message = inserted
        ? `已创建 ${basename(target)} 并插入嵌入`
        : `已创建 ${basename(target)}（未找到可插入的 Markdown 编辑器）`;
    showMessage(message, 3200, inserted ? "info" : "error");
    return {ok: true, message, notePath, filePath: target, content: embed};
}

/** 编辑当前打开的双格式图片文件（.drawio.svg / .drawio.png）里的图 XML。 */
export function editDrawioInCurrentImage(plugin: any): boolean {
    // 优先看真正获得焦点的页签：分屏时 findActiveEditorPath 可能先命中旁边的 Markdown 页签
    const focused = normalizeSlash(getActiveAttachmentFilePath(plugin) || "");
    const editorPath = normalizeSlash(findActiveEditorPath(plugin) || "");
    const path = isDualFormatDrawioPath(focused) ? focused : (isDualFormatDrawioPath(editorPath) ? editorPath : (focused || editorPath));
    if (!path) {
        showMessage("请先打开一个 .drawio.svg / .drawio.png 文件", 3200, "info");
        return false;
    }
    if (!isDualFormatDrawioPath(path)) {
        showMessage("当前页签不是 .drawio.svg / .drawio.png 双格式图片", 3200, "info");
        return false;
    }
    openDrawioDialog(path);
    return true;
}