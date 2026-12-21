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
//   uid（按 frontmatter uid 查找/写入）、canvasnodes（选中节点并缩放）、
//   canvasviewport（设置画布平移/缩放，支持 - 不改与 --N/++N 相对调整）、
//   data + separator、x-success/x-error 回调；
//   workspace / saveworkspace（思源原生命名布局）、settingid / settingsection
//   （打开插件设置页并定位设置项/搜索）、updateplugins（检查思源集市更新）、
//   bookmark（打开书签面板中的书签）、enable-plugin / disable-plugin（启停已安装插件）、
//   column / offset / viewmode（行内列、字符偏移与打开视图模式）、
//   confirm（命令执行后自动确认对话框）、await-sync（等待思源同步空闲）。
//   上游已移除 eval，这里同样拒绝。
import {Dialog, showMessage} from "siyuan";
import {postJSON, readDir, readTextFile, writeFile, mkdir} from "../api/file";
import {openFileTab, type OpenTabOptions} from "../tabs/editor-tab";
import {setPendingRef, normalizeFileRefViewMode, type FileRef} from "./file-ref";
import {basename, dirname, normalizePath} from "./path";
import {revealInFileTree} from "../components/file-tree";
import {openSiyuanDoc} from "../components/entry-menu";
import {openCanvasTab} from "../tabs/canvas-tab";
import {localDateKey, resolveJournalTarget, findJournalDoc, ensureJournalDoc} from "../journals/core";
import {parseYamlSubset, stringifyYamlSubset} from "./nested-yaml";
import {splitFrontmatter} from "./property-parse";
import {openObsidianCommunityDialog} from "../components/obsidian-community-dialog";
import {isMobileFrontend} from "./platform";
import {openFilePicker} from "../components/file-picker";
import {getVisibleMarkdownContent, getVisibleMarkdownCursorLine} from "../tabs/markdown-tab";

export interface AdvancedUriParams {
    [key: string]: string;
}

export interface AdvancedUriResult {
    action: string;
    message: string;
    path?: string;
}

export const ADVANCED_URI_STORAGE_KEY = "advanced-uri.json";

export interface AdvancedUriLinkFormat {
    name: string;
    format: string;
}

export interface AdvancedUriSettings {
    openFileOnWrite: boolean;
    openDailyInNewPane: boolean;
    openFileOnWriteInNewPane: boolean;
    openFileWithoutWriteInNewPane: boolean;
    idField: string;
    useUID: boolean;
    addFilepathWhenUsingUID: boolean;
    includeVaultName: boolean;
    vaultParam: "name" | "id";
    linkFormats: AdvancedUriLinkFormat[];
}

export const DEFAULT_ADVANCED_URI_SETTINGS: AdvancedUriSettings = {
    openFileOnWrite: true,
    openDailyInNewPane: false,
    openFileOnWriteInNewPane: false,
    openFileWithoutWriteInNewPane: false,
    idField: "id",
    useUID: false,
    addFilepathWhenUsingUID: false,
    includeVaultName: true,
    vaultParam: "name",
    linkFormats: [{name: "Markdown", format: "[{{name}}]({{uri}})"}],
};

export function normalizeAdvancedUriSettings(raw: any): AdvancedUriSettings {
    const src = raw && typeof raw === "object"
        ? (raw.settings && typeof raw.settings === "object" ? raw.settings : raw)
        : {};
    const idField = typeof src.idField === "string" && src.idField.trim()
        ? src.idField.trim()
        : DEFAULT_ADVANCED_URI_SETTINGS.idField;
    let linkFormats = DEFAULT_ADVANCED_URI_SETTINGS.linkFormats.map(x => ({...x}));
    if (Array.isArray(src.linkFormats)) {
        linkFormats = src.linkFormats.map((item: any) => ({
            name: String(item?.name ?? "").trim(),
            format: String(item?.format ?? "").trim(),
        })).filter((item: AdvancedUriLinkFormat) => !!item.name && !!item.format);
    }
    return {
        openFileOnWrite: src.openFileOnWrite !== false,
        openDailyInNewPane: src.openDailyInNewPane === true,
        openFileOnWriteInNewPane: src.openFileOnWriteInNewPane === true,
        openFileWithoutWriteInNewPane: src.openFileWithoutWriteInNewPane === true,
        idField,
        useUID: src.useUID === true,
        addFilepathWhenUsingUID: src.addFilepathWhenUsingUID === true,
        includeVaultName: src.includeVaultName !== false,
        vaultParam: src.vaultParam === "id" ? "id" : "name",
        linkFormats,
    };
}

export async function loadAdvancedUriSettings(plugin: any): Promise<AdvancedUriSettings> {
    try {
        return normalizeAdvancedUriSettings(await plugin?.loadData?.(ADVANCED_URI_STORAGE_KEY));
    } catch {
        return normalizeAdvancedUriSettings(undefined);
    }
}

export async function saveAdvancedUriSettings(plugin: any, patch: Partial<AdvancedUriSettings>): Promise<AdvancedUriSettings> {
    const current = await loadAdvancedUriSettings(plugin);
    const next = normalizeAdvancedUriSettings({...current, ...(patch || {})});
    await plugin?.saveData?.(ADVANCED_URI_STORAGE_KEY, next);
    uidCache = null;
    return next;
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
    if (/(^|&)(filepath|filename|daily|frontmatterkey|uid|canvasnodes|canvasviewport|exists|reveal|commandname|commandid|workspace|saveworkspace|settingid|updateplugins|bookmark|enable-plugin|disable-plugin|await-sync|viewmode|offset|column)=/.test(s)) return s;
    return "";
}

export function parseAdvancedUri(raw: string): AdvancedUriParams | null {
    const q = queryOf(raw);
    if (!q) return null;
    const params: AdvancedUriParams = {};
    // 不用 URLSearchParams：它会把 "+" 当空格，导致 canvasviewport 的 ++N 相对调整与 base64 data 中的 "+" 被破坏。
    for (const part of q.split("&")) {
        if (!part) continue;
        const eq = part.indexOf("=");
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
        if (!rawKey) continue;
        params[decodeMaybe(rawKey)] = decodeMaybe(rawVal);
    }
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

const UID_SCAN_SKIP_DIRS = new Set(["storage", "plugins", "widgets", "assets", "emojis", "snippets", "themes", "appearance", "av"]);

let uidCache: {at: number; idField: string; map: Map<string, string>} | null = null;
const UID_CACHE_TTL_MS = 3000;

function uidValuesOf(value: unknown): string[] {
    if (typeof value === "string" || typeof value === "number") return [String(value)];
    if (Array.isArray(value)) {
        return value.flatMap(item => (typeof item === "string" || typeof item === "number") ? [String(item)] : []);
    }
    return [];
}

function readUidField(root: Record<string, unknown>, idField: string): string[] {
    const configured = uidValuesOf(root[idField]);
    if (configured.length) return configured;
    // 兼容旧版本固定使用 uid 字段的数据（仅默认 idField 时回退）。
    if (idField === "id") return uidValuesOf(root.uid);
    return [];
}

function rememberResolvedUid(uid: string, path: string): void {
    if (uid && path && uidCache) uidCache.map.set(uid, path);
}

async function buildUidMap(idField: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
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
                if (dir === "/data" && UID_SCAN_SKIP_DIRS.has(name.toLowerCase())) continue;
                stack.push(p);
                continue;
            }
            if (!/\.md$/i.test(name)) continue;
            seen++;
            try {
                const text = await readTextFile(p);
                const split = splitFrontmatter(text);
                if (!split || !split.raw) continue;
                const parsed = parseYamlSubset(split.raw);
                if (!parsed.ok || !parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) continue;
                for (const key of readUidField(parsed.value as Record<string, unknown>, idField)) {
                    if (key && !map.has(key)) map.set(key, p);
                }
            } catch {
                // 忽略无法读取或解析的文件，继续查找
            }
            if (seen >= MAX_FIND_FILES) break;
        }
    }
    return map;
}

/** /data 下按 Markdown frontmatter 的 idField 字段查找文件；与参考仓库 getFrontmatterUIDs 语义一致（短 TTL 缓存）。 */
async function findFileByUid(uid: string, idField = "id"): Promise<string | null> {
    const want = String(uid || "").trim();
    if (!want) return null;
    if (!uidCache || uidCache.idField !== idField || Date.now() - uidCache.at > UID_CACHE_TTL_MS) {
        uidCache = {at: Date.now(), idField, map: await buildUidMap(idField)};
    }
    return uidCache.map.get(want) || null;
}

/** 把 uid 写入/更新到 Markdown frontmatter 的顶层 idField 字段，正文与其余字段保持不变。 */
function withFrontmatterUid(content: string, uid: string, idField = "id"): string {
    const want = String(uid || "").trim();
    if (!want) return content;
    const split = splitFrontmatter(content);
    const rawYaml = split ? split.raw : "";
    const parsed = rawYaml ? parseYamlSubset(rawYaml) : {ok: true, value: {} as Record<string, unknown>};
    if (!parsed.ok) throw new Error(`frontmatter 解析失败: ${(parsed as {error?: string}).error || "格式错误"}`);
    const parsedValue = parsed.ok ? parsed.value : undefined;
    const root: Record<string, unknown> = parsedValue && typeof parsedValue === "object" && !Array.isArray(parsedValue)
        ? {...(parsedValue as Record<string, unknown>)}
        : {};
    if (root[idField] !== undefined && root[idField] !== null && String(root[idField]) === want) return content;
    root[idField] = want;
    const yaml = stringifyYamlSubset(root);
    const body = split ? split.body : content.replace(/^\uFEFF/, "");
    return yaml ? `---\n${yaml}\n---\n${body}` : body;
}

