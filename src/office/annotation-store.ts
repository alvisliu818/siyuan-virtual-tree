import {
    flushTransaction,
    lsNotebooks,
    postJSON,
    querySQL,
    setBlockAttrs,
} from "../api/file";
import {getOfficeAnnotationNotebook} from "../utils/config";
import {getOnlyOfficeSettings, normalizeAnnotationParentPath} from "./onlyoffice/settings";

// Office 标注的思源文档存储。
//
// 参考 siyuan-plugin-browser 的网页标注:
//   - 每条标注 = 标注文档里的一个列表项(引述/位置) + 其下嵌套的批注列表项;
//   - 锚点信息(target/quote/prefix/suffix/颜色等)写在锚点块的 custom-syfe-ann 属性里;
//   - 批注正文就是嵌套列表项的内容,用户可以在思源里直接编辑;
//   - 重新打开 Word/PPT 时按 custom-syfe-ann 查回标注,恢复高亮和侧栏。
//
// 一个 Office 文件对应一个标注文档:
//   <标注父路径>/<Word|PPT> · <文件名>（<路径短哈希>）
// 父路径与目标笔记本可在「OnlyOffice 设置」里改;未设置时沿用 /Office标注
// 和「新建思源文档」目标笔记本。改路径不清空旧文档:查找时按当前路径和文档标题兜底。

export type AnnColor = "yellow" | "green" | "blue" | "pink" | "purple";

export interface OfficeAnnotation {
    id: string;
    /** 锚点目标: word = 正文; s<slide>:t<shape> = 某页某文本框; s<slide>:slide = 整页 */
    target: string;
    kind: "text" | "slide";
    quote: string;
    prefix: string;
    suffix: string;
    /** 选区在目标文本中的起始偏移,作为 quote 找不到时的兜底 */
    start?: number;
    note: string;
    color: AnnColor;
    createdAt: number;
    updatedAt: number;
    /** 目标不存在时仍能在侧栏显示的人类可读位置 */
    label?: string;
    /** 思源标注锚点块 id(运行时字段,不写进属性 JSON) */
    anchorBlockId?: string;
    /** 思源批注内容块 id(运行时字段,不写进属性 JSON) */
    noteId?: string;
    /** 标注文档 id(运行时字段) */
    docId?: string;
}

interface OfficeAnnDoc {
    docId: string;
    hpath: string;
}

interface BlockRow {
    id: string;
    type: string;
    content: string;
    ial: string;
    parent_id: string;
}

