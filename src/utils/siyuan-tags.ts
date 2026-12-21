// 思源**原生标签**工具，与思源自带的「标签」面板同一套数据。
//
// 辨析：思源 3.x 里 blocks.type='t' 是表格块（table），不是标签。
// 原生标签由思源的标签服务维护（/api/tag/getTag 返回含层级 children 的标签树），
// 在 blocks.content 中表现为内联的 `#标签名#`（可出现在段落/标题/列表/表格等块里）。
// 本文件统一通过 /api/tag/getTag 读标签树、用 SQL LIKE 找包含标签的块/文档，
// 写标签则通过插入 `#标签#`（块级）来完成，不另存一套标签数据。
import {querySQL, renameDocByID} from "../api/file";

function authHeaders(): Record<string, string> {
    const w = window as any;
    const token = w?.siyuan?.config?.system?.conf?.api?.token;
    return token ? {Authorization: `Token ${token}`} : {};
}

async function post<T = any>(url: string, data: any): Promise<T> {
    const resp = await fetch(url, {
        method: "POST",
        headers: {"Content-Type": "application/json", ...authHeaders()},
        body: JSON.stringify(data),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || `API error: ${url}`);
    return json.data as T;
}

function esc(s: string): string {
    return String(s || "").replace(/'/g, "''");
}

/** SQL LIKE 片段：转义 % _ 并处理单引号（调用方写 ESCAPE '\'）。 */
function likeEsc(s: string): string {
    return esc(s).replace(/%/g, "\\%").replace(/_/g, "\\_");
}

// "#标签名#" / "#标签名" → "标签名"
export function normalizeTag(raw: string): string {
    return String(raw || "").trim().replace(/^#+/, "").replace(/#+$/, "").trim();
}


interface RawTagNode {
    name?: string;
    label?: string;
    count?: number;
    children?: RawTagNode[] | null;
    type?: string;
    depth?: number;
}

interface FlatTag {
    name: string;
    count: number;
}

let tagTreeCache: {at: number; tags: FlatTag[]} | null = null;
let docCountCache = new Map<string, {at: number; count: number}>();
const TAG_CACHE_MS = 1500;
const DOC_COUNT_CACHE_MS = 30000;

function flattenTagNodes(nodes: RawTagNode[] | null | undefined, out: FlatTag[] = []): FlatTag[] {
    for (const node of Array.isArray(nodes) ? nodes : []) {
        if (!node || typeof node !== "object") continue;
        const name = normalizeTag(String(node.label || node.name || ""));
        if (name) out.push({name, count: Math.max(0, Number(node.count) || 0)});
        if (node.children?.length) flattenTagNodes(node.children, out);
    }
    return out;
}

/** 读取思源原生标签树（扁平化，name 为完整路径如 父/子）。 */
export async function getNativeTags(force = false): Promise<FlatTag[]> {
    const now = Date.now();
    if (!force && tagTreeCache && now - tagTreeCache.at < TAG_CACHE_MS) return tagTreeCache.tags;
    try {
        const data = await post<RawTagNode[]>("/api/tag/getTag", {sort: 0, ignoreMaxListHint: true});
        const out = flattenTagNodes(Array.isArray(data) ? data : []);
        const seen = new Set<string>();
        const dedup: FlatTag[] = [];
        for (const item of out) {
            if (seen.has(item.name)) continue;
            seen.add(item.name);
            dedup.push(item);
        }
        dedup.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
        tagTreeCache = {at: now, tags: dedup};
        return dedup;
    } catch {
        return tagTreeCache?.tags || [];
    }
}

/** 工作区里出现过的全部原生标签名（给输入框做建议）。 */
export async function listAllTags(): Promise<string[]> {
    const tags = await getNativeTags();
    return tags.map(t => t.name);
}

/** 查询某文档（块）已有的原生标签。 */
export async function listDocTags(rootId: string): Promise<string[]> {
    const id = esc(rootId);
    const rows = await querySQL(`SELECT content FROM blocks WHERE root_id = '${id}' LIMIT 5000`);
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const texts = rows.map(r => String(r?.content || ""));
    const all = await getNativeTags();
    const out: string[] = [];
    for (const tag of all) {
        const needle = `#${tag.name}#`;
        if (texts.some(t => t.includes(needle))) out.push(tag.name);
    }
    // 标签服务尚未刷新时，从正文中兜底解析 `#标签#`
    if (out.length === 0) {
        const merged = texts.join("\n");
        const re = /#([^#\n]{1,80})#/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(merged))) {
            const name = normalizeTag(m[1] || "");
            if (name && !/\s{2,}/.test(name) && !out.includes(name)) out.push(name);
        }
    }
    return out;
}

async function docCountForTag(name: string): Promise<number> {
    const now = Date.now();
    const cached = docCountCache.get(name);
    if (cached && now - cached.at < DOC_COUNT_CACHE_MS) return cached.count;
    try {
        const rows = await querySQL(
            `SELECT COUNT(DISTINCT root_id) AS c FROM blocks WHERE content LIKE '%#${likeEsc(name)}#%' ESCAPE '\\'`);
        const count = Number(Array.isArray(rows) && rows[0] ? (rows[0].c ?? rows[0]["COUNT(DISTINCT root_id)"]) : 0) || 0;
        docCountCache.set(name, {at: now, count});
        return count;
    } catch {
        return 0;
    }
}

/** 全库原生标签统计（按出现次数降序），docCount 为包含该标签的文档数。 */
export async function listNativeTagStats(): Promise<NativeTagStat[]> {
    const tags = await getNativeTags(true);
    const stats = await Promise.all(tags.map(async t => ({
        name: t.name,
        count: t.count,
        docCount: await docCountForTag(t.name),
    })));
    return stats.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** 按标题 / 文档路径 / 文档 ID 搜索原生思源文档（用于快速打标签选择目标） */
export async function searchNativeDocs(keyword: string, limit = 20): Promise<NativeTagDoc[]> {
    const kw = String(keyword || "").trim();
    const lim = Math.min(100, Math.max(1, Math.floor(limit)));
    let rows: any[] = [];
    if (!kw) {
        rows = await querySQL(`SELECT id, content, hpath FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT ${lim}`);
    } else if (/^\d{14}-[a-z0-9]{7}$/i.test(kw)) {
        rows = await querySQL(`SELECT id, content, hpath FROM blocks WHERE type = 'd' AND id = '${esc(kw)}' LIMIT 1`);
    } else {
        const like = `%${likeEsc(kw)}%`;
        rows = await querySQL(
            `SELECT id, content, hpath FROM blocks WHERE type = 'd' AND (content LIKE '${like}' ESCAPE '\\' OR hpath LIKE '${like}' ESCAPE '\\') ORDER BY updated DESC LIMIT ${lim}`);
    }
    return (Array.isArray(rows) ? rows : []).map(d => ({
        rootId: String(d.id),
        title: String(d.content || "(无标题)"),
        hpath: String(d.hpath || ""),
    }));
}

// 取文档最后一个顶层块(标签块插在它之后 = 文末)
async function lastTopBlockId(rootId: string): Promise<string> {
    const rows = await querySQL(
        `SELECT id FROM blocks WHERE root_id = '${esc(rootId)}' AND parent_id = '${esc(rootId)}' ORDER BY sort DESC LIMIT 1`);
    return Array.isArray(rows) && rows[0] && rows[0].id ? String(rows[0].id) : "";
}

// 给文档加一个原生标签；已存在则直接返回（幂等）。
// 标签在思源里不是独立 type='t' 块：插入一个包含 `#标签#` 的块，思源会把它识别为原生标签。
export async function addDocTag(rootId: string, tag: string): Promise<void> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名不能为空");
    const current = await listDocTags(rootId);
    if (current.includes(name)) return;
    const lastId = await lastTopBlockId(rootId);
    if (!lastId) {
        // 空文档没有"前一个块"，直接追加到文档根
        await post("/api/block/appendBlock", {
            parentID: rootId,
            dataType: "markdown",
            data: `#${name}#`,
        });
        return;
    }
    await post("/api/block/insertBlock", {
        dataType: "markdown",
        data: `#${name}#`,
        previousID: lastId,
    });
}

// 移除文档上的某个原生标签：整块只有该标签时删块，块内内联时去掉标签文本。
export async function removeDocTag(rootId: string, tag: string): Promise<void> {
    const name = normalizeTag(tag);
    if (!name) return;
    const needle = `#${name}#`;
    const rows = await querySQL(
        `SELECT id, type, content FROM blocks WHERE root_id = '${esc(rootId)}' AND content LIKE '%#${likeEsc(name)}#%' ESCAPE '\\' LIMIT 200`);
    for (const r of Array.isArray(rows) ? rows : []) {
        if (!String(r?.content || "").includes(needle)) continue;
        if (String(r.content || "").trim() === needle) {
            await post("/api/block/removeBlock", {id: String(r.id)});
            continue;
        }
        const next = String(r.content || "").split(needle).join("").replace(/[ \t]{2,}/g, " ").trim();
        if (next) {
            await post("/api/block/updateBlock", {id: String(r.id), dataType: "markdown", data: next});
        } else {
            await post("/api/block/removeBlock", {id: String(r.id)});
        }
    }
    docCountCache.delete(name);
    tagTreeCache = null;
}

// 某个原生标签关联的文档（按 content 中 `#标签#` 匹配，去重）
// includeChildren=true 时把层级子标签 `#标签/子标签#` 的文档也一并收录（对齐 tag-pages 默认行为）
export async function listDocsForNativeTag(tag: string, includeChildren = true): Promise<NativeTagDoc[]> {
    const name = normalizeTag(tag);
    if (!name) return [];
    const exactLike = `'%#${likeEsc(name)}#%'`;
    const where = includeChildren
        ? `(content LIKE ${exactLike} ESCAPE '\\' OR content LIKE '%#${likeEsc(name)}/%#%' ESCAPE '\\')`
        : `content LIKE ${exactLike} ESCAPE '\\'`;
    const rows = await querySQL(
        `SELECT root_id FROM blocks WHERE ${where} LIMIT 5000`);
    const ids = Array.from(new Set((Array.isArray(rows) ? rows : []).map(r => String(r?.root_id || "")).filter(Boolean)));
    if (ids.length === 0) return [];
    const inList = ids.map(id => `'${esc(id)}'`).join(",");
    const docs = await querySQL(
        `SELECT id, content, hpath FROM blocks WHERE id IN (${inList}) AND type = 'd' LIMIT 300`);
    const out: NativeTagDoc[] = [];
    for (const d of Array.isArray(docs) ? docs : []) {
        out.push({rootId: String(d.id), title: String(d.content || "(无标题)"), hpath: String(d.hpath || "")});
    }
    return out;
}

// 把非标签区域替换为同长占位符，保证后续扫描的偏移量与原文一致：
// 围栏代码块（``` / ~~~）、行内代码（`...`）、HTML 注释、Markdown 链接目标、块引用标题。
export function maskNonTagRegions(text: string): string {
    const source = String(text ?? "");
    const chars = source.split("");
    const maskRange = (start: number, end: number) => {
        for (let i = start; i < end && i < chars.length; i++) {
            if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = "\u0000";
        }
    };
    // 1) 围栏代码块（按行扫描）
    let offset = 0;
    let fenceChar = "";
    let fenceLen = 0;
    for (const rawLine of source.split("\n")) {
        const lineStart = offset;
        const lineEnd = offset + rawLine.length;
        offset = lineEnd + 1;
        if (!fenceChar) {
            const open = /^\s{0,3}(`{3,}|~{3,})/.exec(rawLine);
            if (open) {
                fenceChar = open[1][0];
                fenceLen = open[1].length;
                maskRange(lineStart, lineEnd);
            }
            continue;
        }
        maskRange(lineStart, lineEnd);
        const close = new RegExp(`^\\s{0,3}${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
        if (close.test(rawLine)) {
            fenceChar = "";
            fenceLen = 0;
        }
    }
    let masked = chars.join("");
    // 2) HTML 注释
    masked = masked.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\r\n]/g, "\u0000"));
    // 3) 行内代码（成对同长度反引号）
    {
        const out = masked.split("");
        let i = 0;
        while (i < masked.length) {
            if (masked[i] !== "`") { i++; continue; }
            let run = 0;
            while (i + run < masked.length && masked[i + run] === "`") run++;
            const ticks = "`".repeat(run);
            let close = masked.indexOf(ticks, i + run);
            while (close >= 0 && close + run < masked.length && masked[close + run] === "`") {
                close = masked.indexOf(ticks, close + run + 1);
            }
            if (close < 0) { i += run; continue; }
            for (let k = i; k < close + run; k++) {
                if (out[k] !== "\n" && out[k] !== "\r") out[k] = "\u0000";
            }
            i = close + run;
        }
        masked = out.join("");
    }
    // 4) Markdown 链接/图片目标 `](...)` 与 `](...) "title"`，以及块引用 `((id "标题"))`
    masked = masked.replace(/\]\([^)\n]*\)/g, (m) => "](" + "\u0000".repeat(Math.max(0, m.length - 3)) + ")");
    masked = masked.replace(/\(\([^)\n]*\)\)/g, (m) => "((" + "\u0000".repeat(Math.max(0, m.length - 4)) + "))");
    return masked;
}