async function waitForCanvasDom(path: string, tries = 40): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
        const found = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas-tab"))
            .some(el => el.dataset.syfePath === path);
        if (found) return true;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
}

const CANVAS_URI_EVENT = "syfe:canvas-uri";

async function runCanvasUri(plugin: any, params: AdvancedUriParams, settings?: AdvancedUriSettings): Promise<AdvancedUriResult> {
    let path = params.filepath ? normalizeTargetPath(params.filepath) : "";
    if (!path) {
        const els = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas-tab[data-syfe-path]"))
            .filter(el => el.getBoundingClientRect().width > 0);
        path = els[els.length - 1]?.dataset.syfePath || "";
    }
    if (!path) throw new Error("canvasnodes/canvasviewport 需要 filepath 指向 .canvas 或先打开一个 Canvas 页签");
    if (!/\.canvas$/i.test(path)) throw new Error(`canvasnodes/canvasviewport 的 filepath 必须是 .canvas 文件: ${path}`);
    if (!(await pathExists(path))) throw new Error(`Canvas 文件不存在: ${path}`);
    const detail: {path: string; selectNodes?: string[]; viewport?: {x: string; y: string; zoom: string}} = {path};
    const parts: string[] = [];
    if (params.canvasnodes !== undefined) {
        const ids = String(params.canvasnodes).split(",").map(s => s.trim()).filter(Boolean);
        if (!ids.length) throw new Error("canvasnodes 需要逗号分隔的节点 id");
        let nodes: any[] = [];
        try {
            const parsed = JSON.parse(await readTextFile(path));
            nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
        } catch (e) {
            throw new Error(`读取 Canvas 失败: ${(e as Error)?.message || e}`);
        }
        const existing = new Set(nodes.map(n => String(n?.id || "")).filter(Boolean));
        const valid = ids.filter(id => existing.has(id));
        if (!valid.length) throw new Error(`Canvas 中找不到节点: ${ids.join(", ")}`);
        detail.selectNodes = valid;
        parts.push(`选中 ${valid.length} 个节点`);
    }
    if (params.canvasviewport !== undefined) {
        const vals = String(params.canvasviewport).split(",").map(s => s.trim());
        if (vals.length !== 3) throw new Error("canvasviewport 需要 x,y,zoom 三个值（未知维度用 -）");
        detail.viewport = {x: vals[0], y: vals[1], zoom: vals[2]};
        parts.push(`视口 ${params.canvasviewport}`);
    }
    const alreadyOpen = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas-tab"))
        .some(el => el.dataset.syfePath === path);
    if (!alreadyOpen) {
        openCanvasTab(plugin, path, {forceNewTab: params.newpane === "true" || String(params.openmode || "").toLowerCase() === "new" || settings?.openFileWithoutWriteInNewPane === true});
        await waitForCanvasDom(path);
    }
    window.dispatchEvent(new CustomEvent(CANVAS_URI_EVENT, {detail}));
    return {action: "canvas", message: `已${parts.join("，")}: ${path}`, path};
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

function openOptions(params: AdvancedUriParams, forceNew = false): OpenTabOptions {
    const mode = String(params.openmode || "").toLowerCase();
    const opts: OpenTabOptions = {};
    if (forceNew) opts.forceNewTab = true;
    if (params.newpane === "true" || mode === "true" || mode === "new" || mode === "tab") opts.forceNewTab = true;
    if (mode === "split" || mode === "split-or-focus") opts.position = "right";
    return opts;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
    if (raw === undefined) return undefined;
    const n = Number(String(raw).trim());
    if (!isFinite(n) || n < 0) return undefined;
    return Math.floor(n);
}

function openPath(plugin: any, path: string, params: AdvancedUriParams, forceNew = false): void {
    const ref: FileRef = {path};
    let hasPending = false;
    const lineNum = parseNonNegativeInt(params.__line ?? params.line);
    if (lineNum !== undefined && lineNum > 0) {
        ref.line = lineNum;
        hasPending = true;
    }
    const columnNum = parseNonNegativeInt(params.column);
    if (columnNum !== undefined && columnNum > 0) {
        ref.column = columnNum;
        hasPending = true;
    }
    const offsetNum = parseNonNegativeInt(params.offset);
    if (offsetNum !== undefined) {
        ref.offset = offsetNum;
        hasPending = true;
    }
    const viewmode = normalizeFileRefViewMode(params.viewmode);
    if (viewmode) {
        ref.viewmode = viewmode;
        hasPending = true;
    }
    if (hasPending) setPendingRef(path, ref);
    openFileTab(plugin, path, openOptions(params, forceNew));
}

// ===== 插件启停 / 同步等待 / 自动确认 =====

interface InstalledPluginPackage {
    id: string;
    name: string;
}

async function resolveInstalledPlugin(wanted: string): Promise<InstalledPluginPackage | null> {
    const frontend = isMobileFrontend() ? "mobile" : "desktop";
    const data = await postJSON<{packages?: any[]}>("/api/bazaar/getInstalledPlugin", {frontend, keyword: ""});
    const packages = Array.isArray(data?.packages) ? data.packages : [];
    const needle = String(wanted || "").trim().toLowerCase();
    if (!needle) return null;
    const pick = packages.find((raw: any) => {
        const id = String(raw?.name || "");
        const preferred = String(raw?.preferredName || "").trim().toLowerCase();
        const display = typeof raw?.displayName === "string" ? raw.displayName.trim().toLowerCase() : "";
        const localized = raw?.displayName && typeof raw.displayName === "object"
            ? Object.values(raw.displayName).map((v: any) => String(v ?? "").trim().toLowerCase())
            : [];
        return id.toLowerCase() === needle || (!!preferred && preferred === needle) ||
            (!!display && display === needle) || localized.includes(needle);
    });
    if (!pick || !pick.name) return null;
    const displayName = String(pick.preferredName || (typeof pick.displayName === "string" ? pick.displayName : "") || pick.name);
    return {id: String(pick.name), name: displayName};
}

async function runPluginToggleUri(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const enable = params["enable-plugin"] !== undefined;
    const raw = String(enable ? params["enable-plugin"] : params["disable-plugin"] || "").trim();
    if (!raw) throw new Error(`${enable ? "enable-plugin" : "disable-plugin"} 需要插件 id 或名称`);
    const found = await resolveInstalledPlugin(raw);
    if (!found) throw new Error(`找不到已安装插件: ${raw}`);
    const selfName = String(plugin?.name || "siyuan-virtual-tree");
    if (!enable && (found.id === selfName || found.id === "siyuan-virtual-tree")) {
        throw new Error("不能通过高级 URI 停用当前插件自身");
    }
    const app = (window as any)?.siyuan?.ws?.app?.appId || "PIPI";
    await postJSON("/api/petal/setPetalEnabled", {packageName: found.id, enabled: enable, app});
    const extra = found.name !== found.id ? `（${found.id}）` : "";
    return {action: "plugin", message: `已${enable ? "启用" : "停用"}插件: ${found.name}${extra}`};
}

export interface AwaitSyncOptions {
    getConfig?: () => {enabled?: boolean} | undefined;
    fetchState?: () => Promise<{stat?: string; pending?: boolean}>;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    intervalMs?: number;
}

export interface AwaitSyncResult {
    waited: boolean;
    reason: "disabled" | "idle" | "timeout";
    polls: number;
}

function syncStatLooksActive(stat: string): boolean {
    const s = String(stat || "").trim();
    if (!s) return false;
    if (/尚未|未启用|未开启|未同步|空闲|完成|成功|失败|错误|disabled|not\s*enabled|idle|done|complete|finished|error|failed/i.test(s)) return false;
    return /同步|上传|下载|正在|等待|处理中|sync|upload|download|syncing|uploading|downloading|processing|connecting/i.test(s);
}

/** 等待思源内置同步从「同步中」转为空闲（最多 60s；未启用同步时立即返回）。 */
export async function awaitSiyuanSyncCompletion(opts: AwaitSyncOptions = {}): Promise<AwaitSyncResult> {
    const getConfig = opts.getConfig || (() => (window as any)?.siyuan?.config?.sync);
    const syncCfg = getConfig() || {};
    if (syncCfg.enabled !== true) return {waited: false, reason: "disabled", polls: 0};
    const now = opts.now || (() => Date.now());
    const sleep = opts.sleep || ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const timeoutMs = Math.max(0, opts.timeoutMs ?? 60000);
    const intervalMs = Math.max(1, opts.intervalMs ?? 250);
    const fetchState = opts.fetchState || (async () => {
        try {
            const info = await postJSON<any>("/api/sync/getSyncInfo", {});
            let pending = false;
            try {
                const state = await postJSON<any>("/api/sync/getSyncSourceState", {});
                pending = state?.pending === true;
            } catch {
                // 旧内核没有该接口时仅看 getSyncInfo.stat
            }
            return {stat: String(info?.stat || ""), pending};
        } catch {
            return {stat: "", pending: false};
        }
    });
    const deadline = now() + timeoutMs;
    let polls = 0;
    while (true) {
        const state = await fetchState();
        polls++;
        if (!state.pending && !syncStatLooksActive(String(state.stat || ""))) {
            return {waited: true, reason: "idle", polls};
        }
        if (now() >= deadline) return {waited: true, reason: "timeout", polls};
        await sleep(intervalMs);
    }
}

/** 测试钩子：用可控状态序列验证 await-sync 轮询逻辑，不触发真实同步。 */
export async function awaitSiyuanSyncCompletionForTest(scenario: {
    enabled?: boolean;
    states?: Array<{stat?: string; pending?: boolean}>;
    timeoutMs?: number;
    intervalMs?: number;
}): Promise<AwaitSyncResult> {
    const states = Array.isArray(scenario.states) && scenario.states.length
        ? scenario.states
        : [{stat: "", pending: false}];
    let index = 0;
    let clock = 0;
    return awaitSiyuanSyncCompletion({
        getConfig: () => ({enabled: scenario.enabled !== false}),
        fetchState: async () => states[Math.min(index++, states.length - 1)] || {stat: "", pending: false},
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        timeoutMs: scenario.timeoutMs ?? 60000,
        intervalMs: scenario.intervalMs ?? 10,
    });
}

/** 对应 Obsidian advanced-uri 的 confirm：延时后点击当前最上层对话框的主按钮。 */
async function autoConfirmDialog(delayMs = 750): Promise<boolean> {
    await new Promise<void>(resolve => setTimeout(resolve, delayMs));
    const visible = (el: Element) => {
        const rect = (el as HTMLElement).getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(el as HTMLElement).display !== "none";
    };
    const dialogs = Array.from(document.querySelectorAll<HTMLElement>(".b3-dialog__container .b3-dialog, .b3-dialog"))
        .filter(visible);
    const root: ParentNode | null = dialogs.length ? dialogs[dialogs.length - 1] : null;
    if (!root) return false;
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>(".mod-cta, .b3-button--text, button[type='button']"))
        .filter(btn => visible(btn) && !btn.disabled);
    const primary = buttons.find(btn => btn.classList.contains("mod-cta")) || buttons.find(btn => btn.classList.contains("b3-button--text")) || buttons[0];
    if (!primary) return false;
    primary.click();
    return true;
}