const ATTR = "custom-syfe-ann";
const docPending = new Map<string, Promise<OfficeAnnDoc>>();

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function escSql(s: string): string {
    return s.replace(/'/g, "''");
}

function htmlUnescape(s: string): string {
    return String(s)
        .replace(/&#123;/g, "{")
        .replace(/&#125;/g, "}")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");
}

function escMd(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/([\[\]])/g, "\\$&");
}

function oneLine(s: string): string {
    return String(s || "").replace(/\s+/g, " ").trim();
}

function pad2(n: number): string {
    return n < 10 ? "0" + n : "" + n;
}

function fmtDate(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function basename(path: string): string {
    return (path.split(/[\\/]/).pop() || "未命名").trim();
}

function safeSegment(s: string): string {
    const clean = String(s || "")
        .replace(/[\\/:*?"<>|#]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return (clean || "未命名").slice(0, 48);
}

/** 路径短哈希:同名文件放在不同目录时也各有一份标注文档 */
function shortHash(s: string): string {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, "0").slice(0, 8);
}

function kindLabel(path: string): string {
    const ext = (path.split(".").pop() || "").toLowerCase();
    if (ext === "pptx" || ext === "ppt") return "PPT";
    return "Word";
}

function annotationRoot(): string {
    return normalizeAnnotationParentPath(getOnlyOfficeSettings().annotationParentPath);
}

function docTitle(path: string): string {
    return `${kindLabel(path)} · ${safeSegment(basename(path))}（${shortHash(path.toLowerCase())}）`;
}

function docHPath(path: string, root = annotationRoot()): string {
    const title = docTitle(path);
    // 不再按 Word/PPT 分两层:createDocWithMd 会把每一层路径都建成真实文档,
    // 结果多出一个空的「Word」文档;扁平一层只留当前文件的标注文档。
    return `${root === "/" ? "" : root}/${title}`;
}

function metaMarkdown(path: string): string {
    const source = path.replace(/`/g, "'");
    return [
        `- 来源：\`${source}\``,
        `- 类型：${kindLabel(path)} 文档`,
        `- 创建于：${fmtDate(Date.now())}`,
    ].join("\n");
}

export function newAnnotationId(): string {
    return `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function asColor(v: unknown): AnnColor {
    const c = String(v || "");
    return c === "green" || c === "blue" || c === "pink" || c === "purple" ? c : "yellow";
}

function parseAttr(ial: string): any | null {
    const m = new RegExp(`${ATTR}="([^"]*)"`).exec(String(ial || ""));
    if (!m) return null;
    try {
        const parsed = JSON.parse(htmlUnescape(m[1]));
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

function normalizeAnnotation(raw: any, docId: string, anchorBlockId: string, noteId: string, note: string): OfficeAnnotation | null {
    if (!raw || typeof raw !== "object") return null;
    const target = String(raw.target || "");
    const quote = String(raw.quote || "");
    if (!target || (!quote && raw.kind !== "slide")) return null;
    const now = Date.now();
    return {
        id: String(raw.id || newAnnotationId()),
        target,
        kind: raw.kind === "slide" ? "slide" : "text",
        quote,
        prefix: String(raw.prefix || ""),
        suffix: String(raw.suffix || ""),
        start: Number.isFinite(Number(raw.start)) ? Number(raw.start) : undefined,
        note,
        color: asColor(raw.color),
        createdAt: Number(raw.createdAt) || now,
        updatedAt: Number(raw.updatedAt) || now,
        label: raw.label ? String(raw.label) : undefined,
        anchorBlockId,
        noteId: noteId || undefined,
        docId,
    };
}

function anchorAttrs(ann: OfficeAnnotation): Record<string, string> {
    return {
        [ATTR]: JSON.stringify({
            id: ann.id,
            target: ann.target,
            kind: ann.kind,
            quote: ann.quote,
            prefix: ann.prefix,
            suffix: ann.suffix,
            ...(ann.start === undefined ? {} : {start: ann.start}),
            color: ann.color,
            createdAt: ann.createdAt,
            updatedAt: ann.updatedAt,
            ...(ann.label ? {label: ann.label} : {}),
            ...(ann.noteId ? {noteId: ann.noteId} : {}),
        }),
    };
}

function anchorMarkdown(ann: OfficeAnnotation): string {
    const title = ann.kind === "slide"
        ? oneLine(ann.label || ann.quote || "整页")
        : `“${oneLine(ann.quote).slice(0, 300)}”`;
    return `- ${escMd(title)}\n    - （批注）`;
}

function noteMarkdown(note: string): string {
    const text = String(note || "").replace(/\r/g, "");
    if (!text.trim()) return "- ";
    // 保持一个列表项;段内换行用 kramdown 硬换行
    return "- " + text.replace(/\n/g, "  \n");
}

async function pickNotebook(): Promise<string> {
    const list = (await lsNotebooks()).filter((n: any) => n && !n.closed);
    if (!list.length) throw new Error("没有打开的笔记本，无法创建标注文档");
    const configured = String(getOnlyOfficeSettings().annotationNotebook || "").trim() || getOfficeAnnotationNotebook();
    const found = list.find((n: any) => String(n.id) === configured);
    return String(found?.id || list[0].id);
}

async function findDoc(path: string): Promise<OfficeAnnDoc | null> {
    const hpath = docHPath(path);
    const rows = await querySQL(
        `SELECT id, hpath FROM blocks WHERE type='d' AND hpath='${escSql(hpath)}' LIMIT 1`,
    );
    const docId = String(rows?.[0]?.id || "");
    if (docId) return {docId, hpath: String(rows[0].hpath || hpath)};
    // 浏览器标注用“网址→文档 id”的映射保留旧文档；这里没有映射，就按带路径
    // 短哈希的文档标题兜底，用户改过自定义父路径后，旧标注仍能找回来。
    // 多个旧路径都存在时取较新的文档（block id 带创建时间），优先新数据。
    const title = docTitle(path);
    const anyRows = await querySQL(
        `SELECT id, hpath FROM blocks WHERE type='d' AND hpath LIKE '%/${escSql(title)}' ORDER BY id DESC LIMIT 1`,
    );
    const anyId = String(anyRows?.[0]?.id || "");
    if (anyId) return {docId: anyId, hpath: String(anyRows[0].hpath || docHPath(path))};
    // 用户可能在思源里删掉了标注文档
    return null;
}

async function getDocTopBlocks(docId: string): Promise<any[]> {
    try {
        const data = await postJSON<any>("/api/block/getChildBlocks", {id: docId});
        return Array.isArray(data) ? data : [];
    } catch {
        return [];
    }
}

async function waitDocBlocks(docId: string, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if ((await getDocTopBlocks(docId)).length) return;
        await sleep(100);
    }
}

async function ensureDoc(path: string): Promise<OfficeAnnDoc> {
    const cached = await findDoc(path);
    if (cached) return cached;
    const pending = docPending.get(path);
    if (pending) return pending;

    const hpath = docHPath(path);
    const task = (async (): Promise<OfficeAnnDoc> => {
        const notebook = await pickNotebook();
        const raw = await postJSON<any>("/api/filetree/createDocWithMd", {
            notebook,
            path: hpath,
            markdown: metaMarkdown(path),
            // 内核只有 listDocTree=true 时才会把新建文档广播给原生文档树
            listDocTree: true,
        });
        const docId = String(typeof raw === "string" ? raw : raw?.id || raw?.root_id || raw || "");
        if (!docId || docId === "[object Object]") throw new Error("创建标注文档失败:内核未返回文档 id");
        await flushTransaction();
        await waitDocBlocks(docId);
        return {docId, hpath};
    })();
    docPending.set(path, task);
    try {
        return await task;
    } finally {
        docPending.delete(path);
    }
}

async function rowsOfDoc(docId: string): Promise<BlockRow[]> {
    const rows = await querySQL(
        `SELECT id, type, content, ial, parent_id FROM blocks WHERE root_id='${escSql(docId)}' ORDER BY sort`,
    );
    return Array.isArray(rows) ? rows as BlockRow[] : [];
}

/** 锚点列表项下的批注块(嵌套列表项;兼容直接子项) */
function noteRowOf(rows: BlockRow[], anchor: BlockRow): BlockRow | null {
    if (anchor.type !== "i") return null;
    const nestedList = rows.find((r) => r.parent_id === anchor.id && r.type === "l");
    if (nestedList) {
        const item = rows.find((r) => r.parent_id === nestedList.id);
        if (item) return item;
    }
    return rows.find((r) => r.parent_id === anchor.id && r.type === "i") || null;
}

async function readAnnotations(doc: OfficeAnnDoc): Promise<OfficeAnnotation[]> {
    const rows = await rowsOfDoc(doc.docId);
    const out: OfficeAnnotation[] = [];
    for (const row of rows) {
        const raw = parseAttr(row.ial);
        if (!raw) continue;
        const noteRow = noteRowOf(rows, row);
        const note = noteRow ? String(noteRow.content || "") : "";
        const ann = normalizeAnnotation(raw, doc.docId, row.id, String(noteRow?.id || raw.noteId || ""), note);
        if (ann) out.push(ann);
    }
    return out;
}

/** 读取标注;没有对应标注文档时返回空数组(不主动创建文档) */
export async function loadOfficeAnnotations(path: string): Promise<OfficeAnnotation[]> {
    try {
        const doc = await findDoc(path);
        if (!doc) return [];
        return await readAnnotations(doc);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 读取 Office 标注失败:", e);
        return [];
    }
}

async function updateNoteBlock(noteId: string, note: string): Promise<void> {
    if (!noteId) return;
    await postJSON("/api/block/updateBlock", {
        id: noteId,
        dataType: "markdown",
        data: noteMarkdown(note),
    });
}

async function insertAnchor(docId: string, ann: OfficeAnnotation): Promise<{anchorId: string; noteId: string}> {
    const tops = await getDocTopBlocks(docId);
    const previousID = String(tops?.[tops.length - 1]?.id || "");
    const data = await postJSON<any>("/api/block/insertBlock", {
        parentID: docId,
        dataType: "markdown",
        data: anchorMarkdown(ann),
        ...(previousID ? {previousID} : {}),
    });
    const ops = (Array.isArray(data) ? data[0] : data)?.doOperations || [];
    const html = String(ops?.[0]?.data || "");
    const tagRe = /<div\b([^>]*)>/g;
    const byType: Record<string, string[]> = {};
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(html))) {
        const id = /data-node-id="([^"]+)"/.exec(m[1]);
        const type = /data-type="([^"]+)"/.exec(m[1]);
        if (id && type) (byType[type[1]] = byType[type[1]] || []).push(id[1]);
    }
    const listId = (byType["NodeList"] || [])[0] || "";
    const items = byType["NodeListItem"] || [];
    const anchorId = items[0] || listId;
    const noteId = items[1] || "";
    if (!anchorId) throw new Error("内核未返回标注块 id");
    return {anchorId, noteId};
}

