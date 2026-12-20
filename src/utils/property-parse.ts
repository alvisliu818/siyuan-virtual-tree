// 属性（YAML frontmatter）解析的纯函数层。
//
// 单独拆出来是为了让后台守护进程也能用：property-browser 依赖思源内核 API 与 DOM
// （收集挂载根、读目录），而 daemon 只有 Node，直接把它整个打进去会带上一堆 window。
// 路径工具也不引 utils/path：那条链会经由 link-mount → action-mount 拖进 "siyuan"，
// daemon 构建时找不到该包。这里保留同一套语义的最小实现。
const SIYUAN_ROOT = "/data";

function sepFor(p: string): string {
    if (!p) return "/";
    if (/^[A-Za-z]:\\/.test(p) || p.startsWith("\\\\")) return "\\";
    return p.includes("\\") ? "\\" : "/";
}

function joinPath(base: string, name: string): string {
    if (!base) return name;
    if (base.endsWith("/") || base.endsWith("\\")) return base + name;
    return base + sepFor(base) + name;
}

function basename(p: string): string {
    const clean = p.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function dirname(p: string): string {
    const clean = p.replace(/[\\/]+$/, "");
    const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
    if (idx < 0) return "";
    if (idx === 0) return clean.charAt(0);
    const parent = clean.slice(0, idx);
    if (/^[A-Za-z]:$/.test(parent)) return parent + "\\";
    return parent;
}

function isExternalPath(p: string): boolean {
    if (!p) return false;
    if (p === "/data" || p.startsWith("/data/")) return false;
    if (/^[A-Za-z]:[\\/]/.test(p)) return true;
    if (p.startsWith("\\\\")) return true;
    return p.startsWith("/") || p.startsWith("\\");
}

function normalizePath(p: string): string {
    if (!p || p === "/") return SIYUAN_ROOT;
    if (isExternalPath(p)) {
        const trimmed = p.replace(/[\\/]+$/, "");
        if (/^[A-Za-z]:$/.test(trimmed) || trimmed === "") return p;
        return trimmed;
    }
    if (p.startsWith("/data")) return p.replace(/\/+$/, "");
    if (p.startsWith("data/")) return "/" + p.replace(/\/+$/, "");
    if (p.startsWith("/")) return "/data" + p;
    return "/data/" + p;
}


export interface PropertyTask {
    /** 任务正文（去掉日期/优先级等标记后的纯文本） */
    text: string;
    /** 复选框是否已勾选 */
    done: boolean;
    /** 在文件中的 1-based 行号 */
    line: number;
    due?: string;
    scheduled?: string;
    start?: string;
    /** 1=最高 … 5=最低 */
    priority?: string;
    tags: string[];
}

export interface PropertyNote {
    path: string;
    title: string;
    fields: Record<string, string>;
    lists: Record<string, string[]>;
    tags: string[];
    /** 仅 frontmatter 中的标签（不含正文标签，供“加载正文标签”开关使用）。 */
    frontmatterTags: string[];
    /** 正文原文（截断保存，供动态视图内容展示与封面来源解析）。 */
    bodyText: string;
    cover: string;
    excerpt: string;
    tasks: PropertyTask[];
    /** 正文中指向其他笔记/文件的链接目标（原样，去掉别名与锚点）。 */
    links: string[];
    updated: string;
    updatedMs: number;
}

export const COVER_KEYS = ["cover", "image", "banner", "poster", "thumbnail", "封面", "头图"];

function unquote(value: string): string {
    let v = String(value || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

// 行内数组: [a, "b", c]；普通标量去掉引号。返回数组形态方便 tags 复用。
function parseInlineList(value: string): string[] {
    const v = String(value || "").trim();
    if (!v.startsWith("[") || !v.endsWith("]")) return [];
    const body = v.slice(1, -1);
    const out: string[] = [];
    let cur = "";
    let quote = "";
    for (const ch of body) {
        if (quote) {
            if (ch === quote) quote = "";
            else cur += ch;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === ",") {
            const item = unquote(cur);
            if (item) out.push(item);
            cur = "";
            continue;
        }
        cur += ch;
    }
    const last = unquote(cur);
    if (last) out.push(last);
    return out;
}

function stripYamlComment(value: string): string {
    const v = String(value || "");
    let quote = "";
    for (let i = 0; i < v.length; i++) {
        const ch = v[i];
        if (quote) {
            if (ch === quote && v[i - 1] !== "\\") quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "#" && (i === 0 || /\s/.test(v[i - 1]))) return v.slice(0, i).trim();
    }
    return v.trim();
}

export function splitFrontmatter(text: string): {raw: string; body: string} | null {
    const src = String(text || "").replace(/^\uFEFF/, "");
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
    if (!m) return null;
    return {raw: m[1], body: src.slice(m[0].length)};
}

function yamlScalar(value: string): string {
    const v = String(value ?? "");
    if (/^[A-Za-z0-9._-]+$/.test(v)) return v;
    return JSON.stringify(v);
}

/**
 * 写入/更新 Markdown YAML frontmatter 的顶层标量字段，保留 BOM、换行风格、其余字段与正文。
 * 没有 frontmatter 时在文件头创建；已有字段若是多行块/列表则整体替换为单行标量。
 */
export function setFrontmatterProperty(text: string, key: string, value: string): string {
    const source = String(text ?? "");
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const plain = bom ? source.slice(1) : source;
    const prop = String(key || "").trim();
    if (!prop) return source;
    const eol = /\r\n/.test(plain) ? "\r\n" : "\n";
    const rendered = `${prop}: ${yamlScalar(value)}`;
    const m = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(plain);
    if (!m) {
        return bom + `---${eol}${rendered}${eol}---${eol}` + plain;
    }
    const lines = m[2].split(/\r?\n/);
    const out: string[] = [];
    let replaced = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const kv = /^([^ \t#][^:]*):(.*)$/.exec(line);
        if (kv && unquote(kv[1]) === prop) {
            out.push(rendered);
            replaced = true;
            while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) i++;
            continue;
        }
        out.push(line);
    }
    if (!replaced) out.push(rendered);
    return bom + m[1] + out.join(eol) + m[3] + plain.slice(m[0].length);
}

/** 解析顶层 YAML 标量/数组。嵌套映射只保留顶层的键,不尝试还原对象。 */
export function parsePropertyFields(raw: string): {fields: Record<string, string>; lists: Record<string, string[]>} {
    const fields: Record<string, string> = {};
    const lists: Record<string, string[]> = {};
    let currentKey = "";
    for (const line of String(raw || "").split(/\r?\n/)) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const item = /^\s*-\s+(.*)$/.exec(line);
        if (item && currentKey) {
            const value = unquote(stripYamlComment(item[1]));
            if (value) {
                lists[currentKey] = [...(lists[currentKey] || []), value];
                fields[currentKey] = (lists[currentKey] || []).join("、");
            }
            continue;
        }
        const kv = /^([^:\s][^:]*):(.*)$/.exec(line);
        if (!kv) continue;
        currentKey = kv[1].trim();
        if (!currentKey) continue;
        const value = stripYamlComment(kv[2]);
        const inline = parseInlineList(value);
        if (inline.length) {
            lists[currentKey] = inline;
            fields[currentKey] = inline.join("、");
        } else {
            fields[currentKey] = unquote(value);
        }
    }
    return {fields, lists};
}

// ==== 内联字段（Dataview inline fields） ====
// 支持三种写法：
//   [key:: value] / (key:: value)   任意行内，可嵌套同种括号
//   key:: value                     独占一行（前面可带列表符号或粗体标记）
// 代码块与任务复选框行不解析；值如果是 [a, b] 会同时登记为数组，供 FLATTEN 使用。
function plausibleInlineKey(key: string): string {
    const k = String(key || "").trim();
    if (!k || k.length > 60) return "";
    if (/[[\]()]/.test(k) || k.includes(":") || k.includes("::")) return "";
    if (/^[0-9]+$/.test(k)) return "";
    if (/[，。；;！？?]/.test(k)) return "";
    return k;
}

function findInlineClosing(line: string, start: number, open: string, close: string): {value: string; endIndex: number} | null {
    let nesting = 0;
    let escaped = false;
    for (let i = start; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\") {
            escaped = !escaped;
            continue;
        }
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === open) nesting++;
        else if (ch === close) {
            nesting--;
            if (nesting < 0) return {value: line.slice(start, i).trim(), endIndex: i + 1};
        }
    }
    return null;
}

