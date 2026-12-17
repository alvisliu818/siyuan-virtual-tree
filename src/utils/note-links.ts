// 笔记链接提取与链接图（Dataview outgoing / incoming 共用）。
// 纯本地解析：wikilink、Markdown 链接、图片/嵌入都算作指向目标笔记/文件的链接。
import {basename, dirname, normalizePath} from "./path";
import {extractNoteLinks} from "./property-parse";

export {extractNoteLinks};

export interface LinkRef {
    path: string;
    title?: string;
    links?: string[];
}

export interface LinkResolver {
    resolve(raw: string, fromPath?: string): string | null;
    outgoing(targetRaw: string, fromPath?: string): Set<string>;
    incoming(targetRaw: string, fromPath?: string): Set<string>;
    linksOf(path: string): string[];
}

function safeDecode(s: string): string {
    try {
        return decodeURIComponent(s.replace(/\+/g, " "));
    } catch {
        return s;
    }
}

/** 清理链接目标：去掉 [[ ]]、别名、锚点、URL 编码和前导 ./。 */
export function cleanLinkTarget(raw: string): string {
    let s = String(raw || "").trim();
    s = s.replace(/^\[\[/, "").replace(/\]\]$/, "");
    const pipe = s.indexOf("|");
    if (pipe >= 0) s = s.slice(0, pipe);
    const hash = s.indexOf("#");
    if (hash >= 0) s = s.slice(0, hash);
    s = safeDecode(s).replace(/\\/g, "/").trim();
    return s.replace(/^\.\//, "");
}

function resolveRelative(fromPath: string, target: string): string {
    const parts = dirname(fromPath).replace(/\\/g, "/").split("/").filter(Boolean);
    for (const seg of target.replace(/\\/g, "/").split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return "/" + parts.join("/");
}

function stripData(p: string): string {
    const n = normalizePath(p);
    return n.replace(/^\/data\//, "").replace(/^\/+/, "").toLowerCase();
}

function pathKeys(p: string): string[] {
    const n = normalizePath(p).replace(/\.md$/i, "").toLowerCase();
    const noData = stripData(n).replace(/\.md$/i, "");
    const name = basename(n);
    const stem = name.replace(/\.md$/i, "");
    return [n, n.replace(/^\/data\//, ""), noData, name, stem].filter(Boolean);
}

/** 根据一组笔记建立 O(1) 链接解析索引。 */
export function buildLinkResolver(refs: LinkRef[]): LinkResolver {
    const byKey = new Map<string, string>();
    const paths = new Map<string, LinkRef>();
    const add = (key: string, path: string, strong = false) => {
        const k = key.toLowerCase();
        if (!k) return;
        if (strong || !byKey.has(k)) byKey.set(k, path);
    };
    const linkList = new Map<string, string[]>();
    for (const ref of refs) {
        const p = normalizePath(ref.path);
        paths.set(p.toLowerCase(), ref);
        const entries = pathKeys(p);
        // 路径强匹配优先；名称/标题弱匹配只在未占用时写入
        add(entries[0], p, true);
        if (entries[1]) add(entries[1], p, true);
        if (entries[2]) add(entries[2], p, true);
        if (entries[3]) add(entries[3], p);
        if (entries[4]) add(entries[4], p);
        if (ref.title) add(String(ref.title).trim(), p);
        linkList.set(p.toLowerCase(), Array.isArray(ref.links) ? ref.links.slice() : []);
    }
    const resolve = (raw: string, fromPath?: string): string | null => {
        const clean = cleanLinkTarget(raw);
        if (!clean) return null;
        const c = clean.replace(/\\/g, "/");
        const candidates: string[] = [];
        if (c.startsWith("/data/")) {
            candidates.push(c);
        } else if (c.startsWith("/")) {
            candidates.push(c, "/data" + c);
        } else {
            if (fromPath) candidates.push(resolveRelative(fromPath, c));
            candidates.push("/data/" + c, c);
        }
        for (const cand of candidates) {
            const n = normalizePath(cand);
            const hit = byKey.get(n.toLowerCase()) || byKey.get(stripData(n)) || byKey.get(n.replace(/^\/data\//, "").toLowerCase());
            if (hit) return hit;
        }
        // 纯名称/标题命中（路径未能解析时）
        const bare = stripData(c).replace(/\.md$/i, "");
        return byKey.get(bare) || byKey.get(c.replace(/\.md$/i, "").toLowerCase()) || null;
    };
    const outgoingCache = new Map<string, Set<string>>();
    const incomingCache = new Map<string, Set<string>>();
    const buildOutgoing = () => {
        if (outgoingCache.size) return;
        for (const [pKey, links] of linkList.entries()) {
            const p = paths.get(pKey)?.path || pKey;
            const set = new Set<string>();
            for (const link of links) {
                const hit = resolve(link, p);
                if (hit) set.add(hit.toLowerCase());
            }
            outgoingCache.set(pKey, set);
            for (const target of set) {
                let inc = incomingCache.get(target);
                if (!inc) {
                    inc = new Set<string>();
                    incomingCache.set(target, inc);
                }
                inc.add(pKey);
            }
        }
    };
    return {
        resolve,
        outgoing(targetRaw: string, fromPath?: string): Set<string> {
            buildOutgoing();
            const hit = resolve(targetRaw, fromPath);
            if (!hit) return new Set();
            return outgoingCache.get(hit.toLowerCase()) || new Set();
        },
        incoming(targetRaw: string, fromPath?: string): Set<string> {
            buildOutgoing();
            const hit = resolve(targetRaw, fromPath);
            if (!hit) return new Set();
            return incomingCache.get(hit.toLowerCase()) || new Set();
        },
        linksOf(path: string): string[] {
            return linkList.get(normalizePath(path).toLowerCase()) || [];
        },
    };
}