async function findAnchor(docId: string, id: string): Promise<{anchorId: string; noteId: string} | null> {
    const rows = await rowsOfDoc(docId);
    for (const row of rows) {
        const raw = parseAttr(row.ial);
        if (!raw || String(raw.id || "") !== id) continue;
        return {anchorId: row.id, noteId: String(noteRowOf(rows, row)?.id || raw.noteId || "")};
    }
    return null;
}

/** 新建一条标注:锚点列表项 + 嵌套批注块,写 attr */
export async function createOfficeAnnotation(path: string, ann: OfficeAnnotation): Promise<OfficeAnnotation> {
    const doc = await ensureDoc(path);
    const next: OfficeAnnotation = {
        ...ann,
        id: ann.id || newAnnotationId(),
        createdAt: ann.createdAt || Date.now(),
        updatedAt: ann.updatedAt || Date.now(),
        docId: doc.docId,
    };
    const ids = await insertAnchor(doc.docId, next);
    next.anchorBlockId = ids.anchorId;
    next.noteId = ids.noteId;
    if (!next.noteId) throw new Error("标注已创建,但没有批注内容块");
    // 空批注也要清掉锚点里的占位「（批注）」；与浏览器插件新建空列表项一致。
    await updateNoteBlock(next.noteId, next.note);
    await setBlockAttrs(ids.anchorId, anchorAttrs(next));
    return next;
}

