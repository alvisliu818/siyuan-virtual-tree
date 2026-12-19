// 统一搜索（Obsidian unified-search 的思源融合版）。
// 同一个输入框并行查：本地文件（全部类型的名称/路径 + 可读文本/标签 + 权重规则）、
// Everything 文件名、AnyTXT 全文；单源失败不影响其他结果。支持 file:/path:/ext:/tag:/content:
// 轻量语法、搜索历史与固定查询。
import {Dialog, showMessage} from "siyuan";
import {basename, extname, normalizePath} from "../utils/path";
import {listAllFiles} from "../utils/file-search";
import {isPotentialTextFile} from "../utils/file-text";
import {extractReadableText} from "../utils/file-text-read";
import {
    emptyUnifiedIndex,
    isIndexEntryFresh,
    loadUnifiedSearchIndex,
    MAX_CACHED_TEXT_PER_FILE,
    saveUnifiedSearchIndex,
    type IndexedFileEntry,
    type UnifiedSearchIndexData,
} from "../utils/unified-index";
import {getResolved} from "../settings/user-settings";
import {daemonRpc, isDaemonReachable} from "../utils/daemon-client";
import {daemonScanRoots} from "../utils/daemon-scan-roots";
import {getIndexFilterText} from "../utils/config";
import {parseWeightRules, weightForPath} from "../utils/weight-rules";
import {parseStoredData} from "../utils/stored-data";
import {searchEverything, searchAnyTxt} from "../api/search-service";
import {openMarkdownTab} from "../tabs/markdown-tab";
import {openFileTab} from "../tabs/editor-tab";
import {openPdfTab} from "../tabs/pdf-tab";
import {openImageTab} from "../tabs/image-tab";
import {copyText} from "./file-tree";

const STORAGE_KEY = "unified-search.json";

/** 外部存储根目录（settings.json 的 storage.externalRoot 优先；留空走默认 SiYuan 目录） */
function configuredExternalRoot(plugin: any): string {
    try {
        const v = getResolved("storage.externalRoot");
        if (v !== undefined) return String(v || "").trim();
    } catch { /* settings 未初始化时回退 config */ }
    return String(plugin?.config?.externalStorageRoot || "").trim();
}

interface UnifiedHit {
    path: string;
    name: string;
    source: "本地" | "Everything" | "AnyTXT";
    score: number;
    snippet: string;
    /** 文件最后修改时间（毫秒；来自 SQLite 索引或目录列表，用于最近修改加权） */
    mtimeMs?: number;
}

export interface ParsedQuery {
    /** 兼容旧调用：正向关键词拼接（片段高亮与外部搜索用） */
    text: string;
    /** 正向普通词（AND）与带引号的精确短语 */
    textTerms: string[];
    phrases: string[];
    file: string[];
    path: string[];
    ext: string[];
    tag: string[];
    content: string[];
    backlink: string[];
    /** 排除项：负向关键词 / 负向精确短语 / 负向字段 */
    notText: string[];
    notPhrases: string[];
    notFile: string[];
    notPath: string[];
    notExt: string[];
    notTag: string[];
    notContent: string[];
    notBacklink: string[];
}

function emptyParsedQuery(): ParsedQuery {
    return {
        text: "", textTerms: [], phrases: [],
        file: [], path: [], ext: [], tag: [], content: [], backlink: [],
        notText: [], notPhrases: [], notFile: [], notPath: [], notExt: [], notTag: [], notContent: [], notBacklink: [],
    };
}

export function hasPositiveUnifiedQuery(q: ParsedQuery): boolean {
    return !!(q.textTerms.length || q.phrases.length || q.file.length || q.path.length
        || q.ext.length || q.tag.length || q.content.length || q.backlink.length);
}

/** 统一搜索行为（对应 Omnisearch 的行为/权重/界面选项）。 */
export interface SearchBehavior {
    downrankFolders: string[];
    recencyBoost: "off" | "day" | "week" | "month";
    fuzziness: "0" | "1" | "2";
    ignoreDiacritics: boolean;
    showPreviousResults: boolean;
    vimNavigation: boolean;
    highlightMatches: boolean;
    showExcerpt: boolean;
}

export function readSearchBehavior(config: any): SearchBehavior {
    const folders = String(config?.searchDownrankFolders ?? "")
        .split(/[,，]/)
        .map(s => s.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase())
        .filter(Boolean);
    const rec = config?.searchRecencyBoost;
    const fuzzy = config?.searchFuzziness;
    return {
        downrankFolders: Array.from(new Set(folders)),
        recencyBoost: rec === "day" || rec === "week" || rec === "month" ? rec : "off",
        fuzziness: fuzzy === "0" || fuzzy === "2" ? fuzzy : "1",
        ignoreDiacritics: config?.searchIgnoreDiacritics !== false,
        showPreviousResults: config?.searchShowPreviousResults !== false,
        vimNavigation: config?.searchVimNavigation === true,
        highlightMatches: config?.searchHighlightMatches !== false,
        showExcerpt: config?.searchShowExcerpt !== false,
    };
}

/** 大小写折叠 + 可选去除拉丁变音符号。索引与查询两侧使用同一函数。 */
export function foldSearchText(text: string, ignoreDiacritics = true): string {
    let s = String(text ?? "");
    if (ignoreDiacritics) {
        try {
            s = s.normalize("NFD").replace(/\p{M}+/gu, "");
        } catch { /* 旧环境不支持 Unicode 属性时退回普通小写比较 */ }
    }
    return s.toLowerCase();
}

function levenshteinWithin(a: string, b: string, max: number): boolean {
    if (Math.abs(a.length - b.length) > max) return false;
    let prev = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        let rowMin = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            cur[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > max) return false;
        prev = cur;
    }
    return prev[b.length] <= max;
}

