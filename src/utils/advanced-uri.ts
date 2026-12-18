// 高级 URI（从 Obsidian advanced-uri 迁移的思源等价实现）。
//
// Obsidian 插件通过 obsidian:// 协议唤起；思源的 obsidian:// 协议由别的程序
// 占用，插件无法注册。因此这里保留 URI 语义，改为三条入口：
//   1. 命令面板「高级 URI…」粘贴/输入完整 URI 执行；
//   2. 设置行「高级 URI」打开同一个执行框；
//   3. 文档里的 obsidian://advanced-uri?… 链接点击时由插件捕获执行
//      （只处理 advanced-uri / adv-uri，不碰其它 obsidian:// 链接）。
//
// 已迁移的动作：
//   filepath / filename 定位；mode=overwrite|append|prepend|new 写入；
//   heading / block / line 定位插入与打开；search / searchregex + replace；
//   exists、reveal、commandname / commandid、clipboard、openmode/newpane、
//   daily=true（按思源日记配置定位/创建今日日记并打开或追加）、
//   frontmatterkey（读写 YAML frontmatter，支持 [key1,key2,0] 嵌套路径）、
//   data + separator。Obsidian 专属的 workspace / canvas / settingid /
//   updateplugins 等宿主能力不在这里硬编，遇到时给出明确提示。
import {Dialog, showMessage} from "siyuan";
import {postJSON, readDir, readTextFile, writeFile, mkdir} from "../api/file";
import {openFileTab, type OpenTabOptions} from "../tabs/editor-tab";
import {setPendingRef} from "./file-ref";
import {basename, dirname, normalizePath} from "./path";
import {revealInFileTree} from "../components/file-tree";
import {openSiyuanDoc} from "../components/entry-menu";
import {localDateKey, resolveJournalTarget, findJournalDoc, ensureJournalDoc} from "../journals/core";
import {parseYamlSubset, stringifyYamlSubset} from "./nested-yaml";
import {splitFrontmatter} from "./property-parse";

export interface AdvancedUriParams {
    [key: string]: string;
}

export interface AdvancedUriResult {
    action: string;
    message: string;
    path?: string;
}

const URI_RE = /^obsidian:\/\/(advanced-uri|adv-uri)(?:\?|$)/i;
const LINK_RE = /^obsidian:\/\/(advanced-uri|adv-uri)(?:\?|$)/i;
const MAX_FIND_FILES = 4000;