export interface ReplaceNativeTagResult {
    text: string;
    count: number;
}

/** 仅替换标签区域之外的思源原生 `#标签#`；includeChildren 时连同 `#from/子标签#` 一起替换。 */
export function replaceNativeTagTokens(text: string, from: string, to: string, includeChildren = false): ReplaceNativeTagResult {
    const source = String(text ?? "");
    const oldTag = normalizeTag(from);
    const newTag = normalizeTag(to);
    if (!oldTag || !newTag || oldTag === newTag) return {text: source, count: 0};
    const masked = maskNonTagRegions(source);
    const re = /#([^#\n]+?)#/g;
    let out = "";
    let last = 0;
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(masked))) {
        const inner = m[1];
        let mapped: string | null = null;
        if (inner === oldTag) mapped = newTag;
        else if (includeChildren && inner.startsWith(`${oldTag}/`)) mapped = `${newTag}${inner.slice(oldTag.length)}`;
        if (mapped === null) continue;
        // 原始文本里对应位置必须真的是标签（占位区内的 # 已被清零，不会命中）
        const start = m.index;
        const end = m.index + m[0].length;
        out += source.slice(last, start) + `#${mapped}#`;
        last = end;
        count++;
    }
    out += source.slice(last);
    return {text: out, count};
}

