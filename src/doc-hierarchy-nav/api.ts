// 文档层级导航:数据获取与缓存。
// 所有查询都走思源内核自带接口;缓存把 switch-protyle 时的多次重复查询合并掉,
// 文件变化事件里调用 clearHierarchyNavCache() 让列表及时刷新。
import {lsNotebooks, postJSON, querySQL} from "../api/file";

export interface HnDocItem {
    id: string;
    name: string;
    icon?: string;
    subFileCount?: number;
}

export interface HnDocMeta {
    id: string;
    box: string;
    path: string;
    hpath: string;
    title: string;
}

export interface HnDocInfo {
    id: string;
    name: string;
    icon: string;
    subFileCount: number;
    ial: Record<string, any>;
}

const CACHE_TTL = 5000;
const cache = new Map<string, {at: number; value: any}>();

export function clearHierarchyNavCache(): void {
    cache.clear();
}

async function cached<T>(key: string, loader: () => Promise<T>, ttl = CACHE_TTL): Promise<T> {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await loader();
    cache.set(key, {at: Date.now(), value});
    return value;
}

function escSql(s: string): string {
    return String(s ?? "").replace(/'/g, "''");
}

export function cleanDocTitle(name: unknown, fallback = "未命名"): string {
    const t = String(name ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    return t || fallback;
}

export async function getDocInfo(id: string): Promise<HnDocInfo> {
    return await cached(`info:${id}`, async () => {
        let data: any = null;
        try {
            data = await postJSON<any>("/api/block/getDocInfo", {id});
        } catch {
            data = null;
        }
        const ial: Record<string, any> = (data && typeof data.ial === "object" && data.ial) ? data.ial : {};
        return {
            id,
            name: cleanDocTitle(data?.name ?? ial.title ?? "", "未命名"),
            icon: String(ial.icon ?? data?.icon ?? ""),
            subFileCount: Math.max(0, Number(data?.subFileCount) || 0),
            ial,
        };
    }, 8000);
}

export async function getDocMeta(id: string, fallbackBox = ""): Promise<HnDocMeta> {
    return await cached(`meta:${id}:${fallbackBox}`, async () => {
        let row: any = null;
        try {
            const rows = await querySQL(
                `SELECT id, box, path, hpath, content FROM blocks WHERE id = '${escSql(id)}' LIMIT 1`
            );
            row = Array.isArray(rows) && rows.length ? rows[0] : null;
        } catch {
            row = null;
        }
        return {
            id,
            box: String(row?.box || fallbackBox || ""),
            path: String(row?.path || ""),
            hpath: String(row?.hpath || ""),
            title: cleanDocTitle(row?.content || ""),
        };
    }, 8000);
}

/** 文档路径分段(去掉 .sy 后缀的 id 列表),如 /a.sy/b.sy -> [a, b] */
export function docIdsFromPath(path: string): string[] {
    return String(path || "")
        .split("/")
        .filter(Boolean)
        .map(seg => seg.replace(/\.sy$/i, ""))
        .filter(Boolean);
}

/** 父文档的列表 path;顶层文档返回 "/"(所在笔记本根) */
export function parentPathOf(docPath: string): string {
    const ids = docIdsFromPath(docPath);
    if (ids.length <= 1) return "/";
    return "/" + ids.slice(0, -1).map(id => `${id}.sy`).join("/");
}

export function parentIdOf(docPath: string): string {
    const ids = docIdsFromPath(docPath);
    return ids.length >= 2 ? ids[ids.length - 2] : "";
}

export async function listChildren(notebook: string, path: string): Promise<HnDocItem[]> {
    const key = `list:${notebook}:${path || "/"}`;
    return await cached(key, async () => {
        let data: any = null;
        try {
            data = await postJSON<any>("/api/filetree/listDocsByPath", {
                notebook,
                path: path || "/",
                maxListCount: 0,
                ignoreMaxListHint: true,
            });
        } catch {
            data = null;
        }
        const files = Array.isArray(data?.files) ? data.files : [];
        return files.map((f: any) => ({
            id: String(f.id || ""),
            name: cleanDocTitle(f.name ?? f.title ?? ""),
            icon: String(f.icon || ""),
            subFileCount: Math.max(0, Number(f.subFileCount) || 0),
        })).filter((d: HnDocItem) => !!d.id);
    }, 4000);
}

export async function getDocItem(id: string, fallbackBox = ""): Promise<HnDocItem | null> {
    if (!id) return null;
    try {
        const info = await getDocInfo(id);
        return {id, name: info.name, icon: info.icon, subFileCount: info.subFileCount};
    } catch {
        return null;
    }
}

export async function getNotebookName(box: string): Promise<string> {
    if (!box) return "";
    const cachedList = (window as any).siyuan?.notebooks;
    if (Array.isArray(cachedList)) {
        const hit = cachedList.find((n: any) => (n?.id || n?.notebook?.id) === box);
        const name = hit?.name || hit?.notebook?.name;
        if (name) return String(name);
    }
    try {
        const notebooks = await cached("notebooks", () => lsNotebooks(), 30000);
        const hit = notebooks.find((n: any) => (n?.id || n?.notebook?.id) === box);
        return String(hit?.name || hit?.notebook?.name || "");
    } catch {
        return "";
    }
}

export async function getBacklinks(id: string, limit: number): Promise<HnDocItem[]> {
    return await getRefDocs(
        `SELECT id, content FROM blocks WHERE id IN (SELECT DISTINCT root_id FROM refs WHERE def_block_root_id = '${escSql(id)}') AND type = 'd' AND id != '${escSql(id)}' ORDER BY content COLLATE NOCASE LIMIT ${Math.max(1, Math.min(500, limit || 200))}`,
        `backlinks:${id}`
    );
}

export async function getForwardlinks(id: string, limit: number): Promise<HnDocItem[]> {
    return await getRefDocs(
        `SELECT id, content FROM blocks WHERE id IN (SELECT DISTINCT def_block_root_id FROM refs WHERE root_id = '${escSql(id)}') AND type = 'd' AND id != '${escSql(id)}' ORDER BY content COLLATE NOCASE LIMIT ${Math.max(1, Math.min(500, limit || 200))}`,
        `forward:${id}`
    );
}

async function getRefDocs(sql: string, key: string): Promise<HnDocItem[]> {
    return await cached(key, async () => {
        try {
            const rows = await querySQL(sql);
            if (!Array.isArray(rows)) return [];
            const seen = new Set<string>();
            const out: HnDocItem[] = [];
            for (const r of rows) {
                const id = String(r?.id || "");
                if (!id || seen.has(id)) continue;
                seen.add(id);
                out.push({id, name: cleanDocTitle(r?.content)});
            }
            return out;
        } catch {
            return [];
        }
    }, 6000);
}

export function formatTimeFromDocId(docId: string): string {
    const m = String(docId || "").match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
    if (!m) return "";
    return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}

export function formatSiyuanTime(raw: unknown): string {
    const s = String(raw ?? "").trim();
    const m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
    if (!m) return "";
    return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}