export function autoConfirmDialogForTest(delayMs = 10): Promise<boolean> {
    return autoConfirmDialog(delayMs);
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

async function runFrontmatterKey(plugin: any, params: AdvancedUriParams, settings?: AdvancedUriSettings): Promise<AdvancedUriResult> {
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
            openPath(plugin, path, params, settings?.openFileWithoutWriteInNewPane === true);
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
        openPath(plugin, path, params, settings?.openFileWithoutWriteInNewPane === true);
    }
    return {action: "frontmatter", message: `已复制 ${path} 的 ${Array.isArray(keyPath) ? JSON.stringify(keyPath) : keyPath}: ${clipboardValue}`, path};
}

// ===== daily=true：按思源日记配置定位/创建日记文档 =====

async function runDailyUri(plugin: any, params: AdvancedUriParams, settings?: AdvancedUriSettings): Promise<AdvancedUriResult> {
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

// ===== x-success / x-error：外部回调 =====
function callbackUrl(raw: string, options: Record<string, string | undefined>): string | null {
    const text = String(raw || "").trim();
    if (!text) return null;
    let url: URL;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    if (["javascript:", "data:", "file:"].includes(url.protocol.toLowerCase())) return null;
    for (const [key, value] of Object.entries(options)) {
        if (value !== undefined && value !== "") url.searchParams.set(key, value);
    }
    return url.toString();
}

function successCallbackOptions(result: AdvancedUriResult, params: AdvancedUriParams): Record<string, string | undefined> {
    const path = result.path || (params.filepath ? normalizeTargetPath(params.filepath) : "");
    if (!path) return {urlkey: "advanceduri"};
    const name = basename(path).replace(/\.[^.]+$/, "");
    return {
        title: name,
        filepath: path,
        advanceduri: buildAdvancedUri(path),
        urlkey: "advanceduri",
    };
}

function fireAdvancedUriHook(
    params: AdvancedUriParams,
    ok: boolean,
    result?: AdvancedUriResult,
    error?: unknown
): void {
    const raw = ok ? params["x-success"] : params["x-error"];
    if (!raw) return;
    const options = ok
        ? successCallbackOptions(result as AdvancedUriResult, params)
        : {errorMessage: String((error as Error)?.message || error || "未知错误")};
    const url = callbackUrl(raw, options);
    if (!url) return;
    try {
        window.open(url, "_blank");
    } catch {
        try {
            window.open(url);
        } catch {
            /* 回调地址交给宿主/浏览器处理，失败不影响主动作 */
        }
    }
}

// ===== workspace / saveworkspace：思源原生命名布局（与宿主「布局」菜单互通） =====
interface WorkspaceLayoutEntry {
    name: string;
    time: number;
    layout: any;
    filesPaths?: any;
    windowGeometry?: any;
}

function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function readSiyuanStorage<T>(key: string, fallback: T): T {
    const storage = (window as any)?.siyuan?.storage;
    return storage && storage[key] !== undefined ? storage[key] as T : fallback;
}

async function writeSiyuanStorage(key: string, value: any): Promise<void> {
    const s = (window as any)?.siyuan;
    if (s?.storage) s.storage[key] = value;
    await postJSON("/api/storage/setLocalStorageVal", {app: "", key, val: value});
}

const DEFAULT_WORKSPACE_NAME = "默认布局";

async function runWorkspaceUri(params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const rawLayouts = readSiyuanStorage<any>("local-layouts", []);
    const layouts: WorkspaceLayoutEntry[] = Array.isArray(rawLayouts) ? rawLayouts : [];
    const requested = decodeMaybe(String(params.workspace || "")).trim();
    const activeName = String(readSiyuanStorage<string>("local-advuri-workspace", "") || "").trim();
    const save = params.saveworkspace === "true";
    const clipboard = !!params.clipboard && params.clipboard !== "false";

    if (save) {
        const name = requested || activeName || DEFAULT_WORKSPACE_NAME;
        const uiLayout = (window as any)?.siyuan?.config?.uiLayout;
        if (!uiLayout || !uiLayout.layout) throw new Error("当前窗口没有可保存的布局");
        const snapshot = cloneJson(uiLayout);
        const filesPaths = cloneJson(readSiyuanStorage<any>("local-filespaths", []));
        const existing = layouts.find(x => x && x.name === name);
        if (existing) {
            existing.layout = snapshot;
            existing.filesPaths = filesPaths;
            existing.time = Date.now();
        } else {
            layouts.push({name, time: Date.now(), layout: snapshot, filesPaths});
        }
        await writeSiyuanStorage("local-layouts", layouts);
        await writeSiyuanStorage("local-advuri-workspace", name);
        return {action: "workspace", message: `已保存当前窗口布局到「${name}」`};
    }

    if (clipboard) {
        const name = activeName || requested;
        if (!name) throw new Error("尚无可复制的工作区布局，请先 saveworkspace=true 保存");
        const uri = buildAdvancedUri(activePath() || "", {workspace: name});
        try {
            await navigator.clipboard.writeText(uri);
        } catch (e) {
            throw new Error(`复制工作区 URI 失败: ${(e as Error)?.message || e}`);
        }
        return {action: "workspace", message: `已复制工作区 URI: ${uri}`};
    }

    if (!requested) {
        throw new Error("workspace 需要布局名称；保存当前布局请用 workspace=名称&saveworkspace=true");
    }
    const entry = layouts.find(x => x && x.name === requested) ||
        layouts.find(x => x && String(x.name || "").toLowerCase() === requested.toLowerCase());
    if (!entry || !entry.layout) throw new Error(`找不到工作区布局「${requested}」`);
    await postJSON("/api/system/setUILayout", {layout: cloneJson(entry.layout), errorExit: false});
    if (entry.filesPaths) await writeSiyuanStorage("local-filespaths", cloneJson(entry.filesPaths));
    await writeSiyuanStorage("local-advuri-workspace", entry.name);
    const silent = params.openmode === "silent";
    if (!silent) {
        setTimeout(() => {
            try {
                window.location.reload();
            } catch {
                /* ignore */
            }
        }, 320);
    }
    return {action: "workspace", message: `已切换工作区布局「${entry.name}」${silent ? "" : "，界面即将刷新"}`};
}

// ===== settingid / settingsection：打开设置页并定位设置项 =====
const SETTING_PAGE_ALIASES: Record<string, string> = {
    appearance: "appearance",
    editor: "editor",
    files: "openFiles",
    file: "openFiles",
    "siyuan-virtual-tree": "tools",
    "advanced-uri": "tools",
    advanceduri: "tools",
    tools: "tools",
    about: "tools",
    plugins: "tools",
    "browser-extensions": "browser",
    "browser-extension": "browser",
};

async function runSettingUri(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const rawId = decodeMaybe(String(params.settingid || "")).trim();
    const id = rawId.toLowerCase();
    const section = decodeMaybe(String(params.settingsection || "")).trim();
    if (!id) throw new Error("settingid 不能为空");
    if (["community-plugins", "plugin-browser", "third-party-plugins", "plugin-store"].includes(id)) {
        openObsidianCommunityDialog(plugin, "siyuan");
        return {action: "settings", message: "已打开思源插件市场"};
    }
    if (typeof plugin?.openSettingsPage !== "function" && typeof plugin?.openSetting !== "function") {
        throw new Error("当前环境不支持打开插件设置");
    }
    const targetId = SETTING_PAGE_ALIASES[id] || rawId;
    if (typeof plugin.openSettingsPage === "function") plugin.openSettingsPage(targetId);
    else plugin.openSetting();

    // openPage/open 是同步建 DOM；给宿主一帧时间完成布局
    await new Promise(r => setTimeout(r, 60));
    const root = document.querySelector<HTMLElement>(".syfe-set") ||
        document.querySelector<HTMLElement>("[data-key='syfe-settings'], .b3-dialog__content .syfe-set");
    if (!root) throw new Error("设置面板未打开");

    let matchedPage = targetId;
    const navItems = Array.from(root.querySelectorAll<HTMLElement>(".syfe-set__navitem"));
    const exactNav = navItems.find(n => n.dataset.page === targetId);
    if (!exactNav) {
        const byLabel = navItems.find(n => {
            const label = (n.getAttribute("title") || n.textContent || "").trim().toLowerCase();
            return label === id || label === rawId.toLowerCase() || label.includes(id);
        });
        if (byLabel?.dataset.page) {
            byLabel.click();
            matchedPage = byLabel.dataset.page;
        } else {
            matchedPage = "";
        }
    }

    const search = root.querySelector<HTMLInputElement>(".syfe-set__search");
    const query = section || (matchedPage ? "" : rawId);
    if (query && search) {
        search.value = query;
        search.dispatchEvent(new Event("input", {bubbles: true}));
        await new Promise(r => setTimeout(r, 30));
    }

    let located = false;
    if (query) {
        const rows = Array.from(root.querySelectorAll<HTMLElement>(
            ".syfe-set__results [data-tags], .syfe-set__pages .syfe-set__row[data-tags]"
        ));
        const hit = rows.find(el => {
            const textEl = el.querySelector<HTMLElement>(".syfe-set__rowtitle, .syfe-set__blocktitle");
            const hay = ((el.dataset.tags || "") + " " + (textEl?.textContent || el.textContent || "")).toLowerCase();
            return hay.includes(query.toLowerCase());
        });
        if (hit) {
            hit.scrollIntoView({block: "center"});
            const oldOutline = hit.style.outline;
            hit.style.outline = "2px solid var(--b3-theme-primary)";
            setTimeout(() => { hit.style.outline = oldOutline; }, 2200);
            located = true;
        }
    }

    const pageLabel = navItems.find(n => n.dataset.page === (matchedPage || targetId))?.getAttribute("title") ||
        navItems.find(n => n.dataset.page === (matchedPage || targetId))?.textContent?.trim() || targetId;
    const where = located && query ? `${pageLabel} · ${query}` : query && !matchedPage ? `搜索「${query}」` : pageLabel;
    return {action: "settings", message: `已打开设置：${where}`};
}

// ===== updateplugins：检查思源集市插件更新 =====
export interface PluginUpdateInfo {
    name: string;
    current: string;
    latest: string;
    repoURL?: string;
}

function packageList(data: any): any[] {
    if (Array.isArray(data)) return data;
    if (Array.isArray(data?.packages)) return data.packages;
    return [];
}

function compareVersions(a: string, b: string): number {
    const aa = String(a || "").replace(/^v/i, "").split(/[^\d]+/).filter(Boolean).map(Number);
    const bb = String(b || "").replace(/^v/i, "").split(/[^\d]+/).filter(Boolean).map(Number);
    const n = Math.max(aa.length, bb.length);
    for (let i = 0; i < n; i++) {
        const x = aa[i] || 0;
        const y = bb[i] || 0;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

function packageKey(pkg: any): string {
    const repo = String(pkg?.repoURL || "").trim().toLowerCase().replace(/\/+$/, "");
    if (repo) return repo;
    return `name:${String(pkg?.name || "").trim().toLowerCase()}`;
}

export function computePluginUpdates(installedData: any, bazaarData: any): PluginUpdateInfo[] {
    const catalog = packageList(bazaarData);
    const byKey = new Map<string, any>();
    for (const pkg of catalog) {
        const key = packageKey(pkg);
        if (key) byKey.set(key, pkg);
    }
    const updates: PluginUpdateInfo[] = [];
    const seen = new Set<string>();
    for (const pkg of packageList(installedData)) {
        const key = packageKey(pkg);
        const latestPkg = byKey.get(key) || catalog.find(p => p?.name && pkg?.name && p.name === pkg.name);
        const current = String(pkg?.version || latestPkg?.current || "").trim();
        const latest = String(latestPkg?.version || "").trim();
        const newer = latest && (latestPkg?.outdated === true || (current ? compareVersions(latest, current) > 0 : true));
        if (!newer || seen.has(key)) continue;
        seen.add(key);
        updates.push({
            name: String(pkg?.preferredName || pkg?.name || latestPkg?.name || key).trim(),
            current,
            latest,
            repoURL: String(pkg?.repoURL || latestPkg?.repoURL || ""),
        });
    }
    return updates;
}

async function runUpdatePluginsUri(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const frontend = isMobileFrontend() ? "mobile" : "desktop";
    const [installed, bazaar] = await Promise.all([
        postJSON("/api/bazaar/getInstalledPlugin", {frontend}),
        postJSON("/api/bazaar/getBazaarPlugin", {frontend}),
    ]);
    const updates = computePluginUpdates(installed, bazaar);
    if (updates.length) {
        if (params.openmode !== "silent") openObsidianCommunityDialog(plugin, "siyuan");
        const preview = updates.slice(0, 4).map(u => `${u.name} ${u.current || "?"}→${u.latest}`).join("、");
        return {
            action: "updateplugins",
            message: `发现 ${updates.length} 个插件可更新：${preview}${updates.length > 4 ? " 等" : ""}${params.openmode === "silent" ? "" : "（已打开思源插件市场）"}`,
        };
    }
    return {action: "updateplugins", message: `已检查 ${packageList(installed).length} 个已安装插件，均为最新版本`};
}

// ===== bookmark：打开浏览器书签面板里的同名书签 =====
async function loadBookmarkItems(plugin: any): Promise<any[]> {
    const fromStore = plugin?.bookmarksStore?.list?.();
    if (Array.isArray(fromStore) && fromStore.length) return fromStore;
    try {
        const raw = await plugin?.loadData?.("bookmarks.json");
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(parsed)) return parsed;
    } catch {
        /* ignore */
    }
    return Array.isArray(fromStore) ? fromStore : [];
}

async function runBookmarkUri(plugin: any, params: AdvancedUriParams): Promise<AdvancedUriResult> {
    const wanted = decodeMaybe(String(params.bookmark || "")).trim();
    if (!wanted) throw new Error("bookmark 不能为空");
    const items = await loadBookmarkItems(plugin);
    const lower = wanted.toLowerCase();
    const item = items.find(b => String(b?.title || "").trim().toLowerCase() === lower) ||
        items.find(b => String(b?.id || "") === wanted) ||
        items.find(b => String(b?.url || "").trim().toLowerCase() === lower);
    if (!item) throw new Error(`找不到书签「${wanted}」`);
    if (!item.url) throw new Error(`书签「${wanted}」没有可打开的 URL`);
    const silent = params.openmode === "silent";
    if (!silent) {
        try {
            if (typeof plugin?.openUrl === "function") plugin.openUrl(item.url);
            else window.open(item.url, "_blank", "noopener");
        } catch {
            window.open(item.url, "_blank", "noopener");
        }
    }
    return {action: "bookmark", message: `已打开书签「${item.title || wanted}」${silent ? "（静默）" : ""}: ${item.url}`};
}

/** 执行一个 URI。params 里的 __line 是内部字段，不来自 URI。 */
export async function runAdvancedUri(plugin: any, raw: string): Promise<AdvancedUriResult> {
    const params = parseAdvancedUri(raw);
    if (!params) throw new Error("不是 advanced-uri：需要 obsidian://advanced-uri?… 或 filepath=…&…");
    try {
        const settings = await loadAdvancedUriSettings(plugin);
        const result = await runAdvancedUriInner(plugin, params, settings);
        fireAdvancedUriHook(params, true, result);
        return result;
    } catch (e) {
        fireAdvancedUriHook(params, false, undefined, e);
        throw e;
    }
}

async function runAdvancedUriInner(plugin: any, params: AdvancedUriParams, settings: AdvancedUriSettings): Promise<AdvancedUriResult> {
    const unsupported = ["eval"];
    const hit = unsupported.find(k => params[k] !== undefined);
    if (hit) {
        throw new Error(`参数 ${hit} 已由上游 advanced-uri 因安全原因移除，思源侧同样不执行`);
    }
    if (String(params["await-sync"] || "").toLowerCase() === "true") {
        await awaitSiyuanSyncCompletion();
    }

    if (params["enable-plugin"] !== undefined || params["disable-plugin"] !== undefined) {
        return await runPluginToggleUri(plugin, params);
    }
    if (params.workspace !== undefined || params.saveworkspace === "true") {
        return await runWorkspaceUri(params);
    }
    if (params.settingid !== undefined) {
        return await runSettingUri(plugin, params);
    }
    if (params.updateplugins !== undefined) {
        return await runUpdatePluginsUri(plugin, params);
    }
    if (params.bookmark !== undefined) {
        return await runBookmarkUri(plugin, params);
    }

    const command = commandOf(plugin, params);
    if (command) {
        if (typeof command.callback !== "function") throw new Error(`命令不可执行: ${params.commandname || params.commandid}`);
        await command.callback();
        let suffix = "";
        if (params.confirm && params.confirm !== "false") {
            const clicked = await autoConfirmDialog(750);
            suffix = clicked ? "，已自动确认对话框" : "";
        }
        return {action: "command", message: `已执行命令: ${command.name || command.langKey || params.commandname || params.commandid}${suffix}`};
    }

    if (params.canvasnodes !== undefined || params.canvasviewport !== undefined) {
        return await runCanvasUri(plugin, params, settings);
    }

    // uid：参考 onUriCall —— 先按 frontmatter uid 查文件并覆盖 filepath；查不到时若有 filepath 则稍后写入 uid。
    const uidParam = String(params.uid || "").trim();
    let uidNeedsWrite = false;
    let resolvedPath = "";
    if (uidParam) {
        const found = await findFileByUid(uidParam, settings.idField);
        if (found) {
            resolvedPath = found;
            params.filepath = found;
        } else if (!params.filepath && !params.filename) {
            throw new Error(`找不到 uid=${uidParam} 的文件`);
        } else {
            uidNeedsWrite = true;
        }
    }

    if (params.frontmatterkey !== undefined) {
        return await runFrontmatterKey(plugin, params, settings);
    }
    if (params.daily === "true") {
        return await runDailyUri(plugin, params, settings);
    }

    let path = resolvedPath;
    if (path) {
        // 已由 uid 解析
    } else if (params.filepath) path = normalizeTargetPath(params.filepath);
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
        if (params.openmode !== "silent" && settings.openFileOnWrite) {
            if (line) params.__line = String(line);
            openPath(plugin, path, params, settings.openFileOnWriteInNewPane);
        }
        return {action: "replace", message: `已替换 ${path}`, path};
    }

    if (hasData) {
        if (!path) throw new Error("写入需要 filepath/filename");
        const exists = await pathExists(path);
        const mode = String(params.mode || "").toLowerCase();
        if (!mode && exists) {
            const existingText = await readTextFile(path);
            if (uidNeedsWrite) {
                const withUid = withFrontmatterUid(existingText, uidParam, settings.idField);
                if (withUid !== existingText) await writeTarget(path, withUid);
                rememberResolvedUid(uidParam, path);
            }
            const line = searchLineOf(existingText, params.search || "", !!params.searchregex);
            if (line) params.__line = String(line);
            if (params.openmode !== "silent" && settings.openFileOnWrite) openPath(plugin, path, params, settings.openFileOnWriteInNewPane);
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
            if (params.openmode !== "silent" && settings.openFileOnWrite) openPath(plugin, target, params, settings.openFileOnWriteInNewPane);
            return {action: "open", message: `未知 mode=${mode}，按打开处理: ${target}`, path: target};
        }
        if (uidNeedsWrite) next = withFrontmatterUid(next, uidParam, settings.idField);
        await writeTarget(target, next);
        if (uidNeedsWrite) rememberResolvedUid(uidParam, target);
        if (params.openmode !== "silent" && settings.openFileOnWrite) openPath(plugin, target, params, settings.openFileOnWriteInNewPane);
        return {action: "write", message: `已写入 ${target}${mode ? `（${mode}）` : ""}`, path: target};
    }

    if (params.search !== undefined || params.searchregex !== undefined) {
        if (!path) throw new Error("search 需要 filepath/filename");
        const content = await readTextFile(path);
        const line = searchLineOf(content, params.search || params.searchregex || "", !!params.searchregex);
        if (!line) throw new Error(`未找到: ${params.search || params.searchregex}`);
        params.__line = String(line);
        openPath(plugin, path, params, settings.openFileWithoutWriteInNewPane);
        return {action: "search", message: `已定位到 ${path}:${line}`, path};
    }

    if (path) {
        if (!(await pathExists(path))) throw new Error(`文件不存在: ${path}`);
        let content = await readTextFile(path);
        if (uidNeedsWrite) {
            const withUid = withFrontmatterUid(content, uidParam, settings.idField);
            if (withUid !== content) {
                await writeTarget(path, withUid);
                content = withUid;
            }
            rememberResolvedUid(uidParam, path);
        }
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
        openPath(plugin, path, params, settings.openFileWithoutWriteInNewPane);
        return {action: "open", message: `已打开 ${path}`, path};
    }

    throw new Error("URI 没有可执行动作（需要 filepath/filename/data/search/commandname 等）");
}

export function buildAdvancedUri(path: string, extra?: Record<string, string>): string {
    const params = new URLSearchParams({vault: "siyuan", filepath: path, ...(extra || {})});
    return `obsidian://advanced-uri?${params.toString()}`;
}

// ===== 链接生成 / 设置 / 复制命令（对齐 Obsidian advanced-uri 设置与命令） =====
function workspaceDirOf(): string {
    return String((window as any)?.siyuan?.config?.system?.workspaceDir || "").replace(/[\\/]+$/, "");
}

function advancedUriVaultName(): string {
    const dir = workspaceDirOf();
    return (dir ? basename(dir.replace(/\\/g, "/")) : "") || "siyuan";
}

function advancedUriVaultId(): string {
    const sys = (window as any)?.siyuan?.config?.system || {};
    const appId = (window as any)?.siyuan?.ws?.app?.appId || "";
    return String(sys.id || appId || workspaceDirOf() || "siyuan");
}

function visiblePluginFilePath(): string {
    const md = activePath();
    if (md) return md;
    const activeEl = (document.activeElement as HTMLElement | null)?.closest?.("[data-syfe-path]") as HTMLElement | null;
    if (activeEl?.dataset?.syfePath) return activeEl.dataset.syfePath;
    const els = Array.from(document.querySelectorAll<HTMLElement>("[data-syfe-path]"))
        .filter(el => el.isConnected && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && el.dataset.syfePath);
    return els.length ? String(els[els.length - 1].dataset.syfePath || "") : "";
}

export async function readAdvancedFileMeta(plugin: any, path: string): Promise<{text: string; root: Record<string, unknown>} | null> {
    if (!path) return null;
    let text = "";
    try {
        const visible = getVisibleMarkdownContent(plugin);
        if (visible && visible.path === path) text = visible.text;
    } catch {
        // 忽略页签读取失败，按磁盘内容处理
    }
    if (!text) {
        try {
            text = await readTextFile(path);
        } catch {
            return null;
        }
    }
    let root: Record<string, unknown> = {};
    try {
        const split = splitFrontmatter(text);
        if (split?.raw) {
            const parsed = parseYamlSubset(split.raw);
            if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
                root = parsed.value as Record<string, unknown>;
            }
        }
    } catch {
        // frontmatter 无法解析时不影响链接生成
    }
    return {text, root};
}