export interface RenameNativeTagResult {
    blocks: number;
    pages: string[];
    errors: string[];
}

async function renameLegacyTagPageDocs(from: string, to: string, includeChildren: boolean): Promise<string[]> {
    const oldTitle = safeDocTitle(from);
    const newTitle = safeDocTitle(to);
    const renamed: string[] = [];
    try {
        const rows = await querySQL(
            `SELECT id, content FROM blocks WHERE type = 'd' AND (content = '${esc(oldTitle)}'${includeChildren ? ` OR content LIKE '${esc(oldTitle)}%'` : ""}) LIMIT 500`);
        for (const row of Array.isArray(rows) ? rows : []) {
            const id = String(row?.id || "");
            const title = String(row?.content || "");
            if (!id || !title) continue;
            if (title !== oldTitle && !(includeChildren && title.startsWith(oldTitle) && title.length > oldTitle.length)) continue;
            const nextTitle = title === oldTitle ? newTitle : `${newTitle}${title.slice(oldTitle.length)}`;
            if (nextTitle === title) continue;
            if (nextTitle !== newTitle) {
                // 子标签页重命名前检查目标标题是否已被占用（例如旧标签页已存在）
                const clash = await querySQL(`SELECT id FROM blocks WHERE type = 'd' AND content = '${esc(nextTitle)}' LIMIT 1`);
                if (Array.isArray(clash) && clash.length && String(clash[0]?.id || "") !== id) continue;
            } else {
                const clash = await querySQL(`SELECT id FROM blocks WHERE type = 'd' AND content = '${esc(nextTitle)}' LIMIT 1`);
                if (Array.isArray(clash) && clash.length && String(clash[0]?.id || "") !== id) continue;
            }
            await renameDocByID(id, nextTitle);
            renamed.push(`${title} → ${nextTitle}`);
        }
    } catch {
        // 标签页迁移失败不影响正文标签重命名
    }
    return renamed;
}