/** 更新标注:批注块内容、颜色/锚点属性 */
export async function updateOfficeAnnotation(
    path: string,
    ann: OfficeAnnotation,
    options: {updateNote?: boolean} = {},
): Promise<void> {
    const doc = ann.docId ? {docId: ann.docId, hpath: docHPath(path)} : await findDoc(path);
    if (!doc) throw new Error("找不到标注文档");
    let anchorId = String(ann.anchorBlockId || "");
    let noteId = String(ann.noteId || "");
    if (!anchorId) {
        const found = await findAnchor(doc.docId, ann.id);
        if (!found) throw new Error("找不到标注锚点块");
        anchorId = found.anchorId;
        noteId = noteId || found.noteId;
    }
    ann.anchorBlockId = anchorId;
    ann.noteId = noteId || undefined;
    ann.docId = doc.docId;
    if (options.updateNote !== false && noteId) await updateNoteBlock(noteId, ann.note);
    await setBlockAttrs(anchorId, anchorAttrs(ann));
}

/** 删除标注:删批注块和锚点块 */
export async function deleteOfficeAnnotation(path: string, ann: OfficeAnnotation): Promise<void> {
    const doc = ann.docId ? {docId: ann.docId, hpath: docHPath(path)} : await findDoc(path);
    if (!doc) return;
    let anchorId = String(ann.anchorBlockId || "");
    let noteId = String(ann.noteId || "");
    if (!anchorId) {
        const found = await findAnchor(doc.docId, ann.id);
        if (!found) return;
        anchorId = found.anchorId;
        noteId = noteId || found.noteId;
    }
    if (noteId) {
        try {
            await postJSON("/api/block/deleteBlock", {id: noteId});
        } catch {
            // 批注块可能已经被用户删掉
        }
    }
    await postJSON("/api/block/deleteBlock", {id: anchorId});
}