function frontmatterAliasOf(root: Record<string, unknown>): string {
    const raw = root.aliases ?? root.alias;
    if (typeof raw === "string") return raw.trim();
    if (Array.isArray(raw)) {
        const first = raw.find(item => typeof item === "string" || typeof item === "number");
        return first !== undefined ? String(first).trim() : "";
    }
    return "";
}

function advancedUriParamOrder(keys: string[]): string[] {
    const first = ["filepath", "filename", "uid", "daily"];
    const last = ["data", "eval"];
    const rank = (key: string): number => {
        if (first.includes(key)) return 0;
        if (last.includes(key)) return 2;
        return 1;
    };
    return keys.slice().sort((a, b) => rank(a) - rank(b));
}

export async function generateAdvancedUri(
    plugin: any,
    params: Record<string, string | undefined>,
    opts: {settings?: AdvancedUriSettings} = {},
): Promise<string> {
    const settings = opts.settings || await loadAdvancedUriSettings(plugin);
    const p: Record<string, string | undefined> = {...(params || {})};
    delete p.vault;
    if (p.filepath !== undefined) p.filepath = normalizeTargetPath(p.filepath);
    const filePath = p.filepath || "";
    if (settings.useUID && filePath && /\.md$/i.test(filePath)) {
        const meta = await readAdvancedFileMeta(plugin, filePath);
        let uid = meta ? readUidField(meta.root, settings.idField)[0] || "" : "";
        if (!uid && meta) {
            uid = typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const next = withFrontmatterUid(meta.text, uid, settings.idField);
            if (next !== meta.text) await writeTarget(filePath, next);
        }
        if (uid) {
            p.uid = uid;
            rememberResolvedUid(uid, filePath);
            if (!settings.addFilepathWhenUsingUID) delete p.filepath;
        }
    }
    let suffix = "";
    if (settings.includeVaultName) {
        const vaultValue = settings.vaultParam === "id" ? advancedUriVaultId() : advancedUriVaultName();
        suffix += "?vault=" + encodeURIComponent(vaultValue);
    }
    const keys = advancedUriParamOrder(Object.keys(p).filter(key => p[key] !== undefined));
    for (const key of keys) {
        const value = p[key];
        if (value === undefined) continue;
        suffix += suffix ? "&" : "?";
        suffix += `${key}=${encodeURIComponent(String(value))}`;
    }
    if (suffix.endsWith("%20")) suffix += "&";
    return "obsidian://adv-uri" + suffix;
}