export function extractInlineFieldsFromLine(line: string): Array<{key: string; value: string}> {
    const out: Array<{key: string; value: string}> = [];
    for (let i = 0; i < line.length; i++) {
        const open = line[i];
        if (open !== "[" && open !== "(") continue;
        const close = open === "[" ? "]" : ")";
        const sep = line.indexOf("::", i + 1);
        if (sep < 0) continue;
        const key = plausibleInlineKey(line.slice(i + 1, sep));
        if (!key) continue;
        const found = findInlineClosing(line, sep + 2, open, close);
        if (!found) continue;
        if (found.value) out.push({key, value: found.value});
        i = found.endIndex - 1;
    }
    return out;
}

function extractFullLineField(line: string): {key: string; value: string} | null {
    const t = line.trim();
    if (!t || t.length > 400) return null;
    if (/^([`~]{3,}|\||#{1,6}\s|https?:\/\/)/.test(t)) return null;
    if (/^[-*+]\s+\[[^\]]*\](?:\s|$)/.test(t)) return null;
    const sep = t.indexOf("::");
    if (sep <= 0 || sep > 80) return null;
    let key = t.slice(0, sep).trim();
    key = key.replace(/^[-*+]\s+/, "").replace(/^[*_~`]+|[*_~`]+$/g, "").trim();
    key = plausibleInlineKey(key);
    if (!key) return null;
    const value = t.slice(sep + 2).trim();
    if (!value) return null;
    return {key, value};
}

export function extractInlineFields(body: string): {fields: Record<string, string>; lists: Record<string, string[]>} {
    const fields: Record<string, string> = {};
    const lists: Record<string, string[]> = {};
    let fenced = false;
    for (const line of String(body || "").split(/\r?\n/)) {
        if (/^\s*(```|~~~)/.test(line)) {
            fenced = !fenced;
            continue;
        }
        if (fenced || !line.trim()) continue;
        const pairs = extractInlineFieldsFromLine(line);
        if (!pairs.length) {
            const full = extractFullLineField(line);
            if (full) pairs.push(full);
        }
        for (const pair of pairs) {
            fields[pair.key] = pair.value;
            const arr = parseInlineList(pair.value);
            if (arr.length) lists[pair.key] = arr;
            else delete lists[pair.key];
        }
    }
    return {fields, lists};
}

