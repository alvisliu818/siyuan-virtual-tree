// 从笔记属性读取图标：思源文档 IAL 里的 icon 属性，以及 Markdown frontmatter 的
// icon / iconize / emoji 字段（Hearth 3.6：无图标插件也读取 frontmatter 图标）。
import {readTextFile} from "../api/file";

const IAL_ICON_RE = /(?:^|[\s{])icon="([^"]+)"/;
const cache = new Map<string, string>();
interface FrontmatterInfo {
    icon: string;
    props: Record<string, string>;
}
const fileCache = new Map<string, {at: number; info: FrontmatterInfo}>();
const FILE_TTL = 60_000;

function yamlScalar(raw: string): string {
    let v = String(raw || "").trim();
    if (!v) return "";
    if (v.startsWith("[")) {
        const end = v.lastIndexOf("]");
        const inner = end > 0 ? v.slice(1, end) : v.slice(1);
        v = inner.split(",")[0] || "";
    }
    v = v.trim().replace(/^["']+|["']+$/g, "").replace(/\s+#.*$/, "").trim();
    v = v.replace(/^["']+|["']+$/g, "").trim();
    if (/^(?:null|~)$/i.test(v)) return "";
    return v;
}

/** 解析 Markdown frontmatter 的标量/列表首项，键名统一小写；供图标与标题属性共用。 */
export function parseFrontmatter(text: string): FrontmatterInfo {
    const props: Record<string, string> = {};
    let icon = "";
    const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text || ""));
    if (!fm) return {icon, props};
    const lines = fm[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(["']?)([^:#"']+?)\1\s*:\s*(.*?)\s*$/.exec(lines[i]);
        if (!m) continue;
        const key = m[2].trim().toLowerCase();
        let value = m[3];
        if (!value) {
            // YAML 块列表：取第一个非空 `- item`
            for (let j = i + 1; j < lines.length; j++) {
                if (!/^\s+/.test(lines[j])) break;
                const item = /^\s*-\s*(.+?)\s*$/.exec(lines[j]);
                if (item) { value = item[1]; break; }
            }
        }
        const parsed = yamlScalar(value);
        if (!parsed) continue;
        const unquotedKey = key.replace(/^["']+|["']+$/g, "");
        if (!(unquotedKey in props)) props[unquotedKey] = parsed;
        if (!icon && (unquotedKey === "icon" || unquotedKey === "iconize" || unquotedKey === "emoji")) {
            icon = decodeNoteIcon(parsed);
        }
    }
    return {icon, props};
}

async function readFileFrontmatterInfo(path: string): Promise<FrontmatterInfo> {
    const key = cacheKey("file", path);
    const hit = fileCache.get(key);
    if (hit && Date.now() - hit.at < FILE_TTL) return hit.info;
    let info: FrontmatterInfo = {icon: "", props: {}};
    try {
        const text = await readTextFile(path);
        info = parseFrontmatter(String(text || ""));
    } catch {
        info = {icon: "", props: {}};
    }
    fileCache.set(key, {at: Date.now(), info});
    if (info.icon) cache.set(key, info.icon);
    return info;
}

/** 读取 frontmatter 中某个自定义属性的显示值（例如 aliases / title），支持先查原名再查 custom- 前缀。 */
export async function readFileFrontmatterTitle(path: string, property: string): Promise<string> {
    const raw = String(property || "").trim().replace(/^custom-/i, "").toLowerCase();
    if (!raw) return "";
    const {props} = await readFileFrontmatterInfo(path);
    for (const key of [raw, `custom-${raw}`]) {
        const val = props[key];
        if (val) return val.replace(/^["']+|["']+$/g, "").trim();
    }
    return "";
}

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
    const {icon} = await readFileFrontmatterInfo(path);
    return icon || cachedNoteIcon("file", path);
}

export function noteIconHTML(icon: string, fallback = "📄"): string {
    const text = icon || fallback;
    return `<span class="syfe-note-icon" aria-hidden="true">${text.replace(/[&<>"]/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;"} as Record<string, string>)[ch] || ch)}</span>`;
}