export function expandAdvancedUriLinkFormat(
    format: string,
    uri: string,
    filePath: string,
    meta: {root: Record<string, unknown>} | null,
    params: Record<string, string | undefined>,
    settings: AdvancedUriSettings,
): string {
    const root = meta?.root || {};
    const normalizedPath = filePath ? normalizeTargetPath(filePath) : "";
    const name = normalizedPath ? basename(normalizedPath).replace(/\.[^.]+$/, "") : "";
    const folder = normalizedPath ? dirname(normalizedPath) : "";
    let uid = String(params.uid || "");
    if (!uid && root) uid = readUidField(root, settings.idField)[0] || "";
    const alias = meta ? frontmatterAliasOf(root) : "";
    return String(format || "")
        .replace(/\{\{uri\}\}/g, uri)
        .replace(/\{\{path\}\}/g, normalizedPath)
        .replace(/\{\{folder\}\}/g, folder)
        .replace(/\{\{name\}\}/g, name)
        .replace(/\{\{vaultName\}\}/g, advancedUriVaultName())
        .replace(/\{\{vaultId\}\}/g, advancedUriVaultId())
        .replace(/\{\{uid\}\}/g, uid || name)
        .replace(/\{\{alias\}\}/g, alias || name);
}

async function writeClipboardText(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    try {
        const ok = document.execCommand("copy");
        if (!ok) throw new Error("execCommand copy failed");
    } finally {
        ta.remove();
    }
}

