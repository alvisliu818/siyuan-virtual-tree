// 快速切换（Obsidian switcher + omnisearch 的整合版）
//
// 默认按文件名/路径匹配；勾选「全文」后才会读取 Markdown 正文建立索引，
// 正文命中按 **BM25** 打分（IDF + 文档长度归一），并按得分显示摘要片段。
// 空查询按最近打开排序，右侧预览当前选中文件。
// 不引入 MiniSearch：正文索引本来就有上限（≤300 篇），BM25 在这里几十行就够，
// 多一个依赖反而拖慢启动。
import {Dialog, showMessage} from "siyuan";
import {getLinkIndex} from "../utils/wikilink";
import {fileIconHTML} from "../utils/icons";
import {basename, dirname, extname, joinPath, normalizePath} from "../utils/path";
import {isImageFile} from "../constants";
import {loadMarkdownContentIndex, type MarkdownContentFile} from "../utils/markdown-content-index";
import {buildBm25Corpus, bm25TermScore, type Bm25Corpus} from "../utils/bm25";
import {cjkFallbackTerms} from "../utils/cjk-tokenize";
import {isImageAiIndexPath, loadImageIndexEntries, loadImageIndexManifest, type ImageAiIndex} from "../api/image-index";
import {querySQL, readTextFile, writeFile} from "../api/file";
import {rankByWeight, weightRulesFromSetting, type WeightRule} from "../utils/weight-rules";
import {buildVectorCorpus, vectorQueryHits, vectorQueryTerms, type VectorCorpus} from "../utils/vector-search";
import {sanitizeFilename} from "../utils/heading-tools";
import {buildFileRefMd} from "../utils/file-ref";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab} from "../tabs/markdown-tab";

const MAX_RESULTS = 60;
const MAX_INDEX_FILES = 20000;
const RECENT_KEY = "syfe-quick-switcher-recent-v1";
const HISTORY_KEY = "syfe-quick-switcher-history-v1";
const MAX_RECENT = 30;
const MAX_HISTORY = 20;

function loadRecentPaths(): string[] {
    try {
        const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
        if (!Array.isArray(raw)) return [];
        return raw.filter((p): p is string => typeof p === "string" && !!p).slice(0, MAX_RECENT);
    } catch {
        return [];
    }
}

function rememberRecentPath(path: string): void {
    try {
        const next = [path, ...loadRecentPaths().filter(p => p !== path)].slice(0, MAX_RECENT);
        localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
        // localStorage 不可用时静默跳过
    }
}

function loadQueryHistory(): string[] {
    try {
        const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
        if (!Array.isArray(raw)) return [];
        return raw.filter((q): q is string => typeof q === "string" && !!q.trim()).slice(0, MAX_HISTORY);
    } catch {
        return [];
    }
}

function rememberQuery(raw: string): void {
    const query = String(raw || "").trim();
    if (!query) return;
    try {
        const next = [query, ...loadQueryHistory().filter(q => q !== query)].slice(0, MAX_HISTORY);
        localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {
        // localStorage 不可用时静默跳过
    }
}

/** 文件内搜索只处理可按行定位的纯文本/Markdown 文件。 */
function isTextSearchPath(path: string): boolean {
    const ext = extname(path).toLowerCase();
    return ext === ".md" || ext === ".markdown" || ext === ".txt";
}

/** 生成当前文件/向笔记插入链接时用的 Markdown 文本（对齐 Omnisearch 的 [[link]]，非文本用文件引用）。 */
function linkMarkdownForFile(file: QuickFile): string {
    const cleanPath = file.path.replace(/\\/g, "/");
    if (/\.md$/i.test(cleanPath)) {
        const target = cleanPath.replace(/\.md$/i, "");
        return `[[${target}|${file.name.replace(/\.md$/i, "")}]]`;
    }
    return buildFileRefMd({path: cleanPath, label: file.name});
}

function excerptAroundMatch(line: string, tokens: readonly string[], maxLen = 220): string {
    const raw = String(line || "");
    if (raw.length <= maxLen) return raw;
    const lower = raw.toLowerCase();
    let first = -1;
    for (const token of tokens) {
        if (!token) continue;
        const at = lower.indexOf(token);
        if (at >= 0 && (first < 0 || at < first)) first = at;
    }
    const start = Math.max(0, (first < 0 ? 0 : first - 60));
    const end = Math.min(raw.length, start + maxLen);
    return `${start > 0 ? "…" : ""}${raw.slice(start, end)}${end < raw.length ? "…" : ""}`;
}

/** 安全高亮：先切分明文片段再转义，避免 HTML 实体被包进 mark。 */
function highlightExcerptHtml(text: string, tokens: readonly string[]): string {
    const raw = String(text || "");
    const lower = raw.toLowerCase();
    const ranges: Array<[number, number]> = [];
    for (const token of tokens) {
        if (!token) continue;
        let from = 0;
        while (from <= lower.length) {
            const at = lower.indexOf(token, from);
            if (at < 0) break;
            ranges.push([at, at + token.length]);
            from = at + Math.max(1, token.length);
            if (ranges.length >= 80) break;
        }
        if (ranges.length >= 80) break;
    }
    if (!ranges.length) return escapeHTML(raw);
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged: Array<[number, number]> = [];
    for (const [start, end] of ranges) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else merged.push([start, end]);
    }
    let out = "";
    let cursor = 0;
    for (const [start, end] of merged) {
        if (start > cursor) out += escapeHTML(raw.slice(cursor, start));
        out += `<mark class="syfe-quick-switcher__mark">${escapeHTML(raw.slice(start, end))}</mark>`;
        cursor = end;
    }
    if (cursor < raw.length) out += escapeHTML(raw.slice(cursor));
    return out;
}

// BM25 标准参数与权重:参数本身在 utils/bm25.ts,这里只决定它和文件名分怎么相加
const CONTENT_BASE = 120;
// BM25 原始分（常见 0~6）放大到与文件名分（最大 1400）同一量级
const BM25_WEIGHT = 90;

interface QuickFile {
    path: string;
    name: string;
    lowerName: string;
    lowerPath: string;
    stem: string;
    /** 该图片已有 AI 索引，UI 显示徽标 */
    imageIndexed?: boolean;
}

interface QuickResult extends QuickFile {
    snippet?: string;
}

