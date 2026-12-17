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
}

interface ParsedQuery {
    text: string;
    file: string[];
    path: string[];
    ext: string[];
    tag: string[];
    content: string[];
}

interface SearchPrefs {
    history: string[];
    pinned: string[];
    weights: {local: number; everything: number; anytxt: number};
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function parseUnifiedQuery(input: string): ParsedQuery {
    const result: ParsedQuery = {text: "", file: [], path: [], ext: [], tag: [], content: []};
    const rest: string[] = [];
    const re = /(file|path|ext|tag|content):(?:"([^"]*)"|(\S+))/gi;
    let consumed = false;
    const stripped = String(input || "").replace(re, (_m, key: string, quoted?: string, plain?: string) => {
        consumed = true;
        const k = key.toLowerCase() as "file" | "path" | "ext" | "tag" | "content";
        const v = (quoted ?? plain ?? "").trim();
        if (v) result[k].push(v.toLowerCase());
        return " ";
    }).trim();
    if (consumed) result.text = stripped;
    else result.text = String(input || "").trim();
    // 没有使用字段语法时，支持裸 #tag
    const tagMatches = Array.from(result.text.matchAll(/(^|\s)#([\p{L}\p{N}_/-]+)/gu));
    for (const m of tagMatches) if (m[2]) result.tag.push(m[2].toLowerCase());
    result.text = result.text.replace(/(^|\s)#([\p{L}\p{N}_/-]+)/gu, " ").trim();
    return result;
}

function matchesQuery(hit: {name: string; path: string; ext?: string; tags?: string[]; content?: string}, q: ParsedQuery): boolean {
    const name = hit.name.toLowerCase();
    const path = hit.path.toLowerCase();
    for (const term of q.file) if (!name.includes(term)) return false;
    for (const term of q.path) if (!path.includes(term)) return false;
    for (const term of q.ext) {
        const clean = term.startsWith(".") ? term : `.${term}`;
        if ((hit.ext ?? extname(hit.name)).toLowerCase() !== clean) return false;
    }
    for (const term of q.tag) {
        const tags = hit.tags ?? [];
        if (!tags.some(t => t === term || t.startsWith(`${term}/`))) return false;
    }
    for (const term of q.content) if (!(hit.content ?? "").toLowerCase().includes(term)) return false;
    return true;
}

function scoreLocalHit(q: ParsedQuery, name: string, path: string, content: string): number {
    let score = 0;
    const text = q.text.toLowerCase();
    if (text) {
        const lowerName = name.toLowerCase();
        const lowerPath = path.toLowerCase();
        const lowerContent = content.toLowerCase();
        if (lowerName === text) score += 120;
        else if (lowerName.includes(text)) score += 60 + (lowerName.startsWith(text) ? 25 : 0);
        if (lowerPath.includes(text)) score += 18;
        let count = 0;
        let at = 0;
        while (count < 20 && (at = lowerContent.indexOf(text, at)) >= 0) {
            count++;
            at += text.length;
        }
        score += Math.min(10, count) * 8;
    }
    if (q.file.length) score += 30;
    if (q.content.length) score += 30;
    if (q.tag.length) score += 25;
    return score;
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
    let cancelToken = 0;
    let busy = false;
    let lastResults: UnifiedHit[] = [];
    let sourceStatus: string[] = [];

    const dialog = new Dialog({
        title: "搜索面板 · 统一搜索",
        width: "860px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-unified">
            <div class="syfe-unified__bar">
                <input class="b3-text-field fn__flex-1" data-role="query" value="${esc(initialQuery)}" placeholder="搜索… 支持 file: path: ext: tag: content: 语法" />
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

    const renderResults = () => {
        listEl.innerHTML = "";
        statusEl.textContent = busy ? statusEl.textContent : sourceStatus.join(" · ") || "";
        if (!lastResults.length) {
            if (!busy) listEl.innerHTML = `<div class="syfe-unified__empty">没有结果。试试更短的关键词，或用 file:/path:/ext:/tag:/content: 缩小范围。</div>`;
            return;
        }
        for (const hit of lastResults) {
            const row = document.createElement("div");
            row.className = "syfe-unified__item";
            row.innerHTML = `<button class="syfe-unified__hit" title="${esc(hit.path)}">
                    <span class="syfe-unified__source syfe-unified__source--${hit.source === "本地" ? "local" : hit.source.toLowerCase()}">${esc(hit.source)}</span>
                    <span class="syfe-unified__main">
                        <span class="syfe-unified__name">${esc(hit.name)}</span>
                        <span class="syfe-unified__path">${esc(hit.path)}</span>
                        ${hit.snippet ? `<span class="syfe-unified__snippet">${esc(hit.snippet)}</span>` : ""}
                    </span>
                    <span class="syfe-unified__score">${hit.score.toFixed(1)}</span>
                </button>
                <button class="b3-button b3-button--text syfe-unified__mini" data-act="copy-path">路径</button>
                <button class="b3-button b3-button--text syfe-unified__mini" data-act="copy-link">双链</button>`;
            row.querySelector(".syfe-unified__hit")?.addEventListener("click", () => openHit(hit));
            row.querySelector('[data-act="copy-path"]')?.addEventListener("click", async () => {
                await copyText(hit.path);
                footStatusEl.textContent = "已复制路径";
            });
            row.querySelector('[data-act="copy-link"]')?.addEventListener("click", async () => {
                await copyText(`[[${hit.path.replace(/\.md$/i, "")}|${hit.name.replace(/\.md$/i, "")}]]`);
                footStatusEl.textContent = "已复制双链";
            });
            listEl.appendChild(row);
        }
    };

    const runSearch = async () => {
        const raw = queryEl.value.trim();
        if (!raw) {
            showMessage("输入关键词或用 file:/path:/ext:/tag:/content: 语法", 2500, "info");
            return;
        }
        const token = ++cancelToken;
        busy = true;
        lastResults = [];
        sourceStatus = [];
        footStatusEl.textContent = "";
        const qParsed = parseUnifiedQuery(raw);
        const useLocal = (root.querySelector('[data-source="local"]') as HTMLInputElement).checked;
        const useEverything = (root.querySelector('[data-source="everything"]') as HTMLInputElement).checked;
        const useAnytxt = (root.querySelector('[data-source="anytxt"]') as HTMLInputElement).checked;
        const weightInput = (source: "local" | "everything" | "anytxt") =>
            clampWeight((root.querySelector(`[data-source-weight="${source}"]`) as HTMLInputElement | null)?.value);
        const localWeight = weightInput("local");
        const everythingWeight = weightInput("everything");
        const anytxtWeight = weightInput("anytxt");
        prefs.weights = {local: localWeight, everything: everythingWeight, anytxt: anytxtWeight};
        const plain = qParsed.text || [...qParsed.file, ...qParsed.path, ...qParsed.content, ...qParsed.tag].join(" ");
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
                    const snippetQuery = qParsed.text || qParsed.content[0] || qParsed.tag[0] || plain;
                    const body = {
                        storageRoot: configuredRoot,
                        roots,
                        filter,
                        maxBytes,
                        maxFiles: 12000,
                        weightRules,
                        limit: 80,
                        snippetQuery,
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
                // 只做 file:/path:/ext: 过滤时不需要读正文;有普通关键词 / content:/tag: 才读
                const needContent = !!qParsed.text || qParsed.content.length > 0 || qParsed.tag.length > 0;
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
                    text: "",
                    file: qParsed.file,
                    path: qParsed.path,
                    ext: qParsed.ext,
                    tag: [],
                    content: [],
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
                        const passesMeta = matchesQuery({name, path: file.path, ext, tags: [], content: ""}, metaOnlyQuery);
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
                        if (!matchesQuery(meta, qParsed)) continue;
                        const score = (scoreLocalHit(qParsed, name, file.path, text) + weightForPath(file.path, rules)) * localWeight;
                        if (score <= 0 && !qParsed.file.length && !qParsed.path.length && !qParsed.ext.length && !qParsed.tag.length && !qParsed.content.length) continue;
                        const snippetQuery = qParsed.text || qParsed.content[0] || qParsed.tag[0] || plain;
                        hits.push({
                            path: file.path,
                            name,
                            source: "本地",
                            score,
                            snippet: needContent && text && snippetQuery ? snippetOf(text, snippetQuery) : "",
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
        if (useEverything && plugin?.config?.searchEverythingUrl && plain) {
            tasks.push((async () => {
                try {
                    const res = await withTimeout(searchEverything(plain, {url: plugin.config.searchEverythingUrl, limit: 40}), 8000);
                    const hits = res.map(h => ({
                        path: normalizePath(h.path || h.name),
                        name: h.name,
                        source: "Everything" as const,
                        score: (40 + weightForPath(h.path || h.name, rules)) * everythingWeight,
                        snippet: h.isDir ? "文件夹" : "",
                    }));
                    return {source: "Everything", hits, note: `Everything ${hits.length}`};
                } catch (e) {
                    return {source: "Everything", hits: [] as UnifiedHit[], note: `Everything 失败：${(e as Error)?.message || e}`};
                }
            })());
        }
        if (useAnytxt && plugin?.config?.searchAnytxtUrl && plain) {
            tasks.push((async () => {
                try {
                    const res = await withTimeout(searchAnyTxt(plain, {url: plugin.config.searchAnytxtUrl, limit: 30}), 8000);
                    const hits = res.map(h => ({
                        path: normalizePath(h.path || h.name),
                        name: h.name,
                        source: "AnyTXT" as const,
                        score: (35 + weightForPath(h.path || h.name, rules)) * anytxtWeight,
                        snippet: "",
                    }));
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
            merged.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
            lastResults = merged.slice(0, 100);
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
        if (ev.key === "Enter") {
            ev.preventDefault();
            void runSearch();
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
    if (initialQuery.trim()) void runSearch();
    else window.setTimeout(() => queryEl.focus(), 30);
}