function chooseLinkFormat(plugin: any, formats: AdvancedUriLinkFormat[]): Promise<AdvancedUriLinkFormat | null> {
    return new Promise(resolve => {
        let done = false;
        const finish = (value: AdvancedUriLinkFormat | null) => {
            if (done) return;
            done = true;
            resolve(value);
        };
        const dialog = new Dialog({
            title: "选择链接格式",
            width: "460px",
            content: `<div class="b3-dialog__content syfe-advuri__formats">
                <div class="syfe-advuri__hint">选择要使用的链接格式模板：</div>
                <div class="fn__flex-column" style="gap:8px">
                    ${formats.map((f, i) => `<button class="b3-button b3-button--outline" data-format-index="${i}">${escapeHtml(f.name)}<span style="opacity:.7;margin-left:8px">${escapeHtml(f.format)}</span></button>`).join("")}
                </div>
                <div class="fn__flex" style="justify-content:flex-end;margin-top:10px">
                    <button class="b3-button b3-button--cancel" data-format-cancel="true">取消</button>
                </div>
            </div>`,
        });
        const rawDestroy = dialog.destroy.bind(dialog);
        dialog.destroy = () => {
            rawDestroy();
            finish(null);
        };
        dialog.element.addEventListener("click", (ev) => {
            const target = ev.target as HTMLElement;
            const idx = target.closest<HTMLElement>("[data-format-index]")?.dataset.formatIndex;
            if (idx !== undefined) {
                const picked = formats[Number(idx)] || null;
                finish(picked);
                dialog.destroy();
                return;
            }
            if (target.closest("[data-format-cancel]")) {
                dialog.destroy();
            }
        });
    });
}

export interface CopyAdvancedUriOptions {
    formatIndex?: number;
    silent?: boolean;
}

export async function copyAdvancedUri(
    plugin: any,
    params: Record<string, string | undefined>,
    withFormat = false,
    opts: CopyAdvancedUriOptions = {},
): Promise<string | null> {
    const settings = await loadAdvancedUriSettings(plugin);
    const uri = await generateAdvancedUri(plugin, params, {settings});
    let output = uri;
    if (withFormat) {
        if (!settings.linkFormats.length) {
            showMessage("设置中未定义链接格式", 3500, "error");
            return null;
        }
        let format: AdvancedUriLinkFormat | null;
        if (typeof opts.formatIndex === "number") {
            format = settings.linkFormats[opts.formatIndex] || null;
        } else if (settings.linkFormats.length === 1) {
            format = settings.linkFormats[0];
        } else {
            format = await chooseLinkFormat(plugin, settings.linkFormats);
            if (!format) {
                showMessage("未选择链接格式", 2400, "info");
                return null;
            }
        }
        if (!format) {
            showMessage("未找到指定的链接格式", 3000, "error");
            return null;
        }
        const filePath = params.filepath ? normalizeTargetPath(params.filepath) : "";
        const meta = filePath ? await readAdvancedFileMeta(plugin, filePath) : null;
        output = expandAdvancedUriLinkFormat(format.format, uri, filePath, meta, params, settings);
    }
    await writeClipboardText(output);
    if (!opts.silent) {
        showMessage(withFormat ? `已复制高级 URI 格式化链接：${output}` : "已复制高级 URI", 2600, "info");
    }
    return output;
}

export async function copyAdvancedUriForFile(
    plugin: any,
    filePath: string,
    withFormat = false,
    extra: Record<string, string | undefined> = {},
    opts: CopyAdvancedUriOptions = {},
): Promise<string | null> {
    return copyAdvancedUri(plugin, {filepath: filePath, ...(extra || {})}, withFormat, opts);
}

function findBlockIdNearCursor(lines: string[], cursorLine: number): string {
    const re = /(?:^|\s)\^([A-Za-z0-9-]+)\s*$/;
    if (cursorLine < 0 || cursorLine >= lines.length) return "";
    const direct = re.exec(lines[cursorLine] || "");
    if (direct) return direct[1];
    for (let i = cursorLine; i >= 0 && i >= cursorLine - 20; i--) {
        const line = lines[i];
        if (!line.trim() && i !== cursorLine) break;
        const m = re.exec(line);
        if (m) return m[1];
    }
    for (let i = cursorLine + 1; i < lines.length && i <= cursorLine + 20; i++) {
        const line = lines[i];
        if (!line.trim()) break;
        const m = re.exec(line);
        if (m) return m[1];
    }
    return "";
}

function activeMarkdownUriParams(plugin: any, path: string): AdvancedUriParams {
    const params: AdvancedUriParams = {filepath: path};
    const visible = getVisibleMarkdownContent(plugin);
    if (!visible || visible.path !== path) return params;
    const cursor = getVisibleMarkdownCursorLine(plugin);
    if (cursor === null || cursor < 0) return params;
    const lines = visible.text.split(/\r?\n/);
    for (let i = Math.min(cursor, lines.length - 1); i >= 0; i--) {
        const h = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i] || "");
        if (h) {
            params.heading = h[2].trim();
            return params;
        }
    }
    const blockId = findBlockIdNearCursor(lines, cursor);
    if (blockId) params.block = blockId;
    return params;
}