interface FileMatch {
    /** 1-based 行号，与编辑器定位一致 */
    line: number;
    /** 原始整行文本（预览上下文用） */
    raw: string;
    /** 截取后的命中摘要（列表用） */
    excerpt: string;
}

interface ImageSearchEntry {
    index: ImageAiIndex;
    lowerTitle: string;
    lowerDescription: string;
    lowerTags: string[];
    lowerOcr: string;
    lowerText: string;
}

interface ImageMatch {
    score: number;
    snippet: string;
}

export interface QuickSwitcherOptions {
    /** 只列图片（图片搜索入口） */
    imageOnly?: boolean;
}


interface ParsedQuery {
    tokens: string[];
    excludes: string[];
    ext: string;
}

function escapeHTML(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function parseQuery(query: string): ParsedQuery {
    const tokens: string[] = [];
    const excludes: string[] = [];
    let ext = "";
    const re = /"([^"]*)"|(\S+)/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(query))) {
        const raw = (match[1] ?? match[2] ?? "").trim();
        if (!raw) continue;
        const lower = raw.toLowerCase();
        if (/^\.[a-z0-9]{1,12}$/.test(lower)) {
            ext = lower;
        } else if (lower.startsWith("-") && lower.length > 1) {
            excludes.push(lower.slice(1));
        } else {
            tokens.push(lower);
        }
    }
    return {tokens, excludes, ext};
}

function fuzzyScore(file: QuickFile, token: string): number {
    if (!token) return 0;
    if (file.stem === token) return 1400;
    if (file.lowerName === token) return 1300;
    if (file.stem.startsWith(token)) return 1100;
    if (file.lowerName.startsWith(token)) return 1000;
    if (file.stem.includes(token)) return 850;
    if (file.lowerName.includes(token)) return 750;
    if (file.lowerPath.includes(token)) return 400;

    // 子序列匹配：query 的字符按顺序出现即可，允许跳字以抵抗漏字。
    let at = 0;
    let gap = 0;
    let last = -2;
    for (let i = 0; i < file.stem.length && at < token.length; i++) {
        if (file.stem[i] !== token[at]) continue;
        if (last >= 0 && i - last > 1) gap += i - last - 1;
        last = i;
        at++;
    }
    if (at !== token.length) return -1;
    return 320 - Math.min(220, gap * 12);
}

function rankFiles(files: QuickFile[], query: string, imageByPath?: Map<string, ImageSearchEntry>, rules: readonly WeightRule[] = []): QuickResult[] {
    const parsed = parseQuery(query);
    if (!parsed.tokens.length && !parsed.excludes.length && !parsed.ext) {
        return files.slice(0, MAX_RESULTS).map(file => ({...file}));
    }
    const scored: Array<{file: QuickFile; score: number; snippet?: string}> = [];
    for (const file of files) {
        if (parsed.ext && extname(file.name) !== parsed.ext) continue;
        if (parsed.excludes.some((x) => file.lowerPath.includes(x))) continue;
        const imageEntry = imageByPath?.get(file.path);
        let score = 0;
        let ok = true;
        let snippet = "";
        for (const token of parsed.tokens) {
            const s = fuzzyScore(file, token);
            const im = imageMatch(imageEntry, token);
            if (s < 0 && !im) {
                ok = false;
                break;
            }
            if (s > 0) score += s;
            if (im) {
                score += im.score;
                if (!snippet) snippet = im.snippet;
            }
        }
        if (!ok) continue;
        // 短文件名在同等命中的情况下更可能是用户想找的那个
        score += Math.max(0, 80 - file.name.length);
        scored.push({file, score, snippet: snippet || undefined});
    }
    const ranked = scored.sort((a, b) => b.score - a.score
        || a.file.name.length - b.file.name.length
        || a.file.path.localeCompare(b.file.path))
        .map((x) => ({...x.file, snippet: x.snippet}));
    return rankByWeight(ranked, rules).slice(0, MAX_RESULTS);
}

function countOccurrences(text: string, token: string, limit: number): number {
    if (!token) return 0;
    let count = 0;
    let at = 0;
    while (count < limit) {
        const index = text.indexOf(token, at);
        if (index < 0) break;
        count++;
        at = index + token.length;
    }
    return count;
}

function makeSnippet(text: string, index: number, length: number): string {
    const start = Math.max(0, index - 48);
    const end = Math.min(text.length, index + length + 96);
    let snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
    if (start > 0) snippet = `…${snippet}`;
    if (end < text.length) snippet = `${snippet}…`;
    return snippet;
}

// === 图片 AI 索引命中 ===
// AI 索引的字段是结构化中文，不能只靠文件名。标签命中权重最高，其次标题、OCR、
// 描述和汇总文本；每个 token 取命中的最高分字段，避免同一段文字被重复加分。
function imageMatch(entry: ImageSearchEntry | undefined, token: string): ImageMatch | null {
    if (!entry || !token) return null;
    let best = 0;
    let snippet = "";
    const consider = (haystack: string, original: string, weight: number) => {
        if (!haystack) return;
        const hit = haystack.indexOf(token);
        if (hit < 0) return;
        const tf = countOccurrences(haystack, token, 20);
        const score = weight + Math.min(180, tf * 24);
        if (score > best) {
            best = score;
            snippet = makeSnippet(original, hit, token.length);
        }
    };

    const exactTag = entry.index.tags.find(tag => tag.toLowerCase() === token);
    if (exactTag) {
        best = 1000;
        snippet = `标签：${entry.index.tags.slice(0, 8).join("、")}`;
    } else if (entry.lowerTags.some(tag => tag.includes(token))) {
        consider(entry.lowerTags.join("\n"), entry.index.tags.join("\n"), 820);
    }
    consider(entry.lowerTitle, entry.index.title, 760);
    consider(entry.lowerOcr, entry.index.ocrText, 600);
    consider(entry.lowerDescription, entry.index.description, 560);
    consider(entry.lowerText, entry.index.text, 420);
    return best > 0 ? {score: best, snippet} : null;
}

function entryOf(index: ImageAiIndex): ImageSearchEntry {
    return {
        index,
        lowerTitle: index.title.toLowerCase(),
        lowerDescription: index.description.toLowerCase(),
        lowerTags: index.tags.map(tag => tag.toLowerCase()),
        lowerOcr: index.ocrText.toLowerCase(),
        lowerText: index.text.toLowerCase(),
    };
}