/** 收集正文标签（Dataview `file.tags` 语义）：跳过代码块/行内代码，排除标题与纯数字。 */
function extractBodyTags(source: string): string[] {
    const out: string[] = [];
    let fenced = false;
    for (const rawLine of String(source || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (/^(`{3,}|~{3,})/.test(line)) {
            fenced = !fenced;
            continue;
        }
        if (fenced) continue;
        const clean = rawLine.replace(/`[^`]*`/g, " ");
        for (const m of clean.matchAll(/(?:^|[\s(（【])#([^\s#\[\](){}<>，,。；;：:]+)/g)) {
            const tag = m[1].replace(/[，,。.；;:：]+$/, "");
            if (tag && !/^\d+$/.test(tag)) out.push(tag);
        }
    }
    return out;
}

function readTags(fields: Record<string, string>, lists: Record<string, string[]>, body = "", bodyTags = true): string[] {
    const merged: string[] = [];
    const add = (arr: string[]) => {
        for (const t of arr) {
            const v = String(t || "").replace(/^#+/, "").trim();
            if (v && !merged.some(x => x.toLowerCase() === v.toLowerCase())) merged.push(v);
        }
    };
    const raw = lists.tags || lists.tag || [];
    if (raw.length) add(raw);
    else add(String(fields.tags || fields.tag || "").split(/[,，;；\s]+/));
    if (body && bodyTags) add(extractBodyTags(body));
    return merged;
}

export function updatedTimeMs(updated: string): number {
    const raw = String(updated || "").trim();
    if (!raw) return 0;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
        // readDir 的 updated 可能是秒也可能是毫秒:小于 1e12 按秒处理。
        return n < 1e12 ? n * 1000 : n;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * frontmatter 里的相对/绝对路径 → 规范化路径。
 * 与 utils/frontmatter-links 的 resolveFrontmatterFile 同语义（那边额外处理打开动作，
 * 会牵进 DOM 模块，daemon 用不了，这里保留纯路径版本）。
 */
export function resolveNoteFile(currentPath: string, target: string): string {
    const clean = String(target || "").split("#")[0].trim();
    if (!clean) return "";
    let path = clean;
    if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
        path = joinPath(dirname(currentPath), path);
    }
    const abs = path.startsWith("/");
    const parts: string[] = [];
    for (const part of path.replace(/\\/g, "/").split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") {
            parts.pop();
            continue;
        }
        parts.push(part);
    }
    return normalizePath((abs ? "/" : "") + parts.join("/"));
}

function coverHref(path: string, rawInput: string): string {
    let raw = String(rawInput || "").trim().replace(/^!?\[\[([^\]]+)\]\]$/, "$1").trim();
    if (!raw) return "";
    const pipe = raw.indexOf("|");
    if (pipe >= 0) raw = raw.slice(0, pipe).trim();
    const hash = raw.indexOf("#");
    if (hash > 0) raw = raw.slice(0, hash).trim();
    if (/^https?:\/\//i.test(raw) || /^data:image\//i.test(raw)) return raw;
    const unquoted = unquote(raw);
    if (/^https?:\/\//i.test(unquoted) || /^data:image\//i.test(unquoted)) return unquoted;
    // 工作空间根相对路径：assets/foo.png 等价于 /assets/foo.png（思源资源目录）
    if (/^assets\//i.test(unquoted.replace(/^\.\//, ""))) {
        return "/" + unquoted.replace(/^\.\//, "").split("/").map(encodeURIComponent).join("/");
    }
    const resolved = resolveNoteFile(path, unquoted);
    if (!resolved) return "";
    const p = resolved.replace(/\\/g, "/");
    if (/^\/assets\//i.test(p)) return p.split("/").map((seg, i) => i ? encodeURIComponent(seg) : seg).join("/");
    const asset = /(?:^|\/)data\/assets\/(.+)$/i.exec(p);
    if (asset) return `/assets/${asset[1].split("/").map(encodeURIComponent).join("/")}`;
    return "";
}

export function coverHrefFromValue(path: string, rawInput: string): string {
    return coverHref(path, rawInput);
}

/** 从正文第一张嵌入图片（![[...]] / ![](...)）解析封面。 */
export function coverHrefFromBody(path: string, body: string): string {
    const bodyText = String(body || "");
    const wiki = /!\[\[([^\]]+)\]\]/.exec(bodyText);
    const md = /!\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/.exec(bodyText);
    const candidate = (wiki && wiki[1]) || (md && (md[1] || md[2])) || "";
    const clean = String(candidate || "").split("|")[0].trim().replace(/^!?\[\[([^\]]+)\]\]$/, "$1").trim();
    if (!clean) return "";
    const href = coverHref(path, clean);
    if (href) return href;
    // 裸图片文件名/相对路径也按笔记目录解析一次（不要求必须位于 /assets）。
    if (/\.(?:png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#].*)?$/i.test(clean) && !/^[a-z]+:\/\//i.test(clean)) {
        const resolved = resolveNoteFile(path, clean);
        if (resolved) return resolved;
    }
    return "";
}

/** 扫描 frontmatter 中任意可解析成图片/链接的值（跳过标签与标题字段）。 */
export function coverHrefFromFrontmatter(path: string, fields: Record<string, string>): string {
    for (const [key, value] of Object.entries(fields || {})) {
        const k = key.toLowerCase();
        if (k === "tags" || k === "tag" || k === "title") continue;
        const raw = String(value || "").trim();
        if (!raw) continue;
        if (/^!?\[\[[^\]]+\]\]$/.test(raw) || /^(?:https?:\/\/|data:image\/)/i.test(raw) || /\.(?:png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#].*)?$/i.test(raw)) {
            const href = coverHref(path, raw);
            if (href) return href;
        }
    }
    return "";
}

function pickCover(path: string, fields: Record<string, string>, body = ""): string {
    let raw = "";
    for (const key of COVER_KEYS) {
        if (fields[key]) {
            raw = fields[key];
            break;
        }
    }
    if (!raw) {
        // 兼容 frontmatter 的 url / link 属性或任意图片字段
        for (const key of ["url", "link", "链接", "链接地址"]) {
            if (fields[key]) {
                raw = fields[key];
                break;
            }
        }
    }
    if (!raw) {
        const href = coverHrefFromFrontmatter(path, fields);
        if (href) return href;
    }
    let href = raw ? coverHref(path, raw) : "";
    if (!href) href = coverHrefFromBody(path, body);
    return href;
}

function excerptOf(body: string): string {
    const text = String(body || "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`]*`/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]]+)\]\]/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/[*_>~]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

// ==== Task extraction（Dataview TASK 的最小数据层） ====
// 只认 Markdown 任务行：`- [ ] 文案` / `1. [x] 文案`；代码块里的示例不收录。
// 日期兼容 Dataview 的 emoji（📅 due / ⏳ scheduled / 🛫 start）和 `due:: YYYY-MM-DD`。
const TASK_RE = /^\s*(?:[-*+]|\d+[.)])\s+\[([^\]]*)\]\s+(.*)$/;

function taskDate(text: string, icon: string, keys: string[]): string | undefined {
    const re = new RegExp(`${icon}\\s*(\\d{4}-\\d{2}-\\d{2})`);
    const m = re.exec(text);
    if (m) return m[1];
    for (const key of keys) {
        const keyRe = new RegExp(`(?:${key}\\s*::\\s*|\\[${key}\\s*::\\s*)(\\d{4}-\\d{2}-\\d{2})`, "i");
        const km = keyRe.exec(text);
        if (km) return km[1];
    }
    return undefined;
}

const PRIORITY_MARKS: Array<[string, string]> = [
    ["🔺", "1"], ["⏫", "2"], ["🔼", "3"], ["🔽", "4"], ["⏬", "5"],
];

function extractTasks(body: string, lineOffset: number): PropertyTask[] {
    const out: PropertyTask[] = [];
    let fenced = false;
    const lines = String(body || "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^\s*(```|~~~)/.test(line)) {
            fenced = !fenced;
            continue;
        }
        if (fenced) continue;
        const m = TASK_RE.exec(line);
        if (!m) continue;
        const done = /[xX]/.test(m[1] || "");
        let text = String(m[2] || "").trim();
        const tags = Array.from(text.matchAll(/#([^\s#\[\]()]+)/g))
            .map(t => t[1].replace(/[，,。.；;:：]+$/, ""))
            .filter(Boolean);
        const due = taskDate(text, "📅", ["due", "截止", "日期"]);
        const scheduled = taskDate(text, "⏳", ["scheduled", "计划"]);
        const start = taskDate(text, "🛫", ["start", "开始"]);
        let priority: string | undefined;
        for (const [mark, value] of PRIORITY_MARKS) {
            if (text.includes(mark)) {
                priority = value;
                break;
            }
        }
        if (!priority) {
            const pm = /(?:priority\s*::\s*|\bpriority\s*=\s*)([1-5])/i.exec(text);
            if (pm) priority = pm[1];
        }
        // 展示文本保留完整内容（含标签），但去掉块引用尾缀，避免表格里出现 ^id。
        out.push({
            text: text.replace(/\s+\^[A-Za-z0-9-]+\s*$/, "").trim(),
            done,
            line: lineOffset + i,
            due,
            scheduled,
            start,
            priority,
            tags,
        });
    }
    return out;
}

function bodyLineOffset(text: string, body: string): number {
    const prefix = text.slice(0, Math.max(0, text.length - body.length));
    return prefix.split(/\r?\n/).length;
}

/** 从正文提取指向其他笔记/文件的链接目标（纯函数，供 Dataview outgoing/incoming 使用）。 */
export function extractNoteLinks(text: string): string[] {
    const raw = String(text || "").replace(/^\uFEFF/, "");
    if (!raw.includes("[[") && !raw.includes("](")) return [];
    const kept: string[] = [];
    let fence: string | null = null;
    for (const line of raw.split(/\r?\n/)) {
        const m = /^\s{0,3}(```+|~~~+)/.exec(line);
        if (m) {
            if (fence === null) fence = m[1][0];
            else if (fence === m[1][0]) fence = null;
            kept.push("");
            continue;
        }
        kept.push(fence === null ? line : "");
    }
    const source = kept.join("\n").replace(/`[^`\n]*`/g, " ");
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (target: string) => {
        let t = String(target || "").trim();
        const pipe = t.indexOf("|");
        if (pipe >= 0) t = t.slice(0, pipe);
        const hash = t.indexOf("#");
        if (hash >= 0) t = t.slice(0, hash);
        t = t.trim();
        if (!t || /^(https?:|mailto:|tel:|data:|javascript:|#|\/\/)/i.test(t)) return;
        try {
            t = decodeURIComponent(t.replace(/\+/g, " "));
        } catch {
            // 保留原样
        }
        const key = t.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            out.push(t);
        }
    };
    for (const m of source.matchAll(/!?\[\[([^\]\n]+)\]\]/g)) push(m[1]);
    for (const m of source.matchAll(/!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g)) {
        push(m[1] || m[2] || "");
    }
    return out;
}

export function parsePropertyNote(path: string, text: string, updated = ""): PropertyNote | null {
    const fm = splitFrontmatter(text);
    if (!fm) {
        // 没有 frontmatter 的普通笔记只有正文任务/内联字段/链接才收录：
        // TASK 查询与 Dataview 链接图需要它；TABLE/LIST/CALENDAR 由调用方按 fields 是否为空过滤。
        const source = String(text || "").replace(/^\uFEFF/, "");
        const inline = extractInlineFields(source);
        const tasks = extractTasks(source, 0);
        const links = extractNoteLinks(source);
        const fmTags = readTags(inline.fields, inline.lists, "", false);
        return {
            path,
            title: String(inline.fields.title || basename(path).replace(/\.md$/i, "")).trim() || basename(path),
            fields: inline.fields,
            lists: inline.lists,
            tags: readTags(inline.fields, inline.lists, source),
            frontmatterTags: fmTags,
            bodyText: source.slice(0, 4000),
            cover: pickCover(path, inline.fields, source),
            excerpt: excerptOf(source),
            tasks,
            links,
            updated,
            updatedMs: updatedTimeMs(updated),
        };
    }
    const {fields, lists} = parsePropertyFields(fm.raw);
    const body = fm.body;
    // frontmatter 之后追加内联字段（同名键以内联字段为准，和 Dataview 的覆盖直觉一致）。
    const inline = extractInlineFields(body);
    for (const key of Object.keys(inline.fields)) {
        if (!inline.lists[key]) delete lists[key];
    }
    Object.assign(fields, inline.fields);
    Object.assign(lists, inline.lists);
    const tasks = extractTasks(body, bodyLineOffset(text, body));
    const links = extractNoteLinks(body);
    const title = String(fields.title || basename(path).replace(/\.md$/i, "")).trim() || basename(path);
    return {
        path,
        title,
        fields,
        lists,
        tags: readTags(fields, lists, body),
        frontmatterTags: readTags(fields, lists, "", false),
        bodyText: body.slice(0, 4000),
        cover: pickCover(path, fields, body),
        excerpt: excerptOf(body),
        tasks,
        links,
        updated,
        updatedMs: updatedTimeMs(updated),
    };
}
