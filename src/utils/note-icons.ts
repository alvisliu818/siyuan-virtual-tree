// 从笔记属性读取图标：思源文档 IAL 里的 icon 属性，以及 Markdown frontmatter 的
// icon / iconize / emoji 字段（Hearth 3.6：无图标插件也读取 frontmatter 图标）。
import {readTextFile} from "../api/file";

const IAL_ICON_RE = /(?:^|[\s{])icon="([^"]+)"/;
const cache = new Map<string, string>();
const fileCache = new Map<string, {at: number; icon: string}>();
const FILE_TTL = 60_000;

/** 把 `1f4d6`、`1f4d6-fe0f` 这样的码点串或直接写入的 emoji 规整成单个图标字符。 */
export function decodeNoteIcon(raw: unknown): string {
    let s = String(raw ?? "").trim();
    if (!s) return "";
    s = s.replace(/^\[["']?|["']?\]$/g, "").replace(/^["']+|["']+$/g, "").trim();
    if (!s) return "";
    if (/^[0-9a-f]{2,6}(?:-[0-9a-f]{1,6})*$/i.test(s)) {
        try {
            const cps = s.split("-").map(part => parseInt(part, 16));
            if (cps.every(n => Number.isFinite(n) && n > 0 && n <= 0x10ffff)) {
                return String.fromCodePoint(...cps);
            }
        } catch {
            return "";
        }
    }
    if (/^(?:icon|lucide|tabler|mdi|siyuan)[:-]/i.test(s)) return "";
    // 直接写的 emoji / 符号（避免把普通单词当图标显示）
    if (/[\p{Extended_Pictographic}\u2600-\u27BF]/u.test(s) && [...s].length <= 4) return s;
    return "";
}

/** 从思源 blocks.ial 读取文档图标；ial 形如 `{: id="..." icon="1f4d6"}`。 */
export function iconFromIAL(ial: unknown): string {
    const m = IAL_ICON_RE.exec(String(ial || ""));
    return m ? decodeNoteIcon(m[1]) : "";
}

function cacheKey(kind: string, idOrPath: string): string {
    return `${kind}:${String(idOrPath || "").replace(/\\/g, "/")}`;
}

export function rememberNoteIcon(kind: "doc" | "file", idOrPath: string, rawIcon: unknown): string {
    const icon = decodeNoteIcon(rawIcon);
    if (idOrPath) {
        if (icon) cache.set(cacheKey(kind, idOrPath), icon);
        else cache.delete(cacheKey(kind, idOrPath));
    }
    return icon;
}

export function cachedNoteIcon(kind: "doc" | "file", idOrPath: string): string {
    return cache.get(cacheKey(kind, idOrPath)) || "";
}

/** 读 Markdown 文件 frontmatter 的 icon / iconize / emoji 字段（带短缓存）。 */
export async function readFileFrontmatterIcon(path: string): Promise<string> {
    const key = cacheKey("file", path);
    const hit = fileCache.get(key);
    if (hit && Date.now() - hit.at < FILE_TTL) return hit.icon || cachedNoteIcon("file", path);
    let icon = "";
    try {
        const text = await readTextFile(path);
        const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ""));
        if (fm) {
            for (const line of fm[1].split(/\r?\n/)) {
                const m = /^\s*(?:icon|iconize|emoji)\s*:\s*(.+?)\s*$/i.exec(line);
                if (!m) continue;
                const v = m[1].replace(/\s+#.*$/, "").trim();
                icon = decodeNoteIcon(v);
                if (icon) break;
            }
        }
    } catch {
        icon = "";
    }
    fileCache.set(key, {at: Date.now(), icon});
    if (icon) cache.set(key, icon);
    return icon || cachedNoteIcon("file", path);
}

export function noteIconHTML(icon: string, fallback = "📄"): string {
    const text = icon || fallback;
    return `<span class="syfe-note-icon" aria-hidden="true">${text.replace(/[&<>"]/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;"} as Record<string, string>)[ch] || ch)}</span>`;
}