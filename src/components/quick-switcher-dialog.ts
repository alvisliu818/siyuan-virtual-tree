// 快速切换（Obsidian omnisearch 的轻量版）
//
// 默认按文件名/路径匹配；勾选「全文」后才会读取 Markdown 正文建立索引，
// 正文命中按 **BM25** 打分（IDF + 文档长度归一），并按得分显示摘要片段。
// 不引入 MiniSearch：正文索引本来就有上限（≤300 篇），BM25 在这里几十行就够，
// 多一个依赖反而拖慢启动。
import {Dialog} from "siyuan";
import {getLinkIndex} from "../utils/wikilink";
import {fileIconHTML} from "../utils/icons";
import {dirname, extname} from "../utils/path";
import {loadMarkdownContentIndex, type MarkdownContentFile} from "../utils/markdown-content-index";
import {buildBm25Corpus, bm25TermScore, type Bm25Corpus} from "../utils/bm25";

const MAX_RESULTS = 60;
const MAX_INDEX_FILES = 20000;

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
}

interface QuickResult extends QuickFile {
    snippet?: string;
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

function rankFiles(files: QuickFile[], query: string): QuickFile[] {
    const parsed = parseQuery(query);
    if (!parsed.tokens.length && !parsed.excludes.length && !parsed.ext) {
        return files.slice(0, MAX_RESULTS);
    }
    const scored: Array<{file: QuickFile; score: number}> = [];
    for (const file of files) {
        if (parsed.ext && extname(file.name) !== parsed.ext) continue;
        if (parsed.excludes.some((x) => file.lowerPath.includes(x))) continue;
        let score = 0;
        let ok = true;
        for (const token of parsed.tokens) {
            const s = fuzzyScore(file, token);
            if (s < 0) {
                ok = false;
                break;
            }
            score += s;
        }
        if (!ok) continue;
        // 短文件名在同等命中的情况下更可能是用户想找的那个
        score += Math.max(0, 80 - file.name.length);
        scored.push({file, score});
    }
    scored.sort((a, b) => b.score - a.score
        || a.file.name.length - b.file.name.length
        || a.file.path.localeCompare(b.file.path));
    return scored.slice(0, MAX_RESULTS).map((x) => x.file);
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

// === 正文命中的打分 ===
// 语料就是当前正文索引（≤300 篇 Markdown）。BM25 本体在 utils/bm25.ts：
// 中文没有分词，这里把「整个查询词」当成 term、子串次数当 tf；df 按 term 惰性缓存，
// 用户逐字输入的每个前缀只需要扫一遍语料。
function rankFilesWithContent(
    files: QuickFile[],
    contentByPath: Map<string, MarkdownContentFile>,
    corpus: Bm25Corpus<MarkdownContentFile>,
    query: string,
): QuickResult[] {
    const parsed = parseQuery(query);
    if (!parsed.tokens.length) return rankFiles(files, query);
    const scored: Array<{file: QuickFile; score: number; snippet?: string}> = [];
    for (const file of files) {
        if (parsed.ext && extname(file.name) !== parsed.ext) continue;
        if (parsed.excludes.some((x) => file.lowerPath.includes(x))) continue;
        const content = contentByPath.get(file.path);
        let score = 0;
        let ok = true;
        let snippet = "";
        for (const token of parsed.tokens) {
            const nameScore = fuzzyScore(file, token);
            const hit = content ? content.lower.indexOf(token) : -1;
            if (nameScore < 0 && hit < 0) {
                ok = false;
                break;
            }
            if (nameScore > 0) score += nameScore;
            if (hit >= 0 && content) {
                const tf = countOccurrences(content.lower, token, 40);
                const bm = bm25TermScore(corpus, content, token, tf);
                score += CONTENT_BASE + bm * BM25_WEIGHT;
                if (!snippet) snippet = makeSnippet(content.text, hit, token.length);
            }
        }
        if (!ok) continue;
        score += Math.max(0, 80 - file.name.length);
        scored.push({file, score, snippet: snippet || undefined});
    }
    scored.sort((a, b) => b.score - a.score
        || a.file.name.length - b.file.name.length
        || a.file.path.localeCompare(b.file.path));
    return scored.slice(0, MAX_RESULTS).map((x) => ({
        ...x.file,
        snippet: x.snippet,
    }));
}

/**
 * 打开快速切换对话框。
 * @param onOpen 选中文件后的打开回调（由插件注入 openFileTab）
 * @param initialQuery 可选初始关键词（供命令/测试复用）
 */
export function openQuickSwitcherDialog(onOpen: (path: string) => void, initialQuery = ""): void {
    const dialog = new Dialog({
        title: "快速切换",
        width: "760px",
        height: "70vh",
        content: `<div class="b3-dialog__content syfe-quick-switcher">
            <div class="syfe-quick-switcher__bar">
                <input class="b3-text-field syfe-quick-switcher__input" type="text"
                    placeholder="搜索文件… 支持空格分词、&quot;短语&quot;、-排除、.md 过滤"
                    autocomplete="off" spellcheck="false">
                <label class="syfe-quick-switcher__mode" title="读取 Markdown 正文，按内容命中并显示摘要">
                    <input type="checkbox" class="syfe-quick-switcher__content-toggle"> 全文
                </label>
            </div>
            <div class="syfe-quick-switcher__meta">正在建立文件索引…</div>
            <div class="syfe-quick-switcher__list" role="listbox"></div>
        </div>`,
    });
    const input = dialog.element.querySelector<HTMLInputElement>(".syfe-quick-switcher__input")!;
    const toggle = dialog.element.querySelector<HTMLInputElement>(".syfe-quick-switcher__content-toggle")!;
    const meta = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__meta")!;
    const list = dialog.element.querySelector<HTMLElement>(".syfe-quick-switcher__list")!;

    let files: QuickFile[] = [];
    let results: QuickResult[] = [];
    let active = 0;
    let ready = false;
    let truncated = false;
    let contentMode = false;
    let contentReady = false;
    let contentBuilding = false;
    let contentTruncated = false;
    let contentProgress = "";
    let contentBuildToken = 0;
    let contentByPath = new Map<string, MarkdownContentFile>();
    let corpus: Bm25Corpus<MarkdownContentFile> | null = null;

    const setActive = (next: number) => {
        if (!results.length) return;
        active = (next + results.length) % results.length;
        list.querySelectorAll<HTMLElement>(".syfe-quick-switcher__item").forEach((el, i) => {
            el.classList.toggle("is-active", i === active);
            if (i === active) el.scrollIntoView({block: "nearest"});
        });
    };

    const openAt = (index: number) => {
        const file = results[index];
        if (!file) return;
        dialog.destroy();
        onOpen(file.path);
    };

    const updateMeta = () => {
        if (!ready) return;
        if (contentBuilding) {
            meta.textContent = `正在建立全文索引… ${contentProgress}`;
            return;
        }
        const query = input.value.trim();
        const contentSuffix = contentMode
            ? ` · 全文${contentTruncated ? "（索引已截断）" : ""} · BM25`
            : "";
        meta.textContent = query
            ? `${results.length} 个结果 · ${files.length} 个文件${truncated ? "（索引已截断）" : ""}${contentSuffix}`
            : `${files.length} 个文件${truncated ? "（索引已截断）" : ""} · 输入关键词开始筛选${contentSuffix}`;
    };

    const startContentIndex = () => {
        if (!contentMode || contentReady || contentBuilding || !ready) return;
        contentBuilding = true;
        contentProgress = "0/…";
        const token = ++contentBuildToken;
        updateMeta();
        void loadMarkdownContentIndex(
            files.map((f) => f.path),
            (done, total) => {
                if (token !== contentBuildToken) return;
                contentProgress = `${done}/${total}`;
                if (contentBuilding) updateMeta();
            },
            () => token !== contentBuildToken || !input.isConnected,
        ).then((index) => {
            if (token !== contentBuildToken || !input.isConnected) return;
            contentBuilding = false;
            if (!index) {
                updateMeta();
                return;
            }
            contentByPath = new Map(index.files.map((f) => [f.path, f]));
            corpus = buildBm25Corpus(index.files);
            contentReady = true;
            contentTruncated = index.truncated;
            render();
        }).catch((e) => {
            if (token !== contentBuildToken) return;
            contentBuilding = false;
            meta.textContent = `全文索引失败：${(e as Error)?.message || e}`;
        });
    };

    const render = () => {
        if (!ready) return;
        const query = input.value.trim();
        const useContent = contentMode && contentReady && query.length >= 2 && !!corpus;
        results = useContent
            ? rankFilesWithContent(files, contentByPath, corpus!, query)
            : rankFiles(files, query).map((file) => ({...file}));
        active = 0;
        updateMeta();
        if (!results.length) {
            list.innerHTML = `<div class="syfe-quick-switcher__empty">没有匹配的文件</div>`;
            return;
        }
        list.innerHTML = results.map((file, i) => {
            const dir = dirname(file.path);
            return `<div class="syfe-quick-switcher__item${i === 0 ? " is-active" : ""}" data-index="${i}" role="option">
                ${fileIconHTML(file.name)}
                <div class="syfe-quick-switcher__main">
                    <div class="syfe-quick-switcher__name">${escapeHTML(file.name)}</div>
                    <div class="syfe-quick-switcher__path">${escapeHTML(dir)}</div>
                    ${file.snippet ? `<div class="syfe-quick-switcher__snippet">${escapeHTML(file.snippet)}</div>` : ""}
                </div>
            </div>`;
        }).join("");
    };

    input.addEventListener("input", render);
    toggle.addEventListener("change", () => {
        contentMode = toggle.checked;
        if (!contentMode) {
            contentBuildToken++;
            contentBuilding = false;
        } else {
            startContentIndex();
        }
        render();
    });
    input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive(active + 1);
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive(active - 1);
        } else if (e.key === "Enter") {
            e.preventDefault();
            openAt(active);
        } else if (e.key === "Escape") {
            e.preventDefault();
            dialog.destroy();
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

    input.value = initialQuery;
    input.focus();
    input.select();

    void getLinkIndex().then((index) => {
        if (!input.isConnected) return;             // 索引回来前对话框已关闭
        const paths = new Set<string>();
        for (const values of index.byName.values()) {
            for (const path of values) paths.add(path);
        }
        files = Array.from(paths).slice(0, MAX_INDEX_FILES).map((path) => {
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
        truncated = index.truncated;
        ready = true;
        render();
        if (contentMode) startContentIndex();
    }).catch(() => {
        if (!input.isConnected) return;
        meta.textContent = "文件索引不可用";
        list.innerHTML = `<div class="syfe-quick-switcher__empty">无法读取文件索引</div>`;
    });
}