/** 文件名/标题模糊匹配：仅对拉丁字母/数字词启用，按编辑距离阈值匹配单个词或去扩展名后的整名。 */
export function fuzzyNameMatch(name: string, term: string, fuzziness: "0" | "1" | "2", ignoreDiacritics = true): boolean {
    if (fuzziness === "0") return false;
    const t = foldSearchText(term, ignoreDiacritics).trim();
    if (t.length < 3 || !/^[a-z0-9._-]+$/.test(t)) return false;
    const n = foldSearchText(name, ignoreDiacritics);
    const max = fuzziness === "2" && t.length >= 6 ? 2 : 1;
    const stem = n.replace(/\.[a-z0-9]{1,12}$/i, "");
    const tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
    for (const cand of [...tokens, stem, n]) {
        if (cand && cand !== t && Math.abs(cand.length - t.length) <= max && levenshteinWithin(cand, t, max)) return true;
    }
    return false;
}

function parseUpdatedMs(raw: unknown): number {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    const s = String(raw ?? "").trim();
    if (!s) return 0;
    if (/^\d{10,}$/.test(s)) return Number(s);
    let ms = Date.parse(s);
    if (!Number.isFinite(ms)) {
        const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
        if (m) {
            const zone = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? "" : "+08:00";
            ms = Date.parse(`${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${m[4].padStart(2, "0")}:${m[5]}:${m[6] || "00"}${zone}`);
        }
    }
    return Number.isFinite(ms) ? ms : 0;
}

function pathInDownrankedFolder(path: string, folders: string[]): boolean {
    if (!folders.length) return false;
    const normalized = String(path || "").replace(/\\/g, "/").toLowerCase();
    const segments = normalized.split("/").filter(Boolean);
    for (const folder of folders) {
        if (folder.includes("/")) {
            if (`/${normalized}/`.includes(`/${folder}/`)) return true;
        } else if (segments.includes(folder)) {
            return true;
        }
    }
    return false;
}

/** 对结果应用降权目录、最近修改加权并统一排序（导出便于检测与复用）。 */
export function rankUnifiedHits(
    hits: UnifiedHit[],
    opts: {downrankFolders?: string[] | string; recencyBoost?: string; now?: number} = {},
): UnifiedHit[] {
    const folders = Array.isArray(opts.downrankFolders)
        ? opts.downrankFolders
        : readSearchBehavior({searchDownrankFolders: opts.downrankFolders}).downrankFolders;
    const rec = opts.recencyBoost;
    const days = rec === "day" ? 1 : rec === "week" ? 7 : rec === "month" ? 30 : 0;
    const now = opts.now ?? Date.now();
    return hits.map(hit => {
        let score = Number(hit.score) || 0;
        if (folders.length && pathInDownrankedFolder(hit.path, folders)) score *= 0.35;
        if (days > 0 && hit.mtimeMs && hit.mtimeMs > 0 && now - hit.mtimeMs <= days * 86400000) {
            score = score * 1.25 + 15;
        }
        return {...hit, score};
    }).sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}

interface SearchPrefs {
    history: string[];
    pinned: string[];
    weights: {local: number; everything: number; anytxt: number};
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function queryHighlightTerms(q: ParsedQuery): string[] {
    return Array.from(new Set(
        [...q.textTerms, ...q.phrases, ...q.file, ...q.path, ...q.content, ...q.tag, ...q.backlink]
            .map(t => String(t || "").trim())
            .filter(t => t.length >= 1),
    )).sort((a, b) => b.length - a.length);
}

/** 安全高亮：先切分明文片段再逐段转义，避免把 HTML 实体/标签包进 <mark>。 */
function highlightUnifiedHtml(text: string, terms: string[], enabled: boolean): string {
    const raw = String(text ?? "");
    const usable = enabled ? terms.filter(Boolean) : [];
    if (!usable.length) return esc(raw);
    let re: RegExp;
    try {
        re = new RegExp(`(${usable.map(escapeRegExp).join("|")})`, "gi");
    } catch {
        return esc(raw);
    }
    let out = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw))) {
        if (!m[0]) {
            re.lastIndex++;
            continue;
        }
        out += esc(raw.slice(last, m.index));
        out += `<mark class="syfe-unified__mark">${esc(m[0])}</mark>`;
        last = m.index + m[0].length;
    }
    out += esc(raw.slice(last));
    return out;
}