function makeQuickFiles(paths: Iterable<string>): QuickFile[] {
    return Array.from(new Set(paths)).slice(0, MAX_INDEX_FILES).map((path) => {
        const name = path.split(/[\\/]/).pop() || path;
        const lowerName = name.toLowerCase();
        return {
            path,
            name,
            lowerName,
            lowerPath: path.toLowerCase(),
            stem: lowerName.replace(/\.[^.]+$/, ""),
        };
    }).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

// === 正文命中的打分 ===
// 语料就是当前正文索引（≤300 篇 Markdown）。BM25 本体在 utils/bm25.ts：
// 中文没有分词，这里把「整个查询词」当成 term、子串次数当 tf；df 按 term 惰性缓存，
// 用户逐字输入的每个前缀只需要扫一遍语料。
function rankFilesWithContent(
    files: QuickFile[],
    contentByPath: Map<string, MarkdownContentFile>,
    corpus: Bm25Corpus<MarkdownContentFile>,
    query: string,
    imageByPath?: Map<string, ImageSearchEntry>,
    rules: readonly WeightRule[] = [],
): QuickResult[] {
    const parsed = parseQuery(query);
    if (!parsed.tokens.length) return rankFiles(files, query, imageByPath, rules);
    const scored: Array<{file: QuickFile; score: number; snippet?: string}> = [];
    for (const file of files) {
        if (parsed.ext && extname(file.name) !== parsed.ext) continue;
        if (parsed.excludes.some((x) => file.lowerPath.includes(x))) continue;
        const content = contentByPath.get(file.path);
        const imageEntry = imageByPath?.get(file.path);
        let score = 0;
        let ok = true;
        let snippet = "";
        for (const token of parsed.tokens) {
            const nameScore = fuzzyScore(file, token);
            const hit = content ? content.lower.indexOf(token) : -1;
            const im = imageMatch(imageEntry, token);
            let fallbackHit = -1;
            let fallbackScore = 0;
            let fallbackTerms: string[] = [];
            if (content && hit < 0) {
                // 中文查询没有整词命中时，用 Intl.Segmenter 拆词做词序不敏感兜底；
                // 所有切出来的词都必须在正文里出现，避免单字命中导致噪音。
                fallbackTerms = cjkFallbackTerms(token);
                if (fallbackTerms.length) {
                    const every = fallbackTerms.every(term => content.lower.includes(term));
                    if (every) {
                        fallbackHit = content.lower.indexOf(fallbackTerms[0]);
                        for (const term of fallbackTerms) {
                            const tf = countOccurrences(content.lower, term, 40);
                            fallbackScore += bm25TermScore(corpus, content, term, tf);
                        }
                    }
                }
            }
            if (nameScore < 0 && hit < 0 && fallbackHit < 0 && !im) {
                ok = false;
                break;
            }
            if (nameScore > 0) score += nameScore;
            if (hit >= 0 && content) {
                const tf = countOccurrences(content.lower, token, 40);
                const bm = bm25TermScore(corpus, content, token, tf);
                score += CONTENT_BASE + bm * BM25_WEIGHT;
                if (!snippet) snippet = makeSnippet(content.text, hit, token.length);
            } else if (fallbackHit >= 0 && content) {
                score += CONTENT_BASE * 0.85 + fallbackScore * BM25_WEIGHT * 0.85;
                if (!snippet) snippet = makeSnippet(content.text, fallbackHit, fallbackTerms[0]?.length || 2);
            }
            if (im) {
                score += im.score;
                if (!snippet) snippet = im.snippet;
            }
        }
        if (!ok) continue;
        score += Math.max(0, 80 - file.name.length);
        scored.push({file, score, snippet: snippet || undefined});
    }
    const ranked = scored.sort((a, b) => b.score - a.score
        || a.file.name.length - b.file.name.length
        || a.file.path.localeCompare(b.file.path))
        .map((x) => ({...x.file, snippet: x.snippet}));
    return rankByWeight(ranked, rules).slice(0, MAX_RESULTS);
}

// === 向量相似命中文档 ===
// 在全文索引上建 512 维特征哈希向量，余弦相似度允许多个词部分命中；
// 与文件名/图片索引分相加，保证精确文件名仍然优先。
function rankFilesByVector(
    files: QuickFile[],
    contentByPath: Map<string, MarkdownContentFile>,
    vectorCorpus: VectorCorpus,
    query: string,
    imageByPath?: Map<string, ImageSearchEntry>,
    rules: readonly WeightRule[] = [],
): QuickResult[] {
    const parsed = parseQuery(query);
    if (!parsed.tokens.length) return rankFiles(files, query, imageByPath, rules);
    const hitByPath = new Map(vectorQueryHits(vectorCorpus, query).map(hit => [hit.path, hit]));
    const queryTerms = vectorQueryTerms(query);
    const scored: Array<{file: QuickFile; score: number; snippet?: string}> = [];
    for (const file of files) {
        if (parsed.ext && extname(file.name) !== parsed.ext) continue;
        if (parsed.excludes.some((x) => file.lowerPath.includes(x))) continue;
        const content = contentByPath.get(file.path);
        const imageEntry = imageByPath?.get(file.path);
        let nameScore = 0;
        let nameHit = false;
        let snippet = "";
        for (const token of parsed.tokens) {
            const s = fuzzyScore(file, token);
            if (s > 0) {
                nameScore += s;
                nameHit = true;
            }
            const im = imageMatch(imageEntry, token);
            if (im) {
                nameScore += im.score;
                if (!snippet) snippet = im.snippet;
            }
        }
        const vectorHit = hitByPath.get(file.path);
        const vectorScore = vectorHit ? vectorHit.score * 1400 : 0;
        if (!nameHit && !vectorScore && !snippet) continue;
        let score = nameScore + vectorScore;
        if (!snippet && vectorScore && content) {
            const lower = content.lower;
            for (const term of queryTerms) {
                const at = lower.indexOf(term);
                if (at >= 0) {
                    snippet = makeSnippet(content.text, at, term.length);
                    break;
                }
            }
            if (!snippet && content.text) snippet = `${content.text.replace(/\s+/g, " ").trim().slice(0, 120)}…`;
        }
        score += Math.max(0, 80 - file.name.length);
        scored.push({file, score, snippet: snippet || undefined});
    }
    const ranked = scored.sort((a, b) => b.score - a.score
        || a.file.name.length - b.file.name.length
        || a.file.path.localeCompare(b.file.path))
        .map((x) => ({...x.file, snippet: x.snippet}));
    return rankByWeight(ranked, rules).slice(0, MAX_RESULTS);
}

/**
 * 打开快速切换对话框。
 * @param onOpen 选中文件后的打开回调（由插件注入 openFileTab）
 * @param initialQuery 可选初始关键词（供命令/测试复用）
 * @param options imageOnly=true 时只列图片，用于「搜索图片」入口
 */
export function openQuickSwitcherDialog(onOpen: (path: string) => void, initialQuery = "", options: QuickSwitcherOptions = {}, plugin?: any): void {
    const imageOnly = !!options.imageOnly;
    const weightRules = weightRulesFromSetting(plugin?.config?.searchWeightRules);
    const dialog = new Dialog({
        title: imageOnly ? "搜索图片" : "快速切换",
        width: "760px",
        height: "70vh",
        content: `<div class="b3-dialog__content syfe-quick-switcher">
            <div class="syfe-quick-switcher__bar">
                <input class="b3-text-field syfe-quick-switcher__input" type="text"
                    placeholder="${imageOnly ? "按图片文件名、AI 描述、标签或 OCR 文字搜索…" : "搜索文件… 支持空格分词、&quot;短语&quot;、-排除、.md 过滤"}"
                    autocomplete="off" spellcheck="false">
                <button class="syfe-quick-switcher__scope" type="button" title="Tab：在全库搜索与当前文件内搜索之间切换" aria-pressed="false"${imageOnly ? " hidden" : ""}>当前文件</button>
                <label class="syfe-quick-switcher__mode" title="读取 Markdown 正文，按内容命中并显示摘要"${imageOnly ? " hidden" : ""}>
                    <input type="checkbox" class="syfe-quick-switcher__content-toggle"> 全文
                </label>
                <label class="syfe-quick-switcher__mode" title="在全文索引上做特征哈希向量余弦相似度排序，支持部分词项相近命中"${imageOnly ? " hidden" : ""}>
                    <input type="checkbox" class="syfe-quick-switcher__vector-toggle"> 向量
                </label>
            </div>
            <div class="syfe-quick-switcher__meta">正在建立文件索引…</div>
            <div class="syfe-quick-switcher__body">
                <div class="syfe-quick-switcher__list" role="listbox"></div>
                <div class="syfe-quick-switcher__preview" aria-live="polite"></div>
            </div>
            <div class="syfe-quick-switcher__hints" aria-live="polite"></div>
        </div>`,
    });
    const input = dialog.element.querySelector<HTMLInputElement>(".syfe-quick-switcher__input")!;
    const scopeBtn = dialog.element.querySelector<HTMLButtonElement>(".syfe-quick-switcher__scope")!;
    const toggle = dialog.element.querySelector<HTMLInputElement>(".syfe-quick-switcher__content-toggle")!;
    const vectorToggle = dialog.element.querySelector<HTMLInputElement>(".syfe-quick-switcher__vector-toggle")!;
    const contentLabel = toggle.closest("label") as HTMLElement | null;
    const vectorLabel = vectorToggle.closest("label") as HTMLElement | null;
    const meta = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__meta")!;
    const list = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__list")!;
    const preview = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__preview")!;
    const hints = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__hints")!;
    const vaultPlaceholder = input.getAttribute("placeholder") || "";

    let mode: "vault" | "file" = "vault";
    let files: QuickFile[] = [];
    let results: QuickResult[] = [];
    let active = 0;
    let ready = false;
    let recentPaths = loadRecentPaths();
    let previewToken = 0;
    const previewCache = new Map<string, string>();
    let truncated = false;
    let contentMode = false;
    let contentReady = false;
    let contentBuilding = false;
    let contentTruncated = false;
    let contentProgress = "";
    let contentBuildToken = 0;
    let contentByPath = new Map<string, MarkdownContentFile>();
    let corpus: Bm25Corpus<MarkdownContentFile> | null = null;
    let vectorMode = false;
    let vectorBuilding = false;
    let vectorCorpus: VectorCorpus | null = null;
    let imageByPath = new Map<string, ImageSearchEntry>();
    let imageReady = false;
    let imageBuilding = false;
    let imageIndexCount = 0;

    // 当前文件内搜索状态：只读已有文本，按行返回匹配并支持跳行。
    let fileTarget = "";
    let fileText = "";
    let fileLines: string[] = [];
    let fileMatches: FileMatch[] = [];
    let fileLoading = false;
    let fileError = "";
    let fileToken = 0;

    // 查询历史：与统一搜索的持久化历史独立，Alt+↑/↓ 在快速切换里回放。
    let history = loadQueryHistory();
    let historyIndex = -1;
    let creating = false;

    const getVisibleDoc = (): {path: string; text: string} | null => {
        if (!plugin || typeof plugin.getOpenedTab !== "function") return null;
        try {
            const info = getVisibleMarkdownContent(plugin);
            return info ? {path: info.path, text: String(info.text ?? "")} : null;
        } catch {
            return null;
        }
    };

    const previewHeader = (file: QuickResult) => `<div class="syfe-quick-switcher__preview-head">
        <div class="syfe-quick-switcher__preview-name">${escapeHTML(file.name)}</div>
        <div class="syfe-quick-switcher__preview-path">${escapeHTML(dirname(file.path))}</div>
    </div>`;

    const updatePreview = async (file?: QuickResult) => {
        const token = ++previewToken;
        if (mode !== "vault") return;
        if (!file) {
            preview.innerHTML = `<div class="syfe-quick-switcher__preview-empty">选中文件后在这里预览</div>`;
            return;
        }
        if (isImageFile(file.path)) {
            const assetAt = file.path.indexOf("/assets/");
            const url = encodeURI(assetAt >= 0 ? file.path.slice(assetAt) : file.path);
            preview.innerHTML = `${previewHeader(file)}<img class="syfe-quick-switcher__preview-image" src="${escapeHTML(url)}" alt="">`;
            return;
        }
        const ext = extname(file.path).toLowerCase();
        if (ext !== ".md" && ext !== ".markdown" && ext !== ".txt") {
            preview.innerHTML = `${previewHeader(file)}<div class="syfe-quick-switcher__preview-empty">${ext || "该类型"} 文件，暂无文本预览</div>`;
            return;
        }
        const cached = previewCache.get(file.path);
        if (cached !== undefined) {
            preview.innerHTML = `${previewHeader(file)}<pre class="syfe-quick-switcher__preview-text">${escapeHTML(cached)}</pre>`;
            return;
        }
        preview.innerHTML = `${previewHeader(file)}<div class="syfe-quick-switcher__preview-empty">读取中…</div>`;
        try {
            const raw = await readTextFile(file.path);
            if (token !== previewToken || !preview.isConnected) return;
            const body = String(raw || "")
                .replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "")
                .replace(/\r\n/g, "\n")
                .trim();
            const text = body.length > 2400 ? `${body.slice(0, 2400)}\n…` : body;
            previewCache.set(file.path, text);
            preview.innerHTML = `${previewHeader(file)}<pre class="syfe-quick-switcher__preview-text">${escapeHTML(text || "（空文件）")}</pre>`;
        } catch (e) {
            if (token !== previewToken) return;
            preview.innerHTML = `${previewHeader(file)}<div class="syfe-quick-switcher__preview-empty">读取失败：${escapeHTML((e as Error)?.message || String(e))}</div>`;
        }
    };

    const updateFilePreview = (match?: FileMatch) => {
        const token = ++previewToken;
        if (mode !== "file" || token !== previewToken) return;
        if (!match) {
            preview.innerHTML = `<div class="syfe-quick-switcher__preview-empty">选中匹配行后在这里预览上下文</div>`;
            return;
        }
        const tokens = parseQuery(input.value).tokens;
        const start = Math.max(0, match.line - 1 - 6);
        const end = Math.min(fileLines.length, match.line + 6);
        const rows: string[] = [];
        for (let i = start; i < end; i++) {
            const current = i === match.line - 1;
            const line = fileLines[i] || " ";
            const code = current ? highlightExcerptHtml(line, tokens) : escapeHTML(line);
            rows.push(`<div class="syfe-quick-switcher__preview-line${current ? " is-current" : ""}" data-line="${i + 1}"><span class="syfe-quick-switcher__preview-lineno">${i + 1}</span><span class="syfe-quick-switcher__preview-code">${code || " "}</span></div>`);
        }
        preview.innerHTML = `<div class="syfe-quick-switcher__preview-head">
            <div class="syfe-quick-switcher__preview-name">${escapeHTML(basename(fileTarget))} · 第 ${match.line} 行</div>
            <div class="syfe-quick-switcher__preview-path">${escapeHTML(dirname(fileTarget))}</div>
        </div><div class="syfe-quick-switcher__preview-context">${rows.join("")}</div>`;
    };

    const updateHints = () => {
        if (imageOnly) {
            hints.innerHTML = `<span><kbd>↑↓</kbd> 导航</span><span><kbd>↵</kbd> 打开</span><span><kbd>Esc</kbd> 关闭</span>`;
            return;
        }
        hints.innerHTML = mode === "file"
            ? `<span><kbd>↑↓</kbd> 选择匹配行</span><span><kbd>↵</kbd> 跳到该行</span><span><kbd>Tab</kbd> 切回全库</span><span><kbd>Alt+↑↓</kbd> 历史查询</span><span><kbd>Esc</kbd> 返回</span>`
            : `<span><kbd>↑↓</kbd> 导航</span><span><kbd>↵</kbd> 打开</span><span><kbd>Tab</kbd> 当前文件</span><span><kbd>Alt+↵</kbd> 插入双链</span><span><kbd>Shift+↵</kbd> 新建笔记</span><span><kbd>Alt+↑↓</kbd> 历史</span>`;
    };

    const setActive = (next: number) => {
        const count = mode === "file" ? fileMatches.length : results.length;
        if (!count) {
            if (mode === "file") updateFilePreview(undefined);
            else void updatePreview(undefined);
            return;
        }
        active = (next + count) % count;
        list.querySelectorAll<HTMLElement>(".syfe-quick-switcher__item").forEach((el, i) => {
            el.classList.toggle("is-active", i === active);
            if (i === active) el.scrollIntoView({block: "nearest"});
        });
        if (mode === "file") updateFilePreview(fileMatches[active]);
        else void updatePreview(results[active]);
    };

    const openAt = (index: number) => {
        if (mode === "file") {
            const match = fileMatches[index];
            if (!match || !fileTarget) return;
            rememberQuery(input.value);
            const path = fileTarget;
            const line = match.line;
            dialog.destroy();
            if (plugin && typeof plugin.openFileAtLine === "function") plugin.openFileAtLine(path, line);
            else onOpen(path);
            return;
        }
        const file = results[index];
        if (!file) return;
        rememberQuery(input.value);
        rememberRecentPath(file.path);
        recentPaths = loadRecentPaths();
        dialog.destroy();
        onOpen(file.path);
    };

    const insertLinkForSelected = () => {
        if (mode !== "vault") return;
        const file = results[active];
        if (!file) return;
        const link = linkMarkdownForFile(file);
        let inserted = false;
        if (plugin) {
            try {
                inserted = insertMarkdownIntoVisibleTab(plugin, link);
            } catch {
                inserted = false;
            }
        }
        if (!inserted) {
            showMessage("没有可见的 Markdown 编辑区可插入链接", 2600, "info");
            return;
        }
        rememberQuery(input.value);
        rememberRecentPath(file.path);
        dialog.destroy();
    };

    const createNoteFromQuery = async () => {
        if (creating || mode !== "vault") return;
        const raw = input.value.trim();
        if (!raw) {
            showMessage("先输入要新建的笔记标题", 2200, "info");
            return;
        }
        const quoted = raw.replace(/"([^"]+)"/g, "$1");
        let cleaned = quoted.split(/\s+/)
            .filter(tok => !/^\.[a-z0-9]{1,12}$/i.test(tok))
            .map(tok => tok.startsWith("-") ? tok.slice(1) : tok)
            .filter(Boolean)
            .join(" ");
        cleaned = cleaned.replace(/\.(?:md|markdown)$/i, "").trim();
        const title = (sanitizeFilename(cleaned || quoted).trim().slice(0, 80)) || "未命名笔记";
        creating = true;
        try {
            const taken = new Set(files.map(f => f.lowerPath));
            let candidate = joinPath("/data", `${title}.md`);
            let suffix = 2;
            while (taken.has(candidate.toLowerCase())) candidate = joinPath("/data", `${title}-${suffix++}.md`);
            await writeFile(candidate, `# ${title}\n`);
            try { plugin?.refreshFileTrees?.(); } catch { /* 文件树刷新失败不影响打开 */ }
            rememberQuery(input.value);
            rememberRecentPath(candidate);
            dialog.destroy();
            showMessage(`已新建笔记：${candidate}`, 3000, "info");
            onOpen(candidate);
        } catch (e) {
            creating = false;
            showMessage(`新建笔记失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const updateMeta = () => {
        if (mode === "file") {
            const name = basename(fileTarget) || "当前文件";
            if (fileLoading) {
                meta.textContent = `文件内搜索 · ${name} · 读取中…`;
                return;
            }
            if (fileError) {
                meta.textContent = `文件内搜索 · ${name} · 不可用：${fileError}`;
                return;
            }
            if (!input.value.trim()) {
                meta.textContent = `文件内搜索 · ${name} · ${fileLines.length} 行 · 输入关键词开始搜索`;
                return;
            }
            meta.textContent = `文件内搜索 · ${name} · ${fileMatches.length} 处匹配 / ${fileLines.length} 行`;
            return;
        }
        if (!ready) return;
        if (contentBuilding) {
            meta.textContent = `正在建立全文索引… ${contentProgress}`;
            return;
        }
        const query = input.value.trim();
        if (vectorBuilding) {
            meta.textContent = `正在建立向量索引… ${contentProgress}`;
            return;
        }
        const contentSuffix = vectorMode
            ? ` · 向量${contentTruncated ? "（索引已截断）" : ""} · 余弦`
            : contentMode
                ? ` · 全文${contentTruncated ? "（索引已截断）" : ""} · BM25`
                : "";
        const imageSuffix = imageBuilding
            ? " · 正在读取图片 AI 索引…"
            : imageReady && imageIndexCount > 0
                ? ` · 图片 AI 索引 ${imageIndexCount}`
                : "";
        meta.textContent = query
            ? `${results.length} 个结果 · ${files.length} 个文件${truncated ? "（索引已截断）" : ""}${contentSuffix}${imageSuffix}`
            : `${files.length} 个文件${truncated ? "（索引已截断）" : ""} · ${recentPaths.length ? "最近优先 · " : ""}输入关键词开始筛选${contentSuffix}${imageSuffix}`;
    };

    const render = () => {
        if (!ready || mode !== "vault") return;
        for (const file of files) file.imageIndexed = imageByPath.has(file.path);
        const query = input.value.trim();
        if (vectorMode && contentReady && !vectorCorpus && !vectorBuilding) {
            vectorBuilding = true;
            updateMeta();
            const buildToken = contentBuildToken;
            window.setTimeout(() => {
                if (!input.isConnected || buildToken !== contentBuildToken) return;
                vectorCorpus = buildVectorCorpus(Array.from(contentByPath.values()).map(f => ({path: f.path, text: f.text})));
                vectorBuilding = false;
                render();
            }, 20);
        }
        const useVector = vectorMode && contentReady && !!vectorCorpus && query.length >= 2;
        const useContent = contentMode && contentReady && query.length >= 2 && !!corpus;
        results = useVector
            ? rankFilesByVector(files, contentByPath, vectorCorpus!, query, imageByPath, weightRules)
            : useContent
                ? rankFilesWithContent(files, contentByPath, corpus!, query, imageByPath, weightRules)
                : rankFiles(files, query, imageByPath, weightRules);
        // 空查询时把最近打开过的文件排在前面；输入关键词后仍按相关度。
        if (!query && recentPaths.length) {
            const rank = new Map(recentPaths.map((p, i) => [p, i]));
            results.sort((a, b) => (rank.get(a.path) ?? 9999) - (rank.get(b.path) ?? 9999));
        }
        updateMeta();
        if (!results.length) {
            list.innerHTML = `<div class="syfe-quick-switcher__empty">${imageOnly ? "没有匹配的图片" : "没有匹配的文件"}</div>`;
            void updatePreview(undefined);
            return;
        }
        const recentSet = new Set(recentPaths);
        list.innerHTML = results.map((file, i) => {
            const dir = dirname(file.path);
            const recentBadge = !query && recentSet.has(file.path) ? '<span class="syfe-quick-switcher__badge syfe-quick-switcher__badge--recent">最近</span>' : "";
            return `<div class="syfe-quick-switcher__item${i === 0 ? " is-active" : ""}" data-index="${i}" role="option">
                ${fileIconHTML(file.name)}
                <div class="syfe-quick-switcher__main">
                    <div class="syfe-quick-switcher__name">${escapeHTML(file.name)}${recentBadge}${file.imageIndexed ? '<span class="syfe-quick-switcher__badge">AI 图片</span>' : ""}</div>
                    <div class="syfe-quick-switcher__path">${escapeHTML(dir)}</div>
                    ${file.snippet ? `<div class="syfe-quick-switcher__snippet">${escapeHTML(file.snippet)}</div>` : ""}
                </div>
            </div>`;
        }).join("");
        setActive(0);
    };

    const renderFile = () => {
        if (mode !== "file") return;
        const query = input.value.trim();
        fileMatches = [];
        const name = basename(fileTarget) || "当前文件";
        if (fileLoading) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">正在读取 ${escapeHTML(name)}…</div>`;
            updateFilePreview(undefined);
            return;
        }
        if (fileError) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">文件内搜索不可用：${escapeHTML(fileError)}</div>`;
            updateFilePreview(undefined);
            return;
        }
        if (!query) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">输入关键词搜索 ${escapeHTML(name)} 的内容</div>`;
            updateFilePreview(undefined);
            return;
        }
        const parsed = parseQuery(query);
        const tokens = parsed.tokens;
        if (!tokens.length) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">输入关键词搜索当前文件（支持空格分词、&quot;短语&quot;、-排除）</div>`;
            updateFilePreview(undefined);
            return;
        }
        const lowerText = fileText.toLowerCase();
        const excluded = parsed.excludes.find(ex => lowerText.includes(ex));
        if (excluded) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">当前文件命中排除词 ${escapeHTML(excluded)}，已跳过</div>`;
            updateFilePreview(undefined);
            return;
        }
        if (!tokens.every(t => lowerText.includes(t))) {
            updateMeta();
            list.innerHTML = `<div class="syfe-quick-switcher__empty">没有匹配的行</div>`;
            updateFilePreview(undefined);
            return;
        }
        for (let i = 0; i < fileLines.length; i++) {
            const line = fileLines[i] || "";
            const lowerLine = line.toLowerCase();
            if (!tokens.some(t => lowerLine.includes(t))) continue;
            fileMatches.push({line: i + 1, raw: line, excerpt: excerptAroundMatch(line, tokens)});
            if (fileMatches.length >= MAX_RESULTS) break;
        }
        updateMeta();
        if (!fileMatches.length) {
            list.innerHTML = `<div class="syfe-quick-switcher__empty">没有匹配的行</div>`;
            updateFilePreview(undefined);
            return;
        }
        list.innerHTML = fileMatches.map((match, i) => `<div class="syfe-quick-switcher__item syfe-quick-switcher__item--file${i === 0 ? " is-active" : ""}" data-index="${i}" role="option">
            <span class="syfe-quick-switcher__lineno">L${match.line}</span>
            <div class="syfe-quick-switcher__main">
                <div class="syfe-quick-switcher__snippet syfe-quick-switcher__snippet--match">${highlightExcerptHtml(match.excerpt.trim() || " ", tokens)}</div>
            </div>
        </div>`).join("");
        setActive(0);
    };

    const renderCurrent = () => {
        if (mode === "file") renderFile();
        else render();
    };

    const loadFileTarget = async () => {
        const token = ++fileToken;
        fileLoading = true;
        fileError = "";
        updateMeta();
        list.innerHTML = `<div class="syfe-quick-switcher__empty">正在读取文件内容…</div>`;
        preview.innerHTML = `<div class="syfe-quick-switcher__preview-empty">选中匹配行后在这里预览上下文</div>`;
        try {
            const visible = getVisibleDoc();
            let text = "";
            if (visible && normalizePath(visible.path) === normalizePath(fileTarget)) {
                text = visible.text;
            } else {
                text = String(await readTextFile(fileTarget) || "");
                if (/^\s*\{\s*"code"\s*:\s*404\b/.test(text)) throw new Error("文件不存在");
            }
            if (token !== fileToken || mode !== "file") return;
            fileText = text.replace(/\r\n?/g, "\n");
            fileLines = fileText.split("\n");
            fileLoading = false;
            renderFile();
        } catch (e) {
            if (token !== fileToken || mode !== "file") return;
            fileLoading = false;
            fileError = (e as Error)?.message || String(e);
            renderFile();
        }
    };

    const switchMode = (next: "vault" | "file") => {
        if (imageOnly || next === mode) return;
        if (next === "file") {
            let target = "";
            const selected = results[active];
            if (selected) {
                if (!isTextSearchPath(selected.path)) {
                    showMessage("当前结果不是可搜索的文本文件", 2400, "info");
                    return;
                }
                target = selected.path;
            } else {
                const visible = getVisibleDoc();
                if (!visible?.path || !isTextSearchPath(visible.path)) {
                    showMessage("没有可搜索的当前文件", 2400, "info");
                    return;
                }
                target = visible.path;
            }
            mode = "file";
            fileTarget = target;
            fileText = "";
            fileLines = [];
            fileMatches = [];
            fileLoading = true;
            fileError = "";
            active = 0;
            scopeBtn.textContent = "全库";
            scopeBtn.classList.add("is-active");
            scopeBtn.setAttribute("aria-pressed", "true");
            scopeBtn.title = "Tab：切回全库搜索";
            if (contentLabel) contentLabel.hidden = true;
            if (vectorLabel) vectorLabel.hidden = true;
            input.placeholder = `在 ${basename(fileTarget)} 中搜索…`;
            updateHints();
            void loadFileTarget();
            input.focus();
            return;
        }
        fileToken++;
        mode = "vault";
        fileTarget = "";
        fileText = "";
        fileLines = [];
        fileMatches = [];
        fileLoading = false;
        fileError = "";
        active = 0;
        scopeBtn.textContent = "当前文件";
        scopeBtn.classList.remove("is-active");
        scopeBtn.setAttribute("aria-pressed", "false");
        scopeBtn.title = "Tab：搜索当前文件内容";
        if (contentLabel) contentLabel.hidden = false;
        if (vectorLabel) vectorLabel.hidden = false;
        input.placeholder = vaultPlaceholder;
        updateHints();
        if (contentMode || vectorMode) startContentIndex();
        render();
        input.focus();
    };

    const startContentIndex = () => {
        if ((!contentMode && !vectorMode) || contentReady || contentBuilding || !ready) return;
        contentBuilding = true;
        contentProgress = "0/…";
        const token = ++contentBuildToken;
        if (mode === "vault") updateMeta();
        void loadMarkdownContentIndex(
            files.map((f) => f.path),
            (done, total) => {
                if (token !== contentBuildToken) return;
                contentProgress = `${done}/${total}`;
                if (contentBuilding && mode === "vault") updateMeta();
            },
            () => token !== contentBuildToken || !input.isConnected,
        ).then((index) => {
            if (token !== contentBuildToken || !input.isConnected) return;
            contentBuilding = false;
            if (!index) {
                if (mode === "vault") updateMeta();
                return;
            }
            contentByPath = new Map(index.files.map((f) => [f.path, f]));
            corpus = buildBm25Corpus(index.files);
            vectorCorpus = null;
            contentReady = true;
            contentTruncated = index.truncated;
            if (mode === "vault") render();
            else updateMeta();
        }).catch((e) => {
            if (token !== contentBuildToken) return;
            contentBuilding = false;
            meta.textContent = `全文索引失败：${(e as Error)?.message || e}`;
        });
    };

    const cycleHistory = (dir: 1 | -1) => {
        if (!history.length) return;
        historyIndex = (historyIndex + dir + history.length) % history.length;
        input.value = history[historyIndex];
        if (mode === "file") renderFile();
        else render();
        input.select();
    };

    input.addEventListener("input", () => {
        historyIndex = -1;
        renderCurrent();
    });
    toggle.addEventListener("change", () => {
        if (mode !== "vault") return;
        contentMode = toggle.checked;
        if (!contentMode) {
            if (!vectorMode) {
                contentBuildToken++;
                contentBuilding = false;
            }
        } else {
            startContentIndex();
        }
        render();
    });
    vectorToggle.addEventListener("change", () => {
        if (mode !== "vault") return;
        vectorMode = vectorToggle.checked;
        if (vectorMode) {
            startContentIndex();
        } else {
            vectorBuilding = false;
        }
        render();
    });
    scopeBtn.addEventListener("click", () => {
        switchMode(mode === "vault" ? "file" : "vault");
        input.focus();
    });
    input.addEventListener("keydown", (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        const vimNav = plugin?.config?.searchVimNavigation === true;
        const ctrl = e.ctrlKey || e.metaKey;
        if (e.key === "Tab") {
            e.preventDefault();
            switchMode(mode === "vault" ? "file" : "vault");
            return;
        }
        if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            cycleHistory(e.key === "ArrowUp" ? 1 : -1);
            return;
        }
        if (vimNav && ctrl && !e.altKey) {
            const key = e.key.toLowerCase();
            if (key === "j" || key === "n") {
                e.preventDefault();
                setActive(active + 1);
                return;
            }
            if (key === "k" || key === "p") {
                e.preventDefault();
                setActive(active - 1);
                return;
            }
        }
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive(active + 1);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive(active - 1);
        } else if (e.key === "Enter") {
            e.preventDefault();
            if (mode === "file") {
                if (!e.altKey && !e.shiftKey) openAt(active);
            } else if (e.altKey) {
                insertLinkForSelected();
            } else if (e.shiftKey) {
                void createNoteFromQuery();
            } else {
                openAt(active);
            }
        } else if (e.key === "Escape") {
            e.preventDefault();
            if (mode === "file") switchMode("vault");
            else dialog.destroy();
        }
    });
    list.addEventListener("mousemove", (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(".syfe-quick-switcher__item");
        if (!item) return;
        const index = Number(item.dataset.index);
        if (Number.isFinite(index)) setActive(index);
    });
    list.addEventListener("click", (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>(".syfe-quick-switcher__item");
        if (!item) return;
        const index = Number(item.dataset.index);
        if (Number.isFinite(index)) openAt(index);
    });

    updateHints();
    input.value = initialQuery;
    input.focus();
    input.select();

    const startImageOnlyIndex = () => {
        imageBuilding = true;
        updateMeta();
        // 图片搜索不扫描 /data 文档树（大库 readDir 会卡到分钟级），
        // 直接查 assets 表拿图片，再并入 AI 清单里可能存在的挂载图片。
        void Promise.all([
            loadImageIndexManifest(plugin).catch(() => new Map<string, ImageAiIndex>()),
            querySQL("SELECT path FROM assets LIMIT 20000").catch(() => [] as any[]),
        ]).then(([manifest, rows]) => {
            if (!input.isConnected) return;
            const paths: string[] = [];
            const assetPaths = new Set<string>();
            for (const row of rows) {
                const rel = String(row?.path || "");
                if (rel.startsWith("assets/")) {
                    const path = `/data/${rel}`;
                    if (!isImageFile(path)) continue;
                    paths.push(path);
                    assetPaths.add(path);
                }
            }
            for (const imagePath of manifest.keys()) {
                // assets 里的图以 assets 表为准（删掉的图不要留在搜索结果里）；
                // 挂载目录图片不在 assets 表，按清单保留
                if (imagePath.startsWith("/data/assets/") && !assetPaths.has(imagePath)) continue;
                if (isImageFile(imagePath)) paths.push(imagePath);
            }
            files = makeQuickFiles(paths);
            truncated = paths.length > MAX_INDEX_FILES;
            imageByPath = new Map(Array.from(manifest, ([path, imageIndex]) => [path, entryOf(imageIndex)]));
            imageIndexCount = files.filter(file => imageByPath.has(file.path)).length;
            imageReady = true;
            imageBuilding = false;
            ready = true;
            render();
        }).catch(() => {
            if (!input.isConnected) return;
            ready = true;
            imageReady = true;
            imageBuilding = false;
            render();
        });
    };

    if (imageOnly) {
        startImageOnlyIndex();
        return;
    }

    void getLinkIndex().then((index) => {
        if (!input.isConnected) return;             // 索引回来前对话框已关闭
        const paths = new Set<string>();
        for (const values of index.byName.values()) {
            for (const path of values) paths.add(path);
        }
        const allPaths = Array.from(paths);
        // * _index.json 是图片 AI 索引，不作为普通文件展示/打开；图片搜索只保留图片
        const visiblePaths = allPaths.filter(path =>
            !isImageAiIndexPath(path) && (!imageOnly || isImageFile(path)));
        files = visiblePaths.slice(0, MAX_INDEX_FILES).map((path) => {
            const name = path.split(/[\\/]/).pop() || path;
            const lowerName = name.toLowerCase();
            return {
                path,
                name,
                lowerName,
                lowerPath: path.toLowerCase(),
                stem: lowerName.replace(/\.[^.]+$/, ""),
            };
        }).sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
        truncated = index.truncated || visiblePaths.length > MAX_INDEX_FILES;
        ready = true;
        render();
        if (contentMode) startContentIndex();

        // 按图片所在目录扫 *_index.json，不依赖 getLinkIndex 的 5 分钟缓存，
        // 保证「刚识图生成索引 → 立即搜图」能命中
        imageBuilding = true;
        if (mode === "vault") updateMeta();
        void loadImageIndexEntries(plugin, files.map(f => f.path)).then((loaded) => {
            if (!input.isConnected) return;
            imageByPath = new Map(Array.from(loaded, ([path, imageIndex]) => [path, entryOf(imageIndex)]));
            imageIndexCount = files.filter(file => imageByPath.has(file.path)).length;
            imageReady = true;
            imageBuilding = false;
            if (mode === "vault") render();
            else updateMeta();
        }).catch(() => {
            if (!input.isConnected) return;
            imageBuilding = false;
            imageReady = true;
            if (mode === "vault") updateMeta();
        });
    }).catch(() => {
        if (!input.isConnected) return;
        meta.textContent = "文件索引不可用";
        list.innerHTML = `<div class="syfe-quick-switcher__empty">无法读取文件索引</div>`;
    });
}