export async function getCanvasUriContext(plugin?: any): Promise<{path: string; selectedNodes: string[]; viewport?: {x: string; y: string; zoom: string}} | null> {
    const els = Array.from(document.querySelectorAll<HTMLElement>(".syfe-canvas-tab[data-syfe-path]"))
        .filter(el => el.isConnected && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
    const path = els.length ? String(els[els.length - 1].dataset.syfePath || "") : "";
    if (!path) return null;
    const detail: any = {path, requestId: String(Date.now())};
    window.dispatchEvent(new CustomEvent("syfe:canvas-uri-context", {detail}));
    if (!detail.ready) return {path, selectedNodes: [], viewport: detail.viewport};
    return {
        path,
        selectedNodes: Array.isArray(detail.selectedNodes) ? detail.selectedNodes.map((x: any) => String(x)) : [],
        viewport: detail.viewport,
    };
}

function pickFileThen(plugin: any, title: string, onPick: (path: string) => void): void {
    openFilePicker({
        rootPath: "/data",
        title,
        allowDir: false,
        onPick: (path, isDir) => {
            if (!isDir) onPick(path);
        },
    });
}

function openAdvancedUriEnterDataDialog(plugin: any, withFormat: boolean, filePath: string, daily = false): void {
    const dialog = new Dialog({
        title: "配置高级 URI",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-advuri__builder">
            <div class="b3-form__label" style="display:block;margin-bottom:4px;">写入内容（留空 = 只打开${daily ? "今日日记" : "文件"}）</div>
            <textarea class="b3-text-field fn__block" id="syfe-advuri-builder-data" rows="4" placeholder="写入文本"></textarea>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">写入模式</div>
            <div class="syfe-advuri__modes">
                <label><input type="radio" name="syfe-advuri-builder-mode" value="" checked> 默认</label>
                <label><input type="radio" name="syfe-advuri-builder-mode" value="overwrite"> 覆盖</label>
                <label><input type="radio" name="syfe-advuri-builder-mode" value="append"> 追加</label>
                <label><input type="radio" name="syfe-advuri-builder-mode" value="prepend"> 前置</label>
            </div>
            <div class="syfe-advuri__hint">${daily ? "生成今日日记的高级 URI；filepath 会被替换为 daily=true。" : escapeHtml(filePath)}</div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-advuri-builder-cancel">取消</button>
            <button class="b3-button b3-button--text" id="syfe-advuri-builder-copy">${withFormat ? "复制格式化 URI" : "复制 URI"}</button>
        </div>`,
    });
    const dataEl = dialog.element.querySelector("#syfe-advuri-builder-data") as HTMLTextAreaElement;
    const modeEls = Array.from(dialog.element.querySelectorAll<HTMLInputElement>('input[name="syfe-advuri-builder-mode"]'));
    dialog.element.querySelector("#syfe-advuri-builder-cancel")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("#syfe-advuri-builder-copy")?.addEventListener("click", () => {
        const data = dataEl.value;
        const mode = modeEls.find(el => el.checked)?.value || "";
        if (mode === "overwrite" && !data.length) {
            showMessage("覆盖模式需要输入写入内容", 2600, "error");
            return;
        }
        const params: Record<string, string | undefined> = daily
            ? {daily: "true"}
            : {filepath: filePath};
        if (data.length) params.data = data;
        if (mode) params.mode = mode;
        void copyAdvancedUri(plugin, params, withFormat).then(res => {
            if (res !== null) dialog.destroy();
        });
    });
    setTimeout(() => dataEl.focus(), 50);
}

function openAdvancedUriSearchReplaceDialog(plugin: any, filePath: string): void {
    const dialog = new Dialog({
        title: "配置搜索替换 URI",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-advuri__builder">
            <div class="b3-form__label" style="display:block;margin-bottom:4px;">搜索内容</div>
            <textarea class="b3-text-field fn__block" id="syfe-advuri-sr-search" rows="3" placeholder="要查找的文本或正则"></textarea>
            <div class="syfe-advuri__modes" style="margin:8px 0">
                <label><input type="radio" name="syfe-advuri-sr-mode" value="text" checked> 普通文本</label>
                <label><input type="radio" name="syfe-advuri-sr-mode" value="regex"> 正则表达式</label>
            </div>
            <div class="b3-form__label" style="display:block;margin:10px 0 4px;">替换为（留空 = 删除匹配）</div>
            <textarea class="b3-text-field fn__block" id="syfe-advuri-sr-replace" rows="4"></textarea>
            <div class="syfe-advuri__hint">${escapeHtml(filePath)}</div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-advuri-sr-cancel">取消</button>
            <button class="b3-button b3-button--text" id="syfe-advuri-sr-copy">复制 URI</button>
        </div>`,
    });
    const searchEl = dialog.element.querySelector("#syfe-advuri-sr-search") as HTMLTextAreaElement;
    const replaceEl = dialog.element.querySelector("#syfe-advuri-sr-replace") as HTMLTextAreaElement;
    const modeEls = Array.from(dialog.element.querySelectorAll<HTMLInputElement>('input[name="syfe-advuri-sr-mode"]'));
    dialog.element.querySelector("#syfe-advuri-sr-cancel")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("#syfe-advuri-sr-copy")?.addEventListener("click", () => {
        const search = searchEl.value;
        if (!search.length) {
            showMessage("请输入搜索内容", 2400, "error");
            return;
        }
        const mode = modeEls.find(el => el.checked)?.value || "text";
        if (mode === "regex") {
            try {
                const m = search.match(/(\/?)(.+)\1([a-z]*)/i);
                if (!m) throw new Error("invalid");
                new RegExp(m[2], m[3]);
            } catch {
                showMessage("正则表达式无效", 2600, "error");
                return;
            }
        }
        const params: Record<string, string | undefined> = {
            filepath: filePath,
            replace: replaceEl.value,
        };
        if (mode === "regex") params.searchregex = search;
        else params.search = search;
        void copyAdvancedUri(plugin, params, false).then(res => {
            if (res !== null) dialog.destroy();
        });
    });
    setTimeout(() => searchEl.focus(), 50);
}

function openAdvancedUriCommandPicker(plugin: any, filePath: string): void {
    const commands: Array<{id: string; name: string}> = (Array.isArray(plugin?.commands) ? plugin.commands : [])
        .map((c: any) => ({
            id: String(c?.langKey || c?.name || c?.id || ""),
            name: String(c?.name || c?.langKey || c?.id || ""),
        }))
        .filter((c: any) => !!c.id);
    const dialog = new Dialog({
        title: "选择命令",
        width: "620px",
        height: "70%",
        content: `<div class="b3-dialog__content syfe-advuri__cmdlist">
            <input class="b3-text-field fn__block" id="syfe-advuri-cmd-filter" placeholder="搜索命令…" />
            <div class="syfe-advuri__cmditems" id="syfe-advuri-cmd-items" style="max-height:52vh;overflow:auto;margin-top:8px"></div>
        </div>`,
    });
    const filterEl = dialog.element.querySelector("#syfe-advuri-cmd-filter") as HTMLInputElement;
    const itemsEl = dialog.element.querySelector("#syfe-advuri-cmd-items") as HTMLElement;
    const paint = () => {
        const kw = filterEl.value.trim().toLowerCase();
        const list = commands.filter(c => !kw || c.name.toLowerCase().includes(kw) || c.id.toLowerCase().includes(kw)).slice(0, 120);
        itemsEl.innerHTML = list.length
            ? list.map((c, i) => `<button class="b3-button b3-button--outline fn__block" style="justify-content:flex-start;margin-bottom:4px" data-cmd-idx="${commands.indexOf(c)}">${escapeHtml(c.name)}<span style="opacity:.55;margin-left:8px">${escapeHtml(c.id)}</span></button>`).join("")
            : `<div class="syfe-advuri__hint">没有匹配命令</div>`;
    };
    itemsEl.addEventListener("click", (ev) => {
        const idx = (ev.target as HTMLElement).closest<HTMLElement>("[data-cmd-idx]")?.dataset.cmdIdx;
        if (idx === undefined) return;
        const picked = commands[Number(idx)];
        if (!picked) return;
        void copyAdvancedUri(plugin, {filepath: filePath, commandid: picked.id}, false).then(res => {
            if (res !== null) dialog.destroy();
        });
    });
    filterEl.addEventListener("input", paint);
    paint();
    setTimeout(() => filterEl.focus(), 50);
}

function openAdvancedUriWorkspacePicker(plugin: any): void {
    const raw = readSiyuanStorage<any>("local-layouts", []);
    const layouts = Array.isArray(raw) ? raw : [];
    const names = layouts.map((x: any) => String(x?.name || "").trim()).filter(Boolean);
    if (!names.length) {
        showMessage("还没有命名工作区布局，请先用 workspace 参数保存布局", 3500, "info");
        return;
    }
    const dialog = new Dialog({
        title: "选择工作区布局",
        width: "460px",
        content: `<div class="b3-dialog__content syfe-advuri__workspaces">
            ${names.map((name: string) => `<button class="b3-button b3-button--outline fn__block" style="justify-content:flex-start;margin-bottom:6px" data-workspace-name="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join("")}
        </div>`,
    });
    dialog.element.addEventListener("click", (ev) => {
        const name = (ev.target as HTMLElement).closest<HTMLElement>("[data-workspace-name]")?.dataset.workspaceName;
        if (!name) return;
        void copyAdvancedUri(plugin, {workspace: name}, false).then(res => {
            if (res !== null) dialog.destroy();
        });
    });
}

/** 命令面板 / 文件上下文菜单入口。commandId 对应参考 advanced-uri 的命令 id。 */
export async function runAdvancedUriCopyCommand(plugin: any, commandId: string): Promise<string | null> {
    switch (commandId) {
        case "copy-uri-current-file": {
            const path = visiblePluginFilePath();
            if (!path) {
                showMessage("当前没有打开插件文件", 3000, "error");
                return null;
            }
            return copyAdvancedUri(plugin, activeMarkdownUriParams(plugin, path), false);
        }
        case "copy-uri-current-file-simple": {
            const path = visiblePluginFilePath();
            if (!path) {
                showMessage("当前没有打开插件文件", 3000, "error");
                return null;
            }
            return copyAdvancedUri(plugin, activeMarkdownUriParams(plugin, path), false);
        }
        case "copy-uri-current-file-with-format": {
            const path = visiblePluginFilePath();
            if (!path) {
                showMessage("当前没有打开插件文件", 3000, "error");
                return null;
            }
            return copyAdvancedUri(plugin, activeMarkdownUriParams(plugin, path), true);
        }
        case "copy-uri-current-file-simple-with-format": {
            const path = visiblePluginFilePath();
            if (!path) {
                showMessage("当前没有打开插件文件", 3000, "error");
                return null;
            }
            return copyAdvancedUri(plugin, activeMarkdownUriParams(plugin, path), true);
        }
        case "copy-uri-daily":
            openAdvancedUriEnterDataDialog(plugin, false, "", true);
            return null;
        case "copy-uri-search-and-replace":
            pickFileThen(plugin, "选择搜索替换要作用的文件", path => openAdvancedUriSearchReplaceDialog(plugin, path));
            return null;
        case "copy-uri-command":
            pickFileThen(plugin, "选择执行命令前打开的文件", path => openAdvancedUriCommandPicker(plugin, path));
            return null;
        case "copy-uri-block":
        case "copy-uri-block-with-format": {
            const visible = getVisibleMarkdownContent(plugin);
            if (!visible?.path) {
                showMessage("当前没有可见的 Markdown 页签", 3000, "error");
                return null;
            }
            const cursor = getVisibleMarkdownCursorLine(plugin);
            const blockId = cursor !== null && cursor >= 0 ? findBlockIdNearCursor(visible.text.split(/\r?\n/), cursor) : "";
            if (!blockId) {
                showMessage("当前光标不在带 ^blockId 的块中", 3400, "info");
                return null;
            }
            return copyAdvancedUri(plugin, {filepath: visible.path, block: blockId}, commandId === "copy-uri-block-with-format");
        }
        case "copy-uri-workspace":
            openAdvancedUriWorkspacePicker(plugin);
            return null;
        case "copy-uri-canvas-node": {
            const ctx = await getCanvasUriContext(plugin);
            if (!ctx) {
                showMessage("当前没有可见的 Canvas 页签", 3000, "error");
                return null;
            }
            if (!ctx.selectedNodes.length) {
                showMessage("当前画布没有选中节点", 3000, "info");
                return null;
            }
            return copyAdvancedUri(plugin, {filepath: ctx.path, canvasnodes: ctx.selectedNodes.join(",")}, false);
        }
        case "copy-uri-canvas-viewport": {
            const ctx = await getCanvasUriContext(plugin);
            if (!ctx || !ctx.viewport) {
                showMessage("当前没有可见的 Canvas 页签", 3000, "error");
                return null;
            }
            const viewport = `${Number(ctx.viewport.x).toFixed(0)},${Number(ctx.viewport.y).toFixed(0)},${Number(ctx.viewport.zoom).toFixed(3)}`;
            return copyAdvancedUri(plugin, {filepath: ctx.path, canvasviewport: viewport}, false);
        }
        default:
            return null;
    }
}

export function advancedUriSettingsToText(settings: AdvancedUriSettings): string {
    return settings.linkFormats.map(f => `${f.name} = ${f.format}`).join("\n");
}

export function parseAdvancedUriLinkFormatsText(text: string): AdvancedUriLinkFormat[] {
    const out: AdvancedUriLinkFormat[] = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const idx = line.indexOf("=");
        if (idx <= 0) continue;
        const name = line.slice(0, idx).trim();
        const format = line.slice(idx + 1).trim();
        if (name && format) out.push({name, format});
    }
    return out;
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
            params["enable-plugin"] !== undefined || params["disable-plugin"] !== undefined ||
            (params.frontmatterkey !== undefined && params.data !== undefined && params.data !== "") ||
            (params.daily === "true" && params.data !== undefined && params.data !== "") ||
            params.saveworkspace === "true" ||
            (params.workspace !== undefined && params.clipboard !== "true")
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
        width: "760px",
        height: "720px",
        content: `<div class="b3-dialog__content syfe-advuri">
            <div class="syfe-advuri__hint">
                支持 <code>obsidian://advanced-uri?…</code> 与 <code>obsidian://adv-uri?…</code>，也可直接粘贴
                <code>filepath=…&amp;mode=append&amp;data=…</code>。路径相对思源 /data；
                动作：打开、写入（append/prepend/overwrite/new）、按 heading/block/line 插入、
                搜索替换、exists、reveal、执行插件命令、daily=true 按日记配置定位/创建今日日记、
                frontmatterkey 读写 YAML 字段（支持 [key1,key2,0] 嵌套路径）、
                uid 按 frontmatter uid 查找文件或写入 uid、canvasnodes 选中节点并缩放、
                canvasviewport 设置画布平移/缩放（x,y,zoom，- 表示不改，--N/++N 相对调整）、
                workspace/saveworkspace 保存或切换思源原生命名布局（openmode=silent 可只写不刷新）、
                settingid/settingsection 打开插件设置并定位设置项、updateplugins 检查思源集市更新、
                bookmark 打开书签、x-success/x-error 回调；enable-plugin/disable-plugin 启停已安装插件、
                column/offset/viewmode 控制行内列、字符偏移与打开视图模式、
                confirm 在命令后自动确认对话框、await-sync 等待思源同步空闲。写操作会立即落盘。
            </div>
            <textarea class="b3-text-field syfe-advuri__input" id="syfe-advuri-input" spellcheck="false" placeholder="${escapeHtml(sample)}"></textarea>
            <div class="fn__flex syfe-advuri__actions">
                <button class="b3-button b3-button--text" id="syfe-advuri-run">执行</button>
                <button class="b3-button b3-button--outline" id="syfe-advuri-copy">复制当前文件 URI</button>
                <button class="b3-button b3-button--outline" id="syfe-advuri-copy-daily">复制今日日记 URI</button>
                <button class="b3-button b3-button--cancel" id="syfe-advuri-example">填入示例</button>
            </div>
            <pre class="syfe-advuri__result" id="syfe-advuri-result"></pre>
            <details class="syfe-advuri__settings" id="syfe-advuri-settings">
                <summary>高级 URI 设置</summary>
                <div class="syfe-advuri__settings-grid" style="display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;margin-top:8px">
                    <label><input type="checkbox" data-adv-setting="openFileOnWrite" /> 写入后自动打开文件</label>
                    <label><input type="checkbox" data-adv-setting="openFileOnWriteInNewPane" /> 写入后在新页签打开</label>
                    <label><input type="checkbox" data-adv-setting="openDailyInNewPane" /> 打开今日日记时新建页签</label>
                    <label><input type="checkbox" data-adv-setting="openFileWithoutWriteInNewPane" /> 只打开文件时新建页签</label>
                    <label><input type="checkbox" data-adv-setting="useUID" /> 生成 URI 时使用 UID 代替路径</label>
                    <label><input type="checkbox" data-adv-setting="addFilepathWhenUsingUID" /> 使用 UID 时同时保留 filepath</label>
                    <label><input type="checkbox" data-adv-setting="includeVaultName" /> URI 包含工作区参数（vault）</label>
                    <label>UID frontmatter 字段名 <input class="b3-text-field" style="width:110px" data-adv-setting="idField" placeholder="id" /></label>
                    <label>vault 参数取值
                        <select class="b3-select" data-adv-setting="vaultParam">
                            <option value="name">工作区名称</option>
                            <option value="id">工作区 ID</option>
                        </select>
                    </label>
                </div>
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">链接格式模板（每行一个：名称 = 模板；可用 {{uri}} {{path}} {{folder}} {{name}} {{vaultName}} {{vaultId}} {{uid}} {{alias}}）</div>
                <textarea class="b3-text-field fn__block" id="syfe-advuri-linkformats" rows="3" placeholder="Markdown = [{{name}}]({{uri}})"></textarea>
                <div class="syfe-advuri__hint" id="syfe-advuri-settings-status">修改后自动保存到 advanced-uri.json</div>
            </details>
            <div class="syfe-advuri__hint">
                上游 advanced-uri 已移除的 eval 参数不会执行；插件启停走思源插件接口（不能停用当前插件自身），
                await-sync 对接思源内置同步状态（未启用同步时直接继续）。命令面板另有复制文件/块/搜索替换/命令/工作区/画布节点/视口 URI 等命令。
            </div>
        </div>`,
    });
    const input = dialog.element.querySelector("#syfe-advuri-input") as HTMLTextAreaElement;
    const result = dialog.element.querySelector("#syfe-advuri-result") as HTMLElement;
    input.value = initial || "";
    setTimeout(() => input.focus(), 50);

    const formatTextarea = dialog.element.querySelector("#syfe-advuri-linkformats") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-advuri-settings-status") as HTMLElement;
    const checkboxSetting = (name: keyof AdvancedUriSettings): HTMLInputElement =>
        dialog.element.querySelector(`[data-adv-setting="${name}"]`) as HTMLInputElement;
    const idFieldInput = dialog.element.querySelector('[data-adv-setting="idField"]') as HTMLInputElement;
    const vaultParamSelect = dialog.element.querySelector('[data-adv-setting="vaultParam"]') as HTMLSelectElement;
    let settingsReady = false;
    let saveTimer: number | undefined;
    const runSave = () => {
        saveTimer = undefined;
        const next: Partial<AdvancedUriSettings> = {
            openFileOnWrite: checkboxSetting("openFileOnWrite").checked,
            openFileOnWriteInNewPane: checkboxSetting("openFileOnWriteInNewPane").checked,
            openDailyInNewPane: checkboxSetting("openDailyInNewPane").checked,
            openFileWithoutWriteInNewPane: checkboxSetting("openFileWithoutWriteInNewPane").checked,
            useUID: checkboxSetting("useUID").checked,
            addFilepathWhenUsingUID: checkboxSetting("addFilepathWhenUsingUID").checked,
            includeVaultName: checkboxSetting("includeVaultName").checked,
            idField: idFieldInput.value.trim() || DEFAULT_ADVANCED_URI_SETTINGS.idField,
            vaultParam: vaultParamSelect.value === "id" ? "id" : "name",
            linkFormats: parseAdvancedUriLinkFormatsText(formatTextarea.value),
        };
        void saveAdvancedUriSettings(plugin, next).then(() => {
            statusEl.textContent = `已保存 · ${new Date().toLocaleTimeString()}`;
        }).catch((e: any) => {
            statusEl.textContent = `保存失败：${e?.message || e}`;
        });
    };
    const persistSettings = () => {
        if (!settingsReady) return;
        if (saveTimer) window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(runSave, 160);
    };
    const bindChange = (el: Element | null, ev = "change") => {
        el?.addEventListener(ev, persistSettings);
    };
    bindChange(checkboxSetting("openFileOnWrite"));
    bindChange(checkboxSetting("openFileOnWriteInNewPane"));
    bindChange(checkboxSetting("openDailyInNewPane"));
    bindChange(checkboxSetting("openFileWithoutWriteInNewPane"));
    bindChange(checkboxSetting("useUID"));
    bindChange(checkboxSetting("addFilepathWhenUsingUID"));
    bindChange(checkboxSetting("includeVaultName"));
    bindChange(idFieldInput, "input");
    bindChange(vaultParamSelect);
    bindChange(formatTextarea, "input");
    void loadAdvancedUriSettings(plugin).then(loaded => {
        checkboxSetting("openFileOnWrite").checked = loaded.openFileOnWrite;
        checkboxSetting("openFileOnWriteInNewPane").checked = loaded.openFileOnWriteInNewPane;
        checkboxSetting("openDailyInNewPane").checked = loaded.openDailyInNewPane;
        checkboxSetting("openFileWithoutWriteInNewPane").checked = loaded.openFileWithoutWriteInNewPane;
        checkboxSetting("useUID").checked = loaded.useUID;
        checkboxSetting("addFilepathWhenUsingUID").checked = loaded.addFilepathWhenUsingUID;
        checkboxSetting("includeVaultName").checked = loaded.includeVaultName;
        idFieldInput.value = loaded.idField;
        vaultParamSelect.value = loaded.vaultParam;
        formatTextarea.value = advancedUriSettingsToText(loaded);
        settingsReady = true;
        statusEl.textContent = "修改后自动保存到 advanced-uri.json";
    });
    const oldDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (saveTimer) {
            window.clearTimeout(saveTimer);
            saveTimer = undefined;
            runSave();
        }
        oldDestroy();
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
        const path = visiblePluginFilePath() || current;
        if (!path) {
            showMessage("当前没有打开插件文件", 3000, "error");
            return;
        }
        void copyAdvancedUri(plugin, activeMarkdownUriParams(plugin, path), false);
    });
    dialog.element.querySelector("#syfe-advuri-copy-daily")?.addEventListener("click", () => {
        void copyAdvancedUri(plugin, {daily: "true"}, false);
    });
}