export function parseUnifiedQuery(input: string): ParsedQuery {
    const result = emptyParsedQuery();
    const rawInput = String(input || "");
    // 字段算符：支持前缀 - 排除、引号包裹值、title: 作为 file: 别名、link: 作为 backlink: 别名
    const fieldRe = /(^|\s)(-?)(file|title|path|ext|tag|content|backlink|link):(?:"([^"]*)"|([^\s]+))/gi;
    let consumed = false;
    const stripped = rawInput.replace(fieldRe, (_m, lead: string, neg: string, key: string, quoted?: string, plain?: string) => {
        consumed = true;
        const k = key.toLowerCase();
        const value = (quoted ?? plain ?? "").trim().toLowerCase();
        if (value) {
            const negated = neg === "-";
            if (k === "file" || k === "title") (negated ? result.notFile : result.file).push(value);
            else if (k === "path") (negated ? result.notPath : result.path).push(value);
            else if (k === "ext") (negated ? result.notExt : result.ext).push(value.replace(/^\./, ""));
            else if (k === "tag") (negated ? result.notTag : result.tag).push(value.replace(/^#/, ""));
            else if (k === "content") (negated ? result.notContent : result.content).push(value);
            else if (k === "backlink" || k === "link") (negated ? result.notBacklink : result.backlink).push(value.replace(/^#/, ""));
        }
        return lead ? " " : " ";
    }).trim();
    const rest = consumed ? stripped : rawInput.trim();
    // 普通词：支持 -排除词、-"精确短语"、带引号精确短语、.pdf 扩展名简写；多个普通词按 AND
    const tokenRe = /(-?)"([^"]*)"|(\S+)/g;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(rest))) {
        if (match[2] !== undefined) {
            const phrase = match[2].trim().toLowerCase();
            if (!phrase) continue;
            if (match[1] === "-") result.notPhrases.push(phrase);
            else result.phrases.push(phrase);
            continue;
        }
        const raw = (match[3] || "").trim();
        if (!raw) continue;
        const negated = raw.startsWith("-") && raw.length > 1;
        const token = (negated ? raw.slice(1) : raw).toLowerCase();
        if (!token) continue;
        if (/^\.[a-z0-9]{1,12}$/.test(token)) {
            (negated ? result.notExt : result.ext).push(token.slice(1));
        } else if (negated) {
            result.notText.push(token);
        } else {
            result.textTerms.push(token);
        }
    }
    // 没有使用字段语法时，裸 #tag 仍然作为标签过滤
    const tagSource = [...result.textTerms, ...result.phrases];
    const kept: string[] = [];
    for (const token of tagSource) {
        const m = /^#([\p{L}\p{N}_/-]+)$/u.exec(token);
        if (m) result.tag.push(m[1].toLowerCase());
        else kept.push(token);
    }
    result.textTerms = result.textTerms.filter(t => !/^#[\p{L}\p{N}_/-]+$/u.test(t));
    result.phrases = result.phrases.filter(t => !/^#[\p{L}\p{N}_/-]+$/u.test(t));
    result.text = [...kept].join(" ").trim();
    return result;
}

/** 低干扰检测：正文中是否出现指向 target 的 wikilink / Markdown 链接。 */
function hasBacklinkTo(content: string, target: string): boolean {
    const clean = target.toLowerCase().replace(/^#+/, "").replace(/\.md$/i, "").replace(/^\/+/, "");
    if (!clean) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
        `\\[\\[(?:[^\\]|#]*\\/)?${escaped}(?:\\.md)?(?:[|#][^\\]]*)?\\]\\]|\\]\\((?:[^)]*\\/)?${escaped}\\.md(?:#[^)]*)?\\)`,
        "i",
    );
    return re.test(content);
}

function matchesQuery(hit: {name: string; path: string; ext?: string; tags?: string[]; content?: string}, q: ParsedQuery, behavior: SearchBehavior = readSearchBehavior({})): boolean {
    const fold = (s: string) => foldSearchText(s, behavior.ignoreDiacritics);
    const name = fold(hit.name);
    const path = fold(hit.path);
    const content = fold(hit.content ?? "");
    const ext = fold(hit.ext ?? extname(hit.name));
    const tags = (hit.tags ?? []).map(fold);
    const haystack = `${name}\n${path}\n${content}`;
    for (const term of q.file) if (!name.includes(fold(term))) return false;
    for (const term of q.path) if (!path.includes(fold(term))) return false;
    for (const term of q.ext) if (ext !== `.${fold(term).replace(/^\./, "")}`) return false;
    for (const term of q.tag) if (!tags.some(t => t === fold(term) || t.startsWith(`${fold(term)}/`))) return false;
    for (const term of q.content) if (!content.includes(fold(term))) return false;
    for (const term of q.backlink) if (!hasBacklinkTo(content, fold(term))) return false;
    for (const term of q.textTerms) {
        const t = fold(term);
        if (!haystack.includes(t) && !fuzzyNameMatch(name, term, behavior.fuzziness, behavior.ignoreDiacritics)) return false;
    }
    for (const phrase of q.phrases) if (!haystack.includes(fold(phrase))) return false;
    // 排除项：任意命中即淘汰
    for (const term of q.notFile) if (name.includes(fold(term))) return false;
    for (const term of q.notPath) if (path.includes(fold(term))) return false;
    for (const term of q.notExt) if (ext === `.${fold(term).replace(/^\./, "")}`) return false;
    for (const term of q.notTag) if (tags.some(t => t === fold(term) || t.startsWith(`${fold(term)}/`))) return false;
    for (const term of q.notContent) if (content.includes(fold(term))) return false;
    for (const term of q.notBacklink) if (hasBacklinkTo(content, fold(term))) return false;
    for (const term of q.notText) if (haystack.includes(fold(term))) return false;
    for (const phrase of q.notPhrases) if (haystack.includes(fold(phrase))) return false;
    return true;
}

function scoreLocalHit(q: ParsedQuery, name: string, path: string, content: string, behavior: SearchBehavior = readSearchBehavior({})): number {
    let score = 0;
    const fold = (s: string) => foldSearchText(s, behavior.ignoreDiacritics);
    const lowerName = fold(name);
    const lowerPath = fold(path);
    const lowerContent = fold(content);
    const terms = [...q.textTerms, ...q.phrases];
    for (const rawTerm of terms) {
        const text = fold(rawTerm);
        if (!text) continue;
        const isPhrase = q.phrases.includes(rawTerm);
        if (lowerName === text) score += 120;
        else if (lowerName.includes(text)) score += 60 + (lowerName.startsWith(text) ? 25 : 0);
        else if (fuzzyNameMatch(lowerName, rawTerm, behavior.fuzziness, behavior.ignoreDiacritics)) score += 22;
        if (lowerPath.includes(text)) score += 18;
        let count = 0;
        let at = 0;
        while (count < 20 && (at = lowerContent.indexOf(text, at)) >= 0) {
            count++;
            at += text.length;
        }
        score += Math.min(10, count) * 8;
        if (isPhrase) score += 20 + Math.min(40, count * 6);
    }
    if (q.file.length) score += 30;
    if (q.content.length) score += 30;
    if (q.tag.length) score += 25;
    if (q.backlink.length) score += 25;
    if (!terms.length && (q.file.length || q.path.length || q.ext.length || q.tag.length || q.content.length || q.backlink.length)) score += 10;
    return score;
}

function plainUnifiedQuery(q: ParsedQuery): string {
    return [...q.textTerms, ...q.phrases, ...q.file, ...q.path, ...q.content, ...q.tag].join(" ").trim();
}

function extractTagsFromText(text: string): string[] {
    const out: string[] = [];
    const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (fm) {
        const tagLine = /(?:^|\n)tags?:\s*(.+)/i.exec(fm[1]);
        if (tagLine) {
            for (const part of tagLine[1].replace(/[\[\]'"#]/g, "").split(/[,\s]+/)) {
                if (part.trim()) out.push(part.trim().toLowerCase());
            }
        }
        const list = /(?:^|\n)tags?:\s*\n((?:[ \t]+-[ \t]+.+\n?)+)/i.exec(fm[1]);
        if (list) {
            for (const m of list[1].matchAll(/-\s+(.+)/g)) {
                const tag = m[1].replace(/["'#\s]/g, "").toLowerCase();
                if (tag) out.push(tag);
            }
        }
    }
    const body = text.replace(/^---[\s\S]*?---/, "").replace(/```[\s\S]*?```/g, "");
    for (const m of body.matchAll(/(^|\s)#([\p{L}\p{N}_/-]+)/gu)) {
        if (m[2]) out.push(m[2].toLowerCase());
    }
    return Array.from(new Set(out));
}

function snippetOf(content: string, query: string): string {
    const lower = content.toLowerCase();
    const idx = query ? lower.indexOf(query.toLowerCase()) : -1;
    if (idx < 0) return content.slice(0, 140).replace(/\s+/g, " ").trim();
    const start = Math.max(0, idx - 60);
    return `${start > 0 ? "…" : ""}${content.slice(start, start + 180).replace(/\s+/g, " ").trim()}…`;
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> => new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("超时")), ms);
    p.then(value => {
        window.clearTimeout(timer);
        resolve(value);
    }, err => {
        window.clearTimeout(timer);
        reject(err);
    });
});

function clampWeight(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0.1, Math.min(5, Math.round(n * 10) / 10)) : 1;
}

async function loadPrefs(plugin: any): Promise<SearchPrefs> {
    try {
        const data = parseStoredData(await plugin.loadData(STORAGE_KEY)) as any;
        return {
            history: Array.isArray(data?.history) ? data.history.filter((x: any) => typeof x === "string").slice(0, 20) : [],
            pinned: Array.isArray(data?.pinned) ? data.pinned.filter((x: any) => typeof x === "string").slice(0, 20) : [],
            weights: {
                local: clampWeight(data?.weights?.local ?? 1),
                everything: clampWeight(data?.weights?.everything ?? 1),
                anytxt: clampWeight(data?.weights?.anytxt ?? 1),
            },
        };
    } catch {
        return {history: [], pinned: [], weights: {local: 1, everything: 1, anytxt: 1}};
    }
}

async function savePrefs(plugin: any, prefs: SearchPrefs): Promise<void> {
    try {
        await plugin.saveData(STORAGE_KEY, JSON.stringify(prefs));
    } catch { /* 偏好存失败不阻断搜索 */ }
}

export async function openUnifiedSearchDialog(plugin: any, initialQuery = ""): Promise<void> {
    const prefs = await loadPrefs(plugin);
    const behavior = readSearchBehavior(plugin?.config);
    let cancelToken = 0;
    let busy = false;
    let lastResults: UnifiedHit[] = [];
    let sourceStatus: string[] = [];
    let activeIndex = -1;
    let lastHighlightTerms: string[] = [];

    const dialog = new Dialog({
        title: "搜索面板 · 统一搜索",
        width: "860px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-unified">
            <div class="syfe-unified__bar">
                <input class="b3-text-field fn__flex-1" data-role="query" value="${esc(initialQuery)}" placeholder='搜索… 支持 file: path: ext: tag: content: backlink:、-排除项、&quot;精确短语&quot;、.ext' />
                <button class="b3-button" data-act="run">搜索</button>
                <button class="b3-button b3-button--outline" data-act="pin">固定</button>
            </div>
            <div class="syfe-unified__sources">
                <label title="全工作区所有文件类型：名称/路径可直接搜；文本、代码、Markdown、HTML/XML、DOCX/XLSX/PPTX/EPUB/PDF 等可读文本可搜正文"><input type="checkbox" data-source="local" checked> 本地文件（全部类型）</label>
                <label><input type="checkbox" data-source="everything"> Everything 文件名</label>
                <label><input type="checkbox" data-source="anytxt"> AnyTXT 全文</label>
                <span class="syfe-unified__status" data-role="status"></span>
            </div>
            <div class="syfe-unified__weights">
                <span>来源权重</span>
                <label>本地 <input type="number" class="b3-text-field syfe-unified__weight" data-source-weight="local" min="0.1" max="5" step="0.1" value="${esc(String(prefs.weights.local))}" title="本地文件得分倍率（0.1–5）"></label>
                <label>Everything <input type="number" class="b3-text-field syfe-unified__weight" data-source-weight="everything" min="0.1" max="5" step="0.1" value="${esc(String(prefs.weights.everything))}" title="Everything 得分倍率（0.1–5）"></label>
                <label>AnyTXT <input type="number" class="b3-text-field syfe-unified__weight" data-source-weight="anytxt" min="0.1" max="5" step="0.1" value="${esc(String(prefs.weights.anytxt))}" title="AnyTXT 得分倍率（0.1–5）"></label>
                <span class="syfe-unified__weights-hint">乘到各来源得分后再统一排序</span>
            </div>
            <div class="syfe-unified__chips" data-role="chips"></div>
            <div class="syfe-unified__list" data-role="list"></div>
            <div class="syfe-unified__foot">
                <button class="b3-button b3-button--text" data-act="copy-all">复制结果路径</button>
                <span class="syfe-unified__keyhint" data-role="keyhint">↑↓ 选择 · Enter 打开${behavior.vimNavigation ? " · Ctrl+J/K 或 Ctrl+N/P" : ""} · 降权目录 ${behavior.downrankFolders.length || 0} · 模糊 ${behavior.fuzziness}</span>
                <span data-role="footstatus"></span>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const listEl = q<HTMLElement>('[data-role="list"]');
    const chipsEl = q<HTMLElement>('[data-role="chips"]');
    const footStatusEl = q<HTMLElement>('[data-role="footstatus"]');

    const renderChips = () => {
        chipsEl.innerHTML = "";
        const addChip = (text: string, kind: "pin" | "history") => {
            const btn = document.createElement("button");
            btn.className = "syfe-unified__chip";
            btn.textContent = `${kind === "pin" ? "★ " : ""}${text}`;
            btn.title = kind === "pin" ? "固定的查询；右键移除" : "最近搜索";
            btn.addEventListener("click", () => {
                queryEl.value = text;
                void runSearch();
            });
            btn.addEventListener("contextmenu", async ev => {
                if (kind !== "pin") return;
                ev.preventDefault();
                prefs.pinned = prefs.pinned.filter(p => p !== text);
                await savePrefs(plugin, prefs);
                renderChips();
            });
            chipsEl.appendChild(btn);
        };
        for (const p of prefs.pinned) addChip(p, "pin");
        for (const h of prefs.history) if (!prefs.pinned.includes(h)) addChip(h, "history");
    };

    const openHit = (hit: UnifiedHit) => {
        try {
            const ext = extname(hit.path).toLowerCase();
            if (ext === ".md" || ext === ".markdown") openMarkdownTab(plugin, hit.path);
            else if (ext === ".pdf") openPdfTab(plugin, hit.path);
            else if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"].includes(ext)) openImageTab(plugin, hit.path);
            else if (typeof plugin.openFile === "function") void plugin.openFile(hit.path);
            else openFileTab(plugin, hit.path);
        } catch (e) {
            showMessage(`打开失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    };

    const syncActiveRow = (scroll = false) => {
        const rows = Array.from(listEl.querySelectorAll<HTMLElement>(".syfe-unified__item"));
        rows.forEach((row, idx) => row.classList.toggle("is-active", idx === activeIndex));
        if (scroll && activeIndex >= 0 && rows[activeIndex]) {
            rows[activeIndex].scrollIntoView({block: "nearest"});
        }
    };

    const moveActive = (delta: number) => {
        if (!lastResults.length) return;
        if (activeIndex < 0) activeIndex = delta > 0 ? 0 : lastResults.length - 1;
        else activeIndex = Math.max(0, Math.min(lastResults.length - 1, activeIndex + delta));
        syncActiveRow(true);
    };

    const openActive = () => {
        if (activeIndex >= 0 && activeIndex < lastResults.length) openHit(lastResults[activeIndex]);
    };

    const renderResults = () => {
        listEl.innerHTML = "";
        statusEl.textContent = busy ? statusEl.textContent : sourceStatus.join(" · ") || "";
        if (!lastResults.length) {
            if (!busy) listEl.innerHTML = `<div class="syfe-unified__empty">没有结果。试试更短的关键词，或使用 file:/path:/ext:/tag:/content:/backlink:、-排除项、-"精确短语" 缩小范围。</div>`;
            return;
        }
        lastResults.forEach((hit, idx) => {
            const row = document.createElement("div");
            row.className = "syfe-unified__item" + (idx === activeIndex ? " is-active" : "");
            const nameHtml = highlightUnifiedHtml(hit.name, lastHighlightTerms, behavior.highlightMatches);
            const pathHtml = highlightUnifiedHtml(hit.path, lastHighlightTerms, behavior.highlightMatches);
            const snippetHtml = hit.snippet && behavior.showExcerpt
                ? `<span class="syfe-unified__snippet">${highlightUnifiedHtml(hit.snippet, lastHighlightTerms, behavior.highlightMatches)}</span>`
                : "";
            row.innerHTML = `<button class="syfe-unified__hit" title="${esc(hit.path)}">
                    <span class="syfe-unified__source syfe-unified__source--${hit.source === "本地" ? "local" : hit.source.toLowerCase()}">${esc(hit.source)}</span>
                    <span class="syfe-unified__main">
                        <span class="syfe-unified__name">${nameHtml}</span>
                        <span class="syfe-unified__path">${pathHtml}</span>
                        ${snippetHtml}
                    </span>
                    <span class="syfe-unified__score">${hit.score.toFixed(1)}</span>
                </button>
                <button class="b3-button b3-button--text syfe-unified__mini" data-act="copy-path">路径</button>
                <button class="b3-button b3-button--text syfe-unified__mini" data-act="copy-link">双链</button>`;
            row.querySelector(".syfe-unified__hit")?.addEventListener("click", () => {
                activeIndex = idx;
                openHit(hit);
            });
            row.querySelector('[data-act="copy-path"]')?.addEventListener("click", async () => {
                await copyText(hit.path);
                footStatusEl.textContent = "已复制路径";
            });
            row.querySelector('[data-act="copy-link"]')?.addEventListener("click", async () => {
                await copyText(`[[${hit.path.replace(/\.md$/i, "")}|${hit.name.replace(/\.md$/i, "")}]]`);
                footStatusEl.textContent = "已复制双链";
            });
            listEl.appendChild(row);
        });
    };

    const runSearch = async () => {
        const raw = queryEl.value.trim();
        if (!raw) {
            showMessage("输入关键词，或使用 file:/path:/ext:/tag:/content:/backlink: 与排除语法", 2500, "info");
            return;
        }
        const token = ++cancelToken;
        busy = true;
        lastResults = [];
        sourceStatus = [];
        activeIndex = -1;
        footStatusEl.textContent = "";
        const qParsed = parseUnifiedQuery(raw);
        lastHighlightTerms = queryHighlightTerms(qParsed);
        if (!hasPositiveUnifiedQuery(qParsed)) {
            showMessage("请至少输入一个关键词或正向字段条件（file:/path:/ext:/tag:/content:/backlink:）；排除项需配合正向条件使用", 3200, "info");
            busy = false;
            lastResults = [];
            sourceStatus = [];
            listEl.innerHTML = `<div class="syfe-unified__empty">排除项需要配合正向关键词或字段条件使用。</div>`;
            return;
        }
        const useLocal = (root.querySelector('[data-source="local"]') as HTMLInputElement).checked;
        const useEverything = (root.querySelector('[data-source="everything"]') as HTMLInputElement).checked;
        const useAnytxt = (root.querySelector('[data-source="anytxt"]') as HTMLInputElement).checked;
        const weightInput = (source: "local" | "everything" | "anytxt") =>
            clampWeight((root.querySelector(`[data-source-weight="${source}"]`) as HTMLInputElement | null)?.value);
        const localWeight = weightInput("local");
        const everythingWeight = weightInput("everything");
        const anytxtWeight = weightInput("anytxt");
        prefs.weights = {local: localWeight, everything: everythingWeight, anytxt: anytxtWeight};
        const plain = plainUnifiedQuery(qParsed) || qParsed.text;
        const externalMetaQuery: ParsedQuery = {
            ...emptyParsedQuery(),
            file: qParsed.file,
            path: qParsed.path,
            ext: qParsed.ext,
            notFile: qParsed.notFile,
            notPath: qParsed.notPath,
            notExt: qParsed.notExt,
        };
        const hasContentExcludes = !!(qParsed.notText.length || qParsed.notPhrases.length || qParsed.notContent.length || qParsed.notBacklink.length);
        const rules = parseWeightRules((plugin?.config?.searchWeightRules || "").split(/\r?\n/));
        statusEl.textContent = "正在并行搜索…";
        listEl.innerHTML = `<div class="syfe-unified__empty">正在并行搜索…</div>`;

        const tasks: Array<Promise<{source: string; hits: UnifiedHit[]; note: string}>> = [];
        if (useLocal) {
            tasks.push((async () => {
                // 首选：桌面 daemon 里的 SQLite FTS5 索引（高性能、增量、库外存储）。
                // daemon 没运行 / Node 不支持 node:sqlite / 旧版 daemon 时回退到原 JSON 缓存扫描。
                const daemonResult = await (async (): Promise<{source: string; hits: UnifiedHit[]; note: string} | null> => {
                    if (!await isDaemonReachable(600)) return null;
                    const roots = daemonScanRoots();
                    if (!roots?.length) return null;
                    const configuredRoot = configuredExternalRoot(plugin);
                    const maxBytes = Math.max(1024, Number(plugin?.config?.searchMaxFileSize) || 1024 * 1024);
                    const filter = getIndexFilterText();
                    const weightRules = String(plugin?.config?.searchWeightRules || "")
                        .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
                    const snippetQuery = qParsed.text || qParsed.phrases[0] || qParsed.content[0] || qParsed.tag[0] || qParsed.backlink[0] || plain;
                    const body = {
                        storageRoot: configuredRoot,
                        roots,
                        filter,
                        maxBytes,
                        maxFiles: 12000,
                        weightRules,
                        limit: 80,
                        snippetQuery,
                        fuzziness: behavior.fuzziness,
                        ignoreDiacritics: behavior.ignoreDiacritics,
                        query: qParsed,
                    };
                    try {
                        let payload: any = null;
                        for (let attempt = 0; attempt < 160; attempt++) {
                            if (token !== cancelToken) return {source: "本地", hits: [], note: "本地文件 已取消"};
                            payload = await daemonRpc<any>("/unified-index/query", body, {timeoutMs: 120000});
                            if (payload && payload.supported === false) return null;
                            if (!payload?.ok) throw new Error(payload?.error || "SQLite 索引查询失败");
                            if (!payload.building) break;
                            const progress = payload.total ? ` ${payload.indexed}/${payload.total}` : "";
                            statusEl.textContent = `正在建立 SQLite 索引${progress}（${payload.phase || "处理中"}）…`;
                            // 已有旧索引结果时先展示，后台继续更新；空结果的首次建库继续等待
                            if (Array.isArray(payload.hits) && payload.hits.length > 0 && attempt >= 2) break;
                            await new Promise(r => window.setTimeout(r, 700));
                        }
                        if (!payload) return null;
                        const hits: UnifiedHit[] = (Array.isArray(payload.hits) ? payload.hits : []).map((h: any) => ({
                            path: String(h.path || ""),
                            name: String(h.name || basename(String(h.path || ""))),
                            source: "本地" as const,
                            score: (Number(h.score) || 0) * localWeight,
                            snippet: String(h.snippet || ""),
                            mtimeMs: Number(h.mtimeMs) || 0,
                        })).filter((h: UnifiedHit) => !!h.path);
                        return {
                            source: "本地",
                            hits,
                            note: `本地文件 SQLite 索引 ${hits.length}${payload.building ? " · 后台更新中" : ""}`,
                        };
                    } catch {
                        // SQLite 索引不可用/出错：回退旧 JSON 索引路径
                        return null;
                    }
                })();
                if (daemonResult) return daemonResult;
                const {files, truncated} = await listAllFiles({maxFiles: 10000});
                // 只做 file:/path:/ext: 过滤时不需要读正文;有普通关键词 / content:/tag:/backlink: / 排除词才读
                const needContent = !!(qParsed.textTerms.length || qParsed.phrases.length || qParsed.content.length
                    || qParsed.tag.length || qParsed.backlink.length || qParsed.notText.length
                    || qParsed.notPhrases.length || qParsed.notContent.length || qParsed.notBacklink.length);
                const maxBytes = Math.max(1024, Number(plugin?.config?.searchMaxFileSize) || 1024 * 1024);
                const configuredRoot = configuredExternalRoot(plugin);
                // 需要正文时才加载外部索引缓存；名称/扩展名过滤保持无 IO 快路径
                let index: UnifiedSearchIndexData = emptyUnifiedIndex();
                if (needContent) {
                    try {
                        index = (await loadUnifiedSearchIndex(plugin, configuredRoot)).data;
                    } catch {
                        index = emptyUnifiedIndex();
                    }
                }
                const nextFiles: Record<string, IndexedFileEntry> = {};
                let cacheHits = 0;
                let indexedNow = 0;
                let cacheDirty = false;
                const now = Date.now();
                const metaOnlyQuery: ParsedQuery = {
                    ...emptyParsedQuery(),
                    file: qParsed.file,
                    path: qParsed.path,
                    ext: qParsed.ext,
                    notFile: qParsed.notFile,
                    notPath: qParsed.notPath,
                    notExt: qParsed.notExt,
                };
                const hits: UnifiedHit[] = [];
                const concurrency = 6;
                for (let i = 0; i < files.length; i += concurrency) {
                    if (token !== cancelToken) break;
                    const chunk = files.slice(i, i + concurrency);
                    const loaded = await Promise.all(chunk.map(async file => {
                        const name = basename(file.path);
                        const ext = extname(file.path);
                        const cached = needContent ? index.files[file.path] : undefined;
                        const freshEntry = cached && isIndexEntryFresh(cached, file) ? cached : undefined;
                        if (needContent && !freshEntry) cacheDirty = true;
                        let contentIndexed = freshEntry?.contentIndexed === true;
                        let readable = freshEntry?.readable === true;
                        let text = contentIndexed ? freshEntry!.text : "";
                        let tags = contentIndexed ? freshEntry!.tags : [];
                        // 先用 file:/path:/ext: 预过滤,不合格的文件连正文都不读
                        const passesMeta = matchesQuery({name, path: file.path, ext, tags: [], content: ""}, metaOnlyQuery, behavior);
                        let hitCache = false;
                        let extractedNow = false;
                        if (needContent) {
                            if (passesMeta) {
                                if (freshEntry && freshEntry.contentIndexed) {
                                    hitCache = true;
                                } else if (isPotentialTextFile(file.path) && (!file.size || file.size <= maxBytes)) {
                                    try {
                                        const extracted = await extractReadableText(file.path, maxBytes);
                                        contentIndexed = true;
                                        readable = extracted.readable;
                                        text = extracted.readable ? extracted.text.slice(0, MAX_CACHED_TEXT_PER_FILE) : "";
                                        tags = extracted.readable ? extractTagsFromText(text) : [];
                                        cacheDirty = true;
                                    } catch {
                                        // 读取失败不写负缓存,下次重试
                                        contentIndexed = false;
                                        readable = false;
                                        text = "";
                                        tags = [];
                                    }
                                    extractedNow = true;
                                }
                            }
                            nextFiles[file.path] = {
                                path: file.path,
                                name,
                                size: Number(file.size || 0),
                                updated: String(file.updated || ""),
                                contentIndexed,
                                readable,
                                text: contentIndexed ? text : "",
                                tags: contentIndexed ? tags : [],
                                indexedAt: freshEntry ? (freshEntry.indexedAt || now) : now,
                            };
                        }
                        if (!passesMeta) return null;
                        return {file, name, ext, text, tags, hitCache, extractedNow};
                    }));
                    for (const item of loaded) {
                        if (!item) continue;
                        const {file, name, ext, text, tags} = item;
                        if (item.hitCache) cacheHits++;
                        if (item.extractedNow) indexedNow++;
                        const meta = {name, path: file.path, ext, tags, content: text};
                        if (!matchesQuery(meta, qParsed, behavior)) continue;
                        const score = (scoreLocalHit(qParsed, name, file.path, text, behavior) + weightForPath(file.path, rules)) * localWeight;
                        if (score <= 0) continue;
                        const snippetQuery = qParsed.text || qParsed.phrases[0] || qParsed.content[0] || qParsed.tag[0] || qParsed.backlink[0] || plain;
                        hits.push({
                            path: file.path,
                            name,
                            source: "本地",
                            score,
                            snippet: needContent && text && snippetQuery ? snippetOf(text, snippetQuery) : "",
                            mtimeMs: parseUpdatedMs(file.updated),
                        });
                    }
                    statusEl.textContent = `本地文件 ${Math.min(files.length, i + concurrency)}/${files.length}${truncated ? "（已达扫描上限）" : ""}…`;
                }
                if (needContent && token === cancelToken && (cacheDirty || !truncated && Object.keys(index.files).length !== Object.keys(nextFiles).length)) {
                    // 未截断时以本次扫描为全集(顺带剔除已删除文件);截断时保留未扫描到的旧缓存
                    index.files = truncated ? {...index.files, ...nextFiles} : nextFiles;
                    try {
                        await saveUnifiedSearchIndex(plugin, index, configuredRoot);
                    } catch { /* 索引写失败不影响本次搜索结果 */ }
                }
                hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
                const counts = needContent ? ` · 索引缓存命中 ${cacheHits}${indexedNow ? ` · 新索引 ${indexedNow}` : ""}` : "";
                return {source: "本地", hits: hits.slice(0, 80), note: `本地文件 ${Math.min(hits.length, 80)}${truncated ? "+" : ""}${counts}`};
            })());
        }
        if (useEverything && plugin?.config?.searchEverythingUrl && plain && !hasContentExcludes) {
            tasks.push((async () => {
                try {
                    const res = await withTimeout(searchEverything(plain, {url: plugin.config.searchEverythingUrl, limit: 40}), 8000);
                    const hits = res.map(h => {
                        const path = normalizePath(h.path || h.name);
                        return {
                            path,
                            name: h.name,
                            source: "Everything" as const,
                            score: (40 + weightForPath(path, rules)) * everythingWeight,
                            snippet: h.isDir ? "文件夹" : "",
                        };
                    }).filter(h => matchesQuery({name: h.name, path: h.path, ext: extname(h.path)}, externalMetaQuery, behavior));
                    return {source: "Everything", hits, note: `Everything ${hits.length}`};
                } catch (e) {
                    return {source: "Everything", hits: [] as UnifiedHit[], note: `Everything 失败：${(e as Error)?.message || e}`};
                }
            })());
        }
        if (useAnytxt && plugin?.config?.searchAnytxtUrl && plain && !hasContentExcludes) {
            tasks.push((async () => {
                try {
                    const res = await withTimeout(searchAnyTxt(plain, {url: plugin.config.searchAnytxtUrl, limit: 30}), 8000);
                    const hits = res.map(h => {
                        const path = normalizePath(h.path || h.name);
                        return {
                            path,
                            name: h.name,
                            source: "AnyTXT" as const,
                            score: (35 + weightForPath(path, rules)) * anytxtWeight,
                            snippet: "",
                        };
                    }).filter(h => matchesQuery({name: h.name, path: h.path, ext: extname(h.path)}, externalMetaQuery, behavior));
                    return {source: "AnyTXT", hits, note: `AnyTXT ${hits.length}`};
                } catch (e) {
                    return {source: "AnyTXT", hits: [] as UnifiedHit[], note: `AnyTXT 失败：${(e as Error)?.message || e}`};
                }
            })());
        }

        try {
            const settled = await Promise.allSettled(tasks);
            if (token !== cancelToken) return;
            const merged: UnifiedHit[] = [];
            const seen = new Set<string>();
            for (const item of settled) {
                if (item.status === "fulfilled") {
                    sourceStatus.push(item.value.note);
                    for (const hit of item.value.hits) {
                        const key = hit.path.toLowerCase();
                        if (seen.has(key)) continue;
                        seen.add(key);
                        merged.push(hit);
                    }
                } else {
                    sourceStatus.push(`某来源失败：${(item.reason as Error)?.message || item.reason}`);
                }
            }
            const ranked = rankUnifiedHits(merged, {
                downrankFolders: behavior.downrankFolders,
                recencyBoost: behavior.recencyBoost,
            });
            lastResults = ranked.slice(0, 100);
            activeIndex = lastResults.length ? 0 : -1;
            prefs.history = [raw, ...prefs.history.filter(h => h !== raw)].slice(0, 20);
            await savePrefs(plugin, prefs);
            renderChips();
        } catch (e) {
            sourceStatus = [`搜索失败：${(e as Error)?.message || e}`];
        } finally {
            busy = false;
            if (token === cancelToken) renderResults();
        }
    };

    q<HTMLButtonElement>('[data-act="run"]').addEventListener("click", () => void runSearch());
    queryEl.addEventListener("keydown", ev => {
        const key = ev.key.toLowerCase();
        if (ev.key === "ArrowDown" && lastResults.length) {
            ev.preventDefault();
            moveActive(1);
            return;
        }
        if (ev.key === "ArrowUp" && lastResults.length) {
            ev.preventDefault();
            moveActive(-1);
            return;
        }
        if (behavior.vimNavigation && ev.ctrlKey && !ev.altKey && lastResults.length) {
            if (key === "j" || key === "n") {
                ev.preventDefault();
                moveActive(1);
                return;
            }
            if (key === "k" || key === "p") {
                ev.preventDefault();
                moveActive(-1);
                return;
            }
        }
        if (ev.key === "Enter") {
            ev.preventDefault();
            if (activeIndex >= 0 && lastResults.length) openActive();
            else void runSearch();
        }
    });
    q<HTMLButtonElement>('[data-act="pin"]').addEventListener("click", async () => {
        const raw = queryEl.value.trim();
        if (!raw) {
            showMessage("先输入要固定的查询", 2500, "info");
            return;
        }
        if (!prefs.pinned.includes(raw)) prefs.pinned = [raw, ...prefs.pinned].slice(0, 20);
        await savePrefs(plugin, prefs);
        renderChips();
        footStatusEl.textContent = "已固定当前查询";
    });
    q<HTMLButtonElement>('[data-act="copy-all"]').addEventListener("click", async () => {
        if (!lastResults.length) {
            showMessage("没有可复制的结果", 2500, "info");
            return;
        }
        await copyText(lastResults.map(h => h.path).join("\n"));
        footStatusEl.textContent = `已复制 ${lastResults.length} 条路径`;
    });

    renderChips();
    if (initialQuery.trim()) {
        void runSearch();
    } else if (behavior.showPreviousResults && prefs.history[0]) {
        queryEl.value = prefs.history[0];
        void runSearch();
    } else {
        window.setTimeout(() => queryEl.focus(), 30);
    }
}