/** 去掉 getBlockKramdown 附带的块 IAL 属性行（`{: id="..." ...}`），只保留 Markdown 正文。 */
export function stripKramdownBlockIAL(kramdown: string): string {
    const lines = String(kramdown ?? "").replace(/\r\n?/g, "\n").split("\n");
    while (lines.length && /^\s*\{:[^}]*\}\s*$/.test(lines[lines.length - 1])) lines.pop();
    return lines.join("\n").replace(/\s+$/, "");
}

// 重命名 / 合并：把旧标签的所有出现改成新标签（目标已存在即等价于合并）
// includeChildren=true 时同时处理后缀子标签（例如 old/子标签 → new/子标签）
// 仅替换反引号/围栏代码/HTML 注释/链接目标之外的 `#标签#`，并迁移同名标签页文档标题。
export async function renameNativeTagDetailed(oldTag: string, newTag: string, includeChildren = false): Promise<RenameNativeTagResult> {
    const from = normalizeTag(oldTag);
    const to = normalizeTag(newTag);
    if (!from) throw new Error("原标签名为空");
    if (!to) throw new Error("新标签名为空");
    if (from === to) return {blocks: 0, pages: [], errors: []};
    const rows = await querySQL(
        `SELECT id, type, content FROM blocks WHERE content LIKE '%#${likeEsc(from)}%' ESCAPE '\\' LIMIT 5000`);
    let changed = 0;
    const errors: string[] = [];
    for (const r of Array.isArray(rows) ? rows : []) {
        const type = String(r?.type || "");
        // 代码块/数学块/嵌入 HTML 不是可改写的标签文本；容器块（文档/列表/列表项/引用/超级块）
        // 的内容与子块重复，只改写叶子正文块，避免同一处标签被重复替换。
        if (["c", "m", "html", "av", "d", "l", "i", "b", "s"].includes(type)) continue;
        const content = String(r?.content || "");
        if (!content.includes(`#${from}`)) continue;
        // SQL 的 blocks.content 会丢失行内代码/链接等 Markdown 结构，优先读取 kramdown 原文替换。
        let raw = content;
        try {
            const k: any = await post("/api/block/getBlockKramdown", {id: String(r.id)});
            if (k && typeof k.kramdown === "string" && k.kramdown.trim()) {
                raw = stripKramdownBlockIAL(k.kramdown);
            }
        } catch {
            // 读取不到 kramdown 时退回纯文本内容
        }
        if (!raw.includes(`#${from}`)) continue;
        const res = replaceNativeTagTokens(raw, from, to, includeChildren);
        if (!res.count || res.text === raw) continue;
        try {
            await post("/api/block/updateBlock", {id: String(r.id), dataType: "markdown", data: res.text});
            changed += res.count;
        } catch (e) {
            errors.push(`${String(r.id)}: ${(e as Error)?.message || String(e)}`);
        }
    }
    const pages = await renameLegacyTagPageDocs(from, to, includeChildren);
    tagTreeCache = null;
    docCountCache = new Map();
    return {blocks: changed, pages, errors};
}

