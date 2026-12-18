// 思源**原生标签**工具，与思源自带的「标签」面板同一套数据。
//
// 辨析：思源 3.x 里 blocks.type='t' 是表格块（table），不是标签。
// 原生标签由思源的标签服务维护（/api/tag/getTag 返回含层级 children 的标签树），
// 在 blocks.content 中表现为内联的 `#标签名#`（可出现在段落/标题/列表/表格等块里）。
// 本文件统一通过 /api/tag/getTag 读标签树、用 SQL LIKE 找包含标签的块/文档，
// 写标签则通过插入 `#标签#`（块级）来完成，不另存一套标签数据。
import {querySQL} from "../api/file";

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

function escapeRegExp(s: string): string {
    return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

// 重命名 / 合并：把旧标签的所有出现改成新标签（目标已存在即等价于合并）
// includeChildren=true 时同时处理后缀子标签（例如 old/子标签 → new/子标签）
export async function renameNativeTag(oldTag: string, newTag: string, includeChildren = false): Promise<number> {
    const from = normalizeTag(oldTag);
    const to = normalizeTag(newTag);
    if (!from) throw new Error("原标签名为空");
    if (!to) throw new Error("新标签名为空");
    if (from === to) return 0;
    const rows = await querySQL(
        `SELECT id, type, content FROM blocks WHERE content LIKE '%#${likeEsc(from)}%' ESCAPE '\\' LIMIT 5000`);
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    const re = new RegExp(`#${escapeRegExp(from)}(?:/([^#\\n]+))?#`, "g");
    let changed = 0;
    for (const r of rows) {
        // 代码块/数学块/嵌入 HTML 中的 `#...#` 不是真实标签，跳过
        if (["c", "m", "html"].includes(String(r?.type || ""))) continue;
        const content = String(r?.content || "");
        const hasExact = content.includes(`#${from}#`);
        const reChildren = includeChildren && new RegExp(`#${escapeRegExp(from)}/[^#\\n]+#`).test(content);
        if (!hasExact && !reChildren) continue;
        const next = content.replace(re, (_m, child) => (child ? `#${to}/${child}#` : `#${to}#`));
        if (next === content) continue;
        await post("/api/block/updateBlock", {id: String(r.id), dataType: "markdown", data: next});
        changed++;
    }
    tagTreeCache = null;
    docCountCache = new Map();
    return changed;
}

function safeDocTitle(tag: string): string {
    return `标签页 · #${tag}#`.replace(/[\\/:*?"<>|#]/g, "_");
}

// 打开或创建该标签的思源标签页（一篇真实文档：列出关联文档引用 + 留白给用户写整理）
export async function openOrCreateNativeTagPage(tag: string): Promise<string> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名为空");
    const title = safeDocTitle(name);
    const found = await querySQL(
        `SELECT id FROM blocks WHERE type = 'd' AND content = '${esc(title)}' LIMIT 1`);
    if (Array.isArray(found) && found[0]?.id) return String(found[0].id);

    const docs = await listDocsForNativeTag(name);
    const lines: string[] = [
        `# ${title}`,
        "",
        `> 由虚拟文档树按原生标签 #${name}# 自动创建；点击下方文档引用可跳转。`,
        "",
        "## 关联文档",
        "",
    ];
    if (docs.length) {
        for (const d of docs) {
            lines.push(`- ((${d.rootId} "${(d.title || "").replace(/"/g, "'")}"))`);
        }
    } else {
        lines.push("- （暂无关联文档）");
    }
    lines.push("", "## 笔记与整理", "", "");
    const markdown = lines.join("\n");

    const nb: any = await post("/api/notebook/lsNotebooks", {});
    const notebooks = Array.isArray(nb?.notebooks) ? nb.notebooks : [];
    const opened = notebooks.find((n: any) => !n.closed) || notebooks[0];
    if (!opened?.id) throw new Error("没有可用笔记本，无法创建标签页");
    const created: any = await post("/api/filetree/createDocWithMd", {
        notebook: opened.id,
        path: `/标签页/${title}`,
        markdown,
        listDocTree: true,
    });
    const docId = String(created || "");
    if (!docId) throw new Error("创建标签页失败");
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