function decodeMaybe(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function queryOf(raw: string): string {
    const s = String(raw || "").trim();
    if (!s) return "";
    if (URI_RE.test(s)) {
        const q = s.indexOf("?");
        return q >= 0 ? s.slice(q + 1) : "";
    }
    if (s.startsWith("?")) return s.slice(1);
    // 允许直接粘贴 filepath=...&mode=append&data=...
    if (/(^|&)(filepath|filename|daily|frontmatterkey|exists|reveal|commandname|commandid)=/.test(s)) return s;
    return "";
}

export function parseAdvancedUri(raw: string): AdvancedUriParams | null {
    const q = queryOf(raw);
    if (!q) return null;
    const params: AdvancedUriParams = {};
    for (const [k, v] of new URLSearchParams(q)) params[k] = v;
    return params;
}

function isExternalPath(path: string): boolean {
    return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** Obsidian 的 filepath 是相对 vault 根；这里对应思源 /data。 */
function normalizeTargetPath(raw: string): string {
    let p = decodeMaybe(String(raw || "").trim());
    if (!p) return "";
    if (p.startsWith("file://")) {
        p = p.slice("file://".length);
        try {
            p = decodeURIComponent(p);
        } catch {
            // ignore
        }
    }
    p = p.replace(/\\/g, "/");
    // 兼容 Obsidian 常见的相对路径前缀
    p = p.replace(/^\.?\//, "");
    if (isExternalPath(p)) return p;
    if (p === "/data" || p.startsWith("/data/")) return p.replace(/\/+$/, "");
    if (p.startsWith("data/")) return "/" + p.replace(/\/+$/, "");
    if (p.startsWith("/")) return ("/data" + p).replace(/\/+$/, "");
    return normalizePath(p);
}

function eolOf(text: string): string {
    return text.includes("\r\n") ? "\r\n" : "\n";
}

function stripHeadingMarks(text: string): string {
    return String(text || "").replace(/^#{1,6}\s*/, "").replace(/\s*#+\s*$/, "").trim();
}

interface HeadingPos {
    line: number;   // 1-based
    level: number;
    endLine: number; // 1-based, exclusive: next same/higher heading or lines.length+1
}

function findHeading(lines: string[], heading: string): HeadingPos | null {
    const want = stripHeadingMarks(heading);
    if (!want) return null;
    for (let i = 0; i < lines.length; i++) {
        const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
        if (!m) continue;
        const text = stripHeadingMarks(m[2]);
        if (text !== want && text.toLowerCase() !== want.toLowerCase()) continue;
        const level = m[1].length;
        let end = lines.length;
        for (let j = i + 1; j < lines.length; j++) {
            const n = /^(#{1,6})\s+/.exec(lines[j]);
            if (n && n[1].length <= level) {
                end = j;
                break;
            }
        }
        return {line: i + 1, level, endLine: end + 1};
    }
    return null;
}

function findBlockLine(lines: string[], block: string): number | null {
    const id = String(block || "").replace(/^\^/, "").trim();
    if (!id) return null;
    const re = new RegExp(`(^|\\s)\\^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);
    for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) return i + 1;
    }
    return null;
}

/** 按 heading/block/line 把 data 插进文本；没有位置参数时按整篇 append/prepend。 */
function insertText(
    content: string,
    data: string,
    mode: "append" | "prepend",
    params: AdvancedUriParams,
): string {
    const eol = eolOf(content);
    const lines = content ? content.split(/\r?\n/) : [];
    const dataLines = data.split(/\r?\n/);

    let insertAt = -1; // 0-based，插入到该下标之前
    if (params.heading) {
        const h = findHeading(lines, params.heading);
        if (!h) throw new Error(`找不到标题: ${params.heading}`);
        insertAt = mode === "append" ? h.endLine - 1 : h.line;
    } else if (params.block) {
        const line = findBlockLine(lines, params.block);
        if (!line) throw new Error(`找不到块: ${params.block}`);
        insertAt = mode === "append" ? line : line - 1;
    } else if (params.line) {
        const line = Math.max(1, Math.min(Number(params.line) || 1, Math.max(lines.length, 1)));
        insertAt = mode === "append" ? line : line - 1;
    }

    if (insertAt < 0) {
        if (mode === "append") {
            return content + (content && !content.endsWith(eol) ? eol : "") + data;
        }
        return data + (content ? eol + content : "");
    }
    const before = lines.slice(0, insertAt);
    const after = lines.slice(insertAt);
    let out = before.join(eol);
    if (out && !out.endsWith(eol)) out += eol;
    out += data;
    if (after.length) out += eol + after.join(eol);
    return out;
}

async function pathExists(path: string): Promise<boolean> {
    if (!path) return false;
    try {
        const entries = await readDir(dirname(path));
        return entries.some(e => String(e.name || "") === basename(path));
    } catch {
        return false;
    }
}

async function ensureDir(dir: string, seen = new Set<string>()): Promise<void> {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    try {
        await readDir(dir);
        return;
    } catch {
        // 不存在，继续向上补
    }
    const parent = dirname(dir);
    if (parent && parent !== dir) await ensureDir(parent, seen);
    try {
        await mkdir(dir);
    } catch {
        // 并发或已存在：后续 writeFile 会给出真实错误
    }
}

async function writeTarget(path: string, content: string): Promise<void> {
    await ensureDir(dirname(path));
    await writeFile(path, content);
}

/** /data 下按文件名递归找第一个匹配；最多扫 4000 个文件，避免卡住大库。 */
async function findFileByName(filename: string): Promise<string | null> {
    const want = String(filename || "").trim().toLowerCase();
    if (!want) return null;
    const stack: string[] = ["/data"];
    let seen = 0;
    while (stack.length && seen < MAX_FIND_FILES) {
        const dir = stack.pop()!;
        let entries;
        try {
            entries = await readDir(dir);
        } catch {
            continue;
        }
        for (const e of entries) {
            const name = String(e.name || "");
            if (!name || name.startsWith(".")) continue;
            const p = `${dir}/${name}`;
            if (e.isDir) {
                stack.push(p);
                continue;
            }
            seen++;
            if (name.toLowerCase() === want) return p;
            if (seen >= MAX_FIND_FILES) break;
        }
    }
    return null;
}

function activePath(): string {
    const els = Array.from(document.querySelectorAll<HTMLElement>(".syfe-md__path"))
        .filter(el => el.getBoundingClientRect().width > 0);
    const el = els[els.length - 1];
    return el?.dataset.path || "";
}

function commandOf(plugin: any, params: AdvancedUriParams): any {
    const wanted = String(params.commandid || params.commandname || "").trim();
    if (!wanted) return null;
    const list = Array.isArray(plugin?.commands) ? plugin.commands : [];
    return list.find((c: any) =>
        String(c?.langKey || "") === wanted ||
        String(c?.name || "") === wanted ||
        String(c?.id || "") === wanted
    ) || null;
}

function searchLineOf(content: string, search: string, regex: boolean): number | null {
    if (!search) return null;
    const lines = content.split(/\r?\n/);
    if (regex) {
        try {
            const m = /^\/(.*)\/([a-z]*)$/i.exec(search);
            const re = m ? new RegExp(m[1], m[2]) : new RegExp(search);
            for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) return i + 1;
        } catch {
            return null;
        }
        return null;
    }
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(search)) return i + 1;
    }
    return null;
}

function openOptions(params: AdvancedUriParams): OpenTabOptions {
    const mode = String(params.openmode || "").toLowerCase();
    const opts: OpenTabOptions = {};
    if (params.newpane === "true" || mode === "true" || mode === "new" || mode === "tab") opts.forceNewTab = true;
    if (mode === "split" || mode === "split-or-focus") opts.position = "right";
    return opts;
}

function openPath(plugin: any, path: string, params: AdvancedUriParams): void {
    const line = params.__line ? Number(params.__line) : 0;
    if (line > 0) setPendingRef(path, {path, line});
    openFileTab(plugin, path, openOptions(params));
}

// ===== frontmatterkey：嵌套 YAML 读写 =====

function parseKeyPath(raw: string): Array<string | number> {
    const s = decodeMaybe(String(raw || "").trim());
    if (!s) throw new Error("frontmatterkey 不能为空");
    if (!s.startsWith("[")) return [s];
    if (!s.endsWith("]")) throw new Error(`frontmatterkey 路径格式无效: ${raw}`);
    const inner = s.slice(1, -1);
    const tokens: string[] = [];
    let cur = "";
    let quote = "";
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            if (ch === "\\" && i + 1 < inner.length) {
                cur += inner[++i];
            } else if (ch === quote) {
                quote = "";
            } else {
                cur += ch;
            }
        } else if (ch === "\"" || ch === "'") {
            quote = ch;
        } else if (ch === ",") {
            tokens.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (quote) throw new Error(`frontmatterkey 引号未闭合: ${raw}`);
    tokens.push(cur.trim());
    if (!tokens.length || tokens.some(t => !t)) throw new Error(`frontmatterkey 路径包含空段: ${raw}`);
    return tokens.map(t => /^-?\d+$/.test(t) ? Number(t) : t);
}

function getNestedValue(root: unknown, path: Array<string | number>): unknown {
    let cur: any = root;
    for (const key of path) {
        if (Array.isArray(cur) && typeof key === "number") cur = cur[key];
        else if (cur && typeof cur === "object" && typeof key === "string") cur = (cur as any)[key];
        else return undefined;
    }
    return cur;
}

function setNestedValue(root: unknown, path: Array<string | number>, value: unknown, index = 0): unknown {
    if (index >= path.length) return value;
    const key = path[index];
    const last = index === path.length - 1;
    if (Array.isArray(root)) {
        if (typeof key !== "number") throw new Error(`路径父级是数组，需要数字索引: ${String(key)}`);
        const copy = root.slice();
        if (last) {
            if (key === -1) {
                copy.unshift(value);
            } else if (key < -1 || key > copy.length) {
                throw new Error(`数组索引越界: ${key}`);
            } else if (key === copy.length) {
                copy.push(value);
            } else {
                copy[key] = value;
            }
            return copy;
        }
        if (key < 0 || key >= copy.length) throw new Error(`路径索引不存在: ${key}`);
        copy[key] = setNestedValue(copy[key], path, value, index + 1);
        return copy;
    }
    if (root !== undefined && (root === null || typeof root !== "object")) {
        throw new Error(`路径 ${String(path[index - 1])} 的值不是对象或数组，无法继续下钻`);
    }
    if (typeof key !== "string") throw new Error(`对象路径需要字符串键: ${String(key)}`);
    const obj = root && typeof root === "object" ? root as Record<string, unknown> : {};
    const copy: Record<string, unknown> = {...obj};
    if (last) {
        copy[key] = value;
        return copy;
    }
    const nextKey = path[index + 1];
    const existing = copy[key];
    if (typeof nextKey === "number") {
        if (existing !== undefined && !Array.isArray(existing)) {
            throw new Error(`路径 ${key} 的值不是数组`);
        }
        copy[key] = setNestedValue(existing ?? [], path, value, index + 1);
    } else {
        if (existing !== undefined && (existing === null || typeof existing !== "object" || Array.isArray(existing))) {
            throw new Error(`路径 ${key} 的值不是对象`);
        }
        copy[key] = setNestedValue(existing ?? {}, path, value, index + 1);
    }
    return copy;
}

function parseFrontmatterData(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        // 裸字符串按字面值保存
        return raw;
    }
}

async function runFrontmatterKey(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    let path = "";
    if (params.filepath) path = normalizeTargetPath(params.filepath);
    else if (params.filename) path = await findFileByName(params.filename) || "";
    else path = activePath();
    if (!path) throw new Error("frontmatterkey 需要 filepath/filename 或当前打开的文件");
    if (!(await pathExists(path))) throw new Error(`文件不存在: ${path}`);
    const keyPath = parseKeyPath(params.frontmatterkey);
    const oldText = await readTextFile(path);
    const split = splitFrontmatter(oldText);
    const rawYaml = split ? split.raw : "";
    const parsed = parseYamlSubset(rawYaml);
    if (!parsed.ok) throw new Error(`frontmatter 解析失败: ${parsed.error}`);
    let root: Record<string, any> = parsed.value;
    const hasData = params.data !== undefined && params.data !== "";
    if (hasData) {
        const value = parseFrontmatterData(params.data);
        root = setNestedValue(root, keyPath, value) as Record<string, any>;
        const yaml = stringifyYamlSubset(root);
        const body = split ? split.body : oldText.replace(/^\uFEFF/, "");
        const next = yaml ? `---\n${yaml}\n---\n${body}` : body;
        await writeTarget(path, next);
        if (params.openmode !== "silent") {
            if (params.line) params.__line = String(Math.max(1, Number(params.line) || 1));
            openPath(plugin, path, params);
        }
        return {action: "frontmatter", message: `已写入 ${path} 的 ${Array.isArray(keyPath) ? JSON.stringify(keyPath) : keyPath}`, path};
    }
    const fieldValue = getNestedValue(root, keyPath);
    const clipboardValue = typeof fieldValue === "string" || typeof fieldValue === "number" || typeof fieldValue === "boolean"
        ? String(fieldValue)
        : JSON.stringify(fieldValue ?? "");
    try {
        await navigator.clipboard.writeText(clipboardValue);
    } catch (e) {
        throw new Error(`复制 frontmatter 字段失败: ${(e as Error)?.message || e}`);
    }
    if (params.openmode !== "silent") {
        if (params.line) params.__line = String(Math.max(1, Number(params.line) || 1));
        openPath(plugin, path, params);
    }
    return {action: "frontmatter", message: `已复制 ${path} 的 ${Array.isArray(keyPath) ? JSON.stringify(keyPath) : keyPath}: ${clipboardValue}`, path};
}

// ===== daily=true：按思源日记配置定位/创建日记文档 =====

async function runDailyUri(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const config = plugin?.config || {};
    const target = await resolveJournalTarget(config);
    if (!target) throw new Error("daily=true 找不到可用的笔记本，请先在思源中创建/打开笔记本");
    const dateKey = localDateKey();
    let doc = await findJournalDoc(target, dateKey);
    if (params.exists === "true") {
        return {action: "exists", message: `${doc ? "true" : "false"} ${doc?.hpath || `${target.notebook}:${target.subPath}`}`, path: doc?.hpath || ""};
    }
    const created = !doc;
    if (!doc) doc = await ensureJournalDoc(target, dateKey);
    const hasData = params.data !== undefined && params.data !== "";
    const mode = String(params.mode || "").toLowerCase();
    if (hasData) {
        if (mode === "new") throw new Error("daily=true 已定位到今日日记，mode=new 不适用");
        if (!mode && !created) {
            if (params.openmode !== "silent") await openSiyuanDoc(doc.id, plugin?.app);
            return {action: "open", message: `今日日记已存在，未写入（需要覆盖/追加请加 mode）: ${doc.hpath}`, path: doc.hpath};
        }
        const data = params.data;
        if (mode === "overwrite") {
            const children = await postJSON<any[]>("/api/block/getChildBlocks", {id: doc.id}) || [];
            for (const child of children as any[]) {
                if (child?.id) await postJSON("/api/block/deleteBlock", {id: String(child.id)});
            }
            await postJSON("/api/block/appendBlock", {dataType: "markdown", data, parentID: doc.id});
        } else if (mode === "prepend") {
            await postJSON("/api/block/prependBlock", {dataType: "markdown", data, parentID: doc.id});
        } else {
            // mode=append，或刚创建的今日日记未指定 mode：直接写入
            await postJSON("/api/block/appendBlock", {dataType: "markdown", data, parentID: doc.id});
        }
        if (params.openmode !== "silent") await openSiyuanDoc(doc.id, plugin?.app);
        return {action: "daily", message: `已写入今日日记 ${doc.hpath}（${mode || "append"}）`, path: doc.hpath};
    }
    if (params.openmode !== "silent") await openSiyuanDoc(doc.id, plugin?.app);
    return {action: "daily", message: `${created ? "已创建并打开" : "已打开"}今日日记 ${doc.hpath}`, path: doc.hpath};
}

/** 执行一个 URI。params 里的 __line 是内部字段，不来自 URI。 */
export async function runAdvancedUri(plugin: any, raw: string): Promise<AdvancedUriResult> {
    const params = parseAdvancedUri(raw);
    if (!params) throw new Error("不是 advanced-uri：需要 obsidian://advanced-uri?… 或 filepath=…&…");

    const unsupported = ["workspace", "saveworkspace", "canvasnodes", "canvasviewport", "settingid", "updateplugins", "bookmark", "uid", "eval"];
    const hit = unsupported.find(k => params[k] !== undefined);
    if (hit) {
        throw new Error(`参数 ${hit} 是 Obsidian 宿主专属能力，思源侧未迁移；请使用对应思源功能`);
    }

    const command = commandOf(plugin, params);
    if (command) {
        if (typeof command.callback !== "function") throw new Error(`命令不可执行: ${params.commandname || params.commandid}`);
        await command.callback();
        return {action: "command", message: `已执行命令: ${command.name || command.langKey || params.commandname || params.commandid}`};
    }

    if (params.frontmatterkey !== undefined) {
        return await runFrontmatterKey(plugin, params);
    }
    if (params.daily === "true") {
        return await runDailyUri(plugin, params);
    }

    let path = "";
    if (params.filepath) path = normalizeTargetPath(params.filepath);
    else if (params.filename) path = await findFileByName(params.filename) || "";
    else path = activePath();

    if (params.exists === "true") {
        if (!path) return {action: "exists", message: "false（未指定文件）"};
        const exists = await pathExists(path);
        return {action: "exists", message: `${exists ? "true" : "false"} ${path}`, path};
    }

    if (params.reveal === "true") {
        if (!path) throw new Error("reveal=true 需要 filepath/filename");
        const ok = await revealInFileTree(path, {expandTarget: true});
        return {action: "reveal", message: ok ? `已在文件树定位 ${path}` : `文件树中未找到 ${path}`, path};
    }

    if (params.clipboard === "true" && params.data === undefined) {
        try {
            params.data = await navigator.clipboard.readText();
        } catch (e) {
            throw new Error(`读取剪贴板失败: ${(e as Error)?.message || e}`);
        }
    }

    const hasData = params.data !== undefined;
    const hasReplace = params.replace !== undefined && (params.search !== undefined || params.searchregex !== undefined);

    if (hasReplace) {
        if (!path) throw new Error("search/replace 需要 filepath/filename");
        const old = await readTextFile(path);
        let next: string;
        if (params.searchregex) {
            const m = /^\/(.*)\/([a-z]*)$/i.exec(params.searchregex);
            let re: RegExp;
            try {
                re = m ? new RegExp(m[1], m[2]) : new RegExp(params.searchregex);
            } catch (e) {
                throw new Error(`无效正则: ${params.searchregex}（${(e as Error)?.message || e}）`);
            }
            next = old.replace(re, params.replace);
        } else {
            const needle = params.search || "";
            if (!needle) throw new Error("search 不能为空");
            next = old.split(needle).join(params.replace);
        }
        await writeTarget(path, next);
        const line = searchLineOf(next, params.search || params.searchregex || "", !!params.searchregex);
        if (params.openmode !== "silent") {
            if (line) params.__line = String(line);
            openPath(plugin, path, params);
        }
        return {action: "replace", message: `已替换 ${path}`, path};
    }

    if (hasData) {
        if (!path) throw new Error("写入需要 filepath/filename");
        const exists = await pathExists(path);
        const mode = String(params.mode || "").toLowerCase();
        if (!mode && exists) {
            const line = searchLineOf(await readTextFile(path), params.search || "", !!params.searchregex);
            if (line) params.__line = String(line);
            if (params.openmode !== "silent") openPath(plugin, path, params);
            return {action: "open", message: `文件已存在，未写入（需要覆盖请加 mode=overwrite）: ${path}`, path};
        }
        let target = path;
        if (mode === "new" && exists) {
            const d = dirname(path);
            const b = basename(path);
            const dot = b.lastIndexOf(".");
            const stem = dot > 0 ? b.slice(0, dot) : b;
            const ext = dot > 0 ? b.slice(dot) : "";
            const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
            target = `${d}/${stem}（新文件 ${stamp}）${ext}`;
        }
        let next: string;
        if (mode === "overwrite" || !exists) {
            next = params.data;
        } else if (mode === "append" || mode === "prepend") {
            const old = await readTextFile(target);
            next = insertText(old, params.data, mode, params);
        } else if (mode === "new") {
            next = params.data;
        } else {
            const line = searchLineOf(await readTextFile(target), params.search || "", !!params.searchregex);
            if (line) params.__line = String(line);
            if (params.openmode !== "silent") openPath(plugin, target, params);
            return {action: "open", message: `未知 mode=${mode}，按打开处理: ${target}`, path: target};
        }
        await writeTarget(target, next);
        if (params.openmode !== "silent") openPath(plugin, target, params);
        return {action: "write", message: `已写入 ${target}${mode ? `（${mode}）` : ""}`, path: target};
    }

    if (params.search !== undefined || params.searchregex !== undefined) {
        if (!path) throw new Error("search 需要 filepath/filename");
        const content = await readTextFile(path);
        const line = searchLineOf(content, params.search || params.searchregex || "", !!params.searchregex);
        if (!line) throw new Error(`未找到: ${params.search || params.searchregex}`);
        params.__line = String(line);
        openPath(plugin, path, params);
        return {action: "search", message: `已定位到 ${path}:${line}`, path};
    }

    if (path) {
        if (!(await pathExists(path))) throw new Error(`文件不存在: ${path}`);
        const content = await readTextFile(path);
        if (params.heading) {
            const h = findHeading(content.split(/\r?\n/), params.heading);
            if (!h) throw new Error(`找不到标题: ${params.heading}`);
            params.__line = String(h.line);
        } else if (params.block) {
            const line = findBlockLine(content.split(/\r?\n/), params.block);
            if (!line) throw new Error(`找不到块: ${params.block}`);
            params.__line = String(line);
        } else if (params.line) {
            params.__line = String(Math.max(1, Number(params.line) || 1));
        }
        openPath(plugin, path, params);
        return {action: "open", message: `已打开 ${path}`, path};
    }

    throw new Error("URI 没有可执行动作（需要 filepath/filename/data/search/commandname 等）");
}

export function buildAdvancedUri(path: string, extra?: Record<string, string>): string {
    const params = new URLSearchParams({vault: "siyuan", filepath: path, ...(extra || {})});
    return `obsidian://advanced-uri?${params.toString()}`;
}

// ===== 文档内链接捕获 =====
// 只捕获 advanced-uri / adv-uri；普通 obsidian://、siyuan://、http(s) 一律放行。
// 写文件/执行命令属于副作用动作，链接触发时先确认；只读打开直接执行。
export function installAdvancedUriLinkHandler(plugin: any): () => void {
    const onClick = (ev: MouseEvent) => {
        if (ev.defaultPrevented || ev.button !== 0) return;
        const a = (ev.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
        const href = a?.getAttribute("href") || "";
        if (!LINK_RE.test(href)) return;
        ev.preventDefault();
        ev.stopPropagation();
        const run = async () => {
            try {
                const result = await runAdvancedUri(plugin, href);
                showMessage(result.message, 3500, "info");
            } catch (e) {
                showMessage(`高级 URI 失败: ${(e as Error)?.message || e}`, 5000, "error");
            }
        };
        const params = parseAdvancedUri(href);
        const destructive = !!params && (
            params.mode === "overwrite" || params.mode === "new" ||
            params.replace !== undefined || params.commandname !== undefined ||
            params.commandid !== undefined ||
            (params.frontmatterkey !== undefined && params.data !== undefined && params.data !== "") ||
            (params.daily === "true" && params.data !== undefined && params.data !== "")
        );
        if (!destructive) {
            void run();
            return;
        }
        const dialog = new Dialog({
            title: "执行高级 URI",
            width: "560px",
            content: `<div class="b3-dialog__content syfe-advuri__confirm">
                <div class="b3-dialog__content">此链接会修改文件或执行命令，确认执行？</div>
                <pre class="syfe-advuri__preview">${escapeHtml(href)}</pre>
                <div class="fn__flex" style="gap:8px;justify-content:flex-end">
                    <button class="b3-button b3-button--cancel" id="syfe-advuri-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-advuri-ok">执行</button>
                </div>
            </div>`,
        });
        dialog.element.querySelector("#syfe-advuri-cancel")?.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector("#syfe-advuri-ok")?.addEventListener("click", () => {
            dialog.destroy();
            void run();
        });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
}

function escapeHtml(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ===== 执行对话框 =====
export function openAdvancedUriDialog(plugin: any, initial?: string): void {
    const current = activePath();
    const sample = current
        ? buildAdvancedUri(current, {mode: "append", data: "追加内容"})
        : "obsidian://advanced-uri?vault=siyuan&filepath=/data/笔记.md&mode=append&data=Hello";
    const dialog = new Dialog({
        title: "高级 URI",
        width: "720px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-advuri">
            <div class="syfe-advuri__hint">
                支持 <code>obsidian://advanced-uri?…</code> 与 <code>obsidian://adv-uri?…</code>，也可直接粘贴
                <code>filepath=…&amp;mode=append&amp;data=…</code>。路径相对思源 /data；
                动作：打开、写入（append/prepend/overwrite/new）、按 heading/block/line 插入、
                搜索替换、exists、reveal、执行插件命令、daily=true 按日记配置定位/创建今日日记、
                frontmatterkey 读写 YAML 字段（支持 [key1,key2,0] 嵌套路径）。写操作会立即落盘。
            </div>
            <textarea class="b3-text-field syfe-advuri__input" id="syfe-advuri-input" spellcheck="false" placeholder="${escapeHtml(sample)}"></textarea>
            <div class="fn__flex syfe-advuri__actions">
                <button class="b3-button b3-button--text" id="syfe-advuri-run">执行</button>
                <button class="b3-button b3-button--outline" id="syfe-advuri-copy">复制当前文件 URI</button>
                <button class="b3-button b3-button--outline" id="syfe-advuri-copy-daily">复制今日日记 URI</button>
                <button class="b3-button b3-button--cancel" id="syfe-advuri-example">填入示例</button>
            </div>
            <pre class="syfe-advuri__result" id="syfe-advuri-result"></pre>
            <div class="syfe-advuri__hint">
                未迁移的 Obsidian 宿主能力：workspace / canvas / settingid / updateplugins /
                bookmark / uid / eval；这些会直接报错，不会静默改文件。
            </div>
        </div>`,
    });
    const input = dialog.element.querySelector("#syfe-advuri-input") as HTMLTextAreaElement;
    const result = dialog.element.querySelector("#syfe-advuri-result") as HTMLElement;
    input.value = initial || "";
    setTimeout(() => input.focus(), 50);

    const copyText = async (text: string) => {
        try {
            await navigator.clipboard.writeText(text);
            showMessage("已复制", 1800, "info");
        } catch {
            showMessage("复制失败", 2500, "error");
        }
    };

    dialog.element.querySelector("#syfe-advuri-run")?.addEventListener("click", () => {
        void (async () => {
            const raw = input.value.trim();
            if (!raw) {
                showMessage("请输入 URI", 2500, "error");
                return;
            }
            result.textContent = "执行中…";
            try {
                const r = await runAdvancedUri(plugin, raw);
                result.textContent = `${r.action}: ${r.message}`;
            } catch (e) {
                result.textContent = `失败: ${(e as Error)?.message || e}`;
            }
        })();
    });
    dialog.element.querySelector("#syfe-advuri-example")?.addEventListener("click", () => {
        input.value = sample;
        input.focus();
    });
    dialog.element.querySelector("#syfe-advuri-copy")?.addEventListener("click", () => {
        if (!current) {
            showMessage("当前没有打开插件文件", 3000, "error");
            return;
        }
        void copyText(buildAdvancedUri(current));
    });
    dialog.element.querySelector("#syfe-advuri-copy-daily")?.addEventListener("click", () => {
        const q = new URLSearchParams({vault: "siyuan", daily: "true"});
        void copyText(`obsidian://advanced-uri?${q.toString()}`);
    });
}