export async function renameNativeTag(oldTag: string, newTag: string, includeChildren = false): Promise<number> {
    const res = await renameNativeTagDetailed(oldTag, newTag, includeChildren);
    return res.blocks;
}

function safeDocTitle(tag: string): string {
    return `标签页 · #${tag}#`.replace(/[\\/:*?"<>|#]/g, "_");
}

export const TAG_PAGE_DOCS_START = "<!-- syfe:tag-docs:start -->";
export const TAG_PAGE_DOCS_END = "<!-- syfe:tag-docs:end -->";

function normalizeTagPageFolder(raw?: string): string {
    const s = String(raw || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return s ? `/${s}` : "/标签页";
}

function buildTagDocsBlock(docs: NativeTagDoc[]): string {
    const lines: string[] = [TAG_PAGE_DOCS_START];
    if (docs.length) {
        for (const d of docs) {
            lines.push(`- ((${d.rootId} "${(d.title || "").replace(/"/g, "'")}"))`);
        }
    } else {
        lines.push("- （暂无关联文档）");
    }
    lines.push(TAG_PAGE_DOCS_END);
    return lines.join("\n");
}

async function findNativeTagPageId(tag: string): Promise<string> {
    const title = safeDocTitle(tag);
    const found = await querySQL(
        `SELECT id FROM blocks WHERE type = 'd' AND content = '${esc(title)}' LIMIT 1`);
    return Array.isArray(found) && found[0]?.id ? String(found[0].id) : "";
}

export interface TagPageOptions {
    /** 标签页存放目录，默认 /标签页 */
    folder?: string;
}

/** 打开或创建该标签的思源标签页（一篇真实文档：列出关联文档引用 + 留白给用户写整理） */
export async function openOrCreateNativeTagPage(tag: string, opts?: TagPageOptions): Promise<string> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名为空");
    const title = safeDocTitle(name);
    const existing = await findNativeTagPageId(name);
    if (existing) return existing;

    const docs = await listDocsForNativeTag(name);
    const lines: string[] = [
        `> 由虚拟文档树按原生标签「${name}」自动创建；点击下方文档引用可跳转。`,
        "",
        "## 关联文档",
        "",
        buildTagDocsBlock(docs),
        "",
        "## 笔记与整理",
        "",
        "",
    ];
    const markdown = lines.join("\n");

    const nb: any = await post("/api/notebook/lsNotebooks", {});
    const notebooks = Array.isArray(nb?.notebooks) ? nb.notebooks : [];
    const opened = notebooks.find((n: any) => !n.closed) || notebooks[0];
    if (!opened?.id) throw new Error("没有可用笔记本，无法创建标签页");
    const folder = normalizeTagPageFolder(opts?.folder);
    const created: any = await post("/api/filetree/createDocWithMd", {
        notebook: opened.id,
        path: `${folder}/${title}`,
        markdown,
        listDocTree: true,
    });
    const docId = String(created || "");
    if (!docId) throw new Error("创建标签页失败");
    return docId;
}

export interface SysTagPageResult {
    docId: string;
    docs: NativeTagDoc[];
    changed: boolean;
    created: boolean;
}

function buildTagDocsListMarkdown(docs: NativeTagDoc[]): string {
    const lines: string[] = [];
    if (docs.length) {
        for (const d of docs) {
            lines.push(`- ((${d.rootId} "${(d.title || "").replace(/"/g, "'")}"))`);
        }
    } else {
        lines.push("- （暂无关联文档）");
    }
    return lines.join("\n");
}

/** 只更新标签页文档中的「关联文档」列表块，保留用户其余正文；返回是否有改动 */
async function updateTagDocsBlocks(docId: string, docs: NativeTagDoc[]): Promise<boolean> {
    const children: any = await post("/api/block/getChildBlocks", {id: docId});
    if (!Array.isArray(children) || !children.length) {
        // 空文档直接追加完整段落
        await post("/api/block/appendBlock", {
            parentID: docId,
            dataType: "markdown",
            data: `## 关联文档\n\n${TAG_PAGE_DOCS_START}\n\n${buildTagDocsListMarkdown(docs)}\n\n${TAG_PAGE_DOCS_END}`,
        });
        return true;
    }
    const mdOf = (b: any): string => String(b?.markdown || "");
    const listMd = buildTagDocsListMarkdown(docs);
    const findIdx = (pred: (b: any) => boolean): number => children.findIndex(pred);
    const startIdx = findIdx(b => mdOf(b).includes(TAG_PAGE_DOCS_START));
    const endIdx = findIdx(b => mdOf(b).includes(TAG_PAGE_DOCS_END));

    const replaceListInRange = async (range: any[], previousID: string): Promise<boolean> => {
        const listBlocks = range.filter((b: any) => b?.type === "l");
        if (listBlocks.length) {
            let changed = false;
            const first = listBlocks[0];
            if (mdOf(first).trim() !== listMd.trim()) {
                await post("/api/block/updateBlock", {id: first.id, dataType: "markdown", data: listMd});
                changed = true;
            }
            for (const extra of listBlocks.slice(1)) {
                await post("/api/block/deleteBlock", {id: extra.id});
                changed = true;
            }
            return changed;
        }
        await post("/api/block/insertBlock", {dataType: "markdown", data: listMd, previousID});
        return true;
    };

    // 1) 有成对标记：只替换两个标记之间的列表块
    if (startIdx >= 0 && endIdx >= 0) {
        if (startIdx === endIdx) {
            const b = children[startIdx];
            const md = mdOf(b);
            const sPos = md.indexOf(TAG_PAGE_DOCS_START);
            const ePos = md.indexOf(TAG_PAGE_DOCS_END, sPos + TAG_PAGE_DOCS_START.length);
            if (sPos >= 0 && ePos >= 0) {
                const nextMd = `${md.slice(0, sPos)}${TAG_PAGE_DOCS_START}\n\n${listMd}\n\n${TAG_PAGE_DOCS_END}${md.slice(ePos + TAG_PAGE_DOCS_END.length)}`;
                if (nextMd !== md) {
                    await post("/api/block/updateBlock", {id: b.id, dataType: "markdown", data: nextMd});
                    return true;
                }
                return false;
            }
        }
        if (endIdx > startIdx) {
            return replaceListInRange(children.slice(startIdx + 1, endIdx), children[startIdx].id);
        }
        // 标记顺序异常：退回到只替换标记区后的第一个列表块，避免破坏文档
        return replaceListInRange(children.slice(startIdx + 1, endIdx > 0 ? endIdx : children.length), children[startIdx].id);
    }

    // 2) 兼容旧版无标记标签页：定位「## 关联文档」标题后的列表块
    const headingIdx = children.findIndex(b => {
        const md = mdOf(b).trim();
        if (/^#{2,6}\s*关联文档\s*$/.test(md)) return true;
        return b?.type === "h" && String(b?.content || "").trim() === "关联文档";
    });
    if (headingIdx >= 0) {
        let stop = headingIdx + 1;
        while (stop < children.length) {
            const md = mdOf(children[stop]).trim();
            const isHeading = children[stop]?.type === "h" || /^#{1,6}\s+/.test(md);
            if (isHeading) break;
            stop++;
        }
        return replaceListInRange(children.slice(headingIdx + 1, stop), children[headingIdx].id);
    }

    // 3) 完全没有关联文档区：追加在文末
    const last = children[children.length - 1];
    await post("/api/block/insertBlock", {
        dataType: "markdown",
        previousID: last.id,
        data: `## 关联文档\n\n${TAG_PAGE_DOCS_START}\n\n${listMd}\n\n${TAG_PAGE_DOCS_END}`,
    });
    return true;
}

/** 读取标签页文档块结构，用最新关联文档列表替换文档标记区/「关联文档」列表，用户自己的正文保持不变 */
export async function syncNativeTagPage(tag: string, opts?: TagPageOptions): Promise<SysTagPageResult> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名为空");
    let docId = await findNativeTagPageId(name);
    if (!docId) {
        docId = await openOrCreateNativeTagPage(name, opts);
        const docs0 = (await listDocsForNativeTag(name)).filter(d => d.rootId !== docId);
        return {docId, docs: docs0, changed: false, created: true};
    }
    const docs = (await listDocsForNativeTag(name)).filter(d => d.rootId !== docId);
    const changed = await updateTagDocsBlocks(docId, docs);
    return {docId, docs, changed, created: false};
}

/** 新建一篇带指定原生标签的笔记文档并返回其块 id */
export async function createNativeNoteWithTag(tag: string, opts?: {folder?: string; title?: string}): Promise<string> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名为空");
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const baseTitle = (opts?.title || `未命名笔记 ${stamp}`).replace(/[\\/:*?"<>|]/g, "_").trim() || `未命名笔记 ${stamp}`;
    const nb: any = await post("/api/notebook/lsNotebooks", {});
    const notebooks = Array.isArray(nb?.notebooks) ? nb.notebooks : [];
    const opened = notebooks.find((n: any) => !n.closed) || notebooks[0];
    if (!opened?.id) throw new Error("没有可用笔记本，无法新建笔记");
    const folder = opts?.folder ? normalizeTagPageFolder(opts.folder) : "/笔记";
    const markdown = `#${name}#\n\n`;
    const created: any = await post("/api/filetree/createDocWithMd", {
        notebook: opened.id,
        path: `${folder}/${baseTitle}`,
        markdown,
        listDocTree: true,
    });
    const docId = String(created || "");
    if (!docId) throw new Error("新建笔记失败");
    return docId;
}

export interface NativeTagStat {
    name: string;
    count: number;
    docCount: number;
}

export interface NativeTagDoc {
    rootId: string;
    title: string;
    hpath?: string;
}