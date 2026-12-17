// 思源**原生标签**(blocks 表 type='t' 的标签块),与思源自带的「标签」面板同一套数据。
// 与插件自己的路径标签(src/tags/tag-store.ts)是两套东西:原生标签存在思源文档里,
// 会出现在思源的标签面板 / 标签页签 / 反向链接里,跨设备同步。
//
// 标签块在 blocks 表里 content 形如 "#标签名#",type='t'。
// 思源没有"给块加标签"的专用 API,加标签就是**插入一个标签块**。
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

// "#标签名#" / "#标签名" → "标签名"
export function normalizeTag(raw: string): string {
    return String(raw || "").trim().replace(/^#+/, "").replace(/#+$/, "").trim();
}

// 查询某文档(块)已有的原生标签
export async function listDocTags(rootId: string): Promise<string[]> {
    const rows = await querySQL(
        `SELECT content FROM blocks WHERE type = 't' AND root_id = '${esc(rootId)}' ORDER BY created ASC`);
    if (!Array.isArray(rows)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of rows) {
        const t = normalizeTag(r?.content || "");
        if (t && !seen.has(t)) {
            seen.add(t);
            out.push(t);
        }
    }
    return out;
}

// 工作区里出现过的全部原生标签(给输入框做建议)
export async function listAllTags(): Promise<string[]> {
    try {
        const rows = await querySQL("SELECT DISTINCT content FROM blocks WHERE type = 't' ORDER BY updated DESC LIMIT 500");
        if (!Array.isArray(rows)) return [];
        const seen = new Set<string>();
        const out: string[] = [];
        for (const r of rows) {
            const t = normalizeTag(r?.content || "");
            if (t && !seen.has(t)) {
                seen.add(t);
                out.push(t);
            }
        }
        return out;
    } catch {
        return [];
    }
}

// 取文档最后一个顶层块(标签块插在它之后 = 文末)
async function lastTopBlockId(rootId: string): Promise<string> {
    const rows = await querySQL(
        `SELECT id FROM blocks WHERE root_id = '${esc(rootId)}' AND parent_id = '${esc(rootId)}' ORDER BY sort DESC LIMIT 1`);
    return Array.isArray(rows) && rows[0] && rows[0].id ? String(rows[0].id) : "";
}

// 给文档加一个原生标签;已存在则直接返回 true(幂等)
export async function addDocTag(rootId: string, tag: string): Promise<void> {
    const name = normalizeTag(tag);
    if (!name) throw new Error("标签名不能为空");
    const current = await listDocTags(rootId);
    if (current.includes(name)) return;
    const lastId = await lastTopBlockId(rootId);
    if (!lastId) throw new Error("文档为空,无法添加标签");
    await post("/api/block/insertBlock", {
        dataType: "markdown",
        data: `#${name}#`,
        previousID: lastId,
    });
}

// 移除文档上的某个原生标签
export async function removeDocTag(rootId: string, tag: string): Promise<void> {
    const name = normalizeTag(tag);
    if (!name) return;
    // 标签块 content 形如 "#标签名#",按 root_id 精确定位,避免误删同名标签块
    const rows = await querySQL(
        `SELECT id, content FROM blocks WHERE type = 't' AND root_id = '${esc(rootId)}' AND content IN ('#${esc(name)}#', '#${esc(name)}')`);
    if (!Array.isArray(rows) || rows.length === 0) return;
    for (const r of rows) {
        if (normalizeTag(r.content) !== name) continue;
        await post("/api/block/removeBlock", {id: String(r.id)});
    }
}

// ===== 标签中心 / 标签页 / 重命名合并 =====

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

interface TagBlockRow {
    id: string;
    content: string;
    root_id: string;
}

// 全库原生标签统计（按出现次数降序）。querySQL 在部分内核版本可能没有 count 别名，做兼容处理。
export async function listNativeTagStats(): Promise<NativeTagStat[]> {
    const rows = await querySQL(
        "SELECT content, id, root_id FROM blocks WHERE type = 't' ORDER BY updated DESC LIMIT 5000");
    if (!Array.isArray(rows)) return [];
    const map = new Map<string, {count: number; roots: Set<string>}>();
    for (const r of rows) {
        const name = normalizeTag(r?.content || "");
        if (!name) continue;
        let item = map.get(name);
        if (!item) { item = {count: 0, roots: new Set()}; map.set(name, item); }
        item.count++;
        if (r?.root_id) item.roots.add(String(r.root_id));
    }
    return Array.from(map.entries())
        .map(([name, v]) => ({name, count: v.count, docCount: v.roots.size}))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

async function tagBlockRows(tag: string): Promise<TagBlockRow[]> {
    const name = normalizeTag(tag);
    if (!name) return [];
    const rows = await querySQL(
        `SELECT id, content, root_id FROM blocks WHERE type = 't' AND content IN ('#${esc(name)}#', '#${esc(name)}')`);
    return Array.isArray(rows) ? rows as TagBlockRow[] : [];
}

// 某个原生标签关联的文档（去重）
export async function listDocsForNativeTag(tag: string): Promise<NativeTagDoc[]> {
    const rows = await tagBlockRows(tag);
    const ids = Array.from(new Set(rows.map(r => String(r.root_id || "")).filter(Boolean)));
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

// 重命名 / 合并：把旧标签的所有标签块改成新标签（目标已存在即等价于合并）
export async function renameNativeTag(oldTag: string, newTag: string): Promise<number> {
    const from = normalizeTag(oldTag);
    const to = normalizeTag(newTag);
    if (!from) throw new Error("原标签名为空");
    if (!to) throw new Error("新标签名为空");
    if (from === to) return 0;
    const rows = await tagBlockRows(from);
    if (rows.length === 0) return 0;
    let changed = 0;
    for (const r of rows) {
        await post("/api/block/updateBlock", {id: String(r.id), dataType: "markdown", data: `#${to}#`});
        changed++;
    }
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
